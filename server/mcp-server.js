#!/usr/bin/env node
'use strict';
// Minimal stdio MCP server (newline-delimited JSON-RPC, no dependencies).
// Tools: list_models, spawn_agent, agent_result, list_agents, cancel_agent.
const registry = require('./registry');
const agent = require('./agent');
const discover = require('./discover');
const usage = require('./usage');
const limits = require('./limits');
const quota = require('./quota');

const PROTOCOL = '2025-06-18';
const SUPPORTED = [PROTOCOL, '2025-03-26', '2024-11-05'];
const INFO = { name: 'roundtable', version: require('../package.json').version };

const TOOLS = [
  {
    name: 'list_models',
    description: 'List the models you can delegate to with spawn_agent (Claude, Gemini, local, ...). ' +
      'Only models the user has switched on are listed. Shows which are ready, which is the default, and what each is good for. Call this before choosing a model.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-fetch the model lists from the signed-in accounts first (slow, a few seconds).' } } },
  },
  {
    name: 'spawn_agent',
    description: 'Delegate a self-contained task to a subagent running on a DIFFERENT model than yours. ' +
      'Claude subagents load no CLAUDE.md, so put the project rules they need in the task. ' +
      'The subagent\'s file tools are confined to `cwd` and it returns a final report, which comes back to you: for private data ' +
      'use a model marked private and ask for a redacted summary. Write the task as a full brief: ' +
      'it sees nothing of this conversation. Default mode is read-only. Use background=true to run several agents in parallel, ' +
      'then collect each with agent_result. Review anything it changed (files_changed) before relying on it.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Registry name from list_models. Omit for the user-chosen default.' },
        task: { type: 'string', description: 'Complete, self-contained instructions.' },
        cwd: { type: 'string', description: 'Working directory the agent is confined to. Default: the server cwd (the workspace).' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning effort (Claude and Copilot; ignored for local models and for Gemini models whose name ends in an effort). Omit for the model\'s default. Lower is cheaper: start low and raise it only if the result fails your check.' },
        mode: { type: 'string', enum: ['read', 'edit', 'exec'], description: 'read (default): read/search only. edit: may write files in cwd. exec: may also run shell commands (only for models with allowExec).' },
        max_turns: { type: 'integer', minimum: 1, maximum: 100, description: 'Tool-loop limit, default 25. Applies to local (OpenAI-compatible) models only; Claude and Gemini run their own loop.' },
        background: { type: 'boolean', description: 'Return an id immediately instead of waiting.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'agent_result',
    description: 'Get the state/result of a spawned agent. wait=true blocks until it finishes (this server process only).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, wait: { type: 'boolean' } }, required: ['id'] },
  },
  {
    name: 'usage',
    description: 'Token usage of Roundtable subagents per model: today, last 7 days, all time. Does not include your own tokens or the account-wide quota.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'limits',
    description: 'What is left of each vendor\'s quota (asked live, no tokens used) and how much of the user\'s own limits is used. Check before a large fan-out, or after a "limit reached" error.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Ignore the 5-minute cache.' } } },
  },
  { name: 'list_agents', description: 'List recent subagents with status.', inputSchema: { type: 'object', properties: {} } },
  { name: 'cancel_agent', description: 'Cancel a running agent.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
];

const text = (s, isError = false) => ({ content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) }], ...(isError ? { isError: true } : {}) });
const brief = (r) => ({
  id: r.id, model: r.model, ...(r.effort ? { effort: r.effort } : {}), status: r.status, turns: r.turns, usage: r.usage,
  ...(r.files_changed && r.files_changed.length ? { files_changed: r.files_changed } : {}),
  ...(r.result !== undefined ? { result: r.result } : {}),
  ...(r.error ? { error: r.error } : {}),
  ...(r.notes ? { notes: r.notes } : {}),
});

// Self-refreshing model lists: a missing cache (or, with maxAgeMs, an old one) is rebuilt on demand, so
// "sign in, then tick" needs no manual step. Failures keep whatever cache there is.
async function ensureDiscovered({ force = false, maxAgeMs = Infinity } = {}) {
  const cfg = registry.load(), disc = registry.loadDiscovered();
  const stale = Object.keys(cfg.sources || {}).some((n) => !disc[n] || Date.now() - Date.parse(disc[n].fetched) > maxAgeMs);
  if (force || stale) { try { await discover.discoverAll(); } catch { /* keep the cache */ } }
}

async function callTool(name, a, ctx = {}) {
  switch (name) {
    case 'list_models':
      await ensureDiscovered({ force: a.refresh, maxAgeMs: 86_400_000 });
      return text(registry.list());
    case 'usage': return text(usage.summarize());
    case 'limits': {
      const caps = registry.entries().filter((e) => e.enabled).map((e) => [e.name, Object.fromEntries(['maxBudgetUsd', 'maxRunTokens', 'maxToolChars', 'autoCompactWindow', 'maxTokens', 'timeoutMs']
        .filter((k) => e.cfg[k] !== undefined).map((k) => [k, e.cfg[k]]))]).filter(([, c]) => Object.keys(c).length);
      return text({ vendors: await quota.audit({ refresh: a.refresh }), your_limits: limits.status(agent.listAll()), ...(limits.unlisted().length ? { warning: `limits name models that are not listed now: ${limits.unlisted().join(', ')}` } : {}), per_run_caps: Object.fromEntries(caps) });
    }
    case 'spawn_agent': {
      await ensureDiscovered(); // a first call before the cache exists must still find the ticked models
      const { id, promise } = agent.start({ model: a.model, task: a.task, cwd: a.cwd, mode: a.mode, max_turns: a.max_turns, effort: a.effort });
      if (ctx.onAgent) ctx.onAgent(id); // lets notifications/cancelled find the agent behind a pending request
      if (a.background) return text({ id, status: 'running', hint: 'call agent_result with this id (wait=true to block)' });
      return text(brief(await promise));
    }
    case 'agent_result': {
      const p = agent.wait(a.id);
      if (a.wait && p) await p;
      const r = agent.read(a.id);
      return r ? text(brief(r)) : text(`no agent ${a.id}`, true);
    }
    case 'list_agents':
      return text(agent.listAll().slice(0, 30).map((r) => ({ id: r.id, model: r.model, status: r.status, started: r.started, task: r.task.slice(0, 80) })));
    case 'cancel_agent':
      return text(agent.cancel(a.id) ? 'cancelled' : 'not running in this server process', false);
    default: throw Object.assign(new Error(`unknown tool ${name}`), { rpc: -32602 });
  }
}

const pending = new Map(); // JSON-RPC request id -> agent id, for cancellation

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return reply({ protocolVersion: SUPPORTED.includes(params && params.protocolVersion) ? params.protocolVersion : PROTOCOL, capabilities: { tools: {} }, serverInfo: INFO });
      case 'notifications/cancelled': { // the user pressed Esc: stop the agent behind that request, do not leave it running
        const aid = pending.get(params && params.requestId);
        if (aid) agent.cancel(aid);
        return;
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call':
        try { return reply(await callTool(params.name, params.arguments || {}, { onAgent: (aid) => pending.set(id, aid) })); }
        catch (e) { if (e.rpc) return fail(e.rpc, e.message); return reply(text(`ERROR: ${e.message}`, true)); }
        finally { pending.delete(id); }
      default:
        if (id !== undefined) return fail(-32601, `method not found: ${method}`);
    }
  } catch (e) { fail(-32603, e.message); }
}

function send(o) { process.stdout.write(JSON.stringify(o) + '\n'); }

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

// A crash here would take every running agent with it: log and carry on. On shutdown, stop the children first.
process.on('uncaughtException', (e) => process.stderr.write(`roundtable: uncaught ${e && e.stack || e}\n`));
process.on('unhandledRejection', (e) => process.stderr.write(`roundtable: unhandled ${e && e.stack || e}\n`));
function shutdown() { agent.abortAll(); setTimeout(() => process.exit(0), 300); } // 300 ms: let cancelled records reach disk
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
try { agent.prune(); } catch { /* housekeeping only */ }
