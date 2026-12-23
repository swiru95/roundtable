'use strict';
// Runs one subagent and records its state in STATE_DIR/agents/<id>.json so the VS Code
// extension (and agent_result) can see it. Subagents get no spawn tool: no recursion.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const registry = require('./registry');
const tools = require('./tools');
const ledger = require('./ledger');
const limits = require('./limits');
const { openaiChat, runClaudeCli, runAgy, runCopilot, fixedEffort } = require('./providers');

const AGENTS_DIR = path.join(registry.STATE_DIR, 'agents');
const live = new Map(); // id -> { promise, abort }
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// ---- queues -------------------------------------------------------------------------------------
// Both are FIFO and honour cancellation while waiting. Order of acquisition is always semaphore first, then group:
// a group holder already owns a slot, so it can always finish and nobody deadlocks.
function fifo(canRun, onGrant, onRelease) {
  const q = { queue: [] };
  q.pump = () => { while (q.queue.length && canRun(q.queue[0])) onGrant(q.queue.shift()); };
  q.acquire = (item, signal) => new Promise((resolve, reject) => {
    const w = { ...item, grant: () => { signal.removeEventListener('abort', onAbort); resolve(() => { onRelease(w); q.pump(); }); } };
    const onAbort = () => { const i = q.queue.indexOf(w); if (i >= 0) { q.queue.splice(i, 1); reject(new Error('cancelled while queued')); } };
    signal.addEventListener('abort', onAbort);
    q.queue.push(w); q.pump();
  });
  return q;
}

// Global cap on agents running at once (config `maxConcurrent`, default 4): each CLI child is a heavy process.
const sem = { active: 0 };
const semQ = fifo(() => sem.active < (registry.load().maxConcurrent || 4), (w) => { sem.active++; w.grant(); }, () => { sem.active--; });

// Models that share a server which can hold only ONE model at a time (llama.cpp --models-max 1) declare the same
// "group". Agents on the same model may overlap; agents on different models of a group run one model at a time,
// FIFO, otherwise they would evict each other mid-generation. Per server process only: two Claude sessions
// each have their own server and do not see each other.
const groups = new Map();
function groupAcquire(group, modelName, signal) {
  let g = groups.get(group);
  if (!g) {
    g = { model: null, active: 0 };
    g.q = fifo((w) => g.active === 0 || g.model === w.model, (w) => { g.model = w.model; g.active++; w.grant(); }, () => { g.active--; });
    groups.set(group, g);
  }
  return g.q.acquire({ model: modelName }, signal);
}

const SYSTEM = (mode, root) => [
  'You are a subagent working for another AI assistant. Do the task you are given, using your tools, then reply with a concise final report:',
  'what you did, what you found, and anything the caller must check. Do not ask questions; make reasonable assumptions and state them.',
  `Working directory: ${root}. Mode: ${mode}` + (mode === 'read' ? ' (you cannot modify files).' : '.'),
].join('\n');

// ---- records ------------------------------------------------------------------------------------
const statePath = (id) => path.join(AGENTS_DIR, `${id}.json`);
function write(rec) {
  registry.privateDir(registry.STATE_DIR); registry.privateDir(AGENTS_DIR);
  registry.atomicWrite(statePath(rec.id), JSON.stringify(rec, null, 2));
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// A record still "running" whose server is gone (crash, kill, closed window) is reported as lost, not running forever.
function normalize(rec) {
  if (rec && (rec.status === 'running' || rec.status === 'queued') && !live.has(rec.id) && !(rec.pid && pidAlive(rec.pid) && rec.pid !== process.pid)) {
    return { ...rec, status: 'lost', error: rec.error || 'the server that ran this agent exited before it finished' };
  }
  return rec;
}
function read(id) {
  try { return normalize(JSON.parse(fs.readFileSync(statePath(id), 'utf8'))); } catch { return null; }
}
function listAll() {
  try {
    return fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith('.json'))
      .map((f) => { try { return normalize(JSON.parse(fs.readFileSync(path.join(AGENTS_DIR, f), 'utf8'))); } catch { return null; } })
      .filter(Boolean).sort((a, b) => b.started.localeCompare(a.started));
  } catch { return []; }
}
// Old records go (the ledger keeps their token counts).
function prune(days = 30) {
  const cutoff = Date.now() - days * 86_400_000;
  for (const r of listAll()) {
    if (r.status !== 'running' && r.status !== 'queued' && Date.parse(r.started) < cutoff) fs.rmSync(statePath(r.id), { force: true });
  }
}

// ---- which files did a CLI agent change? ---------------------------------------------------------
// claude/agy/copilot run their own tools, so we diff the working tree: path -> content hash, before and after.
const git = (cwd, args) => new Promise((resolve) => execFile('git', ['-C', cwd, ...args], { maxBuffer: 16 << 20, timeout: 20_000 }, (err, out) => resolve(err ? null : out)));
async function snapshot(root) {
  const out = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (out === null) return null; // not a git repository (or no git)
  const files = out.split('\0').filter(Boolean).map((e) => e.slice(3));
  if (files.length > 2000) return null;
  const snap = new Map();
  for (const f of files) {
    try { const st = fs.statSync(path.join(root, f)); snap.set(f, st.size > 5_000_000 ? `big:${st.mtimeMs}` : crypto.createHash('sha1').update(fs.readFileSync(path.join(root, f))).digest('hex')); }
    catch { snap.set(f, 'deleted'); }
  }
  return snap;
}
const changedBetween = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f)).sort();

// ---- the local tool loop -------------------------------------------------------------------------
async function loop(model, rec, root, mode, signal) {
  const messages = [
    { role: 'system', content: SYSTEM(mode, root) },
    { role: 'user', content: rec.task },
  ];
  const specs = tools.specsFor(mode);
  const touched = new Set();
  const usage = { input: 0, output: 0 };
  const maxTurns = rec.max_turns;
  for (let turn = 1; turn <= maxTurns; turn++) {
    rec.turns = turn; write(rec);
    const { message, usage: u, finish } = await openaiChat(model, messages, specs, { signal });
    usage.input += u.input || 0;
    usage.output += u.output || 0;
    rec.usage = usage;
    const calls = message.tool_calls || [];
    messages.push({ role: 'assistant', content: message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
    if (!calls.length) {
      const text = message.content || '';
      if (finish === 'length') return { text: `${text}\n(cut off: the model hit its token limit; raise maxTokens for this model)`, touched, truncated: true };
      if (!text.trim()) return { text: '(the model returned an empty reply)', touched, truncated: true };
      return { text, touched };
    }
    for (const c of calls) {
      let out;
      try { out = await tools.run(root, mode, c.function.name, JSON.parse(c.function.arguments || '{}'), touched, signal); }
      catch (e) { out = `ERROR: ${e.message}`; }
      const s = String(out), cap = model.maxToolChars;
      messages.push({ role: 'tool', tool_call_id: c.id, content: cap && s.length > cap ? `${s.slice(0, cap)}\n…[cut at maxToolChars=${cap}]` : s });
    }
    if (model.maxRunTokens && usage.input + usage.output >= model.maxRunTokens) return { text: `(stopped: reached maxRunTokens=${model.maxRunTokens} without a final answer)`, touched, truncated: true };
  }
  return { text: `(stopped: reached max_turns=${maxTurns} without a final answer)`, touched, truncated: true };
}

// denyPaths (per model or source): hosted models must not be pointed at, or above, directories you keep apart.
// The name as stored on disk. macOS ignores letter case, and plain realpathSync keeps whatever case was typed, so
// "Secret" would not match a denied "secret".
const realName = (p) => fs.realpathSync.native(p);

// A misspelt `privatePaths` would turn the protection off without a word.
function privatePaths(cfg) {
  const typo = Object.keys(cfg).find((k) => k !== 'privatePaths' && /^private/i.test(k));
  if (typo) throw new Error(`models.json: unknown key "${typo}", did you mean "privatePaths"?`);
  const list = cfg.privatePaths || [];
  if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && p)) throw new Error('models.json: privatePaths must be a list of paths');
  return list;
}

// `privatePaths` (top level) is the same for every model not marked `private: true`, so a source added later is covered
// without remembering to. Returns the resolved list, for providers that can enforce it themselves too.
function checkDeny(model, root, base, privatePaths = []) {
  const deny = [...(model.denyPaths || []), ...(model.private === true ? [] : privatePaths)];
  return deny.map((d) => {
    const abs = path.resolve(base, d.replace(/^~(?=\/|$)/, os.homedir()));
    let dp = abs; try { dp = realName(abs); } catch { /* not created yet */ }
    // these characters would split or truncate the rule handed to claude
    if (/[,()*\n]/.test(dp)) throw new Error(`denied path ${dp}: the characters , ( ) * are not supported`);
    const hint = model.private === true ? '' : ' Use a model marked private for this.';
    if (root === dp || root.startsWith(dp + path.sep)) throw new Error(`cwd ${root} is inside denied path ${dp} for model "${model.name}".${hint}`);
    if (dp.startsWith(root + path.sep)) throw new Error(`cwd ${root} contains denied path ${dp} for model "${model.name}"; point it at a narrower directory.${hint}`);
    return dp;
  });
}

// Starts an agent; returns { id, promise }. promise always resolves with the final record.
function start({ model: modelName, task, cwd, mode = 'read', max_turns = 25, effort }) {
  const model = registry.resolve(modelName);
  if (!['read', 'edit', 'exec'].includes(mode)) throw new Error(`mode must be read|edit|exec, got "${mode}"`);
  if (mode === 'exec' && !model.allowExec) throw new Error(`model "${model.name}" does not have allowExec: true in models.json`);
  if (!task || !task.trim()) throw new Error('task is empty');
  const fixed = fixedEffort(model);
  const level = fixed ? undefined : effort || model.effort; // the caller's choice, else the model's configured default
  if ((effort || level) && !EFFORTS.includes(effort || level)) throw new Error(`effort must be ${EFFORTS.join('|')}, got "${effort || level}"`);
  limits.load(); limits.checkCaps(model); // a broken `limits` block is an error now, not after the run has waited its turn
  const base = realName(process.env.ROUNDTABLE_CWD || process.cwd());
  const root = realName(path.resolve(base, cwd || '.'));
  const extra = (registry.load().allowedRoots || []).map((r) => { try { return realName(r); } catch { return null; } }).filter(Boolean);
  if (![base, ...extra].some((r) => root === r || root.startsWith(r + path.sep))) {
    throw new Error(`cwd ${root} is outside the workspace ${base}; add it to "allowedRoots" in models.json if intended`);
  }
  const denied = checkDeny(model, root, base, privatePaths(registry.load()));
  const id = crypto.randomBytes(4).toString('hex');
  const rec = {
    id, model: model.name, provider: model.provider, mode, cwd: root, task,
    status: 'running', started: new Date().toISOString(), turns: 0, max_turns, pid: process.pid, admitted: false,
  };
  if (level && model.provider !== 'openai') rec.effort = level;
  // OpenAI-compatible servers have no common effort switch (set `extraBody` on the model instead).
  if (effort && model.provider === 'openai') rec.notes = 'effort is ignored for OpenAI-compatible models';
  if (effort && fixed) rec.notes = `effort is ignored: it is part of the model name "${model.model}"`;
  write(rec);
  const ac = new AbortController();
  const promise = (async () => {
    let releaseSem = () => {}, releaseGroup = () => {};
    try {
      rec.status = 'queued'; write(rec);
      releaseSem = await semQ.acquire({}, ac.signal);
      if (model.group) releaseGroup = await groupAcquire(model.group, model.name, ac.signal);
      // A slow vendor lookup must not keep a cancelled run (and its slot) waiting.
      const aborted = new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(new Error('cancelled while checking quota')), { once: true }));
      const quotaNote = await Promise.race([aborted, limits.checkQuota(model.name, model).catch((e) => { throw Object.assign(e, { refused: true }); })]);
      if (ac.signal.aborted) throw new Error('cancelled while queued');
      // From here to the write there is no await, so two runs cannot both take the last slot of a limit.
      try { limits.checkSpent(model.name, listAll().filter((r) => r.id !== id)); }
      catch (e) { throw Object.assign(e, { refused: true }); }
      if (quotaNote) rec.notes = [rec.notes, quotaNote].filter(Boolean).join('; ');
      rec.status = 'running'; rec.admitted = true; write(rec);
      const before = model.provider === 'openai' ? null : await snapshot(root);
      let r;
      if (model.provider === 'claude-cli') {
        const c = await runClaudeCli({ ...model, denyPaths: denied }, { task, system: SYSTEM(mode, root), cwd: root, mode, effort: level, signal: ac.signal });
        r = { text: c.text, touched: new Set(), failed: c.isError };
        rec.usage = c.usage; rec.turns = c.turns ?? 0;
        if (c.error) rec.error = c.error;
        if (c.cost_usd != null) rec.cost_usd = c.cost_usd; // API-equivalent price; a subscription is not billed per token
      } else if (model.provider === 'agy') {
        const c = await runAgy(model, { task: `${SYSTEM(mode, root)}\n\nTASK:\n${task}`, cwd: root, mode, effort: level, signal: ac.signal });
        r = { text: c.text, touched: new Set(), failed: c.isError };
        rec.usage = c.usage; rec.turns = c.turns ?? 0;
        if (c.error) rec.error = c.error;
        if (c.notes) rec.notes = [rec.notes, c.notes].filter(Boolean).join('; ');
      } else if (model.provider === 'copilot-cli') {
        const c = await runCopilot(model, { task: `${SYSTEM(mode, root)}\n\nTASK:\n${task}`, cwd: root, mode, effort: level, signal: ac.signal });
        r = { text: c.text, touched: new Set(), failed: c.isError };
        rec.usage = c.usage; rec.turns = c.turns;
        if (c.notes) rec.notes = [rec.notes, c.notes].filter(Boolean).join('; ');
      } else {
        r = await loop(model, rec, root, mode, ac.signal);
      }
      if (model.provider !== 'openai') {
        const after = before && await snapshot(root);
        if (before && after) r.touched = new Set(changedBetween(before, after));
        else rec.notes = [rec.notes, 'files_changed is unavailable: cwd is not a git repository'].filter(Boolean).join('; ');
      }
      rec.status = r.failed ? 'failed' : r.truncated ? 'incomplete' : 'done';
      rec.result = r.text;
      rec.files_changed = [...r.touched];
    } catch (e) {
      rec.status = ac.signal.aborted ? 'cancelled' : e.refused ? 'refused' : 'failed';
      rec.error = e.message;
    } finally { releaseGroup(); releaseSem(); }
    rec.finished = new Date().toISOString();
    write(rec);
    // Accounting must never fail an agent, but a ledger that cannot be written means limits stop counting: say so.
    try { if (rec.admitted) ledger.append(rec, listAll); } catch (e) { process.stderr.write(`roundtable: usage ledger not written, limits will not count run ${id}: ${e.message}\n`); }
    live.delete(id);
    return rec;
  })();
  live.set(id, { promise, abort: () => ac.abort() });
  return { id, promise };
}

function cancel(id) {
  const l = live.get(id);
  if (!l) return false;
  l.abort();
  return true;
}
function abortAll() { for (const l of live.values()) l.abort(); return live.size; }
function wait(id) { return live.get(id)?.promise; }

module.exports = { start, cancel, abortAll, wait, read, listAll, prune, AGENTS_DIR };
