import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleMcpHttpRequest, handleMcpJsonRpc, startHttpMcpServer } from '../src/mcp/server.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('MCP Dual-Mode Server', () => {
  it('handles initialize, tools/list, and tools/call (edge_binding_guide & edge_scan)', async () => {
    const init = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(init?.id, 1);
    assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, 'edge-anything');

    const listRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    assert.ok(tools.some((t) => t.name === 'edge_scan'));
    assert.ok(tools.some((t) => t.name === 'edge_gate'));
    assert.equal(tools.length, 7);

    const guideRes = await handleMcpHttpRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'edge_binding_guide', arguments: { kind: 'd1' } },
        }),
      }),
    );
    assert.equal(guideRes.status, 200);
    const guideJson = (await guideRes.json()) as {
      result: { structuredContent: { binding: string } };
    };
    assert.match(guideJson.result.structuredContent.binding, /D1Database/);

    const scanRes = await handleMcpHttpRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'edge_scan',
            arguments: { dir: path.join(repoRoot, 'examples', 'legacy-node-api') },
          },
        }),
      }),
    );
    const scanJson = (await scanRes.json()) as {
      result: { structuredContent: { routes: unknown[]; bindings: Array<{ kind: string }> } };
    };
    assert.equal(scanJson.result.structuredContent.routes.length, 12);
    assert.ok(scanJson.result.structuredContent.bindings.some((b) => b.kind === 'd1'));
  });

  it('serves Streamable HTTP MCP over a real node:http listener', async () => {
    const server = await startHttpMcpServer({ host: '127.0.0.1', port: 0 });
    try {
      const getRes = await fetch(server.url);
      assert.equal(getRes.status, 200);
      const info = (await getRes.json()) as { transport: string; tools: string[] };
      assert.equal(info.transport, 'streamable-http');
      assert.equal(info.tools.length, 7);

      const postInit = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize' }),
      });
      assert.equal(postInit.status, 200);
      const initJson = (await postInit.json()) as { result: { serverInfo: { name: string } } };
      assert.equal(initJson.result.serverInfo.name, 'edge-anything');

      const postTool = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'edge_binding_guide', arguments: { kind: 'kv' } },
        }),
      });
      assert.equal(postTool.status, 200);
      const toolJson = (await postTool.json()) as {
        result: { structuredContent: { binding: string } };
      };
      assert.match(toolJson.result.structuredContent.binding, /KVNamespace/);

      const cronTool = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'edge_binding_guide', arguments: { kind: 'cron' } },
        }),
      });
      assert.equal(cronTool.status, 200);
      const cronJson = (await cronTool.json()) as {
        result: { structuredContent: { wranglerKey: string } };
      };
      assert.equal(cronJson.result.structuredContent.wranglerKey, 'triggers.crons');

      const aiTool = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: { name: 'edge_binding_guide', arguments: { kind: 'workers_ai' } },
        }),
      });
      assert.equal(aiTool.status, 200);
      const aiJson = (await aiTool.json()) as {
        result: { structuredContent: { wranglerKey: string } };
      };
      assert.equal(aiJson.result.structuredContent.wranglerKey, 'ai');
    } finally {
      await server.close();
    }
  });
});
