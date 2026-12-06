import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { portProject } from '../src/porter/scaffold.ts';
import { lintEdgeProject, parseWranglerToml, stripJsonComments } from '../src/verifier/linter.ts';

describe('Stage 3 & 4: Edge Porter & V8 Isolate Linter', () => {
  it('scaffolds a lint-clean Cloudflare Worker project from legacy source', async () => {
    const src = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-port-src-'));
    const out = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-port-out-'));
    try {
      await writeFile(
        path.join(src, 'package.json'),
        JSON.stringify({
          name: 'notes-backend',
          dependencies: {
            express: '^4.19.0',
            'better-sqlite3': '^11.0.0',
            ioredis: '^5.4.0',
            '@aws-sdk/client-s3': '^3.500.0',
          },
        }),
      );
      await writeFile(
        path.join(src, 'index.ts'),
        `import express from 'express';
const app = express();
app.get('/api/items', (_req, res) => res.json({ items: [] }));
app.post('/api/items', (_req, res) => res.status(201).json({ id: 1 }));
`,
      );
      await writeFile(
        path.join(src, 'schema.sql'),
        'CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      );

      const port = await portProject(src, { outDir: out, force: true });
      assert.ok(port.filesWritten.includes('wrangler.jsonc'));
      assert.ok(port.filesWritten.includes('src/index.ts'));
      assert.ok(port.filesWritten.includes('src/shims/d1.ts'));
      assert.ok(port.filesWritten.includes('src/shims/kv.ts'));
      assert.ok(port.filesWritten.includes('src/shims/r2.ts'));
      assert.ok(port.filesWritten.includes('migrations/0001_init.sql'));
      assert.equal(port.migrationsGenerated, 1);
      assert.equal(port.routesStubbed, 2);

      const wranglerRaw = await readFile(path.join(out, 'wrangler.jsonc'), 'utf8');
      assert.match(wranglerRaw, /"d1_databases"/);
      assert.match(wranglerRaw, /"kv_namespaces"/);
      assert.match(wranglerRaw, /"r2_buckets"/);

      const lint = await lintEdgeProject(out);
      assert.equal(lint.passed, true);
      assert.equal(lint.errorCount, 0);
    } finally {
      await rm(src, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });

  it('flags global scope side effects, undeclared env bindings, and forbidden Node builtins', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-lint-bad-'));
    try {
      await writeFile(
        path.join(tmp, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'bad-worker',
          main: 'src/index.ts',
          compatibility_date: '2026-11-01',
        }),
      );
      await portProject(tmp, { outDir: tmp, force: false });
      await writeFile(
        path.join(tmp, 'src', 'index.ts'),
        `import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
const bootTime = Date.now();
let requestCounter = 0;

export default {
  async fetch(request: Request, env: { SECRET_KV: { get(k: string): Promise<string | null> } }): Promise<Response> {
    requestCounter += 1;
    const val = await env.SECRET_KV.get('k');
    return Response.json({ bootTime, requestCounter, val, id: crypto.randomUUID(), exec: typeof execSync });
  },
};
`,
      );

      const lint = await lintEdgeProject(tmp);
      assert.equal(lint.passed, false);
      const rules = new Set(lint.findings.map((f) => f.rule));
      assert.ok(rules.has('ERR_FORBIDDEN_NODE_BUILTIN'));
      assert.ok(rules.has('ERR_MISSING_NODEJS_COMPAT'));
      assert.ok(rules.has('ERR_GLOBAL_SCOPE_SIDE_EFFECT'));
      assert.ok(rules.has('ERR_UNDECLARED_BINDING'));
      assert.ok(rules.has('WARN_MUTABLE_GLOBAL_STATE'));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('scaffolds Containers + Durable Objects config, shims, and class exports cleanly', async () => {
    const src = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-port-hybrid-src-'));
    const out = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-port-hybrid-out-'));
    try {
      await writeFile(
        path.join(src, 'package.json'),
        JSON.stringify({
          name: 'realtime-media-app',
          dependencies: { express: '^4.19.0', ws: '^8.18.0', sharp: '^0.33.0' },
        }),
      );
      await writeFile(path.join(src, 'Dockerfile'), 'FROM node:22-alpine\n');
      await writeFile(
        path.join(src, 'server.ts'),
        `import express from 'express';
const app = express();
app.get('/rooms/:id', (_req, res) => res.json({ ok: true }));
`,
      );

      const port = await portProject(src, { outDir: out, force: true });
      assert.equal(port.strategy, 'workers-hybrid-containers');
      assert.ok(port.filesWritten.includes('src/shims/do.ts'));
      assert.ok(port.filesWritten.includes('src/shims/container.ts'));

      const wranglerRaw = await readFile(path.join(out, 'wrangler.jsonc'), 'utf8');
      assert.match(wranglerRaw, /"containers"/);
      assert.match(wranglerRaw, /"durable_objects"/);
      assert.match(wranglerRaw, /"migrations"/);
      assert.match(wranglerRaw, /"EdgeStateDO"/);
      assert.match(wranglerRaw, /"AppContainer"/);

      const entryRaw = await readFile(path.join(out, 'src', 'index.ts'), 'utf8');
      assert.match(entryRaw, /from '\.\/env\.d\.ts'/);
      assert.match(entryRaw, /export class EdgeStateDO/);
      assert.match(entryRaw, /export class AppContainer/);

      const lint = await lintEdgeProject(out);
      assert.equal(lint.passed, true);
      assert.equal(lint.errorCount, 0);
    } finally {
      await rm(src, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });

  it('parses string-safe JSONC, wrangler.toml, destructured fs writes, bare node builtins, and missing DO classes', async () => {
    const cleaned = stripJsonComments(`{
      // keep comma inside string literal
      "note": "hello, } world, ]",
      "arr": [1, 2, ],
    }`);
    const parsedJsonc = JSON.parse(cleaned) as { note: string; arr: number[] };
    assert.equal(parsedJsonc.note, 'hello, } world, ]');
    assert.deepEqual(parsedJsonc.arr, [1, 2]);

    const tomlObj = parseWranglerToml(`
      name = "toml-worker"
      main = "src/index.ts"
      compatibility_flags = [
        "nodejs_compat", # inline comment
      ]

      [assets]
      binding = "ASSETS"

      [vars]
      STAGE = "prod"

      [[d1_databases]]
      binding = "DB"
      migrations_dir = "db/migrations"

      [[kv_namespaces]]
      binding = "CACHE"

      [[r2_buckets]]
      binding = "BUCKET"

      [[durable_objects.bindings]]
      name = "ROOMS"
      class_name = "RoomDO"

      [[containers]]
      binding = "MEDIA_CONTAINER"
      class_name = "MediaContainer"
    `);
    assert.equal(tomlObj.name, 'toml-worker');
    assert.deepEqual(tomlObj.compatibility_flags, ['nodejs_compat']);

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'edge-anything-lint-toml-'));
    try {
      await mkdir(path.join(tmp, 'src'), { recursive: true });
      await writeFile(
        path.join(tmp, 'wrangler.toml'),
        `name = "toml-worker"
main = "src/index.ts"
compatibility_date = "2026-11-01"

[assets]
binding = "ASSETS"

[vars]
STAGE = "prod"

[[durable_objects.bindings]]
name = "ROOMS"
class_name = "RoomDO"
`,
      );
      await writeFile(
        path.join(tmp, 'src', 'index.ts'),
        `import { writeFileSync } from 'node:fs';
import crypto from 'crypto';

export default {
  async fetch(request: Request, env: { ROOMS: unknown; ASSETS: unknown; STAGE: string }): Promise<Response> {
    writeFileSync('/tmp/bad.txt', 'x');
    void env.ROOMS;
    void env.ASSETS;
    void env.STAGE;
    return Response.json({ id: crypto.randomUUID(), url: request.url });
  },
};
`,
      );

      const badLint = await lintEdgeProject(tmp);
      assert.equal(badLint.passed, false);
      const rules = new Set(badLint.findings.map((f) => f.rule));
      assert.ok(rules.has('ERR_FORBIDDEN_FS_WRITE'));
      assert.ok(rules.has('ERR_MISSING_NODEJS_COMPAT'));
      assert.ok(rules.has('ERR_MISSING_DO_CLASS'));
      assert.ok(!rules.has('ERR_UNDECLARED_BINDING'));

      // Fix code and add compatibility_flags + export RoomDO
      await writeFile(
        path.join(tmp, 'wrangler.toml'),
        `name = "toml-worker"
main = "src/index.ts"
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat"]

[assets]
binding = "ASSETS"

[vars]
STAGE = "prod"

[[durable_objects.bindings]]
name = "ROOMS"
class_name = "RoomDO"
`,
      );
      await writeFile(
        path.join(tmp, 'src', 'index.ts'),
        `import crypto from 'crypto';

export class RoomDO {
  async fetch(): Promise<Response> {
    return Response.json({ ok: true });
  }
}

export default {
  async fetch(_request: Request, env: { ROOMS: unknown; ASSETS: unknown; STAGE: string }): Promise<Response> {
    void env.ROOMS;
    void env.ASSETS;
    void env.STAGE;
    return Response.json({ id: crypto.randomUUID() });
  },
};
`,
      );

      const goodLint = await lintEdgeProject(tmp);
      assert.equal(goodLint.passed, true);
      assert.equal(goodLint.errorCount, 0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
