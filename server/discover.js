#!/usr/bin/env node
'use strict';
// Ask each configured source which models it offers and cache the answer in STATE_DIR/discovered.json.
//   claude-cli  signed-in check, aliases (opus/sonnet/haiku) + pinned ids Claude Code itself knows about
//   agy         `agy models`
//   copilot-cli the account's model list, over the Agent Client Protocol
//   openai      GET <baseUrl>/models on a self-hosted server
// A failed source keeps its previous model list and records the error, so signing out never empties the UI.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const registry = require('./registry');
const { getJson, resolveKey, copilotModels } = require('./providers');

const run = (cmd, args, timeout = 45_000) => new Promise((resolve) =>
  execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));

const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'];
const ID_RE = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/;

// Pinned ids: Claude Code keeps a cache of the models (with prices) it knows about and refreshes it as new ones
// ship; your own settings.json may pin more. Both are read-only, id-only, best effort.
function pinnedClaudeIds() {
  const ids = new Set();
  try {
    const j = JSON.parse(fs.readFileSync(process.env.ROUNDTABLE_CLAUDE_JSON || path.join(os.homedir(), '.claude.json'), 'utf8'));
    Object.keys(j.additionalModelCostsCache || {}).forEach((k) => ids.add(k));
  } catch { /* cache absent: fine */ }
  try {
    const s = JSON.parse(fs.readFileSync(process.env.ROUNDTABLE_CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'));
    Object.keys(s.modelSettings || {}).forEach((k) => ids.add(k));
  } catch { /* none */ }
  return [...ids].filter((id) => ID_RE.test(id));
}

function claudeModels(authedAliases = true) {
  const parsed = pinnedClaudeIds().map((id) => {
    const [, fam, maj, min] = ID_RE.exec(id);
    return { id, fam, v: [Number(maj), Number(min || 0)] };
  });
  const best = {};
  for (const p of parsed) if (!best[p.fam] || p.v[0] > best[p.fam].v[0] || (p.v[0] === best[p.fam].v[0] && p.v[1] > best[p.fam].v[1])) best[p.fam] = p;
  const cap = (f) => f[0].toUpperCase() + f.slice(1);
  const out = authedAliases ? ['opus', 'sonnet', 'haiku'].map((a) => ({ id: a, name: a, label: `Claude ${cap(a)} (alias, always the newest)`, latest: true })) : [];
  parsed.sort((a, b) => FAMILIES.indexOf(a.fam) - FAMILIES.indexOf(b.fam) || b.v[0] - a.v[0] || b.v[1] - a.v[1]);
  for (const p of parsed) {
    const isLatest = best[p.fam] === p;
    out.push({ id: p.id, name: p.id.replace(/^claude-/, '').replace(/-\d{8}$/, ''), label: `Claude ${cap(p.fam)} ${p.v[0]}${p.v[1] ? '.' + p.v[1] : ''}${isLatest ? ' (latest)' : ''}`, latest: isLatest, older: !isLatest });
  }
  return out;
}

async function discoverOne(name, src) {
  if (src.provider === 'claude-cli') {
    const r = await run(src.command || 'claude', ['auth', 'status'], 20_000);
    if (r.err && r.err.code === 'ENOENT') throw new Error('claude is not installed');
    let loggedIn = false;
    try { loggedIn = !!JSON.parse(r.stdout).loggedIn; } catch { loggedIn = !r.err; }
    if (!loggedIn) throw new Error('not signed in: run `claude auth login`');
    return claudeModels();
  }
  if (src.provider === 'agy') {
    const r = await run(src.command || 'agy', ['models']);
    if (r.err && r.err.code === 'ENOENT') throw new Error('agy is not installed (https://antigravity.google/docs/getting-started?tab=cli)');
    const blob = r.stdout + r.stderr;
    if (/sign in|not signed in|authentication required/i.test(blob)) throw new Error('not signed in: run `agy login`');
    if (r.err) throw new Error(`agy models failed: ${(r.stderr || r.err.message).trim().slice(0, 200)}`);
    const models = r.stdout.split('\n').filter((l) => l.includes('\t')).map((l) => {
      const [id, label] = l.split('\t');
      return { id: id.trim(), name: id.trim().replace(/^gemini-/, ''), label: (label || id).trim() };
    });
    if (!models.length) throw new Error('agy models returned no models');
    return [{ id: 'default', name: 'default', label: 'agy default (whatever Google picks)' }, ...models];
  }
  if (src.provider === 'copilot-cli') {
    const models = (await copilotModels(src.command))
      .filter((m) => !m._meta || !m._meta.copilotEnablement || m._meta.copilotEnablement === 'enabled')
      .map((m) => ({ id: m.modelId, name: m.modelId, label: m._meta && m._meta.copilotUsage ? `${m.name} (${m._meta.copilotUsage} premium)` : m.name || m.modelId }));
    if (!models.length) throw new Error('copilot listed no models (is Copilot enabled for this account?)');
    return models;
  }
  if (src.provider === 'openai') {
    let headers = {};
    try { const k = await resolveKey({ ...src, name }); if (k) headers = { authorization: `Bearer ${k}` }; } catch { /* /models is often open */ }
    const j = await getJson(`${src.baseUrl.replace(/\/+$/, '')}/models`, { headers, caFile: src.caFile, insecure: src.insecureTls, timeoutMs: 20_000 });
    return (j.data || []).map((m) => {
      const st = m.status && m.status.value;
      return { id: m.id, name: m.id, label: st ? `${m.id} (${st})` : m.id, status: st };
    });
  }
  throw new Error(`source "${name}": unknown provider ${src.provider}`);
}

async function discoverAll({ only } = {}) {
  const cfg = registry.load();
  const prev = registry.loadDiscovered();
  const next = { ...prev };
  await Promise.all(Object.entries(cfg.sources || {}).filter(([n, s]) => s.enabled !== false && (!only || only === n)).map(async ([n, s]) => {
    const fetched = new Date().toISOString();
    try { next[n] = { fetched, ok: true, models: await discoverOne(n, s) }; }
    catch (e) { next[n] = { fetched, ok: false, error: e.message, models: (prev[n] && prev[n].models) || [] }; }
  }));
  registry.saveDiscovered(next);
  return next;
}

module.exports = { discoverAll, discoverOne, claudeModels };

if (require.main === module) {
  discoverAll().then((d) => {
    for (const [n, v] of Object.entries(d)) console.log(`${n}: ${v.ok ? v.models.length + ' models' : 'ERROR ' + v.error}`);
  });
}
