'use strict';
// Three provider kinds:
//   openai     any OpenAI-compatible /chat/completions endpoint (llama.cpp, Ollama, vLLM, ...).
//              Runs our own tool loop (server/agent.js), so the path policy in tools.js applies.
//   claude-cli `claude -p --model X`: a full Claude Code agent on your Claude subscription login.
//   agy        `agy -p`: Google Antigravity CLI on your Google account login (Gemini subscription).
//   Both CLIs do their own sign-in and keep their own credentials; Roundtable never sees a token.
const fs = require('fs');
const http = require('http');
const https = require('https');
const { spawn, execFile } = require('child_process');

const tools = require('./tools');

// `claude` is given exactly the tools its mode needs (--tools: others do not exist, so no Bash and no Agent in read
// mode; a plain --allowedTools only pre-approves and left both usable). Its own Read/Edit/Write get the same deny
// rules as our tool loop, generated from the same lists.
const CLAUDE_TOOLS = { read: 'Read,Grep,Glob', edit: 'Read,Grep,Glob,Edit,Write', exec: 'Read,Grep,Glob,Edit,Write,Bash' };
const claudeDeny = (mode) => [
  ...tools.SECRET_GLOBS.map((g) => `Read(**/${g})`),
  ...(mode === 'read' ? [] : [...tools.SECRET_GLOBS, ...tools.WRITE_GLOBS].flatMap((g) => [`Edit(**/${g})`, `Write(**/${g})`])),
].join(',');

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
function runClaudeCli(model, { task, system, cwd, mode, signal, onLog }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--model', model.model, '--output-format', 'json',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--tools', CLAUDE_TOOLS[mode], '--allowedTools', CLAUDE_TOOLS[mode], '--disallowedTools', claudeDeny(mode),
      '--disable-slash-commands', '--no-session-persistence'];
    if (system) args.push('--append-system-prompt', system);
    const child = spawn(model.command || 'claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], signal });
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
        const u = j.usage || {};
        resolve({ text: j.result ?? out, turns: j.num_turns, cost_usd: j.total_cost_usd,
          usage: normUsage({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens }), isError: !!j.is_error });
      } catch { resolve({ text: out.trim(), usage: {}, isError: code !== 0 }); }
    });
    child.stdin.end(task);
  });
}

// agy modes: read -> plan (read-only tools; anything needing approval is soft-denied headless),
// edit -> accept-edits, exec -> approve everything (only reachable with allowExec).
function agyArgs(model, task, mode) {
  const args = [`--prompt=${task}`, '--output-format', 'json', '--print-timeout', model.timeout || '15m'];
  if (model.model && model.model !== 'default') args.push('--model', model.model);
  if (mode === 'read') args.push('--mode', 'plan');
  else if (mode === 'edit') args.push('--mode', 'accept-edits');
  else args.push('--dangerously-skip-permissions');
  if (model.sandbox) args.push('--sandbox');
  return args;
}

function runAgy(model, { task, cwd, mode, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(model.command || 'agy', agyArgs(model, task, mode), { cwd, stdio: ['ignore', 'pipe', 'pipe'], signal });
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

module.exports = { postJson, getJson, openaiChat, runClaudeCli, runAgy, agyArgs, resolveKey, normUsage, CLAUDE_TOOLS, claudeDeny };
