'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const registry = require('./server/registry');
const agent = require('./server/agent');
const usage = require('./server/usage');
const discover = require('./server/discover');
const { openaiChat } = require('./server/providers');

const SERVER = path.join(__dirname, 'server', 'mcp-server.js');

// Inside the extension host process.execPath is VS Code's own binary, not node. Prefer a real node from PATH;
// otherwise run VS Code's binary as node.
function nodeCommand() {
  try {
    const n = require('child_process').execFileSync('sh', ['-c', 'command -v node'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (n) return { command: n, env: {} };
  } catch { /* fall through */ }
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}
const STALE_MS = 6 * 3600 * 1000;

// Hand-written models (Add Model…). Everything else is discovered from the signed-in accounts.
const PRESETS = {
  'Ollama (local)': (m) => ({ provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: m || 'qwen2.5-coder:14b', description: 'Local Ollama' }),
  'llama.cpp / vLLM / any OpenAI-compatible': (m, url) => ({ provider: 'openai', baseUrl: url, model: m, description: 'Local OpenAI-compatible server' }),
  'Claude (a specific model id)': (m) => ({ provider: 'claude-cli', model: m || 'sonnet', description: 'Claude through the claude CLI' }),
  'GitHub Copilot (a specific model id)': (m) => ({ provider: 'copilot-cli', model: m || 'auto', description: 'GitHub Copilot CLI' }),
  'Gemini (a specific agy model slug)': (m) => ({ provider: 'agy', model: m || 'default', description: 'Gemini through agy' }),
};
const SOURCE_TITLE = { claude: 'Claude', gemini: 'Gemini (Antigravity)', copilot: 'GitHub Copilot', custom: 'Custom models' };

const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

// The panel is narrow and the group row already says Claude / Gemini: keep the part that tells models apart.
//   "Claude Opus (alias, always the newest)" -> "Opus (newest)"      "Gemini Hydrogen (XHigh)" -> "Hydrogen · XHigh"
//   "Claude Fable 5.2 (latest)" -> "Fable 5.2"                         "agy default (whatever Google picks)" -> "agy default"
const shortLabel = (l) => l
  .replace(/^(Claude|Gemini) /, '')
  .replace(/ \(alias, always the newest\)$/, ' (newest)')
  .replace(/ \(latest\)$/, '')
  .replace(/ \((High|XHigh|Medium|Low)\)$/i, ' · $1')
  .replace(/ \(whatever Google picks\)$/, '');

// ---- tree ------------------------------------------------------------------------------------
class Tree {
  constructor() { this._e = new vscode.EventEmitter(); this.onDidChangeTreeData = this._e.event; }
  refresh() { this._e.fire(); }
  getTreeItem(n) { return n; }

  getChildren(el) {
    if (!el) {
      this.u = usage.summarize(); // once per redraw; every row below reads this snapshot
      return [
        Object.assign(new vscode.TreeItem('Models', vscode.TreeItemCollapsibleState.Expanded), { kind: 'models', iconPath: new vscode.ThemeIcon('server') }),
        Object.assign(new vscode.TreeItem('Token usage', vscode.TreeItemCollapsibleState.Expanded), { kind: 'usage', iconPath: new vscode.ThemeIcon('graph') }),
        Object.assign(new vscode.TreeItem('Agents', vscode.TreeItemCollapsibleState.Expanded), { kind: 'agents', iconPath: new vscode.ThemeIcon('robot') }),
      ];
    }
    if (el.kind === 'models') return this.sources();
    if (el.kind === 'source') return this.sourceChildren(el);
    if (el.kind === 'older') return el.models.map((m) => this.modelItem(m));
    if (el.kind === 'usage') return this.usageRoots();
    if (el.kind === 'period') return this.periodRows(el);
    if (el.kind === 'agents') return this.agents();
    return [];
  }

  sources() {
    const all = registry.listAll();
    if (!all.length) return [Object.assign(new vscode.TreeItem('Nothing yet. Sign in (Roundtable: Sign In / Check Logins) and refresh.'), {})];
    const disc = registry.loadDiscovered();
    const groups = new Map();
    for (const m of all) (groups.get(m.source) || groups.set(m.source, []).get(m.source)).push(m);
    const gone = registry.missingEnabled();
    const warn = gone.length ? [Object.assign(new vscode.TreeItem(`⚠ ${gone.length} ticked model${gone.length === 1 ? ' is' : 's are'} no longer offered`), {
      iconPath: new vscode.ThemeIcon('warning'), tooltip: `${gone.join(', ')}\nThe account or server stopped listing them (renamed or retired, or filtered out by include/exclude). They are ignored until they return.` })] : [];
    return warn.concat([...groups.entries()].map(([src, models]) => {
      const d = disc[src];
      const it = new vscode.TreeItem(SOURCE_TITLE[src] || src, vscode.TreeItemCollapsibleState.Expanded);
      it.kind = 'source'; it.models = models;
      const on = models.filter((m) => m.enabled).length;
      if (d && !d.ok) {
        it.iconPath = new vscode.ThemeIcon('warning');
        it.description = `⚠ ${d.error}`;
        it.tooltip = `${d.error}\nShowing the last known list (${ago(d.fetched)}). Sign in, then refresh.`;
        it.command = { command: 'roundtable.checkLogins', title: 'Sign in' };
      } else {
        it.iconPath = new vscode.ThemeIcon(src === 'custom' ? 'edit' : 'verified');
        it.description = `${on} of ${models.length} on${d ? ' · updated ' + ago(d.fetched) : ''}`;
      }
      return it;
    }));
  }

  sourceChildren(el) {
    const cur = el.models.filter((m) => !m.older), old = el.models.filter((m) => m.older);
    const items = cur.map((m) => this.modelItem(m));
    if (old.length) {
      const o = new vscode.TreeItem(`Older versions (${old.length})`, vscode.TreeItemCollapsibleState.Collapsed);
      o.kind = 'older'; o.models = old; o.iconPath = new vscode.ThemeIcon('history');
      items.push(o);
    }
    return items;
  }

  modelItem(m) {
    const it = new vscode.TreeItem(m.label && m.discovered ? shortLabel(m.label) : m.name);
    it.kind = 'model'; it.modelName = m.name;
    it.checkboxState = m.enabled ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    const today = this.u.periods.today[m.name];
    it.description = [m.name, m.latest ? 'latest' : '', m.default ? 'default' : '', today ? `${usage.fmt(today.input + today.output)} tok today` : ''].filter(Boolean).join(' · ');
    it.tooltip = new vscode.MarkdownString(`**${m.name}**\n\n${m.description || ''}${m.enabled && !m.ready ? `\n\n⚠ ${m.problem || 'missing ' + m.missing_env}` : ''}${m.group ? `\n\nShares a server with other models in group \`${m.group}\`: they run one model at a time.` : ''}`);
    it.iconPath = new vscode.ThemeIcon(m.enabled && !m.ready ? 'warning' : m.enabled ? 'pass' : 'circle-outline');
    return it;
  }

  usageRoots() {
    const u = this.u;
    const mk = (id, label, icon, state) => {
      const it = new vscode.TreeItem(label, state);
      it.kind = 'period'; it.period = id; it.iconPath = new vscode.ThemeIcon(icon);
      it.description = usage.oneLine(u.totals[id]);
      it.tooltip = u.note + (u.totals[id].cost_usd ? `\nAPI-equivalent cost: $${u.totals[id].cost_usd}` : '');
      return it;
    };
    return [mk('today', 'Today', 'calendar', vscode.TreeItemCollapsibleState.Expanded),
      mk('last_7_days', 'Last 7 days', 'history', vscode.TreeItemCollapsibleState.Collapsed),
      mk('all_time', 'All time', 'database', vscode.TreeItemCollapsibleState.Collapsed)];
  }

  periodRows(el) {
    const per = this.u.periods[el.period];
    const rows = Object.entries(per).sort((a, b) => (b[1].input + b[1].output) - (a[1].input + a[1].output));
    if (!rows.length) return [Object.assign(new vscode.TreeItem('no subagent runs'), {})];
    return rows.map(([model, t]) => {
      const it = new vscode.TreeItem(model);
      it.description = usage.oneLine(t);
      it.tooltip = `input ${t.input} · output ${t.output} · cached ${t.cache_read} · cache-write ${t.cache_write} · thinking ${t.thinking}${t.cost_usd ? `\nAPI-equivalent cost $${t.cost_usd} (subscriptions are not billed per token)` : ''}`;
      it.iconPath = new vscode.ThemeIcon('symbol-number');
      return it;
    });
  }

  agents() {
    return agent.listAll().slice(0, 30).map((r) => {
      const it = new vscode.TreeItem(`${r.id} · ${r.model}`);
      const tok = r.usage ? ` · ${usage.fmt((r.usage.input || 0) + (r.usage.output || 0))} tok` : '';
      it.description = `${r.status}${r.status === 'running' ? ` (turn ${r.turns})` : ''}${tok} — ${r.task.replace(/\s+/g, ' ').slice(0, 50)}`;
      it.iconPath = new vscode.ThemeIcon({ running: 'sync~spin', queued: 'clock', done: 'pass', failed: 'error', cancelled: 'circle-slash', refused: 'circle-slash', incomplete: 'warning' }[r.status] || 'question');
      it.command = { command: 'roundtable.showAgent', title: 'Show', arguments: [r.id] };
      return it;
    });
  }
}

// ---- helpers ---------------------------------------------------------------------------------
async function pickModel(placeHolder, filter = () => true, source = () => registry.list()) {
  const ms = source().filter(filter);
  if (!ms.length) { vscode.window.showWarningMessage('No models available. Sign in and tick some in the Roundtable sidebar.'); return; }
  const p = await vscode.window.showQuickPick(ms.map((m) => ({
    label: m.name, description: `${m.provider} · ${m.model}`, detail: m.ready ? m.description : `⚠ ${m.problem || 'missing env ' + m.missing_env}`,
  })), { placeHolder });
  return p && p.label;
}

function mutate(fn) { const cfg = registry.load(); fn(cfg); registry.save(cfg); }

async function addModel() {
  const kind = await vscode.window.showQuickPick(Object.keys(PRESETS), { placeHolder: 'Hand-written model (Claude, Gemini and Copilot models are discovered automatically)' });
  if (!kind) return;
  const model = await vscode.window.showInputBox({ prompt: 'Model id as the provider knows it', ignoreFocusOut: true });
  if (!model) return;
  let url;
  if (kind.startsWith('llama')) {
    url = await vscode.window.showInputBox({ prompt: 'Base URL ending in /v1', value: 'http://localhost:8080/v1', ignoreFocusOut: true });
    if (!url) return;
  }
  const name = await vscode.window.showInputBox({ prompt: 'Name the main model will use to pick it', value: model.replace(/[^\w.-]+/g, '-'), ignoreFocusOut: true });
  if (!name) return;
  if (registry.load().models[name] && (await vscode.window.showWarningMessage(`"${name}" exists. Overwrite?`, { modal: true }, 'Overwrite')) !== 'Overwrite') return;
  const entry = PRESETS[kind](model, url);
  if (kind.startsWith('llama')) {
    const env = await vscode.window.showInputBox({ prompt: 'Only if your LAN server demands a key: env var holding it (empty = none)', ignoreFocusOut: true });
    if (env) entry.apiKeyEnv = env;
  }
  mutate((c) => { c.models[name] = entry; if (!c.default) c.default = name; });
  vscode.window.showInformationMessage(`Added "${name}".`);
}

async function showAgent(id) {
  const r = agent.read(id);
  if (!r) return;
  const u = r.usage ? Object.entries(r.usage).map(([k, v]) => `${k} ${v}`).join(' · ') : 'n/a';
  const md = [`# Agent ${r.id} — ${r.model} (${r.status})`, '', `cwd: \`${r.cwd}\`  mode: \`${r.mode}\`  turns: ${r.turns}  tokens: ${u}${r.cost_usd ? `  API-equivalent: $${r.cost_usd}` : ''}`,
    r.files_changed && r.files_changed.length ? `\nFiles changed: ${r.files_changed.map((f) => '`' + f + '`').join(', ')}` : '',
    '', '## Task', '', r.task, '', '## Result', '', r.result || r.error || '(running…)'].join('\n');
  vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: md }), { preview: true });
}

async function showUsage() {
  const u = usage.summarize();
  const row = (name, t) => `| ${name} | ${t.agents} | ${t.input} | ${t.output} | ${t.cache_read} | ${t.thinking} | ${t.cost_usd ? '$' + t.cost_usd : ''} |`;
  const md = ['# Roundtable token usage', '', `_${u.note}_`, ''];
  for (const [id, title] of [['today', 'Today'], ['last_7_days', 'Last 7 days'], ['all_time', 'All time']]) {
    md.push(`## ${title}`, '', '| model | agents | input | output | cached input | thinking | API-equiv. cost |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const [m, t] of Object.entries(u.periods[id]).sort()) md.push(row(m, t));
    md.push(row('**total**', u.totals[id]), '');
  }
  vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: md.join('\n') }), { preview: true });
}

function activate(ctx) {
  const tree = new Tree();
  const view = vscode.window.createTreeView('roundtable.tree', { treeDataProvider: tree });
  ctx.subscriptions.push(view);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  status.command = 'roundtable.pickDefault';
  const redraw = () => {
    tree.refresh();
    try {
      const c = registry.load(), t = usage.summarize().totals.today;
      const on = registry.list().length;
      status.text = `$(type-hierarchy-sub) ${on} on${t.agents ? ' · ' + usage.fmt(t.input + t.output) + ' tok' : ''}`;
      status.tooltip = `Roundtable: ${on} models enabled, default ${c.default || '(first enabled)'}.\nToday: ${usage.oneLine(t)}\nClick to choose the default subagent model.`;
    } catch (e) { status.text = '$(warning) Roundtable'; status.tooltip = String(e.message); }
    status.show();
  };
  ctx.subscriptions.push(status);

  // First run: make "sign in, then tick" work with no hand-written JSON.
  try { agent.prune(); } catch { /* housekeeping */ }
  try { registry.ensureSources(); } catch (e) { vscode.window.showWarningMessage(`Roundtable: ${e.message}`); }
  redraw();

  const refreshModels = async (quiet) => {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Roundtable: fetching models…' }, async () => {
      try {
        const d = await discover.discoverAll();
        const bad = Object.entries(d).filter(([, v]) => !v.ok);
        if (bad.length && !quiet) vscode.window.showWarningMessage(`Roundtable: ${bad.map(([n, v]) => `${n}: ${v.error}`).join(' · ')}`);
      } catch (e) { if (!quiet) vscode.window.showErrorMessage(`Roundtable: ${e.message}`); }
    });
    redraw();
  };
  const disc = registry.loadDiscovered();
  const srcs = Object.keys(registry.load().sources || {});
  if (srcs.some((n) => !disc[n] || Date.now() - Date.parse(disc[n].fetched) > STALE_MS)) refreshModels(true);

  // Checkbox = enable/disable. This is the whole "pick the models I use" UI.
  ctx.subscriptions.push(view.onDidChangeCheckboxState((e) => {
    for (const [node, state] of e.items) if (node.modelName) registry.setEnabled(node.modelName, state === vscode.TreeItemCheckboxState.Checked);
    redraw();
  }));

  // Watch the config dir and the state dir (agents + discovery cache are written by other processes).
  let t;
  const kick = () => { clearTimeout(t); t = setTimeout(redraw, 300); };
  for (const dir of [path.dirname(registry.CONFIG_PATH), agent.AGENTS_DIR, registry.STATE_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
    try { const w = fs.watch(dir, kick); ctx.subscriptions.push({ dispose: () => w.close() }); } catch { /* best effort */ }
  }

  // After you close a login terminal, re-fetch: the models appear without another click.
  const loginTerms = new Set();
  ctx.subscriptions.push(vscode.window.onDidCloseTerminal((term) => { if (loginTerms.delete(term)) refreshModels(false); }));

  const reg = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('roundtable.refresh', redraw);
  reg('roundtable.refreshModels', () => refreshModels(false));
  reg('roundtable.showUsage', showUsage);
  reg('roundtable.addModel', addModel);
  reg('roundtable.showAgent', showAgent);
  reg('roundtable.openConfig', async () => {
    if (!fs.existsSync(registry.CONFIG_PATH)) registry.save({ default: null, models: {} });
    vscode.window.showTextDocument(await vscode.workspace.openTextDocument(registry.CONFIG_PATH));
  });
  reg('roundtable.pickDefault', async () => {
    const n = await pickModel('Default model for spawn_agent when none is named', (m) => m.enabled);
    if (n) { mutate((c) => { c.default = n; }); redraw(); }
  });
  reg('roundtable.chooseModels', async () => {
    const all = registry.listAll();
    const items = [];
    let last;
    for (const m of all) {
      if (m.source !== last) { items.push({ label: SOURCE_TITLE[m.source] || m.source, kind: vscode.QuickPickItemKind.Separator }); last = m.source; }
      items.push({ label: m.discovered ? m.label || m.name : m.name, description: m.name + (m.older ? ' · older' : ''), picked: m.enabled, name: m.name });
    }
    const picked = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: 'Tick the models you use' });
    if (!picked) return;
    const want = new Set(picked.map((p) => p.name));
    for (const m of all) if (m.enabled !== want.has(m.name)) registry.setEnabled(m.name, want.has(m.name));
    redraw();
  });
  reg('roundtable.removeModel', async () => {
    const n = await pickModel('Remove which hand-written model?', (m) => m.source === 'custom', () => registry.listAll());
    if (!n) return;
    if ((await vscode.window.showWarningMessage(`Remove "${n}" from models.json? (a backup is kept)`, { modal: true }, 'Remove')) !== 'Remove') return;
    mutate((c) => { delete c.models[n]; if (c.default === n) c.default = null; });
    redraw();
  });
  reg('roundtable.checkLogins', async () => {
    const run = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 20000 }, (err) => res(err ? (err.code === 'ENOENT' ? 'missing' : 'no') : 'yes')));
    const [claude, agy, copilot] = await Promise.all([run('claude', ['auth', 'status']), run('agy', ['login', '--status']),
      discover.discoverOne('copilot', { provider: 'copilot-cli' }).then(() => 'yes', (e) => (/not installed/.test(e.message) ? 'missing' : 'no'))]);
    const label = { yes: 'signed in', no: 'NOT signed in', missing: 'not installed' };
    const pick = await vscode.window.showInformationMessage(`Claude: ${label[claude]} · Gemini (agy): ${label[agy]} · Copilot: ${label[copilot]}`,
      ...(claude === 'no' ? ['Sign in to Claude'] : []), ...(agy === 'no' ? ['Sign in to Gemini'] : []), ...(agy === 'missing' ? ['Install agy'] : []), ...(copilot === 'no' ? ['Sign in to Copilot'] : []));
    const term = (name, cmd) => { const tm = vscode.window.createTerminal(name); loginTerms.add(tm); tm.show(); tm.sendText(cmd + '; echo; echo "Done. Close this terminal to fetch the models."'); };
    if (pick === 'Sign in to Claude') term('Claude login', 'claude auth login');
    if (pick === 'Sign in to Gemini') term('Gemini login', 'agy login');
    if (pick === 'Sign in to Copilot') term('Copilot login', 'copilot login');
    if (pick === 'Install agy') vscode.env.openExternal(vscode.Uri.parse('https://antigravity.google/docs/getting-started?tab=cli'));
    if (claude === 'yes' || agy === 'yes' || copilot === 'yes') refreshModels(true);
  });
  reg('roundtable.testModel', async () => {
    const n = await pickModel('Test which model?', (m) => m.enabled);
    if (!n) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Testing ${n}…` }, async () => {
      try {
        const m = registry.resolve(n);
        const cwd = (vscode.workspace.workspaceFolders || [{ uri: { fsPath: process.cwd() } }])[0].uri.fsPath;
        const { promise } = agent.start({ model: n, task: 'Reply with the single word: pong', mode: 'read', max_turns: 2, cwd });
        const rec = await promise;
        rec.status === 'done' ? vscode.window.showInformationMessage(`${n} replied: ${String(rec.result).slice(0, 80)}`) : vscode.window.showErrorMessage(`${n}: ${rec.error || rec.status}`);
        void m;
      } catch (e) { vscode.window.showErrorMessage(`${n}: ${e.message}`); }
    });
  });
  reg('roundtable.installClaudeCode', () => {
    const nd = nodeCommand();
    const envArgs = Object.entries(nd.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    execFile('claude', ['mcp', 'add', '--scope', 'user', ...envArgs, 'roundtable', '--', nd.command, SERVER], (err, out, errOut) => {
      if (err) vscode.window.showErrorMessage(`claude mcp add failed: ${(errOut || err.message).slice(0, 300)}`);
      else vscode.window.showInformationMessage('Registered "roundtable" with Claude Code (user scope). Start a new Claude Code session, then ask it to call list_models.');
    });
  });

  // VS Code chat (Copilot agent mode etc.): expose the same server as an MCP server.
  if (vscode.lm && vscode.lm.registerMcpServerDefinitionProvider) {
    const changed = new vscode.EventEmitter();
    ctx.subscriptions.push(changed);
    ctx.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider('roundtable.mcp', {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: async () => {
        const cwd = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0].uri.fsPath;
        const nd = nodeCommand();
        return [new vscode.McpStdioServerDefinition('Roundtable', nd.command, [SERVER], { ...nd.env, ...(cwd ? { ROUNDTABLE_CWD: cwd } : {}) }, '0.2.0')];
      },
    }));
  }
}

function deactivate() {}
module.exports = { activate, deactivate, shortLabel };
