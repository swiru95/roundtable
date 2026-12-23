'use strict';
// Your own ceilings on what subagents may use, from `limits` in models.json:
//   { "*": {...}, "copilot": {...}, "claude:opus": {...} }   all runs, one source, one model
// Counted from Roundtable's ledger (today since local midnight, week = the last 7 days) plus runs still going. They
// cover Roundtable subagents only, not your main chat. min_remaining_percent looks at the vendor's own quota instead.
const registry = require('./registry');
const ledger = require('./ledger');
const quota = require('./quota');

const WINDOWS = { day: 0, week: 6 };
const METRICS = ['runs', 'tokens', 'cost_usd'];
const KEYS = [...Object.keys(WINDOWS).flatMap((w) => METRICS.map((m) => `${m}_per_${w}`)), 'min_remaining_percent'];

function load() {
  const limits = registry.load().limits || {};
  // A misspelt key or scope would silently switch a limit off, so refuse to run instead.
  const cfg = registry.load();
  const known = new Set(['*', ...Object.keys(cfg.sources || {}), ...Object.keys(cfg.models), ...(cfg.enabled || []), ...registry.entries().map((e) => e.name)]);
  for (const n of [...known]) if (n.includes(':')) known.add(n.split(':')[0]); // "claude" covers every "claude:…"
  for (const [scope, l] of Object.entries(limits)) {
    if (!known.has(scope) && !Object.prototype.hasOwnProperty.call(cfg.sources || {}, scope.split(':')[0])) throw new Error(`limits["${scope}"]: no such source or model (use "*", a source such as "claude", or a model name)`);
    for (const [k, v] of Object.entries(l)) {
      if (!KEYS.includes(k)) throw new Error(`limits["${scope}"]: unknown key "${k}" (use ${KEYS.join(', ')})`);
      if (typeof v !== 'number' || !(v >= 0)) throw new Error(`limits["${scope}"].${k} must be a number >= 0`);
    }
  }
  return limits;
}

const covers = (scope, model) => scope === '*' || model === scope || model.startsWith(`${scope}:`);
// Cache reads are left out of "tokens": they cost a small fraction of the rest and would swamp it.
const tokens = (u = {}) => (u.input || 0) + (u.output || 0) + (u.cache_write || 0);

function since(window, now) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - WINDOWS[window]).getTime();
}
// `records` are agent records: the ones in progress, and the `lost` ones whose server died before writing the ledger,
// count too. A run already in the ledger is not counted twice.
function spent(scope, window, records, now) {
  const from = since(window, now), t = { runs: 0, tokens: 0, cost_usd: 0 };
  const rows = new Map(records.filter((r) => r.admitted && (r.status === 'running' || r.status === 'lost')).map((r) => [r.id, r]));
  for (const r of ledger.readAll()) rows.set(r.id, r);
  for (const r of rows.values()) {
    if (!covers(scope, r.model) || Date.parse(r.started) < from) continue;
    t.runs++; t.tokens += tokens(r.usage); t.cost_usd += r.cost_usd || 0;
  }
  return t;
}

// Throws when starting one more run of `name` would break a ledger limit.
function checkSpent(name, records = [], now = new Date()) {
  for (const [scope, l] of Object.entries(load())) {
    if (!covers(scope, name)) continue;
    for (const window of Object.keys(WINDOWS)) {
      const used = spent(scope, window, records, now);
      for (const m of METRICS) {
        const max = l[`${m}_per_${window}`];
        if (max !== undefined && used[m] >= max) throw new Error(`limit reached: "${scope}" allows ${max} ${m} per ${window}, ${Math.round(used[m] * 10000) / 10000} used (change "limits" in models.json)`);
      }
    }
  }
}

// A window that names another model family ("week (Opus)", an agy "Claude and GPT" group) does not limit this model.
// Windows that name no family, or one we do not know, do.
const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'];
function concerns(windowName, model) {
  const id = String(model.model || '').toLowerCase(), name = windowName.toLowerCase();
  const mine = FAMILIES.find((f) => id.includes(f)), theirs = FAMILIES.find((f) => name.includes(f));
  if (mine && theirs && mine !== theirs) return false;
  return !(model.provider === 'agy' && id.startsWith('gemini') && /claude|gpt/.test(name) && !name.includes('gemini'));
}

// Caps that are numbers: 0, text or a name in the wrong case would otherwise mean "no cap" without saying so.
const CAPS = ['maxBudgetUsd', 'maxRunTokens', 'maxToolChars', 'autoCompactWindow'];
function checkCaps(model) {
  for (const k of Object.keys(model)) {
    const meant = CAPS.find((c) => c !== k && c.toLowerCase() === k.toLowerCase());
    if (meant) throw new Error(`model "${model.name}": unknown key "${k}", did you mean "${meant}"?`);
  }
  for (const k of CAPS) {
    if (model[k] !== undefined && !(typeof model[k] === 'number' && model[k] > 0)) throw new Error(`model "${model.name}": ${k} must be a number above 0`);
  }
}

// Throws when the vendor's remaining quota is under the floor. Returns a note when the vendor cannot be asked: the
// run then goes ahead, because a broken quota lookup should not stop all work.
async function checkQuota(name, model) {
  const floors = Object.entries(load()).filter(([s, l]) => covers(s, name) && l.min_remaining_percent !== undefined);
  if (!floors.length || model.provider === 'openai') return undefined;
  const floor = Math.max(...floors.map(([, l]) => l.min_remaining_percent));
  const q = await quota.get(model);
  if (!q.ok) return `min_remaining_percent not checked: ${q.error}`;
  const low = q.windows.find((w) => concerns(w.name, model) && w.remaining_percent < floor);
  if (low) throw new Error(`limit reached: ${low.name} has ${low.remaining_percent}% left, under min_remaining_percent ${floor}${low.resets ? ` (resets ${low.resets})` : ''}`);
  return undefined;
}

// Limits on a model that is not listed at the moment: kept, but worth saying in case the name is a typo.
function unlisted() {
  const names = new Set([...Object.keys(registry.load().models), ...registry.entries().map((e) => e.name)]);
  return Object.keys(load()).filter((s) => s.includes(':') && !names.has(s));
}

// Used against allowed, for every configured limit.
function status(records = [], now = new Date()) {
  return Object.fromEntries(Object.entries(load()).map(([scope, l]) => [scope, Object.fromEntries(Object.entries(l).map(([k, max]) => {
    if (k === 'min_remaining_percent') return [k, max];
    const [metric, window] = k.split('_per_');
    return [k, { used: Math.round(spent(scope, window, records, now)[metric] * 10000) / 10000, max }];
  }))]));
}

module.exports = { checkSpent, checkQuota, checkCaps, concerns, status, unlisted, load, KEYS };
