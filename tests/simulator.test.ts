import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createMemoryD1,
  createMemoryKV,
  createMemoryR2,
  createWorkerSimulator,
} from '../src/verifier/simulator.ts';

describe('Stage 4: Edge Simulator Primitives & Isolation', () => {
  it('rolls back D1 batch() atomically when a statement fails', async () => {
    const d1 = await createMemoryD1();
    try {
      await d1.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL);');
      await d1.prepare('INSERT INTO users (email) VALUES (?)').bind('alice@edge.dev').run();

      await assert.rejects(() =>
        d1.batch([
          d1.prepare('INSERT INTO users (email) VALUES (?)').bind('bob@edge.dev'),
          d1.prepare('INSERT INTO users (email) VALUES (?)').bind('alice@edge.dev'),
        ]),
      );

      const all = await d1.prepare('SELECT email FROM users ORDER BY id ASC').all<{ email: string }>();
      assert.deepEqual(
        all.results.map((r) => r.email),
        ['alice@edge.dev'],
      );
    } finally {
      d1.close();
    }
  });

  it('supports KV metadata, expiration, and list limits', async () => {
    const kv = createMemoryKV();
    await kv.put('k:1', JSON.stringify({ n: 1 }), { metadata: { v: 1 } });
    await kv.put('k:2', 'two', { metadata: { v: 2 }, expiration: Math.floor(Date.now() / 1000) + 60 });
    await kv.put('k:expired', 'old', { expiration: Math.floor(Date.now() / 1000) - 10 });

    const withMeta = await kv.getWithMetadata<{ n: number }, { v: number }>('k:1', 'json');
    assert.deepEqual(withMeta.value, { n: 1 });
    assert.deepEqual(withMeta.metadata, { v: 1 });

    const expired = await kv.getWithMetadata('k:expired');
    assert.equal(expired.value, null);
    assert.equal(expired.metadata, null);

    const limited = await kv.list({ prefix: 'k:', limit: 1 });
    assert.equal(limited.keys.length, 1);
    assert.equal(limited.keys[0]!.name, 'k:1');
    assert.equal(limited.list_complete, false);

    const all = await kv.list({ prefix: 'k:' });
    assert.equal(all.keys.length, 2);
    assert.equal(all.list_complete, true);
  });

  it('supports R2 ReadableStream body, customMetadata, and writeHttpMetadata', async () => {
    const r2 = createMemoryR2();
    await r2.put('docs/hello.json', '{"hello":"r2"}', {
      httpMetadata: {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'public, max-age=60',
      },
      customMetadata: { author: 'edge-anything' },
    });

    const obj = await r2.get('docs/hello.json');
    assert.ok(obj);
    assert.equal(obj.customMetadata.author, 'edge-anything');

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    assert.equal(headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(headers.get('cache-control'), 'public, max-age=60');

    const streamedText = await new Response(obj.body, { headers }).text();
    assert.equal(streamedText, '{"hello":"r2"}');
  });

  it('isolates multiple D1 bindings, wires Durable Objects (storage + sql), and drains Queues via runQueue()', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-sim-multi-'));
    try {
      await mkdir(path.join(tmp, 'src'), { recursive: true });
      await mkdir(path.join(tmp, 'migrations-primary'), { recursive: true });
      await mkdir(path.join(tmp, 'migrations-analytics'), { recursive: true });

      await writeFile(
        path.join(tmp, 'migrations-primary', '0001_init.sql'),
        'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      );
      await writeFile(
        path.join(tmp, 'migrations-analytics', '0001_events.sql'),
        'CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT NOT NULL);',
      );
      await writeFile(
        path.join(tmp, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'multi-binding-sim',
          main: 'src/index.ts',
          compatibility_date: '2026-11-01',
          d1_databases: [
            { binding: 'DB', database_name: 'main', database_id: '1', migrations_dir: 'migrations-primary' },
            { binding: 'ANALYTICS_DB', database_name: 'analytics', database_id: '2', migrations_dir: 'migrations-analytics' },
          ],
          kv_namespaces: [{ binding: 'CACHE', id: 'kv1' }],
          queues: { producers: [{ binding: 'JOBS', queue: 'jobs-q' }] },
          durable_objects: { bindings: [{ name: 'COUNTER_DO', class_name: 'CounterDO' }] },
        }),
      );
      await writeFile(
        path.join(tmp, 'src', 'index.ts'),
        `export class CounterDO {
  private readonly state;
  constructor(state) {
    this.state = state;
  }
  async fetch(request: Request): Promise<Response> {
    this.state.storage.sql.exec('CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, path TEXT NOT NULL)');
    const current = (await this.state.storage.get<number>('count')) ?? 0;
    const next = current + 1;
    await this.state.storage.put('count', next);
    this.state.storage.sql.exec('INSERT INTO hits (path) VALUES (?)', new URL(request.url).pathname);
    const totalRows = this.state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM hits').one();
    return Response.json({ count: next, sqlRows: totalRows?.c ?? 0 });
  }
}

export default {
  async fetch(request: Request, env: Record<string, any>): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/items') {
      const body = await request.json() as { name: string };
      await env.DB.prepare('INSERT INTO items (name) VALUES (?)').bind(body.name).run();
      await env.JOBS.send({ kind: 'item.created', name: body.name });
      return Response.json({ ok: true }, { status: 201 });
    }
    if (url.pathname === '/do') {
      const stub = env.COUNTER_DO.get(env.COUNTER_DO.idFromName('global'));
      return stub.fetch(request);
    }
    if (url.pathname === '/summary') {
      const items = await env.DB.prepare('SELECT name FROM items').all();
      const events = await env.ANALYTICS_DB.prepare('SELECT kind FROM events').all();
      const last = await env.CACHE.get('last_job', 'json');
      return Response.json({ items: items.results, events: events.results, last });
    }
    return Response.json({ error: 'Not Found' }, { status: 404 });
  },
  async queue(batch: { messages: Array<{ body: { kind: string; name: string }; ack(): void }> }, env: Record<string, any>): Promise<void> {
    for (const msg of batch.messages) {
      await env.ANALYTICS_DB.prepare('INSERT INTO events (kind) VALUES (?)').bind(msg.body.kind).run();
      await env.CACHE.put('last_job', JSON.stringify(msg.body));
      msg.ack();
    }
  },
};
`,
      );

      const sim = await createWorkerSimulator(path.join(tmp, 'src', 'index.ts'));
      try {
        assert.notEqual(sim.env.DB, sim.env.ANALYTICS_DB);

        const do1 = await sim.dispatch(new Request('http://edge.local/do'));
        assert.deepEqual(await do1.response.json(), { count: 1, sqlRows: 1 });
        const do2 = await sim.dispatch(new Request('http://edge.local/do'));
        assert.deepEqual(await do2.response.json(), { count: 2, sqlRows: 2 });

        const postRes = await sim.dispatch(
          new Request('http://edge.local/items', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'widget' }),
          }),
        );
        assert.equal(postRes.response.status, 201);

        const processed = await sim.runQueue('JOBS');
        assert.equal(processed, 1);

        const summaryRes = await sim.dispatch(new Request('http://edge.local/summary'));
        const summary = (await summaryRes.response.json()) as {
          items: Array<{ name: string }>;
          events: Array<{ kind: string }>;
          last: { kind: string; name: string };
        };
        assert.deepEqual(summary.items, [{ name: 'widget' }]);
        assert.deepEqual(summary.events, [{ kind: 'item.created' }]);
        assert.deepEqual(summary.last, { kind: 'item.created', name: 'widget' });
      } finally {
        sim.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
