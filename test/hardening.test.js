'use strict';
// Regression tests for the review findings. Each one failed against the pre-review code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { world, mockModel, sleep, until, pidAlive } = require('./helpers');

const claudeCfg = (p) => ({ default: 'c:haiku', enabled: ['c:haiku'], sources: { c: { provider: 'claude-cli', command: p.claude } } });
const seed = (t, models) => {
  fs.mkdirSync(path.join(t.dir, 'st'), { recursive: true });
  fs.writeFileSync(path.join(t.dir, 'st', 'discovered.json'), JSON.stringify({ c: { fetched: new Date().toISOString(), ok: true, models } }));
};
const OKJSON = `echo '{"result":"ok","is_error":false,"num_turns":1,"usage":{"input_tokens":3,"output_tokens":4}}'`;

async function claudeWorld(ctx, body, extra = {}) {
  const t = world({ cfg: claudeCfg, fakes: { claude: body }, ...extra });
  ctx.after(() => t.close());
  seed(t, [{ id: 'haiku', name: 'haiku', label: 'Haiku' }]);
  await t.rpc('initialize', {});
  return t;
}

test('claude child gets a hard tool set via --tools, no slash commands, no session file', async (ctx) => {
  const t = await claudeWorld(ctx, `printf '%s\\n' "$@" > "$(dirname "$0")/argv.txt"; cat >/dev/null; ${OKJSON}`);
  await t.call('spawn_agent', { task: 'x' });
  const argv = fs.readFileSync(path.join(t.dir, 'argv.txt'), 'utf8').split('\n');
  assert.strictEqual(argv[argv.indexOf('--tools') + 1], 'Read,Grep,Glob', 'read mode: exactly these tools exist');
  assert.ok(argv.includes('--disable-slash-commands') && argv.includes('--no-session-persistence'));
  await t.call('spawn_agent', { task: 'x', mode: 'edit' });
  const a2 = fs.readFileSync(path.join(t.dir, 'argv.txt'), 'utf8').split('\n');
  assert.strictEqual(a2[a2.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write');
  assert.ok(!a2[a2.indexOf('--tools') + 1].includes('Bash') && !a2[a2.indexOf('--tools') + 1].includes('Agent'));
});

test('claude child that exits without reading stdin does not crash the server (EPIPE)', async (ctx) => {
  const t = await claudeWorld(ctx, OKJSON); // never reads stdin
  const r = await t.call('spawn_agent', { task: 'x'.repeat(3_000_000) });
  assert.ok(['done', 'failed'].includes(r.data.status));
  assert.ok(t.alive(), 'server survived');
  assert.ok(Array.isArray((await t.call('list_models', {})).data));
});

test('notifications/cancelled stops the agent and kills the child process', async (ctx) => {
  const t = await claudeWorld(ctx, `echo $$ > "$(dirname "$0")/pid.txt"; exec sleep 60`);
  const { id, promise } = t.callRaw('spawn_agent', { task: 'x' });
  const pid = Number(await until(() => { try { return fs.readFileSync(path.join(t.dir, 'pid.txt'), 'utf8').trim(); } catch { return null; } }));
  assert.ok(pidAlive(pid));
  t.notify('notifications/cancelled', { requestId: id, reason: 'user pressed Esc' });
  const r = await promise;
  assert.strictEqual(r.data.status, 'cancelled');
  await until(() => !pidAlive(pid), 3000);
});

test('a record whose server died is reported as lost, not running forever', async (ctx) => {
  const t = await claudeWorld(ctx, OKJSON);
  fs.mkdirSync(path.join(t.dir, 'st', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(t.dir, 'st', 'agents', 'dead1.json'), JSON.stringify({ id: 'dead1', model: 'c:haiku', task: 'old', status: 'running', started: new Date().toISOString(), pid: 2147483000 }));
  const l = (await t.call('list_agents', {})).data;
  assert.strictEqual(l.find((a) => a.id === 'dead1').status, 'lost');
});

test('a reply cut off by the token limit is "incomplete", not "done"', async (ctx) => {
  const m = await mockModel([{ content: 'half an ans', finish: 'length' }]); ctx.after(() => m.srv.close());
  const t = world({ cfg: () => ({ default: 'm', models: { m: { provider: 'openai', baseUrl: m.url, model: 'x' } } }) }); ctx.after(() => t.close());
  await t.rpc('initialize', {});
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.status, 'incomplete');
});

test('edit mode cannot plant code-executing files or touch secrets', async (ctx) => {
  const m = await mockModel([{ calls: [['write_file', { path: '.git/hooks/pre-commit', content: '#!/bin/sh' }], ['write_file', { path: '.claude/settings.json', content: '{}' }],
    ['write_file', { path: '.mcp.json', content: '{}' }], ['write_file', { path: '.vscode/tasks.json', content: '{}' }], ['write_file', { path: '.env', content: 'X=1' }], ['write_file', { path: 'ok.txt', content: 'fine' }]] }, { content: 'done' }]);
  ctx.after(() => m.srv.close());
  const t = world({ cfg: () => ({ default: 'm', models: { m: { provider: 'openai', baseUrl: m.url, model: 'x' } } }), git: true }); ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = await t.call('spawn_agent', { task: 'x', mode: 'edit' });
  const out = m.seen[1].messages.filter((x) => x.role === 'tool').map((x) => x.content);
  for (let i = 0; i < 5; i++) assert.match(out[i], /refused|not allowed/i, `write ${i} refused: ${out[i]}`);
  assert.match(out[5], /wrote/);
  assert.deepStrictEqual(r.data.files_changed, ['ok.txt']);
  assert.ok(!fs.existsSync(path.join(t.ws, '.git', 'hooks', 'pre-commit')));
});

test('secrets filter covers the real names: deploy_id_rsa, .kube/*.yaml, tfstate, symlinks to .env', async (ctx) => {
  const m = await mockModel([{ calls: [['read_file', { path: 'deploy_id_rsa' }], ['read_file', { path: '.kube/cluster.yaml' }], ['read_file', { path: 'prod.tfstate' }],
    ['read_file', { path: 'innocent.txt' }], ['read_file', { path: '.ssh/config' }], ['read_file', { path: 'readme.md' }]] }, { content: 'done' }]);
  ctx.after(() => m.srv.close());
  const t = world({ cfg: () => ({ default: 'm', models: { m: { provider: 'openai', baseUrl: m.url, model: 'x' } } }),
    files: { deploy_id_rsa: 'KEY', '.kube/cluster.yaml': 'tok', 'prod.tfstate': '{}', '.env': 'S=1', '.ssh/config': 'h', 'readme.md': 'hello' } }); ctx.after(() => t.close());
  fs.symlinkSync(path.join(t.ws, '.env'), path.join(t.ws, 'innocent.txt'));
  await t.rpc('initialize', {});
  await t.call('spawn_agent', { task: 'x' });
  const out = m.seen[1].messages.filter((x) => x.role === 'tool').map((x) => x.content);
  for (let i = 0; i < 5; i++) assert.match(out[i], /secrets file/, `read ${i}: ${out[i]}`);
  assert.strictEqual(out[5], 'hello');
});

test('agy: an answer that mentions "not signed in" is a success, not a login failure', async (ctx) => {
  const t = world({ cfg: (p) => ({ default: 'g', models: { g: { provider: 'agy', model: 'default', command: p.agy } } }),
    fakes: { agy: `echo '{"status":"SUCCESS","response":"The bug: the user is not signed in, please sign in first.","num_turns":1,"usage":{"input_tokens":1,"output_tokens":1}}'` } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.strictEqual(r.status, 'done'); assert.match(r.result, /not signed in/);
});

test('files_changed works for CLI providers (git before/after)', async (ctx) => {
  const t = await claudeWorld(ctx, `cat >/dev/null; echo hi > new.txt; echo changed >> readme.md; ${OKJSON}`, { files: { 'readme.md': 'a\n' }, git: true });
  const r = (await t.call('spawn_agent', { task: 'x', mode: 'edit' })).data;
  assert.deepStrictEqual(r.files_changed.sort(), ['new.txt', 'readme.md']);
});

test('denyPaths: a hosted source cannot be pointed at (or above) a denied directory', async (ctx) => {
  const t = await claudeWorld(ctx, `cat >/dev/null; ${OKJSON}`, { files: { 'internal/creds.txt': 'x', 'safe/a.txt': 'y' } });
  const cfg = JSON.parse(fs.readFileSync(path.join(t.dir, 'models.json'), 'utf8'));
  cfg.sources.c.denyPaths = [path.join(t.ws, 'internal')]; fs.writeFileSync(path.join(t.dir, 'models.json'), JSON.stringify(cfg));
  const above = await t.call('spawn_agent', { task: 'x' });
  assert.ok(above.err); assert.match(above.data, /contains denied path/);
  const inside = await t.call('spawn_agent', { task: 'x', cwd: 'internal' });
  assert.ok(inside.err); assert.match(inside.data, /denied/);
  assert.strictEqual((await t.call('spawn_agent', { task: 'x', cwd: 'safe' })).data.status, 'done');
});

test('source include filter hides models the server lists but you never want (e.g. HF presets)', async (ctx) => {
  const t = world({ cfg: () => ({ sources: { s: { provider: 'openai', baseUrl: 'http://x/v1', include: ['Coder', 'Thinker'] } }, enabled: [] }) }); ctx.after(() => t.close());
  fs.mkdirSync(path.join(t.dir, 'st'), { recursive: true });
  fs.writeFileSync(path.join(t.dir, 'st', 'discovered.json'), JSON.stringify({ s: { fetched: new Date().toISOString(), ok: true, models: ['Coder', 'Thinker', 'unsloth/Huge-122B:Q4', 'Bielik'].map((id) => ({ id })) } }));
  await t.rpc('initialize', {});
  const names = (await t.call('list_models', {})).data; assert.deepStrictEqual(names, []);
  const cfg = JSON.parse(fs.readFileSync(path.join(t.dir, 'models.json'), 'utf8')); cfg.enabled = ['s:Coder', 's:unsloth/Huge-122B:Q4']; fs.writeFileSync(path.join(t.dir, 'models.json'), JSON.stringify(cfg));
  assert.deepStrictEqual((await t.call('list_models', {})).data.map((m) => m.name), ['s:Coder'], 'the excluded model is unusable even if ticked');
});

test('maxConcurrent queues agents beyond the limit', async (ctx) => {
  const m = await mockModel([], { delayMs: 400 }); ctx.after(() => m.srv.close());
  const t = world({ cfg: () => ({ default: 'm', maxConcurrent: 1, models: { m: { provider: 'openai', baseUrl: m.url, model: 'x' } } }) }); ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const a = (await t.call('spawn_agent', { task: 'x', background: true })).data.id, b = (await t.call('spawn_agent', { task: 'y', background: true })).data.id;
  await sleep(100);
  assert.strictEqual(t.rec(b).status, 'queued'); assert.strictEqual(t.rec(a).status, 'running');
  assert.strictEqual((await t.call('agent_result', { id: b, wait: true })).data.status, 'done');
});

test('usage survives pruning of agent records (ledger)', async (ctx) => {
  const m = await mockModel([{ content: 'ok' }]); ctx.after(() => m.srv.close());
  const t = world({ cfg: () => ({ default: 'm', models: { m: { provider: 'openai', baseUrl: m.url, model: 'x' } } }) }); ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  fs.rmSync(path.join(t.dir, 'st', 'agents', `${r.id}.json`));
  assert.strictEqual((await t.call('usage', {})).data.totals.all_time.input, 10);
});

test('initialize echoes a supported protocol version the client asks for', async (ctx) => {
  const t = world({ cfg: () => ({ models: {} }) }); ctx.after(() => t.close());
  assert.strictEqual((await t.rpc('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion, '2025-03-26');
});
