'use strict';
// Smoke test of extension.js against a stub of the vscode API: wiring, tree shape, checkbox -> config, commands.
// It cannot show that VS Code renders it correctly; that still needs a real window.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

test('extension: activates, builds the tree, checkbox toggles a model, usage + commands registered', async (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-ext-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  Object.assign(process.env, { ROUNDTABLE_CONFIG: path.join(dir, 'models.json'), ROUNDTABLE_STATE: path.join(dir, 'st') });
  fs.mkdirSync(path.join(dir, 'st', 'agents'), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ default: 'claude:opus', enabled: ['claude:opus'],
    sources: { claude: { provider: 'claude-cli', command: 'true' }, gemini: { provider: 'agy', command: 'true' } }, models: {} }));
  fs.writeFileSync(path.join(dir, 'st', 'discovered.json'), JSON.stringify({
    claude: { fetched: now, ok: true, models: [{ id: 'opus', name: 'opus', label: 'Claude Opus (alias)', latest: true }, { id: 'claude-opus-4-7', name: 'opus-4-7', label: 'Claude Opus 4.7', older: true }] },
    gemini: { fetched: now, ok: false, error: 'not signed in: run `agy login`', models: [{ id: 'default', name: 'default', label: 'agy default' }] },
  }));
  fs.writeFileSync(path.join(dir, 'st', 'usage.jsonl'), JSON.stringify({ id: 'a1', model: 'claude:opus', started: now, usage: { input: 1200, output: 300, cache_read: 5000 }, cost_usd: 0.02 }) + '\n');
  fs.writeFileSync(path.join(dir, 'st', 'agents', 'a1.json'), JSON.stringify({ id: 'a1', model: 'claude:opus', provider: 'claude-cli', mode: 'read', cwd: '/x', task: 'hello', status: 'done', started: now, turns: 2, usage: { input: 1200, output: 300, cache_read: 5000 }, cost_usd: 0.02 }));

  const commands = new Map(); let checkboxHandler, status = {};
  class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } }
  class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
  const vscode = {
    TreeItem, EventEmitter, ThemeIcon: class { constructor(id) { this.id = id; } }, MarkdownString: class { constructor(v) { this.value = v; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    StatusBarAlignment: { Right: 2 }, ProgressLocation: { Window: 10, Notification: 15 }, QuickPickItemKind: { Separator: -1 },
    Uri: { parse: (s) => s, file: (s) => s },
    window: {
      createTreeView: (id, o) => { vscode._provider = o.treeDataProvider; return { dispose() {}, onDidChangeCheckboxState: (h) => { checkboxHandler = h; return { dispose() {} }; } }; },
      createStatusBarItem: () => Object.assign(status, { show() {}, dispose() {} }),
      onDidCloseTerminal: () => ({ dispose() {} }), withProgress: (_o, f) => f(),
      showWarningMessage: async () => {}, showInformationMessage: async () => {}, showErrorMessage: async () => {},
    },
    workspace: { workspaceFolders: undefined },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; } },
    env: { openExternal() {} },
  };
  const orig = Module._load;
  Module._load = function (req, ...a) { return req === 'vscode' ? vscode : orig.call(this, req, ...a); };
  ctx.after(() => { Module._load = orig; });

  const ext = require('../extension.js');
  const subs = []; ext.activate({ subscriptions: subs });
  ctx.after(() => subs.forEach((s) => s.dispose && s.dispose())); // closes the fs.watch handles

  const P = vscode._provider;
  const roots = P.getChildren();
  assert.deepStrictEqual(roots.map((r) => r.label), ['Models', 'Token usage', 'Agents']);
  assert.ok(!P.getChildren(roots[0]).some((n) => /no longer offered/.test(n.label)), 'no warning when everything ticked still exists');
  const cfg0 = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')); cfg0.enabled.push('claude:retired-model'); fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(cfg0));
  assert.match(P.getChildren(roots[0])[0].label, /1 ticked model is no longer offered/);
  cfg0.enabled.pop(); fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(cfg0));
  const sources = P.getChildren(roots[0]);
  assert.deepStrictEqual(sources.map((s) => s.label), ['Claude', 'Gemini (Antigravity)']);
  assert.match(sources[1].description, /not signed in/, 'a signed-out source says so on its row');
  const claude = P.getChildren(sources[0]);
  assert.strictEqual(claude[0].checkboxState, 1, 'ticked model is checked');
  assert.strictEqual(claude[0].label, 'Opus (alias)', 'prefix dropped, group row already says Claude');
  assert.match(claude[0].description, /claude:opus.*latest.*default/);
  const { shortLabel: sl } = require('../extension.js');
  assert.deepStrictEqual(['Claude Opus (alias, always the newest)', 'Claude Fable 5.2 (latest)', 'Gemini Hydrogen (XHigh)', 'Gemini Helium (Low)', 'agy default (whatever Google picks)', 'Coder (loaded)'].map(sl),
    ['Opus (newest)', 'Fable 5.2', 'Hydrogen · XHigh', 'Helium · Low', 'agy default', 'Coder (loaded)']);
  assert.match(claude[0].description, /1\.5k tok today/);
  assert.ok(claude.some((c) => /Older versions \(1\)/.test(c.label)), 'older versions are folded away');
  const older = P.getChildren(claude.find((c) => c.kind === 'older'));
  assert.strictEqual(older[0].checkboxState, 0);

  // ticking the older model through the checkbox handler persists to models.json
  checkboxHandler({ items: [[older[0], 1]] });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).enabled, ['claude:opus', 'claude:opus-4-7']);
  checkboxHandler({ items: [[older[0], 0]] });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).enabled, ['claude:opus']);

  const usageRoots = P.getChildren(roots[1]);
  assert.match(usageRoots[0].description, /1\.2k in · 300 out · 5\.0k cached · 1 agent/);
  const rows = P.getChildren(usageRoots[0]);
  assert.strictEqual(rows[0].label, 'claude:opus');
  assert.match(P.getChildren(roots[2])[0].description, /done · 1\.5k tok/);
  assert.match(status.text, /1 on · 1\.5k tok/);

  for (const c of ['refreshModels', 'showUsage', 'chooseModels', 'checkLogins', 'pickDefault', 'testModel', 'installClaudeCode', 'addModel', 'removeModel', 'openConfig', 'showAgent']) {
    assert.ok(commands.has(`roundtable.${c}`), `command ${c} registered`);
  }
  const manifest = require('../package.json').contributes.commands.map((c) => c.command);
  for (const id of commands.keys()) assert.ok(manifest.includes(id) || id === 'roundtable.refresh', `${id} declared in package.json`);
  for (const id of manifest) assert.ok(commands.has(id), `${id} declared in package.json but has no handler`);
});
