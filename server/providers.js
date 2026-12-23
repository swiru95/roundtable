'use strict';
// Four provider kinds:
//   openai     any OpenAI-compatible /chat/completions endpoint (llama.cpp, Ollama, vLLM, ...).
//              Runs our own tool loop (server/agent.js), so the path policy in tools.js applies.
//   claude-cli `claude -p --model X`: a full Claude Code agent on your Claude subscription login.
//   agy        `agy -p`: Google Antigravity CLI on your Google account login (Gemini subscription).
//   copilot-cli `copilot`: GitHub Copilot CLI on its own login, or your `gh` login.
//   The CLIs do their own sign-in and keep their own credentials; Roundtable never sees a token.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, execFile } = require('child_process');

const tools = require('./tools');

// `claude` is given exactly the tools its mode needs (--tools: others do not exist, so no Bash and no Agent in read
// mode; a plain --allowedTools only pre-approves and left both usable). Its own Read/Edit/Write get the same deny
// rules as our tool loop, generated from the same lists.
const CLAUDE_TOOLS = { read: 'Read,Grep,Glob', edit: 'Read,Grep,Glob,Edit,Write', exec: 'Read,Grep,Glob,Edit,Write,Bash' };
// `//abs/path` is Claude Code's syntax for an absolute rule; a deny rule wins over any allow, in the user's settings too.
const claudeDeny = (mode, denyPaths = []) => [
  ...tools.SECRET_GLOBS.map((g) => `Read(**/${g})`),
  ...(mode === 'read' ? [] : [...tools.SECRET_GLOBS, ...tools.WRITE_GLOBS].flatMap((g) => [`Edit(**/${g})`, `Write(**/${g})`])),
  ...denyPaths.flatMap((d) => [d, `${d}/**`].flatMap((g) => (mode === 'read' ? [`Read(/${g})`] : [`Read(/${g})`, `Edit(/${g})`, `Write(/${g})`]))),
].join(',');

// What keeps a child inside its working directory. Never pre-approve Read/Edit/Write by bare name: that allows every
// path on disk. `dontAsk` lets reads inside the directory through and refuses the rest, `acceptEdits` does the same for
// edits, and either overrides a looser default mode in the user's settings. A shell (exec) cannot be confined.
const CLAUDE_PERMISSIONS = {
  read: ['--permission-mode', 'dontAsk'],
  edit: ['--permission-mode', 'acceptEdits'],
  exec: ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'],
};

function postJson(urlStr, body, opts = {}) { return requestJson('POST', urlStr, body, opts); }
function getJson(urlStr, opts = {}) { return requestJson('GET', urlStr, undefined, opts); }

function requestJson(method, urlStr, body, { headers = {}, caFile, insecure, timeoutMs = 300_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const opts = { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, timeout: timeoutMs, signal };
    if (u.protocol === 'https:') {
      if (caFile) opts.ca = fs.readFileSync(caFile);
      if (insecure) opts.rejectUnauthorized = false;
    }
    const req = lib.request(u, opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(Object.assign(new Error(`HTTP ${res.statusCode} from ${u.host}: ${text.slice(0, 500)}`), { status: res.statusCode }));
        }
        try { resolve(JSON.parse(text)); } catch { reject(new Error(`non-JSON reply from ${u.host}: ${text.slice(0, 200)}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// Usage is recorded the same way for every provider: input/output always, the rest only when non-zero.
function normUsage({ input = 0, output = 0, cache_read = 0, cache_write = 0, thinking = 0 } = {}) {
  const u = { input, output };
  if (cache_read) u.cache_read = cache_read;
  if (cache_write) u.cache_write = cache_write;
  if (thinking) u.thinking = thinking;
  return u;
}

// ---- API key for LAN OpenAI-compatible servers (hosted vendors use CLI logins instead).
// Resolution order: env var, key file, key command. The command runs through `sh -c` and its stdout is
// the key; it is cached for the life of the process and never written anywhere.
const keyCache = new Map();
function runShell(cmd) {
  return new Promise((resolve, reject) => execFile('sh', ['-c', cmd], { timeout: 30_000, maxBuffer: 1 << 16 },
    (err, out) => (err ? reject(err) : resolve(out.trim()))));
}
async function resolveKey(model, refresh = false) {
  if (model.apiKeyEnv && process.env[model.apiKeyEnv]) return process.env[model.apiKeyEnv];
  if (model.apiKeyFile) return fs.readFileSync(model.apiKeyFile.replace(/^~(?=\/)/, require('os').homedir()), 'utf8').trim();
  if (model.apiKeyCommand) {
    if (!refresh && keyCache.has(model.apiKeyCommand)) return keyCache.get(model.apiKeyCommand);
    let k;
    try { k = await runShell(model.apiKeyCommand); } catch (e) { throw new Error(`apiKeyCommand for "${model.name}" failed (${e.code ?? e.signal ?? 'error'})`); }
    if (!k) throw new Error(`apiKeyCommand for "${model.name}" printed nothing`);
    keyCache.set(model.apiKeyCommand, k);
    return k;
  }
  if (model.apiKeyEnv) throw new Error(`env var ${model.apiKeyEnv} is not set (needed by model "${model.name}")`);
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const transient = (e) => [429, 500, 502, 503, 504].includes(e.status) ||
  ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(e.code) || /socket hang up/.test(e.message);

// One chat-completions round. A router that swaps models (llama.cpp --models-max 1) answers 503 or drops the
// connection while loading, so transient failures are retried. 401 refreshes a command-supplied key once.
async function openaiChat(model, messages, tools, { signal } = {}) {
  const base = model.baseUrl.replace(/\/+$/, '');
  const body = { model: model.model, messages, max_tokens: model.maxTokens || 8192, ...(model.extraBody || {}) };
  if (tools && tools.length) body.tools = tools;
  const attempts = model.retries ?? 3;
  let refreshed = false;
  for (let i = 1; ; i++) {
    const key = await resolveKey(model, refreshed);
    const headers = key ? { authorization: `Bearer ${key}` } : {};
    try {
      const r = await postJson(`${base}/chat/completions`, body, { headers, caFile: model.caFile, insecure: model.insecureTls, timeoutMs: model.timeoutMs, signal });
      const choice = r.choices && r.choices[0];
      if (!choice) throw new Error(`no choices in reply: ${JSON.stringify(r).slice(0, 300)}`);
      const ru = r.usage || {};
      return { message: choice.message, finish: choice.finish_reason, usage: normUsage({ input: ru.prompt_tokens, output: ru.completion_tokens }) };
    } catch (e) {
      if (signal && signal.aborted) throw e;
      if (e.status === 401 && model.apiKeyCommand && !refreshed) { refreshed = true; continue; }
      if (i < attempts && transient(e)) { await sleep((model.retryDelayMs ?? 4000) * i); continue; }
      throw e;
    }
  }
}

// Whole task delegated to Claude Code. Recursion guard: strict, empty MCP config so the child does not load
// roundtable itself, and no Agent tool. --disable-slash-commands and --no-session-persistence keep the child lean
// and leave no session file behind.
// Environment of a `claude` child. `claude -p` gets the 1-hour prompt cache on a subscription, whose writes cost more than
// the 5-minute ones; a subagent's turns are seconds apart, so ask for 5 minutes. An effort in the environment would
// override --effort, so it is dropped when we set one.
function claudeEnv(model, effort) {
  const env = { ...process.env };
  if (effort) delete env.CLAUDE_CODE_EFFORT_LEVEL;
  env.CLAUDE_CODE_PROMPT_CACHE_TTL = model.cacheTtl || env.CLAUDE_CODE_PROMPT_CACHE_TTL || '5m';
  if (model.autoCompactWindow) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(model.autoCompactWindow);
  return env;
}

function claudeArgs(model, mode, system, effort) {
  const args = ['-p', '--model', model.model, '--output-format', 'json',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    // Ignore the repo's and the user's settings files: a project's hooks would otherwise run even in read mode, and an
    // `@path` in the task (or a CLAUDE.md above the directory) would put outside files into the prompt with no tool call.
    '--restricted',
    '--tools', CLAUDE_TOOLS[mode], ...CLAUDE_PERMISSIONS[mode], '--disallowedTools', claudeDeny(mode, model.denyPaths),
    '--disable-slash-commands', '--no-session-persistence'];
  if (effort) args.push('--effort', effort);
  if (model.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(model.maxBudgetUsd));
  if (system) args.push('--append-system-prompt', system);
  return args;
}

function runClaudeCli(model, { task, system, cwd, mode, effort, signal, onLog }) {
  return new Promise((resolve, reject) => {
    const child = spawn(model.command || 'claude', claudeArgs(model, mode, system, effort), { cwd, env: claudeEnv(model, effort), stdio: ['pipe', 'pipe', 'pipe'], signal });
    let out = '', err = '', timedOut = false;
    const limit = model.timeoutMs || 15 * 60_000;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, limit);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => { /* child exited before reading the whole task (EPIPE): its exit code tells the story */ });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`claude timed out after ${Math.round(limit / 60000)} min`));
      if (code !== 0 && !out) return reject(new Error(`claude exited ${code}: ${err.slice(0, 500)}`));
      try {
        const j = JSON.parse(out);
        onLog && onLog(`claude-cli finished, turns=${j.num_turns ?? '?'}`);
        // A run stopped at its budget reports zeros in `usage`; `modelUsage` still has what it consumed.
        let u = j.usage || {};
        if (!u.input_tokens && !u.output_tokens) {
          const sum = (k) => Object.values(j.modelUsage || {}).reduce((t, m) => t + (m[k] || 0), 0);
          u = { input_tokens: sum('inputTokens'), output_tokens: sum('outputTokens'), cache_read_input_tokens: sum('cacheReadInputTokens'), cache_creation_input_tokens: sum('cacheCreationInputTokens') };
        }
        const overBudget = j.subtype === 'error_max_budget_usd';
        resolve({ text: j.result ?? (overBudget ? '' : out), turns: j.num_turns, cost_usd: j.total_cost_usd,
          error: overBudget ? `stopped at maxBudgetUsd ${model.maxBudgetUsd}` : undefined,
          usage: normUsage({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens }), isError: !!j.is_error });
      } catch { resolve({ text: out.trim(), usage: {}, isError: code !== 0 }); }
    });
    child.stdin.end(task);
  });
}

// agy modes: read -> plan (read-only tools; anything needing approval is soft-denied headless),
// edit -> accept-edits, exec -> approve everything (only reachable with allowExec).
// agy's Gemini ids carry their effort ("…-high"), and it refuses a different --effort beside one.
const fixedEffort = (model) => model.provider === 'agy' && /-(minimal|low|medium|high|xhigh|max)$/.test(model.model || '');

function agyArgs(model, task, mode, effort) {
  const args = [`--prompt=${task}`, '--output-format', 'json', '--print-timeout', model.timeout || '15m'];
  if (model.model && model.model !== 'default') args.push('--model', model.model);
  if (mode === 'read') args.push('--mode', 'plan');
  else if (mode === 'edit') args.push('--mode', 'accept-edits');
  else args.push('--dangerously-skip-permissions');
  if (model.sandbox) args.push('--sandbox');
  if (effort && !fixedEffort({ ...model, provider: 'agy' })) args.push('--effort', effort);
  return args;
}

function runAgy(model, { task, cwd, mode, effort, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(model.command || 'agy', agyArgs(model, task, mode, effort), { cwd, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => reject(e.code === 'ENOENT'
      ? new Error('agy is not installed (curl -fsSL https://antigravity.google/cli/install.sh | bash), then run `agy login`')
      : e));
    child.on('close', (code) => {
      let j; try { j = JSON.parse(out); } catch { j = null; }
      const ok = j && j.status === 'SUCCESS' && code === 0;
      // Only a failed run can be a login problem. The model's own answer (j.response) must never be scanned:
      // a good answer may well say "the user is not signed in".
      if (!ok && /authentication required|not signed in|please (log|sign) ?in/i.test(`${err}\n${j ? j.error || '' : out}`)) {
        return reject(new Error('agy is not signed in: run `agy login` once (opens your browser; Google account SSO works)'));
      }
      if (!j) return reject(new Error(`agy exited ${code} without JSON: ${(err || out).slice(0, 400)}`));
      const u = j.usage || {};
      resolve({
        text: j.response || '', turns: j.num_turns,
        usage: normUsage({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_tokens, thinking: u.thinking_tokens }),
        isError: !ok, error: ok ? undefined : (j.error || `agy status ${j.status}, exit ${code}`),
        notes: err.trim().slice(0, 500) || undefined,
      });
    });
  });
}

// copilot: `--available-tools` is the hard tool set (no shell and no sub-agents outside exec mode). `grep` is left out
// on purpose: it searches files that the read deny rules block, so it would leak secrets.
const COPILOT_TOOLS = { read: 'view,glob', edit: 'view,glob,create,edit', exec: 'view,glob,create,edit,bash,read_bash,write_bash,stop_bash,list_bash' };
const COPILOT_ALLOW = { read: [], edit: ['write'], exec: ['write', 'shell'] };

function copilotArgs(model, mode, usageFile, effort) {
  const args = ['--output-format', 'json', '--no-ask-user', '--no-auto-update', '--no-custom-instructions',
    '--disable-builtin-mcps', '--disallow-temp-dir', `--available-tools=${COPILOT_TOOLS[mode]}`,
    ...COPILOT_ALLOW[mode].map((t) => `--allow-tool=${t}`),
    ...tools.SECRET_GLOBS.map((g) => `--deny-tool=read(${g})`),
    ...(mode === 'read' ? [] : [...tools.SECRET_GLOBS, ...tools.WRITE_GLOBS].map((g) => `--deny-tool=write(${g})`))];
  if (model.model && model.model !== 'auto') args.push(`--model=${model.model}`);
  if (effort) args.push(`--reasoning-effort=${effort}`);
  if (usageFile) args.push('--usage-output-file', usageFile);
  return args;
}

// These variables widen permissions whatever the flags say, so the child never inherits them.
function copilotEnv() {
  const env = { ...process.env };
  delete env.COPILOT_ALLOW_ALL;
  delete env.COPILOT_ASSISTED_APPROVAL;
  return env;
}

function readCopilotUsage(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = { input: 0, output: 0, cache_read: 0, cache_write: 0, thinking: 0 };
    for (const { usage: u = {} } of Object.values(j.modelMetrics || {})) {
      // copilot's inputTokens includes the cached ones; the ledger counts them separately
      t.input += Math.max(0, (u.inputTokens || 0) - (u.cacheReadTokens || 0) - (u.cacheWriteTokens || 0));
      t.output += u.outputTokens || 0;
      t.cache_read += u.cacheReadTokens || 0;
      t.cache_write += u.cacheWriteTokens || 0;
      t.thinking += u.reasoningTokens || 0;
    }
    return { usage: normUsage(t), premium: j.totalPremiumRequestCost };
  } catch { return { usage: {} }; }
}

const COPILOT_LOGIN = /no authentication information|not (logged|signed) in|authentication (required|failed)|copilot login/i;

// The task goes over stdin, so it is never parsed as a flag and does not show in the process list.
function runCopilot(model, { task, cwd, mode, effort, signal }) {
  return new Promise((resolve, reject) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-copilot-'));
    const usageFile = path.join(tmp, 'usage.json');
    const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
    const child = spawn(model.command || 'copilot', copilotArgs(model, mode, usageFile, effort), { cwd, env: copilotEnv(), stdio: ['pipe', 'pipe', 'pipe'], signal });
    let out = '', err = '', timedOut = false;
    const limit = model.timeoutMs || 15 * 60_000;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, limit);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => { /* child exited early (EPIPE): its exit code tells the story */ });
    child.on('error', (e) => { clearTimeout(timer); cleanup(); reject(e.code === 'ENOENT' ? new Error('copilot is not installed (brew install --cask copilot-cli)') : e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const { usage, premium } = readCopilotUsage(usageFile);
      cleanup();
      if (timedOut) return reject(new Error(`copilot timed out after ${Math.round(limit / 60000)} min`));
      let text = '', turns = 0, result;
      for (const line of out.split('\n')) {
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'assistant.turn_start') turns++;
        if (ev.type === 'assistant.message' && ev.data && ev.data.content) text = ev.data.content;
        if (ev.type === 'result') result = ev;
      }
      const ok = code === 0 && result && result.exitCode === 0 && !!text;
      if (!ok && COPILOT_LOGIN.test(err)) return reject(new Error('copilot is not signed in: run `copilot login` (or `gh auth login`)'));
      if (!ok && !text) return reject(new Error(`copilot exited ${code}: ${(err.trim() || 'no reply').slice(0, 500)}`));
      resolve({ text, turns, usage, isError: !ok, notes: premium ? `premium requests: ${premium}` : undefined });
    });
    child.stdin.end(task);
  });
}

// The models this account may use, asked over the Agent Client Protocol (no prompt is sent, so it costs nothing).
function copilotModels(command, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command || 'copilot', ['--acp', '--no-auto-update', '--disable-builtin-mcps'], { env: copilotEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', err = '', done = false;
    const finish = (e, v) => { if (done) return; done = true; clearTimeout(timer); child.kill(); e ? reject(e) : resolve(v); };
    const fail = (msg) => finish(new Error(COPILOT_LOGIN.test(msg) ? 'not signed in: run `copilot login` (or `gh auth login`)' : `copilot: ${msg.trim().slice(0, 200)}`));
    const timer = setTimeout(() => finish(new Error('copilot did not list its models in time')), timeoutMs);
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish(e.code === 'ENOENT' ? new Error('copilot is not installed (brew install --cask copilot-cli)') : e));
    child.on('close', (code) => fail(err || `exited ${code} without listing models`));
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.error) return fail(m.error.message || 'request failed');
        if (m.id === 1) send(2, 'session/new', { cwd: os.homedir(), mcpServers: [] });
        if (m.id === 2) return finish(null, (m.result && m.result.models && m.result.models.availableModels) || []);
      }
    });
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

module.exports = { runCopilot, copilotArgs, copilotModels, COPILOT_TOOLS, postJson, getJson, openaiChat, runClaudeCli, claudeArgs, claudeEnv, runAgy, agyArgs, fixedEffort, resolveKey, normUsage, CLAUDE_TOOLS, claudeDeny };
