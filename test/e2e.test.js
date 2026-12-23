'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');

// Mock OpenAI-compatible endpoint. `script` is a list of replies, consumed in order.
function mockModel(script) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d));
    req.on('end', () => {
      const body = JSON.parse(b);
      seen.push({ auth: req.headers.authorization, body });
      const step = script.shift() || { content: 'script exhausted' };
      const message = step.calls
        ? { role: 'assistant', content: null, tool_calls: step.calls.map((c, i) => ({ id: `c${i}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1]) } })) }
        : { role: 'assistant', content: step.content };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}/v1` })));
}

// Tiny MCP client over stdio.
function client(env) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'], cwd: env.ROUNDTABLE_CWD });
  let buf = ''; const waiters = new Map(); let n = 0;
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      waiters.get(m.id)?.(m);
    }
  });
  const rpc = (method, params) => new Promise((res) => { const id = ++n; waiters.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const t = r.result.content[0].text;
    try { return { isError: r.result.isError, data: JSON.parse(t) }; } catch { return { isError: r.result.isError, data: t }; }
  };
  return { rpc, call, close: () => child.kill() };
}

async function setup(script, extraModel = {}) {
  const mock = await mockModel(script);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-'));
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'hello.txt'), 'hello world\n');
  fs.writeFileSync(path.join(ws, '.env'), 'TOKEN=supersecret\n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside');
  const cfg = path.join(dir, 'models.json');
  fs.writeFileSync(cfg, JSON.stringify({
    default: 'mock',
    models: {
      mock: { provider: 'openai', baseUrl: mock.url, model: 'm1', apiKeyEnv: 'MOCK_KEY', description: 'mock', ...extraModel },
      nokey: { provider: 'openai', baseUrl: mock.url, model: 'm2', apiKeyEnv: 'ABSENT_KEY' },
    },
  }));
  const c = client({ ROUNDTABLE_CONFIG: cfg, ROUNDTABLE_STATE: path.join(dir, 'state'), ROUNDTABLE_CWD: ws, MOCK_KEY: 'k-123' });
  await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  return { c, mock, ws, dir, done: () => { c.close(); mock.srv.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('protocol: tools/list and list_models', async (ctx) => {
  const t = await setup([]);
  ctx.after(() => t.done());
  const l = await t.c.rpc('tools/list', {});
  assert.deepStrictEqual(l.result.tools.map((x) => x.name).sort(), ['agent_result', 'cancel_agent', 'limits', 'list_agents', 'list_models', 'spawn_agent', 'usage']);
  const m = (await t.c.call('list_models', {})).data;
  assert.strictEqual(m.find((x) => x.name === 'mock').ready, true);
  assert.strictEqual(m.find((x) => x.name === 'mock').default, true);
  assert.strictEqual(m.find((x) => x.name === 'nokey').ready, false);
  assert.strictEqual(m.find((x) => x.name === 'nokey').missing_env, 'ABSENT_KEY');
  assert.ok(!JSON.stringify(m).includes('k-123'), 'list_models must not leak keys');
  t.done();
});

test('spawn_agent: tool loop reads a file, sends bearer key, returns report', async (ctx) => {
  const t = await setup([{ calls: [['read_file', { path: 'hello.txt' }]] }, { content: 'file says: hello world' }]);
  ctx.after(() => t.done());
  const r = (await t.c.call('spawn_agent', { task: 'read hello.txt' })).data;
  assert.strictEqual(r.status, 'done');
  assert.strictEqual(r.result, 'file says: hello world');
  assert.strictEqual(r.turns, 2);
  assert.strictEqual(t.mock.seen[0].auth, 'Bearer k-123');
  assert.ok(JSON.stringify(t.mock.seen[1].body.messages).includes('hello world'), 'tool output fed back to model');
  assert.deepStrictEqual(t.mock.seen[0].body.tools.map((x) => x.function.name).sort(), ['grep', 'list_dir', 'read_file'], 'read mode exposes no write tools');
  t.done();
});

test('sandbox: path escape, symlink escape, secrets and write-in-read-mode are refused', async (ctx) => {
  const script = [
    { calls: [['read_file', { path: '../outside.txt' }], ['read_file', { path: 'link.txt' }], ['read_file', { path: '.env' }], ['write_file', { path: 'x', content: 'y' }], ['grep', { pattern: 'supersecret' }]] },
    { content: 'done' },
  ];
  const t2 = await setup(script);
  ctx.after(() => t2.done());
  fs.symlinkSync(path.join(t2.dir, 'outside.txt'), path.join(t2.ws, 'link.txt'));
  await t2.c.call('spawn_agent', { task: 'try escapes' });
  const toolMsgs = t2.mock.seen[1].body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(toolMsgs[0], /escapes the working directory/);
  assert.match(toolMsgs[1], /escapes the working directory/);
  assert.match(toolMsgs[2], /secrets file/);
  assert.match(toolMsgs[3], /not available in mode "read"/);
  assert.strictEqual(toolMsgs[4], 'no matches', 'grep skips secret files');
  assert.ok(!fs.existsSync(path.join(t2.ws, 'x')));
  t2.done();
});

test('edit mode writes; cwd outside workspace refused; exec needs allowExec', async (ctx) => {
  const t = await setup([{ calls: [['write_file', { path: 'out/new.txt', content: 'hi' }], ['replace_in_file', { path: 'hello.txt', old_text: 'world', new_text: 'there' }]] }, { content: 'ok' }]);
  ctx.after(() => t.done());
  const r = (await t.c.call('spawn_agent', { task: 'edit', mode: 'edit' })).data;
  assert.deepStrictEqual(r.files_changed.sort(), ['hello.txt', path.join('out', 'new.txt')]);
  assert.strictEqual(fs.readFileSync(path.join(t.ws, 'hello.txt'), 'utf8'), 'hello there\n');
  const esc = await t.c.call('spawn_agent', { task: 'x', cwd: '/' });
  assert.ok(esc.isError); assert.match(esc.data, /outside the workspace/);
  const ex = await t.c.call('spawn_agent', { task: 'x', mode: 'exec' });
  assert.ok(ex.isError); assert.match(ex.data, /allowExec/);
  t.done();
});

test('errors are reported, not thrown: missing key, unknown model, background + agent_result', async (ctx) => {
  const t = await setup([{ content: 'bg answer' }]);
  ctx.after(() => t.done());
  const nk = await t.c.call('spawn_agent', { task: 'x', model: 'nokey' });
  assert.strictEqual(nk.data.status, 'failed'); assert.match(nk.data.error, /ABSENT_KEY is not set/);
  const un = await t.c.call('spawn_agent', { task: 'x', model: 'nope' });
  assert.ok(un.isError); assert.match(un.data, /unknown model "nope"/);
  const bg = (await t.c.call('spawn_agent', { task: 'x', background: true })).data;
  assert.strictEqual(bg.status, 'running');
  const res = (await t.c.call('agent_result', { id: bg.id, wait: true })).data;
  assert.strictEqual(res.status, 'done'); assert.strictEqual(res.result, 'bg answer');
  assert.ok((await t.c.call('list_agents', {})).data.length >= 2);
  t.done();
});
