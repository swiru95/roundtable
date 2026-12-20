'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { agyArgs } = require('../server/providers');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');

test('agyArgs: permission mode per Roundtable mode, safe prompt passing', () => {
  const read = agyArgs({ model: 'gemini-3.1-pro-high' }, '-rf evil', 'read');
  assert.ok(read.includes('--prompt=-rf evil'), 'prompt cannot be parsed as a flag');
  assert.deepStrictEqual(read.slice(read.indexOf('--mode'), read.indexOf('--mode') + 2), ['--mode', 'plan']);
  assert.ok(!read.includes('--dangerously-skip-permissions'));
  assert.ok(read.includes('--model') && read.includes('gemini-3.1-pro-high'));
  assert.ok(agyArgs({ model: 'x' }, 't', 'edit').join(' ').includes('--mode accept-edits'));
  assert.ok(agyArgs({ model: 'x' }, 't', 'exec').includes('--dangerously-skip-permissions'));
  assert.ok(!agyArgs({ model: 'default' }, 't', 'read').includes('--model'), '"default" lets agy pick');
  assert.ok(agyArgs({ model: 'x', sandbox: true }, 't', 'read').includes('--sandbox'));
});

function rig(fakeBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-agy-'));
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  const fake = path.join(dir, 'agy'); fs.writeFileSync(fake, `#!/bin/sh\necho "$@" > "${dir}/args.txt"\npwd > "${dir}/pwd.txt"\n${fakeBody}\n`, { mode: 0o755 });
  const cfg = path.join(dir, 'models.json');
  fs.writeFileSync(cfg, JSON.stringify({ default: 'gem', models: { gem: { provider: 'agy', model: 'default', command: fake } } }));
  const child = spawn(process.execPath, [SERVER], { cwd: ws, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ROUNDTABLE_CONFIG: cfg, ROUNDTABLE_STATE: path.join(dir, 'st'), ROUNDTABLE_CWD: ws } });
  let buf = ''; const w = new Map(); let n = 0;
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); w.get(m.id)?.(m); } });
  const rpc = (method, params) => new Promise((r) => { const id = ++n; w.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); const t = r.result.content[0].text; try { return { err: r.result.isError, data: JSON.parse(t) }; } catch { return { err: r.result.isError, data: t }; } };
  return { dir, ws, call, rpc, close: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('agy via MCP: success path, runs in workspace, no API key anywhere', async (ctx) => {
  const t = rig(`echo '{"conversation_id":"c1","status":"SUCCESS","response":"gemini says hi","num_turns":3,"usage":{"input_tokens":100,"output_tokens":7}}'; echo "soft-denied: write" >&2`);
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const m = (await t.call('list_models', {})).data[0];
  assert.strictEqual(m.ready, true); assert.strictEqual(m.provider, 'agy');
  const r = (await t.call('spawn_agent', { task: 'summarise' })).data;
  assert.strictEqual(r.status, 'done'); assert.strictEqual(r.result, 'gemini says hi'); assert.strictEqual(r.turns, 3);
  assert.deepStrictEqual(r.usage, { input: 100, output: 7 });
  assert.match(r.notes, /soft-denied/);
  assert.match(fs.readFileSync(path.join(t.dir, 'args.txt'), 'utf8'), /--mode plan/);
  assert.strictEqual(fs.realpathSync(fs.readFileSync(path.join(t.dir, 'pwd.txt'), 'utf8').trim()), fs.realpathSync(t.ws));
  t.close();
});

test('agy via MCP: not signed in gives an actionable error; ERROR status is failure', async (ctx) => {
  const t = rig(`echo "authentication required" >&2; exit 1`);
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.strictEqual(r.status, 'failed'); assert.match(r.error, /agy login/);
  t.close();
  const t2 = rig(`echo '{"status":"ERROR","response":"","error":"invalid model selection","num_turns":0}'; exit 1`);
  ctx.after(() => t2.close());
  await t2.rpc('initialize', {});
  const r2 = (await t2.call('spawn_agent', { task: 'x' })).data;
  assert.strictEqual(r2.status, 'failed'); assert.match(r2.error, /invalid model selection/);
  t2.close();
});

test('agy missing binary: readiness flagged and spawn explains how to install', async (ctx) => {
  const t = rig('true');
  ctx.after(() => t.close());
  const cfg = JSON.parse(fs.readFileSync(path.join(t.dir, 'models.json'), 'utf8'));
  cfg.models.gem.command = path.join(t.dir, 'nope');
  fs.writeFileSync(path.join(t.dir, 'models.json'), JSON.stringify(cfg));
  await t.rpc('initialize', {});
  const m = (await t.call('list_models', {})).data[0];
  assert.strictEqual(m.ready, false); assert.match(m.problem, /not found on PATH/);
  const r = (await t.call('spawn_agent', { task: 'x' })).data;
  assert.match(r.error, /not installed|ENOENT/);
  t.close();
});
