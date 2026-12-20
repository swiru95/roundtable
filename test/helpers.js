'use strict';
// Shared rig for the hardening tests: a throw-away workspace, config, fake CLIs and a real MCP server process.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.js');

function sh(dir, name, body) { const f = path.join(dir, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; }

// Mock OpenAI-compatible endpoint. script: list of { content } | { calls: [[name,args]...] } | { content, finish }.
function mockModel(script, { delayMs = 0 } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d));
    req.on('end', () => {
      seen.push(JSON.parse(b));
      const step = script.shift() || { content: 'script exhausted' };
      const message = step.calls
        ? { role: 'assistant', content: null, tool_calls: step.calls.map((c, i) => ({ id: `c${i}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1]) } })) }
        : { role: 'assistant', content: step.content };
      setTimeout(() => { res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message, finish_reason: step.finish || (step.calls ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: 10, completion_tokens: 5 } })); }, delayMs);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}/v1` })));
}

// cfg: (paths) => config object. files: { relpath: content } created in the workspace. git: init a repo in it.
function world({ cfg, files = {}, git = false, fakes = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-h-'));
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  const bins = {};
  for (const [n, body] of Object.entries(fakes)) bins[n] = sh(dir, n, body);
  for (const [rel, content] of Object.entries(files)) { const p = path.join(ws, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); }
  if (git) { const g = (...a) => execFileSync('git', ['-C', ws, ...a], { stdio: 'ignore' }); g('init', '-q'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty'); }
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(cfg({ ...bins, dir, ws })));
  fs.writeFileSync(path.join(dir, 'claude.json'), '{}'); fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  const env = { ...process.env, ROUNDTABLE_CONFIG: path.join(dir, 'models.json'), ROUNDTABLE_STATE: path.join(dir, 'st'), ROUNDTABLE_CWD: ws,
    ROUNDTABLE_CLAUDE_JSON: path.join(dir, 'claude.json'), ROUNDTABLE_CLAUDE_SETTINGS: path.join(dir, 'settings.json') };
  const child = spawn(process.execPath, [SERVER], { cwd: ws, stdio: ['pipe', 'pipe', 'inherit'], env });
  let buf = ''; const w = new Map(); let n = 0; let exited = false;
  child.on('exit', () => { exited = true; });
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); w.get(m.id)?.(m); } });
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const rpc = (method, params) => new Promise((r) => { const id = ++n; w.set(id, r); send({ id, method, params }); });
  const parse = (r) => { const t = r.result.content[0].text; try { return { err: !!r.result.isError, data: JSON.parse(t) }; } catch { return { err: !!r.result.isError, data: t }; } };
  const call = async (name, args) => parse(await rpc('tools/call', { name, arguments: args }));
  const callRaw = (name, args) => { const id = ++n; const p = new Promise((r) => w.set(id, r)).then(parse); send({ id, method: 'tools/call', params: { name, arguments: args } }); return { id, promise: p }; };
  const rec = (id) => JSON.parse(fs.readFileSync(path.join(dir, 'st', 'agents', `${id}.json`), 'utf8'));
  return { dir, ws, bins, env, rpc, call, callRaw, notify: (method, params) => send({ method, params }), rec, alive: () => !exited,
    close: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timed out waiting'); await sleep(50); } };
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

module.exports = { world, mockModel, sh, sleep, until, pidAlive };
