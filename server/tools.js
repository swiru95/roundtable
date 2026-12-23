'use strict';
// Tools a subagent may call (own tool loop, used for OpenAI-compatible models). Everything is confined to `root`.
// Modes: read  = read_file / list_dir / grep
//        edit  = read + write_file / replace_in_file
//        exec  = edit + run_command   (needs allowExec on the model AND mode "exec";
//                NOT a sandbox: the command runs as you, cwd is only the starting directory)
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const registry = require('./registry');

const MAX_READ = 200_000;
const MAX_OUT = 20_000;
const MAX_GREP_FILE = 1_000_000;

// ---- path policy ------------------------------------------------------------------------------
// One list feeds both our own filter and the deny rules handed to `claude` (see providers.js), so they cannot drift.
// Globs match a whole path or any trailing part of it: `*.pem` matches `a/b/x.pem`, `.kube/**` matches `x/.kube/y`.
const SECRET_GLOBS = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.kdbx',
  '*id_rsa*', '*id_ecdsa*', '*id_ed25519*', '*id_dsa*', '*_rsa',
  'kubeconfig', '*.kubeconfig', '.kube/**', '.ssh/**', '.aws/**', '.gnupg/**', '.docker/config.json',
  '.npmrc', '.netrc', '.pgpass', '.git-credentials', 'credentials', 'credentials.*',
  '*.tfstate', '*.tfstate.*', '*.tfvars', '*.token',
  '*secret*.json', '*secret*.yaml', '*secret*.yml', '*secret*.txt',
];
// Files whose content later executes or changes what runs: never writable by a subagent.
const WRITE_GLOBS = ['.git/**', '.claude/**', '.vscode/**', '.idea/**', '.husky/**', '.mcp.json', '.envrc', '*.code-workspace'];

function globToRe(g) {
  const body = g.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+^${}()|[\]\\?]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp(`(^|/)${body}$`, 'i');
}
const SECRET_RES = SECRET_GLOBS.map(globToRe);
const WRITE_RES = WRITE_GLOBS.map(globToRe);
const posix = (p) => p.split(path.sep).join('/');
const isSecret = (p) => SECRET_RES.some((re) => re.test(posix(p)));
const isProtectedWrite = (p) => isSecret(p) || WRITE_RES.some((re) => re.test(posix(p)));

function confine(root, p) {
  const abs = path.resolve(root, p || '.');
  // resolve symlinks on the deepest existing ancestor so a link cannot point outside root
  // lstat, not existsSync: a link to a file that does not exist yet is still a link, and writing through it would
  // create that file wherever it points.
  const present = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
  let probe = abs;
  while (!present(probe) && probe !== path.dirname(probe)) probe = path.dirname(probe);
  let real;
  try { real = fs.realpathSync(probe); } catch { throw new Error(`path escapes the working directory: ${p} goes through a broken symlink`); }
  const realRoot = fs.realpathSync(root);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw new Error(`path escapes the working directory: ${p}`);
  }
  return abs;
}

// Every name a file is known by: as written, and after following symlinks (a link called notes.txt -> .env is .env).
function names(root, abs) {
  const out = [path.relative(root, abs)];
  try { out.push(path.relative(fs.realpathSync(root), fs.realpathSync(abs))); } catch { /* does not exist yet */ }
  return out;
}
function guardRead(root, p) {
  const abs = confine(root, p);
  if (names(root, abs).some(isSecret)) throw new Error(`refused: ${p} looks like a secrets file`);
  return abs;
}
function guardWrite(root, p) {
  const abs = confine(root, p);
  if (names(root, abs).some(isProtectedWrite)) throw new Error(`refused: ${p} is not allowed to be written (secrets, VCS/editor/agent config, hooks)`);
  let real = abs; try { real = fs.realpathSync(abs); } catch { /* new file */ }
  // Roundtable's own files: the config (and its .bak-/.tmp siblings) and the whole state directory.
  const ownFile = real === registry.CONFIG_PATH || real.startsWith(registry.CONFIG_PATH + '.');
  if (ownFile || real === registry.STATE_DIR || real.startsWith(registry.STATE_DIR + path.sep)) throw new Error('refused: Roundtable\'s own config/state is not writable');
  return abs;
}

// ---- tool specs -------------------------------------------------------------------------------
const SPECS = {
  read_file: {
    description: 'Read a UTF-8 text file. Returns the content (truncated if very large).',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    min: 'read',
  },
  list_dir: {
    description: 'List a directory (names; directories end with /).',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'default "."' } } },
    min: 'read',
  },
  grep: {
    description: 'Search file contents with a regular expression (recursive, skips .git and node_modules).',
    parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
    min: 'read',
  },
  write_file: {
    description: 'Create or overwrite a file with the given content.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    min: 'edit',
  },
  replace_in_file: {
    description: 'Replace one exact occurrence of old_text with new_text in a file. Fails if old_text is missing or not unique.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] },
    min: 'edit',
  },
  run_command: {
    description: 'Run a shell command in the working directory (60 s timeout). Returns exit code, stdout, stderr.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    min: 'exec',
  },
};
const RANK = { read: 0, edit: 1, exec: 2 };

function specsFor(mode) {
  return Object.entries(SPECS)
    .filter(([, s]) => RANK[s.min] <= RANK[mode])
    .map(([name, s]) => ({ type: 'function', function: { name, description: s.description, parameters: s.parameters } }));
}

function clip(s, n = MAX_OUT) {
  return s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s;
}

// Symlinks are neither isFile() nor isDirectory() on a Dirent, so the walk never follows them.
function walk(dir, out, limit) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= limit) return;
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out, limit);
    else if (e.isFile()) out.push(p);
  }
}

function sh(root, command, signal) {
  return new Promise((resolve) => execFile('sh', ['-c', command], { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 << 20, signal },
    (err, stdout, stderr) => resolve(clip(`exit=${err ? (err.code ?? err.signal ?? 'error') : 0}\n--- stdout\n${stdout || ''}\n--- stderr\n${stderr || ''}`))));
}

async function run(root, mode, name, args, touched, signal) {
  const spec = SPECS[name];
  if (!spec || RANK[spec.min] > RANK[mode]) throw new Error(`tool "${name}" is not available in mode "${mode}"`);
  switch (name) {
    case 'read_file': {
      const p = guardRead(root, args.path);
      return clip(fs.readFileSync(p, 'utf8'), MAX_READ);
    }
    case 'list_dir': {
      const p = confine(root, args.path || '.');
      return fs.readdirSync(p, { withFileTypes: true }).map((e) => e.name + (e.isDirectory() ? '/' : '')).join('\n') || '(empty)';
    }
    case 'grep': {
      const p = confine(root, args.path || '.');
      const re = new RegExp(args.pattern);
      const files = [];
      if (fs.statSync(p).isDirectory()) walk(p, files, 5000);
      else { guardRead(root, args.path); files.push(p); }
      const hits = [];
      for (const f of files) {
        if (names(root, f).some(isSecret)) continue;
        let txt; try { if (fs.statSync(f).size > MAX_GREP_FILE) continue; txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
        if (txt.includes('\0')) continue;
        txt.split('\n').forEach((line, i) => { if (hits.length < 200 && re.test(line)) hits.push(`${path.relative(root, f)}:${i + 1}: ${line.slice(0, 300)}`); });
      }
      return hits.join('\n') || 'no matches';
    }
    case 'write_file': {
      const p = guardWrite(root, args.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, args.content);
      touched.add(path.relative(root, p));
      return `wrote ${args.content.length} chars to ${args.path}`;
    }
    case 'replace_in_file': {
      const p = guardWrite(root, args.path);
      const txt = fs.readFileSync(p, 'utf8');
      const n = txt.split(args.old_text).length - 1;
      if (n !== 1) throw new Error(`old_text occurs ${n} times (need exactly 1)`);
      fs.writeFileSync(p, txt.replace(args.old_text, () => args.new_text));
      touched.add(path.relative(root, p));
      return `edited ${args.path}`;
    }
    case 'run_command': return sh(root, args.command, signal);
    default: throw new Error(`unknown tool ${name}`);
  }
}

module.exports = { specsFor, run, confine, isSecret, isProtectedWrite, SECRET_GLOBS, WRITE_GLOBS, RANK };
