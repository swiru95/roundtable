'use strict';
// Token accounting from the ledger (one line per finished agent). It counts what subagents consumed through
// Roundtable only: not the main chat model, not your account-wide quota (neither CLI exposes that headless).
const ledger = require('./ledger');

const KEYS = ['input', 'output', 'cache_read', 'cache_write', 'thinking'];
const blank = () => ({ agents: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, thinking: 0, cost_usd: 0 });

function add(t, rec) {
  t.agents++;
  for (const k of KEYS) t[k] += (rec.usage && rec.usage[k]) || 0;
  t.cost_usd += rec.cost_usd || 0;
}

function summarize(now = new Date()) {
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startWeek = startToday - 6 * 86_400_000;
  const periods = { today: {}, last_7_days: {}, all_time: {} };
  const totals = { today: blank(), last_7_days: blank(), all_time: blank() };
  for (const rec of ledger.readAll()) {
    const t = new Date(rec.started).getTime();
    const buckets = ['all_time'];
    if (t >= startWeek) buckets.push('last_7_days');
    if (t >= startToday) buckets.push('today');
    for (const b of buckets) {
      add(periods[b][rec.model] || (periods[b][rec.model] = blank()), rec);
      add(totals[b], rec);
    }
  }
  for (const b of Object.keys(totals)) for (const t of [totals[b], ...Object.values(periods[b])]) t.cost_usd = Math.round(t.cost_usd * 10000) / 10000;
  return { note: 'Subagent usage through Roundtable only. cost_usd is the API-equivalent price reported by claude; subscriptions are not billed per token.', periods, totals };
}

const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
// "12.3k in · 1.2k out · 4 agents"
function oneLine(t) {
  if (!t || !t.agents) return 'no usage';
  const extra = [t.cache_read ? `${fmt(t.cache_read)} cached` : '', t.thinking ? `${fmt(t.thinking)} thinking` : ''].filter(Boolean).join(' · ');
  return `${fmt(t.input)} in · ${fmt(t.output)} out${extra ? ' · ' + extra : ''} · ${t.agents} agent${t.agents === 1 ? '' : 's'}`;
}

module.exports = { summarize, oneLine, fmt };
