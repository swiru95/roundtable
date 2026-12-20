'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');
const DISCOVER = path.join(__dirname, '..', 'server', 'discover.js');

function sh(dir, name, body) { const f = path.join(dir, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; }

function world({ cfg, agyBody, claudeBody }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-disc-'));
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  const agy = sh(dir, 'agy', agyBody || 'exit 1');
  const claude = sh(dir, 'claude', claudeBody || 'exit 1');
  fs.writeFileSync(path.join(dir, 'claude.json'), JSON.stringify({ additionalModelCostsCache: { 'claude-opus-4-7': {}, 'claude-opus-5': {}, 'claude-opus-5-5': {}, 'claude-fable-5-1': {}, 'claude-fable-5-2': {}, 'claude-haiku-4-5-20251001': {}, 'not-a-model': {} } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ modelSettings: { 'claude-mythos-5-2': {} } }));
  const env = { ...process.env, ROUNDTABLE_CONFIG: path.join(dir, 'models.json'), ROUNDTABLE_STATE: path.join(dir, 'st'), ROUNDTABLE_CWD: ws,
    ROUNDTABLE_CLAUDE_JSON: path.join(dir, 'claude.json'), ROUNDTABLE_CLAUDE_SETTINGS: path.join(dir, 'settings.json') };
  const write = (c) => fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(c));
  write(cfg({ agy, claude }));
  const cache = () => JSON.parse(fs.readFileSync(path.join(dir, 'st', 'discovered.json'), 'utf8'));
  const refresh = () => execFileSync(process.execPath, [DISCOVER], { env, encoding: 'utf8' });
  const child = spawn(process.execPath, [SERVER], { cwd: ws, stdio: ['pipe', 'pipe', 'inherit'], env });
  let buf = ''; const w = new Map(); let n = 0;
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); w.get(m.id)?.(m); } });
  const rpc = (method, params) => new Promise((r) => { const id = ++n; w.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); const t = r.result.content[0].text; try { return { err: !!r.result.isError, data: JSON.parse(t) }; } catch { return { err: !!r.result.isError, data: t }; } };
  return { dir, write, cache, refresh, call, rpc, close: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const AGY_OK = `if [ "$1" = models ]; then printf 'Fetching available models...\\ngemini-4-hydrogen-high\\tGemini Hydrogen (High)\\ngemini-helium-low\\tGemini Helium (Low)\\n'; fi`;
const CLAUDE_OK = `if [ "$1" = auth ]; then echo '{"loggedIn":true}'; fi`;

test('claude source: aliases + pinned ids, latest per family flagged, junk ignored', async (ctx) => {
  const t = world({ cfg: ({ claude }) => ({ sources: { claude: { provider: 'claude-cli', command: claude } } }), claudeBody: CLAUDE_OK });
  ctx.after(() => t.close());
  t.refresh();
  const m = Object.fromEntries(t.cache().claude.models.map((x) => [x.name, x]));
  assert.deepStrictEqual(Object.keys(m).sort(), ['fable-5-1', 'fable-5-2', 'haiku', 'haiku-4-5', 'mythos-5-2', 'opus', 'opus-4-7', 'opus-5', 'opus-5-5', 'sonnet'].sort());
  assert.ok(m['opus-5-5'].latest && !m['opus-5-5'].older, 'opus 5.5 is the latest opus');
  assert.ok(m['opus-5'].older && m['opus-4-7'].older);
  assert.ok(m['fable-5-2'].latest && m['fable-5-1'].older);
  assert.ok(m['mythos-5-2'].latest, 'ids from settings.json count too');
  assert.strictEqual(m['opus-5-5'].id, 'claude-opus-5-5');
  assert.match(m['opus-5-5'].label, /Opus 5\.5 \(latest\)/);
});

test('agy source: parses `agy models`, adds default; signed-out keeps the old list and reports why', async (ctx) => {
  const t = world({ cfg: ({ agy }) => ({ sources: { gemini: { provider: 'agy', command: agy } } }), agyBody: AGY_OK });
  ctx.after(() => t.close());
  t.refresh();
  assert.deepStrictEqual(t.cache().gemini.models.map((x) => x.id), ['default', 'gemini-4-hydrogen-high', 'gemini-helium-low']);
  assert.strictEqual(t.cache().gemini.models[1].name, '4-hydrogen-high');
  fs.writeFileSync(path.join(t.dir, 'agy'), `#!/bin/sh\necho "Error: Please sign in to view available models." >&2; exit 1\n`);
  t.refresh();
  const g = t.cache().gemini;
  assert.strictEqual(g.ok, false); assert.match(g.error, /agy login/);
  assert.strictEqual(g.models.length, 3, 'previous models are kept');
});

test('openai source: GET /models, status shown; enable/disable controls what the main model sees', async (ctx) => {
  const srv = http.createServer((req, res) => { res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'Coder', status: { value: 'sleeping' } }, { id: 'Thinker', status: { value: 'unloaded' } }] }));
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); ctx.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/v1`;
  const t = world({ cfg: () => ({ default: 'local:Coder', enabled: ['local:Coder'],
    sources: { local: { provider: 'openai', baseUrl: url, group: 'local', defaults: { timeoutMs: 1000 } } },
    overrides: { 'local:Thinker': { description: 'slow deep thinker', maxTokens: 99 } } }) });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  // list_models self-refreshes: no cache yet, still gets the models
  let l = (await t.call('list_models', {})).data;
  assert.deepStrictEqual(l.map((x) => x.name), ['local:Coder'], 'only ticked models are visible');
  assert.strictEqual(t.cache().local.models.find((x) => x.id === 'Thinker').status, 'unloaded');
  const bad = await t.call('spawn_agent', { task: 'x', model: 'local:Thinker' });
  assert.ok(bad.err); assert.match(bad.data, /disabled; the user can enable it/);
  const unk = await t.call('spawn_agent', { task: 'x', model: 'nope' });
  assert.match(unk.data, /available: local:Coder/);
  // tick Thinker (what the sidebar checkbox does)
  const cfg = JSON.parse(fs.readFileSync(path.join(t.dir, 'models.json'), 'utf8')); cfg.enabled.push('local:Thinker'); t.write(cfg);
  l = (await t.call('list_models', {})).data;
  assert.deepStrictEqual(l.map((x) => x.name), ['local:Coder', 'local:Thinker']);
  assert.strictEqual(l[1].description, 'slow deep thinker', 'override applied');
  assert.strictEqual(l[0].group, 'local', 'source settings are inherited');
  const ok = await t.call('spawn_agent', { task: 'x', model: 'local:Thinker' });
  assert.strictEqual(ok.data.status, 'done');
  assert.deepStrictEqual(ok.data.usage, { input: 10, output: 5 });
});

test('usage tool: per-model totals for today / 7 days / all time, claude cost, no double counting', async (ctx) => {
  const claudeBody = `if [ "$1" = auth ]; then echo '{"loggedIn":true}'; else cat >/dev/null; echo '{"result":"ok","is_error":false,"num_turns":2,"total_cost_usd":0.0123,"usage":{"input_tokens":4,"output_tokens":9,"cache_read_input_tokens":4000,"cache_creation_input_tokens":300}}'; fi`;
  const t = world({ cfg: ({ claude }) => ({ default: 'claude:haiku', enabled: ['claude:haiku'], sources: { claude: { provider: 'claude-cli', command: claude } } }), claudeBody });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  await t.call('spawn_agent', { task: 'a' }); await t.call('spawn_agent', { task: 'b' });
  const u = (await t.call('usage', {})).data;
  const h = u.periods.today['claude:haiku'];
  assert.deepStrictEqual({ a: h.agents, i: h.input, o: h.output, cr: h.cache_read, cw: h.cache_write }, { a: 2, i: 8, o: 18, cr: 8000, cw: 600 });
  assert.strictEqual(u.totals.today.cost_usd, 0.0246);
  assert.strictEqual(u.periods.all_time['claude:haiku'].agents, 2);
  assert.match(u.note, /not.*billed per token|Roundtable only/);
});
