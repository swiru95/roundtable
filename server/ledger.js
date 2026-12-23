'use strict';
// Append-only token ledger: STATE_DIR/usage.jsonl. Agent records can be pruned, the totals must not shrink.
const fs = require('fs');
const path = require('path');
const registry = require('./registry');

const FILE = path.join(registry.STATE_DIR, 'usage.jsonl');
// effort, mode, status and duration are there so the choice of model per task can be checked against real runs.
const line = (rec) => JSON.stringify({ id: rec.id, model: rec.model, started: rec.started, mode: rec.mode, effort: rec.effort, status: rec.status,
  ...(rec.finished ? { duration_s: Math.round((Date.parse(rec.finished) - Date.parse(rec.started)) / 1000) } : {}),
  usage: rec.usage || {}, ...(rec.cost_usd != null ? { cost_usd: rec.cost_usd } : {}) }) + '\n';

// First finished agent after upgrading: seed with the records that already exist (they include this one).
function append(rec, existing) {
  registry.privateDir(registry.STATE_DIR);
  if (!fs.existsSync(FILE)) {
    const all = (existing ? existing() : [rec]).filter((r) => !['running', 'queued', 'refused'].includes(r.status) && r.admitted !== false); // records from before limits have no `admitted`
    if (!all.some((r) => r.id === rec.id)) all.push(rec);
    fs.writeFileSync(FILE, all.map(line).join(''), { mode: 0o600 });
    return;
  }
  fs.appendFileSync(FILE, line(rec), { mode: 0o600 });
}

let cache = { key: '', rows: [] };
function readAll() {
  let st; try { st = fs.statSync(FILE); } catch { return []; }
  const key = `${st.size}:${st.mtimeMs}`;
  if (cache.key === key) return cache.rows;
  const byId = new Map();
  for (const l of fs.readFileSync(FILE, 'utf8').split('\n')) { if (!l) continue; try { const r = JSON.parse(l); byId.set(r.id, r); } catch { /* torn line */ } }
  cache = { key, rows: [...byId.values()] };
  return cache.rows;
}

module.exports = { append, readAll, FILE };
