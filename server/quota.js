'use strict';
// What each vendor says is left of your allowance. Each is asked through its own CLI, on its own login, so Roundtable
// still never sees a token, and none of these calls sends a prompt to a model. Answers are cached for 5 minutes.
const { execFile, spawn } = require('child_process');
const registry = require('./registry');
const { getJson, resolveKey } = require('./providers');

const TTL_MS = 5 * 60_000;
const FAIL_TTL_MS = 30_000;
const cache = new Map();
const round = (n) => Math.round(n * 10) / 10;
const window = (name, remaining, resets, extra = {}) => ({ name, remaining_percent: round(remaining), used_percent: round(100 - remaining), ...(resets ? { resets } : {}), ...extra });

function run(command, args, timeout = 45_000) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(new Error(err.code === 'ENOENT' ? `${command} is not installed` : `${command} failed: ${String(stderr || err.message).trim().slice(0, 200)}`));
      resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

// `claude -p /usage` prints lines such as "Current week (all models): 55% used · resets Dec 25 at 11pm".
function parseClaudeUsage(text) {
  return [...String(text).matchAll(/^Current (.+?): (\d+(?:\.\d+)?)% used(?:.*?resets (.+))?$/gm)]
    .map(([, name, used, resets]) => window(name, 100 - Number(used), resets && resets.trim()));
}
async function claude(command = 'claude') {
  const out = await run(command, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '']);
  const windows = parseClaudeUsage(JSON.parse(out).result);
  if (!windows.length) throw new Error('`claude -p /usage` showed no plan limits (API-key login, or its output changed)');
  return { windows };
}

function parseAgyUsage(json) {
  const groups = (((json || {}).command || {}).data || {}).groups || [];
  return groups.flatMap((g) => (g.buckets || []).filter((b) => typeof b.remaining_fraction === 'number')
    .map((b) => window(`${g.name} ${b.window || b.name}`, b.remaining_fraction * 100, b.reset_time)));
}
async function agy(command = 'agy') {
  const windows = parseAgyUsage(JSON.parse(await run(command, ['usage', '--json'])));
  if (!windows.length) throw new Error('`agy usage` reported no quota buckets');
  return { windows };
}

// An empty list means "nothing is limited", so anything unreadable must be an error, not an empty list.
function parseCopilotQuota(result) {
  const snapshots = (result || {}).quotaSnapshots;
  if (!snapshots || !Object.keys(snapshots).length) throw new Error('copilot reported no quota snapshots (its interface may have changed)');
  return Object.entries(snapshots).filter(([, q]) => !q.isUnlimitedEntitlement).map(([name, q]) => {
    if (typeof q.remainingPercentage !== 'number') throw new Error(`copilot quota "${name}" has no remainingPercentage (its interface may have changed)`);
    return window(name, q.remainingPercentage, q.resetDate, { used: q.usedRequests, limit: q.entitlementRequests });
  });
}
// The JSON-RPC server the Copilot SDK talks to (LSP-style framing). Not a documented interface: it may change.
function copilot(command = 'copilot') {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['--headless', '--stdio', '--no-auto-update'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = Buffer.alloc(0), done = false;
    const finish = (e, v) => { if (done) return; done = true; clearTimeout(timer); child.kill('SIGKILL'); e ? reject(e) : resolve(v); };
    const timer = setTimeout(() => finish(new Error('copilot did not report its quota in time')), 30_000);
    child.on('error', (e) => finish(e.code === 'ENOENT' ? new Error('copilot is not installed') : e));
    child.on('close', (code) => finish(new Error(`copilot exited ${code} without reporting its quota`)));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const head = buf.indexOf('\r\n\r\n');
        const m = head >= 0 && /Content-Length: (\d+)/i.exec(buf.subarray(0, head).toString('latin1'));
        if (!m || buf.length < head + 4 + Number(m[1])) return;
        let msg; try { msg = JSON.parse(buf.subarray(head + 4, head + 4 + Number(m[1])).toString('utf8')); } catch { return finish(new Error('copilot sent a reply that is not JSON')); }
        buf = buf.subarray(head + 4 + Number(m[1]));
        if (msg.id !== 1) continue;
        if (msg.error) return finish(new Error(`copilot: ${String(msg.error.message).slice(0, 200)}`));
        try { return finish(null, { windows: parseCopilotQuota(msg.result) }); } catch (e) { return finish(e); }
      }
    });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
}

// A self-hosted server has no quota; what limits it is its context size, which llama.cpp lists with each model.
async function openai(model) {
  let headers = {};
  try { const k = await resolveKey(model); if (k) headers = { authorization: `Bearer ${k}` }; } catch { /* /models is often open */ }
  const j = await getJson(`${model.baseUrl.replace(/\/+$/, '')}/models`, { headers, caFile: model.caFile, insecure: model.insecureTls, timeoutMs: 20_000 });
  const context_tokens = {};
  for (const m of j.data || []) {
    const args = (m.status && m.status.args) || [];
    const i = args.indexOf('--ctx-size');
    if (i >= 0) context_tokens[m.id] = Number(args[i + 1]);
  }
  return { windows: [], note: 'self-hosted: no vendor quota', ...(Object.keys(context_tokens).length ? { context_tokens } : {}) };
}

const ASK = { 'claude-cli': (m) => claude(m.command), agy: (m) => agy(m.command), 'copilot-cli': (m) => copilot(m.command), openai };

// Never throws: { ok:true, windows } or { ok:false, error }.
async function get(model, { refresh = false } = {}) {
  const key = `${model.provider} ${model.command || model.baseUrl || ''}`;
  const hit = cache.get(key);
  if (!refresh && hit && (!hit.at || Date.now() - hit.at < (hit.ok ? TTL_MS : FAIL_TTL_MS))) return hit.value;
  // The promise is cached at once, so a fan-out of agents shares one lookup.
  const entry = { at: 0, ok: false };
  entry.value = Promise.resolve().then(() => ASK[model.provider](model))
    .then((v) => ({ ok: true, ...v }), (e) => ({ ok: false, error: e.message }))
    .then((v) => { entry.ok = v.ok; entry.at = Date.now(); return v; });
  cache.set(key, entry);
  return entry.value;
}

// One entry per source (and per hand-written model) that is configured.
async function audit({ refresh = false } = {}) {
  const cfg = registry.load(), targets = new Map();
  for (const [n, s] of Object.entries(cfg.sources || {})) if (s.enabled !== false) targets.set(n, { ...s, ...(s.defaults || {}) });
  for (const [n, m] of Object.entries(cfg.models)) if (m.enabled !== false) targets.set(n, m);
  return Object.fromEntries(await Promise.all([...targets].map(async ([n, m]) => [n, await get(m, { refresh })])));
}

module.exports = { get, audit, parseClaudeUsage, parseAgyUsage, parseCopilotQuota };
