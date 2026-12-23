'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tools = require('../server/tools');
const { agyArgs, copilotArgs, claudeArgs, claudeEnv } = require('../server/providers');
const { world } = require('./helpers');

test('write_file cannot follow a dangling symlink out of the working directory', async (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-sym-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root'), outside = path.join(dir, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.symlinkSync(path.join(outside, 'new.txt'), path.join(root, 'file-link'));
  fs.symlinkSync(path.join(outside, 'newdir'), path.join(root, 'dir-link'));
  for (const p of ['file-link', 'dir-link/x.txt']) {
    await assert.rejects(tools.run(root, 'edit', 'write_file', { path: p, content: 'x' }, new Set()), /broken symlink/);
  }
  assert.deepStrictEqual(fs.readdirSync(outside), []);
  await tools.run(root, 'edit', 'write_file', { path: 'sub/new.txt', content: 'ok' }, new Set()); // plain new files still work
});

test('effort reaches each CLI, and is left out when not set', () => {
  assert.deepStrictEqual(claudeArgs({ model: 'haiku' }, 'read', '', 'low').slice(-2), ['--effort', 'low']);
  assert.ok(!claudeArgs({ model: 'haiku' }, 'read', '').includes('--effort'));
  assert.deepStrictEqual(agyArgs({ model: 'x' }, 't', 'read', 'high').slice(-2), ['--effort', 'high']);
  assert.ok(!agyArgs({ model: 'x' }, 't', 'read').includes('--effort'));
  assert.ok(copilotArgs({}, 'read', undefined, 'medium').includes('--reasoning-effort=medium'));
  assert.ok(!copilotArgs({}, 'read').some((a) => a.startsWith('--reasoning-effort')));
});

test('claudeEnv: 5 minute cache by default, effort env cannot override --effort, optional compact window', (ctx) => {
  const saved = { ...process.env };
  ctx.after(() => { process.env = saved; });
  delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'max';
  const e = claudeEnv({ autoCompactWindow: 100000 }, 'low');
  assert.strictEqual(e.CLAUDE_CODE_PROMPT_CACHE_TTL, '5m');
  assert.strictEqual(e.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.strictEqual(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000');
  assert.strictEqual(claudeEnv({ cacheTtl: '1h' }).CLAUDE_CODE_PROMPT_CACHE_TTL, '1h');
  assert.strictEqual(claudeEnv({}).CLAUDE_CODE_EFFORT_LEVEL, 'max', 'left alone when we set no effort');
});

test('spawn_agent: model default effort, per-call override, bad value, ledger fields', async (ctx) => {
  const fake = `cat >/dev/null; echo "$*" >> "$(dirname "$0")/args.txt"; echo '{"result":"ok","num_turns":1,"usage":{"input_tokens":3,"output_tokens":2}}'`;
  const t = world({ cfg: (b) => ({ default: 'h', models: { h: { provider: 'claude-cli', model: 'haiku', effort: 'low', command: b.claude } } }), fakes: { claude: fake } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  assert.strictEqual((await t.call('list_models', {})).data[0].effort, 'low');
  assert.strictEqual((await t.call('spawn_agent', { task: 'x' })).data.effort, 'low');
  assert.strictEqual((await t.call('spawn_agent', { task: 'x', effort: 'high' })).data.effort, 'high');
  const bad = await t.call('spawn_agent', { task: 'x', effort: 'huge' });
  assert.ok(bad.err); assert.match(bad.data, /effort must be/);
  // the system prompt has newlines, so match across the whole log rather than per line
  assert.deepStrictEqual(fs.readFileSync(path.join(t.dir, 'args.txt'), 'utf8').match(/--effort \w+/g), ['--effort low', '--effort high']);
  const rows = fs.readFileSync(path.join(t.dir, 'st', 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(rows.map((r) => [r.effort, r.mode, r.status, typeof r.duration_s]), [['low', 'read', 'done', 'number'], ['high', 'read', 'done', 'number']]);
});

test('claude children are never pre-approved by bare tool name, and private paths become deny rules', () => {
  for (const mode of ['read', 'edit']) assert.ok(!claudeArgs({ model: 'h' }, mode, '').includes('--allowedTools'));
  const read = claudeArgs({ model: 'h', denyPaths: ['/p/secret'] }, 'read', '');
  assert.strictEqual(read[read.indexOf('--permission-mode') + 1], 'dontAsk');
  const rules = read[read.indexOf('--disallowedTools') + 1].split(',');
  assert.ok(rules.includes('Read(//p/secret)') && rules.includes('Read(//p/secret/**)') && !rules.some((r) => r.startsWith('Write(')));
  const exec = claudeArgs({ model: 'h', denyPaths: ['/p/secret'] }, 'exec', '');
  assert.strictEqual(exec[exec.indexOf('--allowedTools') + 1], 'Bash');
  assert.ok(exec[exec.indexOf('--disallowedTools') + 1].includes('Edit(//p/secret/**)'));
});

test('privatePaths blocks every model not marked private, and only those', async (ctx) => {
  const fake = `cat >/dev/null; echo "$*" >> "$(dirname "$0")/args.txt"; echo '{"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}'`;
  const t = world({ files: { 'private/x.txt': 'x', 'open/y.txt': 'y' }, fakes: { claude: fake },
    cfg: (b) => ({ default: 'h', privatePaths: [`${b.ws}/private`], models: {
      h: { provider: 'claude-cli', model: 'haiku', command: b.claude }, local: { provider: 'claude-cli', model: 'haiku', command: b.claude, private: true } } }) });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  for (const cwd of ['private', '.']) { // inside it, and above it
    const r = await t.call('spawn_agent', { task: 'x', cwd });
    assert.ok(r.err); assert.match(r.data, /denied path.*marked private/s);
  }
  assert.strictEqual((await t.call('spawn_agent', { task: 'x', cwd: 'open' })).data.status, 'done');
  assert.strictEqual((await t.call('spawn_agent', { task: 'x', cwd: 'private', model: 'local' })).data.status, 'done');
  const calls = fs.readFileSync(path.join(t.dir, 'args.txt'), 'utf8').split('--disallowedTools').slice(1);
  assert.ok(calls[0].includes('/private/**)') && !calls[1].includes('/private/**)'));
});

test('claude children run restricted, so project hooks and @path cannot bring outside files in', () => {
  for (const mode of ['read', 'edit', 'exec']) assert.ok(claudeArgs({ model: 'h' }, mode, '').includes('--restricted'));
});

test('a private path cannot be reached by changing letter case, and a misspelt key is an error', async (ctx) => {
  const fake = `cat >/dev/null; echo '{"result":"ok","usage":{}}'`;
  const make = (extra) => world({ files: { 'priv/x.txt': 'x' }, fakes: { claude: fake },
    cfg: (b) => ({ default: 'h', ...extra(b), models: { h: { provider: 'claude-cli', model: 'haiku', command: b.claude } } }) });
  const t = make((b) => ({ privatePaths: [`${b.ws}/priv`] }));
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  if (fs.existsSync(path.join(t.ws, 'PRIV'))) { // only on a case-insensitive filesystem is "PRIV" the same folder
    const r = await t.call('spawn_agent', { task: 'x', cwd: 'PRIV' });
    assert.ok(r.err); assert.match(r.data, /inside denied path/);
  }
  const u = make((b) => ({ privatePath: [`${b.ws}/priv`] }));
  ctx.after(() => u.close());
  await u.rpc('initialize', {});
  assert.match((await u.call('spawn_agent', { task: 'x' })).data, /did you mean "privatePaths"/);
});
