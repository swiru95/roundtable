'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');

// Mock llama.cpp router with --models-max 1: a request for model X while Y is "loaded" is a violation
// if Y still has a request in flight (it would be evicted mid-generation).
function router({ delayMs = 120, failFirst = 0, needKey } = {}) {
  const st = { inflight: {}, violations: 0, order: [], hits: 0, keys: [] };
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d));
    req.on('end', () => {
      const m = JSON.parse(b).model; st.hits++;
      st.keys.push(req.headers.authorization);
      if (needKey && req.headers.authorization !== `Bearer ${needKey}`) { res.statusCode = 401; return res.end('{"error":"Invalid API Key"}'); }
      if (st.hits <= failFirst) { res.statusCode = 503; return res.end('{"error":"loading model"}'); }
      if (Object.entries(st.inflight).some(([k, n]) => k !== m && n > 0)) st.violations++;
      st.inflight[m] = (st.inflight[m] || 0) + 1; st.order.push(m);
      setTimeout(() => {
        st.inflight[m]--;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `from ${m}` } }], usage: {} }));
      }, delayMs);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, st, url: `http://127.0.0.1:${srv.address().port}/v1` })));
}

function rig(models) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-local-'));
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ default: Object.keys(models)[0], models }));
  const child = spawn(process.execPath, [SERVER], { cwd: ws, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ROUNDTABLE_CONFIG: path.join(dir, 'models.json'), ROUNDTABLE_STATE: path.join(dir, 'st'), ROUNDTABLE_CWD: ws } });
  let buf = ''; const w = new Map(); let n = 0;
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); w.get(m.id)?.(m); } });
  const rpc = (method, params) => new Promise((r) => { const id = ++n; w.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); const t = r.result.content[0].text; try { return JSON.parse(t); } catch { return t; } };
  return { call, rpc, close: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('group: Coder and Thinker agents never overlap; same-model agents may', async (ctx) => {
  const r = await router();
  ctx.after(() => r.srv.close());
  const base = { provider: 'openai', baseUrl: r.url, group: 'local', retryDelayMs: 10 };
  const t = rig({ coder: { ...base, model: 'Coder' }, thinker: { ...base, model: 'Thinker' } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const spawnBg = async (model) => (await t.call('spawn_agent', { task: 'x', model, background: true })).id;
  // interleaved request order: C T C T C — a naive implementation would thrash
  const ids = [await spawnBg('coder'), await spawnBg('thinker'), await spawnBg('coder'), await spawnBg('thinker'), await spawnBg('coder')];
  const mid = await t.call('list_agents', {});
  assert.ok(mid.some((a) => a.status === 'queued'), 'later models wait in the queue');
  const results = await Promise.all(ids.map((id) => t.call('agent_result', { id, wait: true })));
  assert.deepStrictEqual(results.map((x) => x.status), Array(5).fill('done'));
  assert.strictEqual(r.st.violations, 0, 'a model was requested while another was mid-generation');
  assert.deepStrictEqual(results.map((x) => x.result), ['from Coder', 'from Thinker', 'from Coder', 'from Thinker', 'from Coder']);
  t.close(); r.srv.close();
});

test('retry: 503 while the router loads a model is retried; gives up with a clear error', async (ctx) => {
  const r = await router({ failFirst: 2, delayMs: 5 });
  ctx.after(() => r.srv.close());
  const t = rig({ m: { provider: 'openai', baseUrl: r.url, model: 'Thinker', retryDelayMs: 10 } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const ok = await t.call('spawn_agent', { task: 'x' });
  assert.strictEqual(ok.status, 'done'); assert.strictEqual(r.st.hits, 3);
  t.close(); r.srv.close();
  const r2 = await router({ failFirst: 99 });
  ctx.after(() => r2.srv.close());
  const t2 = rig({ m: { provider: 'openai', baseUrl: r2.url, model: 'Thinker', retryDelayMs: 5, retries: 2 } });
  ctx.after(() => t2.close());
  await t2.rpc('initialize', {});
  const bad = await t2.call('spawn_agent', { task: 'x' });
  assert.strictEqual(bad.status, 'failed'); assert.match(bad.error, /HTTP 503/); assert.strictEqual(r2.st.hits, 2);
  t2.close(); r2.srv.close();
});

test('apiKeyCommand: key comes from the command, is cached, refreshed once on 401, never listed', async (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-key-'));
  const counter = path.join(dir, 'calls'); fs.writeFileSync(counter, '');
  // first call returns a stale key, later calls the right one
  const cmd = `echo x >> ${counter}; if [ $(wc -l < ${counter}) -le 1 ]; then echo stale-key; else echo good-key-123; fi`;
  const r = await router({ needKey: 'good-key-123', delayMs: 5 });
  ctx.after(() => r.srv.close());
  const t = rig({ m: { provider: 'openai', baseUrl: r.url, model: 'Coder', apiKeyCommand: cmd } });
  ctx.after(() => t.close());
  await t.rpc('initialize', {});
  const listed = JSON.stringify(await t.call('list_models', {}));
  assert.ok(listed.includes('"ready": true') || listed.includes('"ready":true'), 'command-keyed model is ready without env var');
  assert.ok(!listed.includes('good-key') && !listed.includes(cmd), 'neither key nor command is exposed');
  const a = await t.call('spawn_agent', { task: 'x' });
  assert.strictEqual(a.status, 'done');
  assert.deepStrictEqual(r.st.keys, ['Bearer stale-key', 'Bearer good-key-123']);
  await t.call('spawn_agent', { task: 'again' });
  assert.strictEqual(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 2, 'cached: command not re-run');
  const saved = JSON.stringify(await t.call('agent_result', { id: a.id }));
  assert.ok(!saved.includes('good-key'), 'key not in agent record');
  t.close(); r.srv.close(); fs.rmSync(dir, { recursive: true, force: true });
});
