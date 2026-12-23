'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseClaudeUsage, parseAgyUsage, parseCopilotQuota } = require('../server/quota');
const { claudeArgs, agyArgs } = require('../server/providers');
const { world, mockModel } = require('./helpers');

test('quota parsers: what each vendor reports becomes remaining percent', () => {
  const c = parseClaudeUsage('Current session: 21% used · resets Dec 23 at 10:30pm (Europe/Warsaw)\nCurrent week (all models): 55% used · resets Dec 25 at 11pm\n100% Give simple subagents a cheaper model');
  assert.deepStrictEqual(c.map((w) => [w.name, w.remaining_percent]), [['session', 79], ['week (all models)', 45]]);
  const a = parseAgyUsage({ command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: 't' }] }] } } });
  assert.deepStrictEqual(a, [{ name: 'Gemini Models weekly', remaining_percent: 0, used_percent: 100, resets: 't' }]);
  const p = parseCopilotQuota({ quotaSnapshots: { chat: { isUnlimitedEntitlement: true, remainingPercentage: 100 }, premium_interactions: { entitlementRequests: 300, usedRequests: 251, remainingPercentage: 16.4 } } });
  assert.deepStrictEqual(p, [{ name: 'premium_interactions', remaining_percent: 16.4, used_percent: 83.6, used: 251, limit: 300 }]);
});

test('per-run budget flag and fixed Gemini effort', () => {
  assert.deepStrictEqual(claudeArgs({ model: 'haiku', maxBudgetUsd: 2 }, 'read', '').slice(-2), ['--max-budget-usd', '2']);
  assert.ok(!agyArgs({ model: 'gemini-helium-high' }, 't', 'read', 'low').includes('--effort'), 'agy refuses a conflicting --effort');
});

// A claude that answers /usage with a week 95% spent, and otherwise does one run.
const FAKE = `case "$*" in *"/usage"*) echo '{"result":"Current week (all models): 95% used"}';;
*) cat >/dev/null; [ -f "$(dirname "$0")/fail" ] && exit 1; echo '{"result":"ok","num_turns":1,"usage":{"input_tokens":30,"output_tokens":20,"cache_read_input_tokens":999}}';; esac`;
const cfg = (limits) => (b) => ({ default: 'claude:h', limits, models: { 'claude:h': { provider: 'claude-cli', model: 'haiku', command: b.claude } } });
const rows = (t) => fs.readFileSync(path.join(t.dir, 'st', 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

async function start(ctx, limits) {
  const t = world({ cfg: cfg(limits), fakes: { claude: FAKE } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  return t;
}

test('runs_per_day refuses the next run, counts failures, and does not count refusals', async (ctx) => {
  const t = await start(ctx, { claude: { runs_per_day: 2 } });
  fs.writeFileSync(path.join(t.dir, 'fail'), '');
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'failed');
  fs.rmSync(path.join(t.dir, 'fail'));
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'done');
  for (let i = 0; i < 2; i++) {
    const r = (await t.call('spawn_agent', { task: 'x' })).data;
    assert.strictEqual(r.status, 'refused'); assert.match(r.error, /allows 2 runs per day, 2 used/);
  }
  assert.deepStrictEqual(rows(t).map((r) => r.status), ['failed', 'done']);
  assert.deepStrictEqual((await t.call('limits', {})).data.your_limits, { claude: { runs_per_day: { used: 2, max: 2 } } });
});

test('runs started together cannot pass one limit together', async (ctx) => {
  const t = await start(ctx, { '*': { runs_per_day: 1 } });
  const all = await Promise.all([1, 2, 3].map(() => t.call('spawn_agent', { task: 'x' })));
  assert.deepStrictEqual(all.map((r) => r.data.status).sort(), ['done', 'refused', 'refused']);
});

test('tokens_per_day leaves cache reads out', async (ctx) => {
  const t = await start(ctx, { 'claude:h': { tokens_per_day: 60 } });
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'done'); // 50
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'done'); // 50 < 60: still allowed
  assert.match((await t.call('spawn_agent', { task: 'x' })).data.error, /tokens per day, 100 used/);
});

test('min_remaining_percent refuses when the vendor quota is nearly gone', async (ctx) => {
  const t = await start(ctx, { claude: { min_remaining_percent: 10 } });
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.strictEqual(r.status, 'refused'); assert.match(r.error, /5% left, under min_remaining_percent 10/);
});

test('a misspelt limit is an error, not a silently missing limit', async (ctx) => {
  const t = await start(ctx, { claude: { run_per_day: 1 } });
  const r = await t.call('spawn_agent', { task: 'x' });
  assert.ok(r.err); assert.match(r.data, /unknown key "run_per_day"/);
});

test('local model: maxToolChars cuts a tool result and maxRunTokens stops the loop', async (ctx) => {
  const mock = await mockModel([{ calls: [['read_file', { path: 'big.txt' }]] }, { calls: [['read_file', { path: 'big.txt' }]] }]);
  ctx.after(() => mock.srv.close());
  const t = world({ files: { 'big.txt': 'x'.repeat(5000) }, cfg: () => ({ default: 'l', models: { l: { provider: 'openai', model: 'm', baseUrl: mock.url, maxToolChars: 100, maxRunTokens: 30 } } }) });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'read' })).data;
  assert.strictEqual(r.status, 'incomplete'); assert.match(r.result, /maxRunTokens=30/);
  const toolMsg = mock.seen[1].messages.at(-1).content;
  assert.ok(toolMsg.length < 200); assert.match(toolMsg, /cut at maxToolChars=100/);
});

const limitsMod = require('../server/limits');

test('copilot quota: unreadable answers are errors, all-unlimited is fine', () => {
  assert.throws(() => parseCopilotQuota({}), /no quota snapshots/);
  assert.throws(() => parseCopilotQuota({ quotaSnapshots: { premium_interactions: {} } }), /no remainingPercentage/);
  assert.deepStrictEqual(parseCopilotQuota({ quotaSnapshots: { chat: { isUnlimitedEntitlement: true } } }), []);
});

test('a quota window naming another model family does not block this one', () => {
  const haiku = { provider: 'claude-cli', model: 'haiku' };
  assert.ok(!limitsMod.concerns('week (Opus)', haiku));
  assert.ok(limitsMod.concerns('week (all models)', haiku) && limitsMod.concerns('session', haiku));
  assert.ok(limitsMod.concerns('week (Opus)', { provider: 'claude-cli', model: 'claude-opus-5-6' }));
  const gem = { provider: 'agy', model: 'gemini-helium-high' };
  assert.ok(!limitsMod.concerns('Claude and GPT models weekly', gem) && limitsMod.concerns('Gemini Models weekly', gem));
});

test('a misspelt scope and a zero cap are errors', async (ctx) => {
  const t = await start(ctx, { cloude: { runs_per_day: 0 } });
  assert.match((await t.call('spawn_agent', { task: 'x' })).data, /no such source or model/);
  const u = world({ cfg: (b) => ({ default: 'h', models: { h: { provider: 'claude-cli', model: 'haiku', maxBudgetUsd: 0, command: b.claude } } }), fakes: { claude: FAKE } });
  ctx.after(() => u.close());
  await u.rpc('initialize', {});
  assert.match((await u.call('spawn_agent', { task: 'x' })).data, /maxBudgetUsd must be a number above 0/);
});

test('a run cancelled while queued uses up no limit; runs in progress show in status', async (ctx) => {
  const slow = `case "$*" in *"/usage"*) echo '{"result":""}';; *) cat >/dev/null; sleep 2; echo '{"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}';; esac`;
  const t = world({ cfg: (b) => ({ default: 'h', maxConcurrent: 1, limits: { '*': { runs_per_day: 2 } }, models: { h: { provider: 'claude-cli', model: 'haiku', command: b.claude } } }), fakes: { claude: slow } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const first = (await t.call('spawn_agent', { task: 'x', background: true })).data;
  const queued = (await t.call('spawn_agent', { task: 'x', background: true })).data;
  await t.call('cancel_agent', { id: queued.id });
  assert.strictEqual((await t.call('limits', {})).data.your_limits['*'].runs_per_day.used, 1);
  await t.call('agent_result', { id: first.id, wait: true });
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'done');
});

test('a budget-stopped run still records its tokens', async (ctx) => {
  const t = world({ cfg: (b) => ({ default: 'h', models: { h: { provider: 'claude-cli', model: 'haiku', maxBudgetUsd: 1, command: b.claude } } }),
    fakes: { claude: `cat >/dev/null; echo '{"subtype":"error_max_budget_usd","is_error":true,"total_cost_usd":0.5,"usage":{"input_tokens":0,"output_tokens":0},"modelUsage":{"m":{"inputTokens":7,"outputTokens":9}}}'` } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.strictEqual(r.status, 'failed'); assert.match(r.error, /maxBudgetUsd/);
  assert.deepStrictEqual(r.usage, { input: 7, output: 9 });
});

test('a failed quota lookup is noted, and the note survives the run', async (ctx) => {
  const t = world({ cfg: (b) => ({ default: 'h', limits: { '*': { min_remaining_percent: 5 } }, models: { h: { provider: 'copilot-cli', model: 'm', command: b.copilot } } }),
    fakes: { copilot: `case "$*" in *--headless*) exit 1;; *) cat >/dev/null; while [ $# -gt 0 ]; do [ "$1" = --usage-output-file ] && f="$2"; shift; done
echo '{"totalPremiumRequestCost":1}' > "$f"; echo '{"type":"assistant.message","data":{"content":"ok"}}'; echo '{"type":"result","exitCode":0}';; esac` } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.match(r.notes, /min_remaining_percent not checked.*premium requests: 1/);
});

test('a limit on a model that is not listed warns instead of stopping every run', async (ctx) => {
  const t = world({ cfg: (b) => ({ default: 'h', sources: { gemini: { provider: 'agy', enabled: false } }, limits: { 'gemini:gone': { runs_per_day: 1 } }, models: { h: { provider: 'claude-cli', model: 'haiku', command: b.claude } } }), fakes: { claude: FAKE } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'done');
  assert.match((await t.call('limits', {})).data.warning, /gemini:gone/);
  assert.throws(() => limitsMod.checkCaps({ name: 'h', maxBudgetUSD: 1 }), /did you mean "maxBudgetUsd"/);
});
