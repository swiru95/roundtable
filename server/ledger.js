'use strict';
// Append-only token ledger: STATE_DIR/usage.jsonl. Agent records can be pruned, the totals must not shrink.
const fs = require('fs');
const path = require('path');
const registry = require('./registry');

const FILE = path.join(registry.STATE_DIR, 'usage.jsonl');
const line = (rec) => JSON.stringify({ id: rec.id, model: rec.model, started: rec.started, usage: rec.usage, ...(rec.cost_usd != null ? { cost_usd: rec.cost_usd } : {}) }) + '\n';

// First finished agent after upgrading: seed with the records that already exist (they include this one).
function append(rec, existing) {
  if (!rec.usage) return;
  registry.privateDir(registry.STATE_DIR);
  if (!fs.existsSync(FILE)) {
    const all = (existing ? existing() : [rec]).filter((r) => r.usage && r.status !== 'running' && r.status !== 'queued');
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
