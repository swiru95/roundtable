'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { copilotArgs, copilotModels } = require('../server/providers');
const { world, sh } = require('./helpers');

test('copilotArgs: tool set per mode, no grep, secrets denied', () => {
  const read = copilotArgs({ model: 'm1' }, 'read');
  assert.ok(read.includes('--available-tools=view,glob'));
  assert.ok(!read.some((a) => a.startsWith('--allow')), 'read mode pre-approves nothing');
  assert.ok(read.includes('--deny-tool=read(.env)') && read.includes('--model=m1'));
  const edit = copilotArgs({ model: 'auto' }, 'edit');
  assert.ok(edit.includes('--allow-tool=write') && edit.includes('--deny-tool=write(.git/**)'));
  assert.ok(!edit.some((a) => /bash|shell|--model|--allow-all/.test(a)));
  for (const mode of ['read', 'edit', 'exec']) assert.ok(!/grep|task/.test(copilotArgs({}, mode).find((a) => a.startsWith('--available-tools='))));
});

const OK = `cat > "$(dirname "$0")/stdin.txt"
echo "allow=\${COPILOT_ALLOW_ALL:-unset}" > "$(dirname "$0")/env.txt"
while [ $# -gt 0 ]; do [ "$1" = --usage-output-file ] && f="$2"; shift; done
echo '{"modelMetrics":{"m1":{"usage":{"inputTokens":120,"outputTokens":7,"cacheReadTokens":100,"cacheWriteTokens":0}}},"totalPremiumRequestCost":0.33}' > "$f"
echo '{"type":"assistant.turn_start","data":{}}'
echo '{"type":"assistant.message","data":{"content":"copilot says hi"}}'
echo '{"type":"result","exitCode":0}'`;
const cfg = (b) => ({ default: 'cp', models: { cp: { provider: 'copilot-cli', model: 'm1', command: b.copilot } } });

test('copilot via MCP: reply, usage, task on stdin, allow-all not inherited', async (ctx) => {
  process.env.COPILOT_ALLOW_ALL = 'true';
  const t = world({ cfg, fakes: { copilot: OK } });
  delete process.env.COPILOT_ALLOW_ALL;
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: '--yolo please' })).data;
  assert.strictEqual(r.status, 'done'); assert.strictEqual(r.result, 'copilot says hi');
  assert.deepStrictEqual(r.usage, { input: 20, output: 7, cache_read: 100 });
  assert.match(fs.readFileSync(path.join(t.dir, 'stdin.txt'), 'utf8'), /--yolo please/);
  assert.strictEqual(fs.readFileSync(path.join(t.dir, 'env.txt'), 'utf8').trim(), 'allow=unset');
});

test('copilot via MCP: not signed in gives an actionable error', async (ctx) => {
  const t = world({ cfg, fakes: { copilot: 'cat >/dev/null; echo "Error: No authentication information found." >&2; exit 1' } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.strictEqual(r.status, 'failed'); assert.match(r.error, /copilot login/);
});

test('copilotModels: reads the list over ACP and reports sign-out', async (ctx) => {
  const t = world({ cfg, fakes: { copilot: 'true' } });
  ctx.after(() => t.close());
  const ok = sh(t.dir, 'acp', `read a; echo '{"jsonrpc":"2.0","id":1,"result":{}}'; read b; echo '{"jsonrpc":"2.0","id":2,"result":{"models":{"availableModels":[{"modelId":"m1","name":"M1"}]}}}'; sleep 1`);
  assert.deepStrictEqual(await copilotModels(ok), [{ modelId: 'm1', name: 'M1' }]);
  await assert.rejects(copilotModels(sh(t.dir, 'out', 'echo "not logged in" >&2; exit 1')), /not signed in/);
});
