// SE-111: frequent queue tools load upfront in Claude Code; the rest stay behind tool search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const SERVER = new URL('../server.mjs', import.meta.url).pathname;

test('tools/list marks the frequent queue tools anthropic/alwaysLoad', { timeout: 15_000 }, async (t) => {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, OQ_TOKEN: '', OQ_PRODUCT: 'hr-helper' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const next = () => new Promise((resolve) => lines.once('line', (l) => resolve(JSON.parse(l))));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const tools = new Map((await next()).result.tools.map((tool) => [tool.name, tool]));
  for (const name of ['oq_get', 'oq_agent_status', 'oq_patch']) {
    assert.deepEqual(tools.get(name)._meta, { 'anthropic/alwaysLoad': true }, name);
  }
  assert.equal(tools.get('oq_list')._meta, undefined);
  assert.equal(tools.get('oq_put')._meta, undefined);
});
