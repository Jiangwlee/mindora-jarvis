// Compiled smoke test. Use the real Node, Python and Swift processes, with a local
// streaming model fixture. Never send desktop contents over the network or post input.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LivePilotSession, livePilotPrompt } from '../packages/core/dist/plugins/cua/livepilot-session.js';
import { CuaHelperClient } from '../packages/core/dist/plugins/cua/helper-client.js';

const binPath = fileURLToPath(new URL('../desktop/cua-helper/bin/cua-helper', import.meta.url));
const client = new CuaHelperClient({ binPath, dryRun: true });
const calls = [];
let session;
try {
  assert.match(livePilotPrompt(), /delegate_task/);
  await client.start();
  let resolve;
  const done = new Promise(r => { resolve = r; });
  const timer = setTimeout(() => resolve({ ok: false, message: 'timeout' }), 25000);
  timer.unref();
  const steps = [{ op: 'key', combo: 'left' }, { op: 'done', say: 'dry run' }];
  session = new LivePilotSession({
    config: { endpoint: 'http://127.0.0.1', model: 'fixture', apiKey: 'fixture', extraBody: {}, timeoutMs: 1000, systemPrompt: '' },
    settings: { dryRun: true, screenshot: 'off', screenshotMaxWidth: 800, maxRounds: 3, maxSteps: 4,
      confirmRisky: true, historyTurns: 0, prewarmEnabled: false, prewarmIntervalSec: 0 },
    fetchImpl: async (_url, init) => {
      const { tools } = JSON.parse(init.body);
      assert.deepEqual(tools.map(t => t.function.name), ['act', 'ops_group']);
      const delta = { tool_calls: [{ index: 0, function: { name: 'act', arguments: JSON.stringify(steps.shift()) } }] };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    },
    helper: async (method, params, dry) => {
      assert.equal(dry, true);
      const response = await client.request('livepilot', { method, params }, { timeoutMs: 10000, dry: true });
      if (method.startsWith('act.')) assert.equal(response.result.dry, true);
      calls.push(method);
      return response.result;
    },
    emit(event) { if (event.kind === 'done' || event.kind === 'error') resolve(event); },
    shell: () => { throw Error('no shell'); }, overlay() {}, dispose() {},
  });
  const args = { cmd: 'new', task: '按一下左方向键' };
  const result = await session.callTool({ name: 'delegate_task', id: 'test', args, rawArgs: JSON.stringify(args) });
  assert.equal(JSON.parse(result.text).status, 'queued');
  assert.equal((await done).ok, true);
  assert.deepEqual(calls.filter(method => method.startsWith('act.')), ['act.key']);
  assert.ok(calls.filter(method => method === 'see.ax_elements').length >= 2);
  assert.ok(!calls.includes('see.screenshot'));
  console.log('LivePilot dist → Python → Swift dry run passed. One key request, AX re-observed, no screenshot.');
} finally {
  session?.close();
  await client.stop();
}
