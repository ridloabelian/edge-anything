import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lintEdgeProject } from '../src/verifier/linter.ts';
import { createWorkerSimulator } from '../src/verifier/simulator.ts';
import type { SimulatedKV } from '../src/verifier/simulator.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exampleDir = path.join(repoRoot, 'examples', 'stateful-realtime-port');

describe('Stateful Realtime Example (DO + Queues + R2 + KV + wrangler.toml)', () => {
  it('passes static isolate lint with 0 errors and 0 warnings', async () => {
    const lint = await lintEdgeProject(exampleDir);
    assert.equal(lint.passed, true);
    assert.equal(lint.errorCount, 0);
    assert.equal(lint.warningCount, 0);
    assert.ok(lint.declaredBindings.includes('ROOMS'));
    assert.ok(lint.declaredBindings.includes('EVENTS'));
    assert.ok(lint.declaredBindings.includes('TRANSCRIPTS'));
    assert.ok(lint.declaredBindings.includes('METADATA'));
  });

  it('persists room state in Durable Object, processes Queues batch, and streams R2 transcript', async () => {
    const sim = await createWorkerSimulator(path.join(exampleDir, 'src', 'index.ts'));
    try {
      const p1 = await sim.dispatch(
        new Request('http://edge.local/rooms/alpha/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ author: 'alice', text: 'Halo edge!' }),
        }),
      );
      assert.equal(p1.response.status, 201);
      assert.equal(((await p1.response.json()) as { count: number }).count, 1);

      const p2 = await sim.dispatch(
        new Request('http://edge.local/rooms/alpha/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ author: 'bob', text: 'Zero egress!' }),
        }),
      );
      assert.equal(p2.response.status, 201);
      assert.equal(((await p2.response.json()) as { count: number }).count, 2);

      const history = await sim.dispatch(new Request('http://edge.local/rooms/alpha/messages'));
      assert.equal(history.response.status, 200);
      const historyJson = (await history.response.json()) as {
        room: string;
        count: number;
        messages: Array<{ author: string; text: string }>;
      };
      assert.equal(historyJson.room, 'alpha');
      assert.equal(historyJson.count, 2);
      assert.equal(historyJson.messages[1]!.author, 'bob');

      const processed = await sim.runQueue('EVENTS');
      assert.equal(processed, 2);

      const transcriptRes = await sim.dispatch(new Request('http://edge.local/transcripts/alpha'));
      assert.equal(transcriptRes.response.status, 200);
      assert.match(transcriptRes.response.headers.get('content-type') ?? '', /^application\/json/);
      assert.equal(transcriptRes.response.headers.get('cache-control'), 'no-cache');
      const transcriptJson = (await transcriptRes.response.json()) as {
        room: string;
        count: number;
        messages: Array<{ author: string; text: string }>;
      };
      assert.equal(transcriptJson.count, 2);
      assert.equal(transcriptJson.messages.length, 2);

      const kv = sim.env.METADATA as SimulatedKV;
      const meta = await kv.getWithMetadata<{ roomId: string; count: number }, { lastCount: number }>('room:alpha', 'json');
      assert.deepEqual(meta.value, { roomId: 'alpha', count: 2 });
      assert.equal(meta.metadata?.lastCount, 2);
    } finally {
      sim.close();
    }
  });
});
