'use strict';
// Model registry: ~/.config/roundtable/models.json (override with ROUNDTABLE_CONFIG).
// Re-read on every call so edits from the VS Code extension apply without a restart.
// Secrets never live here: a model names an env var (apiKeyEnv), not a key.
const fs = require('fs');
const { spawnSync } = require('child_process');
const os = require('os');
const path = require('path');

const CONFIG_PATH = process.env.ROUNDTABLE_CONFIG ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'roundtable', 'models.json');
const STATE_DIR = process.env.ROUNDTABLE_STATE ||
  path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'roundtable');

const PROVIDERS = ['claude-cli', 'agy', 'copilot-cli', 'openai'];

// The extension and the MCP server (separate processes) both read and write these files, so a write is a temp file
// plus rename: a reader sees the old file or the new one, never half of it. Config and state hold task text and
// results, so they are owner-only.
function atomicWrite(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function privateDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); try { fs.chmodSync(dir, 0o700); } catch { /* not ours */ } }

function load() {
  let raw;
  try { raw = fs.readFileSync(CONFIG_PATH, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return { default: null, models: {} }; throw e; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { throw new Error(`${CONFIG_PATH} is not valid JSON (${e.message}); fix it or restore a models.json.bak-* copy`); }
  cfg.models = cfg.models || {};
  return cfg;
}

// Backup convention: <name>.bak-YYYYMMDD-HHMMSS next to the file. Toggling a checkbox saves too, so at most one
// backup per 10 minutes is made and only the newest 10 are kept.
function save(cfg) {
  privateDir(path.dirname(CONFIG_PATH));
  if (fs.existsSync(CONFIG_PATH)) {
    const dir = path.dirname(CONFIG_PATH), base = path.basename(CONFIG_PATH) + '.bak-';
    const baks = fs.readdirSync(dir).filter((f) => f.startsWith(base)).sort();
    const newest = baks.length ? fs.statSync(path.join(dir, baks[baks.length - 1])).mtimeMs : 0;
    if (Date.now() - newest > 10 * 60 * 1000) {
      const d = new Date(), z = (n) => String(n).padStart(2, '0');
      const ts = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; // local time, like `date +%Y%m%d-%H%M%S`
      fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak-${ts}`);
      baks.push(`${base}${ts}`);
      for (const f of baks.slice(0, Math.max(0, baks.length - 10))) fs.rmSync(path.join(dir, f), { force: true });
    }
  }
  atomicWrite(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
}

function validate(name, m) {
  const errs = [];
  if (!PROVIDERS.includes(m.provider)) errs.push(`provider must be one of ${PROVIDERS.join(', ')}`);
  if (!m.model && m.provider !== 'agy') errs.push('model is required');
  if (m.provider === 'openai' && !m.baseUrl) errs.push('baseUrl is required for provider "openai"');
  return errs.map((e) => `${name}: ${e}`);
}

// Public view of a model (no secrets, says whether it is usable right now).
const CLI = { 'claude-cli': 'claude', agy: 'agy', 'copilot-cli': 'copilot' };
const binCache = new Map(); // binary -> { ok, at }; a sidebar redraw must not spawn a shell per model
function binOk(m) {
  const bin = m.command || CLI[m.provider];
  if (!bin) return true;
  const hit = binCache.get(bin);
  if (hit && Date.now() - hit.at < 30_000) return hit.ok;
  const ok = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', bin], { stdio: 'ignore' }).status === 0;
  binCache.set(bin, { ok, at: Date.now() });
  return ok;
}

function describe(name, m, isDefault) {
  const needsKey = m.provider === 'openai' && m.apiKeyEnv && !m.apiKeyCommand && !m.apiKeyFile;
  const keyOk = (!needsKey || !!process.env[m.apiKeyEnv]) && binOk(m);
  return {
    name, provider: m.provider, model: m.model, baseUrl: m.baseUrl,
    description: m.description || '', enabled: m.enabled !== false, default: !!isDefault,
    ready: m.enabled !== false && keyOk,
    ...(keyOk ? {} : needsKey && !process.env[m.apiKeyEnv] ? { missing_env: m.apiKeyEnv } : { problem: `${m.command || CLI[m.provider]} not found on PATH` }),
    allowExec: !!m.allowExec, ...(m.effort ? { effort: m.effort } : {}), ...(m.group ? { group: m.group } : {}),
  };
}

// ---- discovered models --------------------------------------------------------------------------
// `sources` in models.json name an account/server to ask for its models (see discover.js). The answer is cached in
// STATE_DIR/discovered.json; `enabled` lists the discovered models the user ticked; `overrides` tweak one of them.
const DISCOVERED_PATH = path.join(STATE_DIR, 'discovered.json');
function loadDiscovered() { try { return JSON.parse(fs.readFileSync(DISCOVERED_PATH, 'utf8')); } catch { return {}; } }
function saveDiscovered(d) { privateDir(STATE_DIR); atomicWrite(DISCOVERED_PATH, JSON.stringify(d, null, 2)); }

const KIND_NOTE = { 'claude-cli': 'Hosted: file contents go to Anthropic.', agy: 'Hosted: file contents go to Google.', 'copilot-cli': 'Hosted: file contents go to GitHub Copilot.', openai: 'Self-hosted endpoint.' };

// Every model known to Roundtable, enabled or not: hand-written ones first, then discovered ones.
function entries() {
  const cfg = load(), disc = loadDiscovered(), out = [];
  for (const [name, m] of Object.entries(cfg.models)) out.push({ name, source: 'custom', cfg: m, enabled: m.enabled !== false, discovered: false });
  const on = new Set(cfg.enabled || []);
  for (const [sname, src] of Object.entries(cfg.sources || {})) {
    if (src.enabled === false || !disc[sname]) continue;
    const { defaults, enabled: _e, include, exclude, ...base } = src;
    // include/exclude (ids or names) keep unwanted models out: e.g. the HuggingFace presets a router server lists.
    const hit = (list, dm) => list.includes(dm.id) || list.includes(dm.name);
    for (const dm of (disc[sname].models || []).filter((m) => (!include || hit(include, m)) && !(exclude && hit(exclude, m)))) {
      const name = `${sname}:${dm.name || dm.id}`;
      if (cfg.models[name]) continue; // a hand-written entry of the same name wins
      const ov = (cfg.overrides || {})[name] || {};
      const m = { ...base, ...(defaults || {}), model: dm.id, description: `${dm.label || dm.id}. ${KIND_NOTE[src.provider] || ''}`.trim(), ...ov };
      out.push({ name, source: sname, cfg: m, enabled: on.has(name), discovered: true, label: dm.label, latest: !!dm.latest, older: !!dm.older, status: dm.status });
    }
  }
  return out;
}

// Enabled models only: what the main model sees.
function list() {
  const cfg = load();
  return entries().filter((e) => e.enabled).map((e) => describe(e.name, e.cfg, e.name === cfg.default));
}
// Everything, for the UI.
function listAll() {
  const cfg = load();
  return entries().map((e) => ({ ...describe(e.name, e.cfg, e.name === cfg.default), enabled: e.enabled, source: e.source, discovered: e.discovered, label: e.label, latest: e.latest, older: e.older, status: e.status }));
}

// Ticked models that the source no longer offers (renamed, retired, filtered out): surfaced instead of silently dropped.
function missingEnabled() {
  const cfg = load(), disc = loadDiscovered(), known = new Set(entries().map((e) => e.name));
  return (cfg.enabled || []).filter((n) => !known.has(n) && disc[n.split(':')[0]]); // only judge sources we have a list for
}

function setEnabled(name, on) {
  const cfg = load();
  if (cfg.models[name]) cfg.models[name].enabled = !!on;
  else {
    const s = new Set(cfg.enabled || []);
    on ? s.add(name) : s.delete(name);
    cfg.enabled = [...s].sort();
  }
  save(cfg);
}

// First run: make "sign in, then tick" work without hand-editing JSON.
function ensureSources() {
  const cfg = load();
  if (cfg.sources) return false;
  cfg.sources = { claude: { provider: 'claude-cli' }, gemini: { provider: 'agy' }, copilot: { provider: 'copilot-cli' } };
  save(cfg);
  return true;
}

function resolve(name) {
  const cfg = load();
  const all = entries();
  const on = all.filter((e) => e.enabled);
  const key = name || (on.find((e) => e.name === cfg.default) || on[0] || {}).name;
  if (!key) throw new Error('no model given and none enabled; call list_models');
  const e = all.find((x) => x.name === key);
  if (!e) throw new Error(`unknown model "${key}"; available: ${on.map((x) => x.name).join(', ') || '(none)'}`);
  if (!e.enabled) throw new Error(`model "${key}" is disabled; the user can enable it in the Roundtable sidebar`);
  const errs = validate(key, e.cfg);
  if (errs.length) throw new Error(errs.join('; '));
  return { name: key, ...e.cfg };
}

module.exports = { entries, CONFIG_PATH, STATE_DIR, DISCOVERED_PATH, atomicWrite, privateDir, missingEnabled, PROVIDERS, load, save, list, listAll, resolve, validate, describe, setEnabled, ensureSources, loadDiscovered, saveDiscovered };
