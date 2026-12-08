import http from 'node:http';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Marked } from 'marked';
import { markedHighlight } from 'marked-highlight';
import hljs from 'highlight.js';
import { createAuth } from './auth.js';

// Each project's docs live in its own git repo, under docs/ (configurable per project).
// docs-hub keeps a bare clone of every repo listed in <DATA_DIR>/projects.json and serves
// only the files under that docs folder: nothing else in the repo is ever readable.
// Page history, old versions and per-release views all come from git.
const DATA = path.resolve(process.env.DATA_DIR || '/data');
const CONFIG = path.join(DATA, 'projects.json');
const REPOS = path.join(DATA, 'repos');
const PORT = Number(process.env.PORT) || 3000;
const TOKEN = process.env.API_TOKEN || '';
const GIT_TOKEN = process.env.GIT_TOKEN || '';
const GIT_TOKEN_HOST = process.env.GIT_TOKEN_HOST || 'github.com';
const TOKEN_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * The git token for a project: `"token": "<name>"` in projects.json picks the env var
 * GIT_TOKEN_<NAME> (upper case, "-" as "_"); without it, GIT_TOKEN. Unknown names get no token.
 */
function tokenFor(name) {
  if (!name) return GIT_TOKEN;
  return process.env[`GIT_TOKEN_${name.toUpperCase().replace(/-/g, '_')}`] || '';
}
const GITHUB_API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
// Optional GitHub token allowed to manage repo webhooks: adding a project then also adds its sync webhook.
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const SYNC_MIN = process.env.SYNC_INTERVAL_MIN === undefined ? 15 : Number(process.env.SYNC_INTERVAL_MIN);
const MAX_BODY = 1024 * 1024;
const PUBLIC = path.join(import.meta.dirname, 'public');
const MODULES = path.join(import.meta.dirname, 'node_modules');
const HLJS_STYLES = path.join(MODULES, 'highlight.js/styles');
const INDEX_NAMES = ['readme.md', 'index.md'];
const REV_RE = /^[0-9a-f]{7,64}$/; // SHA-1 or SHA-256 repos
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
// OpenID Connect sign-in. Unset OIDC_ISSUER = no sign-in, and private projects are API-token only.
const AUTH = createAuth({
  issuer: process.env.OIDC_ISSUER, clientId: process.env.OIDC_CLIENT_ID, clientSecret: process.env.OIDC_CLIENT_SECRET,
  publicUrl: process.env.PUBLIC_URL, scopes: process.env.OIDC_SCOPES, secret: process.env.SESSION_SECRET,
  allowedUsers: (process.env.OIDC_ALLOWED_USERS || '').split(','), sessionHours: Number(process.env.SESSION_HOURS) || 168,
});

const marked = new Marked(
  markedHighlight({
    emptyLangClass: 'hljs',
    langPrefix: 'hljs language-',
    highlight(code, lang) {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext';
      return hljs.highlight(code, { language }).value;
    },
  }),
  { gfm: true },
);

const MIME = {
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
};

// Only these file types are served from a project's docs folder.
const ALLOWED_EXT = new Set(['.md', '.markdown', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.pdf']);

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: https:",
    "connect-src 'self'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'",
    "form-action 'none'", "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

// ---------- helpers ----------
const hidden = (name) => name.startsWith('.') || name === 'node_modules';
const isMd = (n) => /\.(md|markdown)$/i.test(n);
const allowedFile = (n) => ALLOWED_EXT.has(path.extname(n).toLowerCase());
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function send(res, status, body, type = 'application/json; charset=utf-8') {
  if (typeof body !== 'string' && !Buffer.isBuffer(body)) body = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Split a public path "<project>/<page path>" into its project and a clean path inside the docs folder. */
function splitPath(rel) {
  const parts = String(rel ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.' || hidden(p) || p.includes('\0'))) return null;
  const project = projects.get(parts[0]);
  return project ? { project, rest: parts.slice(1).join('/') } : null;
}

function splitFrontmatter(src) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w[\w-]*):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return { meta, body: src.slice(m[0].length) };
}

function titleOf(src, fallback) {
  const { meta, body } = splitFrontmatter(src);
  if (meta.title) return meta.title;
  const h = /^#\s+(.+?)\s*#*\s*$/m.exec(body);
  return h ? h[1] : fallback.replace(/\.(md|markdown)$/i, '');
}

function firstParagraph(body) {
  for (const block of body.split(/\r?\n\s*\r?\n/)) {
    const t = block.trim();
    if (t && !/^(#|```|~~~|<|\||[-*+] |\d+\. |>|!\[)/.test(t)) {
      return t.replace(/\s+/g, ' ').replace(/[*_`]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').slice(0, 220);
    }
  }
  return '';
}

function cmpEntries(a, b) {
  const ai = INDEX_NAMES.includes(a.name.toLowerCase());
  const bi = INDEX_NAMES.includes(b.name.toLowerCase());
  if (ai !== bi) return ai ? -1 : 1;
  if (a.type !== b.type) return a.type === 'file' ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

/** Order release strings like 1.2.10 > 1.2.9 > 1.2.0-rc.1; a leading "v" is ignored. */
function cmpVersion(a, b) {
  const parse = (v) => {
    const [core, pre] = String(v).trim().replace(/^v/i, '').split(/-(.*)/s);
    return { core: core.split('.'), pre: pre === undefined ? undefined : pre.split('.') };
  };
  const seg = (x, y) => {
    if (x === y) return 0;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Math.sign(Number(x) - Number(y));
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  };
  const A = parse(a), B = parse(b);
  for (let i = 0; i < Math.max(A.core.length, B.core.length); i++) {
    const c = seg(A.core[i] ?? '0', B.core[i] ?? '0');
    if (c) return c;
  }
  if (!A.pre || !B.pre) return A.pre ? -1 : B.pre ? 1 : 0; // a pre-release sorts before its release
  for (let i = 0; i < Math.max(A.pre.length, B.pre.length); i++) {
    if (A.pre[i] === undefined) return -1;
    if (B.pre[i] === undefined) return 1;
    const c = seg(A.pre[i], B.pre[i]);
    if (c) return c;
  }
  return 0;
}

// ---------- git ----------
// Git runs with no user or system config, never prompts, and never sees the server's tokens.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/TOKEN|SECRET|OIDC/i.test(k)));
Object.assign(GIT_ENV, {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', HOME: '/tmp', LC_ALL: 'C',
});

function git(gitDir, args, { buffer = false, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.quotePath=false', ...(gitDir ? ['--git-dir', gitDir] : []), ...args], {
      env: GIT_ENV, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 256 * 1024 * 1024,
    }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr: String(stderr) })) : resolve(stdout)));
    if (input !== undefined) child.stdin.end(input);
  });
}

/** Auth for fetching private repos: an HTTP header sent only to GIT_TOKEN_HOST, never stored in the clone. */
function authArgs(url, token = GIT_TOKEN) {
  if (!token) return [];
  let host;
  try { host = new URL(url).host; } catch { return []; }
  if (host !== GIT_TOKEN_HOST) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://${host}/.extraHeader=Authorization: Basic ${basic}`];
}

/** Read many blobs in one git call. Returns Map sha -> Buffer. */
async function readBlobs(gitDir, shas) {
  const out = new Map();
  const want = [...new Set(shas)];
  if (!want.length) return out;
  const buf = await git(gitDir, ['cat-file', '--batch'], { buffer: true, input: want.join('\n') + '\n' });
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    const [sha, type, size] = buf.subarray(i, nl).toString().split(' ');
    if (type === 'missing' || size === undefined) { i = nl + 1; continue; }
    const n = Number(size);
    out.set(sha, buf.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return out;
}

/** Files under the docs folder at a commit: Map "<path inside docs>" -> blob sha. Symlinks and submodules are skipped. */
async function docsTree(p, ref) {
  const out = await git(p.gitDir, ['ls-tree', '-r', '-z', '--full-tree', ref, '--', `${p.dir}/`]);
  const files = new Map();
  for (const rec of out.split('\0')) {
    const m = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(rec);
    if (!m || (m[1] !== '100644' && m[1] !== '100755')) continue;
    const rest = m[3].slice(p.dir.length + 1);
    if (!rest || rest.split('/').some(hidden) || !allowedFile(rest)) continue;
    files.set(rest, m[2]);
  }
  return files;
}

// ---------- projects ----------
/** name -> { name, repo, branch, dir, gitDir, head, files, md, log, tags, ... } */
const projects = new Map();

/** "owner/name" of a github.com repo URL, else null. */
function githubSlug(url) {
  try {
    const u = new URL(url);
    const m = u.host === 'github.com' && /^\/([\w.-]+)\/([\w.-]+?)(\.git)?\/?$/.exec(u.pathname);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch { return null; }
}

async function readConfig() {
  const raw = JSON.parse(await fsp.readFile(CONFIG, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.projects;
  if (!Array.isArray(list)) throw new Error('projects.json: expected a list of projects');
  const out = [];
  for (const e of list) {
    const dir = String(e.dir ?? 'docs').replace(/^\/+|\/+$/g, '');
    if (!NAME_RE.test(e.name || '') || typeof e.repo !== 'string' || !e.repo
      || !dir || dir.split('/').some((s) => s === '..' || s === '.' || !s)) {
      console.error('projects.json: skipping invalid entry', JSON.stringify(e.name ?? null));
      continue;
    }
    if (typeof e.token === 'string' && TOKEN_NAME_RE.test(e.token) && !tokenFor(e.token)) {
      console.error(`projects.json: ${e.name}: no GIT_TOKEN_${e.token.toUpperCase().replace(/-/g, '_')} set, fetching without a token`);
    }
    out.push({
      name: e.name, repo: e.repo, branch: String(e.branch || 'main'), dir,
      private: typeof e.private === 'boolean' ? e.private : null, // null: follow the GitHub repo's visibility
      token: typeof e.token === 'string' && TOKEN_NAME_RE.test(e.token) ? e.token : null,
      madeBy: typeof e.madeBy === 'string' && e.madeBy.trim() ? e.madeBy.trim().slice(0, 60) : null,
      github: (typeof e.github === 'string' && /^[\w.-]+\/[\w.-]+$/.test(e.github) ? e.github : githubSlug(e.repo))?.toLowerCase() ?? null,
    });
  }
  return out;
}

/** Bring the in-memory project list in line with projects.json. */
async function loadConfig() {
  let list;
  try { list = await readConfig(); } catch (e) {
    if (e.code !== 'ENOENT') console.error('config:', e.message);
    list = [];
  }
  const names = new Set(list.map((c) => c.name));
  for (const name of projects.keys()) if (!names.has(name)) projects.delete(name);
  for (const c of list) {
    const cur = projects.get(c.name);
    if (cur && cur.repo === c.repo && cur.branch === c.branch && cur.dir === c.dir) {
      if (cur.github !== c.github || cur.token !== c.token) cur.repoPrivate = null;
      Object.assign(cur, { private: c.private, github: c.github, token: c.token, madeBy: c.madeBy });
      continue;
    }
    const p = { ...c, gitDir: path.join(REPOS, `${c.name}.git`), head: null, files: new Map(), md: new Map(),
      byPath: new Map(), entries: [], tags: [], version: null, repoPrivate: null, updated: 0, queue: Promise.resolve() };
    projects.set(c.name, p);
    await loadIndex(p).catch(() => {}); // a repo cloned on an earlier run is served right away
  }
}

/** Read everything the server needs from a project's clone at its branch head. */
async function loadIndex(p) {
  const ref = `refs/heads/${p.branch}`;
  const head = (await git(p.gitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')).trim();
  if (!head) return;

  const files = await docsTree(p, head);
  const blobs = await readBlobs(p.gitDir, [...files].filter(([f]) => isMd(f)).map(([, sha]) => sha));
  const md = new Map();
  for (const [f, sha] of files) if (isMd(f)) md.set(f, blobs.get(sha)?.toString('utf8') ?? '');

  // Release tags (v1.2.3 or 1.2.3) on this branch, oldest first. Each commit belongs to the first release that contains it.
  const tagOut = await git(p.gitDir, ['for-each-ref', '--format=%(refname:short)%09%(*objectname)%09%(objectname)', 'refs/tags']);
  let tags = [];
  for (const line of tagOut.split('\n').filter(Boolean)) {
    const [name, peeled, obj] = line.split('\t');
    if (!/^v?\d+(\.\d+)*(-[0-9A-Za-z.-]+)?$/.test(name)) continue;
    const sha = peeled || obj;
    const onBranch = await git(p.gitDir, ['merge-base', '--is-ancestor', sha, head]).then(() => true, () => false);
    if (onBranch) tags.push({ name, version: name.replace(/^v/i, ''), sha });
  }
  tags.sort((a, b) => cmpVersion(a.version, b.version));
  const commitVersion = new Map();
  for (let i = 0; i < tags.length; i++) {
    const args = ['rev-list', tags[i].sha, ...(i ? [`^${tags[i - 1].sha}`] : [])];
    for (const c of (await git(p.gitDir, args)).split('\n').filter(Boolean)) {
      if (!commitVersion.has(c)) commitVersion.set(c, tags[i].version);
    }
  }

  // Every change to a page under the docs folder, newest first.
  const log = await git(p.gitDir, ['log', '--no-renames', '--name-status', '--format=@@%H %ct', head, '--', `${p.dir}/`]);
  const byPath = new Map();
  const entries = [];
  let commit = null, ts = 0;
  for (const line of log.split('\n')) {
    if (line.startsWith('@@')) { [commit, ts] = line.slice(2).split(' '); ts = Number(ts) * 1000; continue; }
    const m = /^([AMD])\t(.+)$/.exec(line);
    if (!m || !commit) continue;
    const rest = m[2].slice(p.dir.length + 1);
    if (!isMd(rest) || rest.split('/').some(hidden)) continue;
    const e = {
      rev: m[1] === 'D' ? null : commit, ts, event: { A: 'create', M: 'update', D: 'delete' }[m[1]],
      version: commitVersion.get(commit) ?? null, commit,
    };
    if (!byPath.has(rest)) byPath.set(rest, []);
    byPath.get(rest).push(e);
    entries.push({ path: `${p.name}/${rest}`, ...e });
  }
  const headTs = Number((await git(p.gitDir, ['show', '-s', '--format=%ct', head])).trim()) * 1000;

  Object.assign(p, {
    head, files, md, byPath, entries, tags, commitVersion,
    version: tags.at(-1)?.version ?? null, updated: entries[0]?.ts ?? headTs, tagTrees: new Map(),
  });
}

/** Fetch a project's branch and tags, then reload it. Calls for one project run one at a time. */
function syncProject(p) {
  const run = p.queue.then(async () => {
    await fsp.mkdir(REPOS, { recursive: true });
    if (!await fsp.stat(path.join(p.gitDir, 'HEAD')).catch(() => null)) {
      // clone (not init) so the clone gets the repo's object format (SHA-1 or SHA-256).
      await fsp.rm(p.gitDir, { recursive: true, force: true });
      await git(null, [...authArgs(p.repo, tokenFor(p.token)), 'clone', '--quiet', '--bare', '--no-tags', '--single-branch', '--branch', p.branch, p.repo, p.gitDir]);
    }
    await fetchVisibility(p);
    const before = p.head;
    const oldFiles = p.files;
    await git(p.gitDir, [...authArgs(p.repo, tokenFor(p.token)), 'fetch', '--quiet', '--prune', '--no-tags', '--force', p.repo,
      `+refs/heads/${p.branch}:refs/heads/${p.branch}`, '+refs/tags/*:refs/tags/*']);
    await loadIndex(p);
    if (before !== p.head) {
      const changed = new Set();
      for (const f of new Set([...oldFiles.keys(), ...p.files.keys()])) {
        if (oldFiles.get(f) !== p.files.get(f)) changed.add(`${p.name}/${f}`);
      }
      notify([...changed]);
      return { project: p.name, commit: p.head, changed: changed.size };
    }
    return { project: p.name, commit: p.head, changed: 0 };
  });
  p.queue = run.catch(() => {});
  return run;
}

async function syncAll(names) {
  await loadConfig();
  const list = names ? names.map((n) => projects.get(n)).filter(Boolean) : [...projects.values()];
  return Promise.all(list.map((p) => syncProject(p).catch((e) => {
    console.error(`sync ${p.name}:`, (e.stderr || e.message).trim());
    return { project: p.name, error: 'sync failed' };
  })));
}

// ---------- adding projects ----------
let configLock = Promise.resolve();
/** Change projects.json under a lock, keeping its shape (a list or { projects: [...] }) and other keys. */
function editConfig(change) {
  const run = configLock.then(async () => {
    let raw;
    try { raw = JSON.parse(await fsp.readFile(CONFIG, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      raw = { projects: [] };
    }
    const list = Array.isArray(raw) ? raw : (raw.projects ??= []);
    if (!Array.isArray(list)) throw new Error('projects.json: expected a list of projects');
    const out = change(list);
    const tmp = `${CONFIG}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(raw, null, 2) + '\n');
    await fsp.rename(tmp, CONFIG);
    return out;
  });
  configLock = run.catch(() => {});
  return run;
}

/** "owner/name" or an http(s) clone URL -> clone URL; anything else (paths, ssh, file://) -> null. */
function cloneUrl(input) {
  const s = String(input ?? '').trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `https://github.com/${s.replace(/\.git$/, '')}.git`;
  try {
    const u = new URL(s);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && u.pathname.length > 1) return u.href;
  } catch { /* not a URL */ }
  return null;
}

/** The default branch the remote's HEAD points at, or null. */
async function remoteDefaultBranch(repo, token) {
  try {
    const out = await git(null, [...authArgs(repo, token), 'ls-remote', '--symref', repo, 'HEAD']);
    return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(out)?.[1] ?? null;
  } catch { return null; }
}

/** Add the sync webhook to the project's GitHub repo, if WEBHOOK_TOKEN allows it. Never fails the add. */
async function addWebhook(slug) {
  const url = PUBLIC_URL ? `${PUBLIC_URL}/api/sync` : null;
  if (!slug || !url || !TOKEN || !WEBHOOK_TOKEN) return { status: 'manual', url };
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'docs-hub', Authorization: `Bearer ${WEBHOOK_TOKEN}` };
  const opts = { headers, signal: AbortSignal.timeout(10000) };
  try {
    const list = await fetch(`${GITHUB_API}/repos/${slug}/hooks`, opts);
    if (list.ok && (await list.json()).some((h) => h.config?.url === url)) return { status: 'exists', url };
    const r = await fetch(`${GITHUB_API}/repos/${slug}/hooks`, {
      ...opts, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web', active: true, events: ['push', 'repository'],
        config: { url, content_type: 'json', secret: TOKEN, insecure_ssl: '0' } }),
    });
    if (r.ok) return { status: 'created', url };
    console.error(`webhook ${slug}: GitHub answered ${r.status}`);
    return { status: 'failed', url, error: `GitHub answered ${r.status}` };
  } catch (e) {
    console.error(`webhook ${slug}:`, e.message);
    return { status: 'failed', url, error: 'GitHub did not answer' };
  }
}

/** POST /api/projects { repo, name?, branch?, dir?, github? }: signed-in users and API token holders add a repo. */
async function handleAddProject(req, res) {
  if (!canReadPrivate(req)) return send(res, 401, { error: 'sign in to add projects' });
  // JSON only: a cross-site form cannot send it without a CORS preflight, which this server never answers.
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'send application/json' });
  let b;
  try { b = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(res, 400, { error: 'invalid JSON' }); }
  if (!b || typeof b !== 'object') return send(res, 400, { error: 'invalid JSON' });
  const repo = cloneUrl(b.repo);
  if (!repo) return send(res, 400, { error: 'repo: give owner/name or an https:// clone URL' });
  const base = repo.replace(/\/+$/, '').split('/').pop().replace(/\.git$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  const name = String(b.name || '').trim() || base;
  if (!NAME_RE.test(name)) return send(res, 400, { error: 'name: letters, digits, ".", "_" and "-" only' });
  const dir = String(b.dir || '').trim().replace(/^\/+|\/+$/g, '') || 'docs';
  if (dir.split('/').some((s) => s === '..' || s === '.' || !s)) return send(res, 400, { error: 'dir: a folder in the repository' });
  let branch = String(b.branch || '').trim();
  if (branch && (branch.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(branch))) return send(res, 400, { error: 'branch: not a valid branch name' });
  const token = b.token ? String(b.token).trim() : '';
  if (token && !TOKEN_NAME_RE.test(token)) return send(res, 400, { error: 'token: a token name (letters, digits, "_" and "-")' });
  const madeBy = b.madeBy ? String(b.madeBy).trim().slice(0, 60) : '';
  branch ||= await remoteDefaultBranch(repo, tokenFor(token || null)) || 'main';
  const github = b.github ? String(b.github).trim() : '';
  if (github && !/^[\w.-]+\/[\w.-]+$/.test(github)) return send(res, 400, { error: 'github: owner/name' });

  const same = (r) => String(r || '').replace(/(\.git)?\/*$/i, '').toLowerCase() === repo.replace(/(\.git)?\/*$/i, '').toLowerCase();
  const clash = await editConfig((list) => {
    if (list.some((e) => e.name === name)) return { error: `a project named "${name}" exists already` };
    const dup = list.find((e) => same(e.repo) && String(e.dir ?? 'docs').replace(/^\/+|\/+$/g, '') === dir);
    if (dup) return { error: `this repository is already served as "${dup.name}"` };
    list.push({ name, repo, ...(branch !== 'main' && { branch }), ...(dir !== 'docs' && { dir }), ...(github && { github }), ...(token && { token }), ...(madeBy && { madeBy }) });
    return null;
  });
  if (clash) return send(res, 409, clash);

  const [result] = await syncAll([name]);
  if (!result || result.error) {
    await editConfig((list) => { const i = list.findIndex((e) => e.name === name); if (i >= 0) list.splice(i, 1); });
    await loadConfig();
    await fsp.rm(path.join(REPOS, `${name}.git`), { recursive: true, force: true });
    return send(res, 502, { error: `could not fetch branch "${branch}" of that repository: check the URL, and that docs-hub can read it` });
  }
  const p = projects.get(name);
  const webhook = await addWebhook(p.github);
  console.log(`added project ${name} (${repo}), webhook ${webhook.status}`);
  return send(res, 201, { name, repo, branch, dir, ...(token && { token }), ...(madeBy && { madeBy }), pages: pageCount(p), commit: p.head, private: isPrivate(p), webhook });
}

// ---------- pages ----------
const pageCount = (p) => [...p.files.keys()].filter(isMd).length;

/** Nested tree of a project's pages (folders without pages are left out). */
function buildTree(p, prefix = '', titles = false) {
  const root = [];
  const dirs = new Map([['', root]]);
  for (const f of [...p.files.keys()].filter(isMd)) {
    if (prefix && !f.startsWith(prefix + '/')) continue;
    const parts = f.split('/');
    let parent = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts.slice(0, i + 1).join('/');
      if (!dirs.has(key)) {
        const node = { type: 'dir', name: parts[i], path: `${p.name}/${key}`, children: [] };
        parent.push(node);
        dirs.set(key, node.children);
      }
      parent = dirs.get(key);
    }
    const node = { type: 'file', name: parts.at(-1), path: `${p.name}/${f}` };
    if (titles) node.title = titleOf(p.md.get(f) ?? '', node.name);
    parent.push(node);
  }
  const sortAll = (nodes) => { nodes.sort(cmpEntries); for (const n of nodes) if (n.children) sortAll(n.children); return nodes; };
  let tree = sortAll(root);
  if (prefix) for (const seg of prefix.split('/')) tree = tree.find((n) => n.type === 'dir' && n.name === seg)?.children ?? [];
  return tree;
}

const isDir = (files, rest) => !rest || [...files.keys()].some((f) => f.startsWith(rest + '/'));
const findIndex = (files, rest) => {
  for (const want of INDEX_NAMES) {
    const hit = [...files.keys()].find((f) => {
      const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
      return dir === rest && f.slice(dir ? dir.length + 1 : 0).toLowerCase() === want;
    });
    if (hit) return hit;
  }
  return null;
};

/**
 * The page file a path points at, in a given file set: a folder means its README/index,
 * a bare name means name.md. `known` lists files that once existed (for deleted pages' history).
 */
function pageFile(files, rest, known = new Map()) {
  if (isDir(files, rest)) return findIndex(files, rest);
  if (isMd(rest)) return files.has(rest) || known.has(rest) ? rest : null;
  return files.has(rest + '.md') || known.has(rest + '.md') ? rest + '.md' : null;
}

function lastChange(p, rest) {
  return p.byPath.get(rest)?.find((e) => e.rev) ?? null;
}

const isTrue = (v) => /^(true|yes|1)$/i.test(String(v ?? '').trim());

/**
 * Private when `"private": true` in projects.json or `private: true` in the docs README frontmatter.
 * Otherwise `"private": false` makes it public, and with neither it follows its GitHub repo:
 * private while the repo is private, or while its visibility is not known yet (fails closed).
 */
function isPrivate(p) {
  if (p.private === true) return true;
  const idx = findIndex(p.files, '');
  if (idx && isTrue(splitFrontmatter(p.md.get(idx) ?? '').meta.private)) return true;
  if (p.private === false) return false;
  return p.github ? p.repoPrivate !== false : false;
}

/** Ask GitHub whether the repo is private. 404 means private (or gone) to us. Errors keep the last answer. */
async function fetchVisibility(p) {
  if (!p.github) return;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'docs-hub' };
  const token = tokenFor(p.token);
  if (token && GIT_TOKEN_HOST === 'github.com') headers.Authorization = `Bearer ${token}`;
  try {
    const r = await fetch(`${GITHUB_API}/repos/${p.github}`, { headers, signal: AbortSignal.timeout(10000) });
    if (r.ok) p.repoPrivate = (await r.json()).private !== false;
    else if (r.status === 404) p.repoPrivate = true;
    else console.error(`visibility ${p.name}: GitHub answered ${r.status}`);
  } catch (e) {
    console.error(`visibility ${p.name}:`, e.message);
  }
}

function listProjects(signedIn) {
  return [...projects.values()].filter((p) => p.head && (signedIn || !isPrivate(p))).map((p) => {
    const idx = findIndex(p.files, '');
    const src = idx ? p.md.get(idx) ?? '' : '';
    const { meta, body } = splitFrontmatter(src);
    return {
      name: p.name, title: idx ? titleOf(src, p.name) : p.name, description: meta.description || firstParagraph(body),
      pages: pageCount(p), updated: p.updated, version: p.version, commit: p.head, private: isPrivate(p), madeBy: p.madeBy ?? null,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

function renderDoc(relp, src, extra) {
  const { body } = splitFrontmatter(src);
  return { path: relp, title: titleOf(src, path.basename(relp)), html: marked.parse(body), commit: null, version: null, ...extra };
}

function getPage(rel) {
  const s = splitPath(rel);
  if (!s?.project.head) return null;
  const { project: p, rest } = s;
  if (isDir(p.files, rest) && !findIndex(p.files, rest)) {
    const label = rest ? rest.split('/').at(-1) : p.name;
    const lines = [`# ${escHtml(label)}`, ''];
    for (const n of buildTree(p, rest)) {
      const name = n.type === 'dir' ? `${n.name}/` : n.name.replace(/\.(md|markdown)$/i, '');
      lines.push(`- [${escHtml(name).replace(/[[\]]/g, '\\$&')}](${encodeURIComponent(n.name)}${n.type === 'dir' ? '/' : ''})`);
    }
    if (lines.length === 2) lines.push('_No pages yet._');
    return { path: `${p.name}/${rest ? rest + '/' : ''}`, title: label, html: marked.parse(lines.join('\n')), generated: true, mtime: p.updated };
  }
  const file = pageFile(p.files, rest);
  if (!file || !p.md.has(file)) return null;
  const last = lastChange(p, file);
  return renderDoc(`${p.name}/${file}`, p.md.get(file), {
    mtime: last?.ts ?? p.updated, commit: last?.commit ?? p.head, version: last?.version ?? null,
  });
}

/** A page's content at one commit that changed it (from its history). */
async function readRevision(rel, rev) {
  if (!REV_RE.test(rev || '')) return null;
  const s = splitPath(rel);
  if (!s?.project.head) return null;
  const { project: p, rest } = s;
  const file = pageFile(p.files, rest, p.byPath);
  const entry = file && p.byPath.get(file)?.find((e) => e.rev?.startsWith(rev));
  if (!entry) return null;
  const sha = (await git(p.gitDir, ['rev-parse', '--verify', '--quiet', `${entry.rev}:${p.dir}/${file}`]).catch(() => '')).trim();
  const blob = sha && (await readBlobs(p.gitDir, [sha])).get(sha);
  return blob ? { p, file, entry, src: blob.toString('utf8') } : null;
}

async function getRevisionPage(rel, rev) {
  const hit = await readRevision(rel, rev);
  if (!hit) return null;
  const { p, file, entry, src } = hit;
  return renderDoc(`${p.name}/${file}`, src, { rev: entry.rev, mtime: entry.ts, version: entry.version, commit: entry.commit });
}

/** A page as it was in a release: the file at that tag, plus the change it last had up to then. */
async function readAtVersion(rel, want) {
  const s = splitPath(rel);
  if (!s?.project.head) return null;
  const { project: p, rest } = s;
  const tag = p.tags.find((t) => t.version === String(want).replace(/^v/i, ''));
  if (!tag) return null;
  if (!p.tagTrees.has(tag.sha)) p.tagTrees.set(tag.sha, await docsTree(p, tag.sha));
  const files = p.tagTrees.get(tag.sha);
  const file = pageFile(files, rest);
  if (!file || !isMd(file) || !files.has(file)) return null;
  const sha = files.get(file);
  const blob = (await readBlobs(p.gitDir, [sha])).get(sha);
  const entry = p.byPath.get(file)?.find((e) => e.version && cmpVersion(e.version, tag.version) <= 0) ?? null;
  return blob ? { p, file, entry, tag, src: blob.toString('utf8') } : null;
}

async function getVersionPage(rel, want) {
  const hit = await readAtVersion(rel, want);
  if (!hit) return null;
  const { p, file, entry, tag, src } = hit;
  return renderDoc(`${p.name}/${file}`, src, {
    rev: entry?.rev ?? null, mtime: entry?.ts ?? null, atVersion: tag.version, version: entry?.version ?? null, commit: entry?.commit ?? null,
  });
}

function pageHistory(rel) {
  const s = splitPath(rel);
  if (!s?.project.head || !isMd(s.rest)) return null;
  return { path: `${s.project.name}/${s.rest}`, versions: s.project.byPath.get(s.rest) ?? [] };
}

function projectHistory(name, { commit, version, limit = 200 }) {
  const p = projects.get(name);
  if (!p) return null;
  return p.entries.filter((e) => (!commit || e.commit.startsWith(commit)) && (!version || e.version === version)).slice(0, limit);
}

/** Releases a project has docs for, newest first, with how many pages changed in each. */
function listVersions(name) {
  const p = projects.get(name);
  if (!p) return null;
  const seen = new Map();
  for (const e of p.entries) {
    if (!e.version) continue;
    const v = seen.get(e.version) || { version: e.version, pages: new Set(), updated: 0 };
    v.pages.add(e.path);
    v.updated = Math.max(v.updated, e.ts);
    seen.set(e.version, v);
  }
  return [...seen.values()]
    .map((v) => ({ version: v.version, pages: v.pages.size, updated: v.updated }))
    .sort((a, b) => cmpVersion(b.version, a.version));
}

function search(q, project, signedIn) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  const results = [];
  for (const p of projects.values()) {
    if ((project && p.name !== project) || (!signedIn && isPrivate(p))) continue;
    for (const [f, src] of p.md) {
      const rel = `${p.name}/${f}`;
      const lower = src.toLowerCase();
      const title = titleOf(src, path.basename(f));
      const first = lower.indexOf(q);
      const inTitle = title.toLowerCase().includes(q) || rel.toLowerCase().includes(q);
      if (first < 0 && !inTitle) continue;
      let count = 0;
      for (let i = first; i >= 0; i = lower.indexOf(q, i + q.length)) count++;
      const snippet = first >= 0
        ? (first > 80 ? '…' : '') + src.slice(Math.max(0, first - 80), first + q.length + 140).replace(/\s+/g, ' ') + '…'
        : '';
      results.push({ path: rel, title, snippet, count, score: (inTitle ? 100 : 0) + count });
    }
  }
  return results.sort((a, b) => b.score - a.score).slice(0, 50);
}

// ---------- serving ----------
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw httpError(413, 'body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const hasToken = (req) => !!TOKEN && safeEqual(req.headers.authorization || '', `Bearer ${TOKEN}`);

/** Signed in through OIDC, or holding the API token: may read private projects. */
const canReadPrivate = (req) => hasToken(req) || !!AUTH?.user(req);

/** Answer 404 (not 401, so private project names do not leak) if a private project is out of reach. */
function hiddenFrom(req, rel) {
  const name = String(rel ?? '').replace(/\\/g, '/').split('/').find(Boolean);
  const p = name && projects.get(name);
  return !!p && isPrivate(p) && !canReadPrivate(req);
}

/** Bearer API_TOKEN, or a GitHub webhook signed with API_TOKEN as its secret. Fails closed with no token. */
function authorized(req, body) {
  if (!TOKEN) return false;
  if (hasToken(req)) return true;
  const sig = req.headers['x-hub-signature-256'];
  return !!sig && safeEqual(sig, 'sha256=' + crypto.createHmac('sha256', TOKEN).update(body).digest('hex'));
}

async function handleSync(req, res, url) {
  if (req.method !== 'POST') return send(res, 405, { error: 'use POST' });
  const body = await readBody(req);
  if (!TOKEN) return send(res, 403, { error: 'sync disabled: server has no API_TOKEN configured' });
  if (!authorized(req, body)) return send(res, 401, { error: 'unauthorized: send Authorization: Bearer <API_TOKEN> or a signed GitHub webhook' });
  if (req.headers['x-github-event'] === 'ping') return send(res, 200, { ok: true, pong: true });

  await loadConfig();
  let names = url.searchParams.get('project') ? [url.searchParams.get('project')] : null;
  if (req.headers['x-github-event']) {
    let repo = {};
    try { repo = JSON.parse(body.toString('utf8')).repository || {}; } catch { /* not JSON */ }
    const full = String(repo.full_name || '').toLowerCase();
    const hits = [...projects.values()].filter((p) => full && (p.github === full
      || p.repo.replace(/\.git$/, '').toLowerCase().endsWith('/' + full)));
    // A signed webhook says whether the repo is private now: apply it before anything else.
    if (typeof repo.private === 'boolean') for (const p of hits) p.repoPrivate = repo.private;
    // With no ?project=, sync the projects whose repo it came from.
    if (!names) {
      if (!hits.length) return send(res, 404, { error: 'no project uses this repository' });
      names = hits.map((p) => p.name);
    }
  }
  if (names && !names.every((n) => projects.has(n))) return send(res, 404, { error: 'unknown project' });
  const results = await syncAll(names);
  return send(res, results.some((r) => r.error) ? 502 : 200, { ok: !results.some((r) => r.error), synced: results });
}

async function handleRaw(req, res, rel, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { error: 'read-only: docs live in each project repo under docs/; commit changes there' });
  }
  const s = splitPath(rel);
  if (!s?.project.head || !isMd(s.rest) || hiddenFrom(req, rel)) return send(res, 404, { error: 'not found' });
  const version = url.searchParams.get('version');
  if (version != null) {
    const hit = await readAtVersion(rel, version);
    return hit ? send(res, 200, hit.src, MIME['.md']) : send(res, 404, { error: `no page for version ${version}` });
  }
  const rev = url.searchParams.get('rev');
  if (rev != null) {
    const hit = await readRevision(rel, rev);
    return hit ? send(res, 200, hit.src, MIME['.md']) : send(res, 404, { error: 'revision not found' });
  }
  return s.project.md.has(s.rest) ? send(res, 200, s.project.md.get(s.rest), MIME['.md']) : send(res, 404, { error: 'not found' });
}

async function serveDocFile(res, rel) {
  const s = splitPath(rel);
  const sha = s?.project.head && s.project.files.get(s.rest);
  if (!sha) return send(res, 404, { error: 'not found' });
  const blob = (await readBlobs(s.project.gitDir, [sha])).get(sha);
  if (!blob) return send(res, 404, { error: 'not found' });
  const ext = path.extname(s.rest).toLowerCase();
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': blob.length, 'Cache-Control': 'no-cache' };
  // Never let an SVG from a repo run as a page on this origin.
  if (ext === '.svg') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
  res.writeHead(200, headers);
  res.end(blob);
}

async function serveFile(res, abs, type) {
  const st = await fsp.stat(abs).catch(() => null);
  if (!st?.isFile()) return send(res, 404, { error: 'not found' });
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, { 'Content-Type': type || MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
  res.end(await fsp.readFile(abs));
}

function serveStatic(res, rel) {
  if (rel === 'hljs-light.css') return serveFile(res, path.join(HLJS_STYLES, 'github.css'));
  if (rel === 'hljs-dark.css') return serveFile(res, path.join(HLJS_STYLES, 'github-dark.css'));
  if (rel === 'purify.js') return serveFile(res, path.join(MODULES, 'dompurify/dist/purify.es.mjs'), MIME['.js']);
  const abs = path.join(PUBLIC, path.normalize('/' + rel));
  return serveFile(res, abs);
}

// ---------- live updates (SSE) ----------
const clients = new Map(); // response -> may see private projects

function notify(paths) {
  if (!paths.length) return;
  // Clients that may not read private projects never hear about their files.
  const pub = paths.filter((x) => { const p = projects.get(x.split('/')[0]); return p && !isPrivate(p); });
  const all = `data: ${JSON.stringify({ paths })}\n\n`;
  const some = `data: ${JSON.stringify({ paths: pub })}\n\n`;
  for (const [c, full] of clients) if (full) c.write(all); else if (pub.length) c.write(some);
}

function sse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  clients.set(res, canReadPrivate(req));
  req.on('close', () => clients.delete(res));
}
setInterval(() => { for (const c of clients.keys()) c.write(': ping\n\n'); }, 25000).unref();

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  try {
    const url = new URL(req.url, 'http://localhost');
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad url' }); }
    const q = (k) => url.searchParams.get(k);

    if (p === '/healthz') return send(res, 200, { ok: true });
    if (p === '/auth/login' || p === '/auth/callback' || p === '/auth/logout') {
      if (!AUTH) return send(res, 404, { error: 'sign-in is not configured' });
      if (p === '/auth/login') return await AUTH.login(req, res, q('return'));
      if (p === '/auth/callback') return await AUTH.callback(req, res, url);
      return AUTH.logout(req, res);
    }
    if (p === '/api/sync') return await handleSync(req, res, url);
    if (p === '/api/projects' && req.method === 'POST') return await handleAddProject(req, res);
    if (p.startsWith('/api/raw/')) return await handleRaw(req, res, p.slice('/api/raw/'.length), url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });

    if (p === '/api/events') return sse(req, res);
    if (p === '/api/me') {
      const u = AUTH?.user(req);
      return send(res, 200, { signIn: !!AUTH, user: u ? { name: u.name, email: u.email } : null, canAdd: canReadPrivate(req) });
    }
    if (p === '/api/projects') return send(res, 200, listProjects(canReadPrivate(req)));
    if (p === '/api/search') return send(res, 200, search(q('q') || '', q('project'), canReadPrivate(req)));
    // Every other endpoint reads one project, named by ?project= or the first segment of ?path=.
    if (p.startsWith('/api/') && hiddenFrom(req, q('project') || q('path'))) return send(res, 404, { error: 'not found' });
    if (p === '/api/tree') {
      const proj = projects.get(q('project') || '');
      if (!proj?.head) return send(res, 400, { error: 'missing or invalid ?project=' });
      return send(res, 200, buildTree(proj, '', true));
    }
    if (p === '/api/page') {
      const page = q('rev') != null ? await getRevisionPage(q('path'), q('rev'))
        : q('version') != null ? await getVersionPage(q('path'), q('version'))
          : getPage(q('path'));
      return page ? send(res, 200, page) : send(res, 404, { error: 'not found' });
    }
    if (p === '/api/history') {
      if (q('path')) {
        const h = pageHistory(q('path'));
        return h ? send(res, 200, h) : send(res, 400, { error: 'invalid ?path= (must be a .md page)' });
      }
      const h = q('project') && projectHistory(q('project'), {
        commit: q('commit'), version: q('version')?.replace(/^v/i, ''), limit: Math.min(Number(q('limit')) || 200, 1000),
      });
      return h ? send(res, 200, h) : send(res, 400, { error: 'pass ?path=<page.md> or ?project=NAME' });
    }
    if (p === '/api/versions') {
      const v = q('project') && listVersions(q('project'));
      return v ? send(res, 200, v) : send(res, 400, { error: 'missing or invalid ?project=' });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'unknown endpoint' });
    if (p.startsWith('/files/')) {
      const rel = p.slice('/files/'.length);
      return hiddenFrom(req, rel) ? send(res, 404, { error: 'not found' }) : await serveDocFile(res, rel);
    }
    if (p.startsWith('/static/')) return await serveStatic(res, p.slice('/static/'.length));
    return await serveFile(res, path.join(PUBLIC, 'index.html'), MIME['.html']); // SPA routes: /, /p/..., /search
  } catch (e) {
    if (!e.status) console.error(e);
    // Only deliberate errors carry their message; others could leak internal paths.
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
    else res.end();
  }
});

await fsp.mkdir(REPOS, { recursive: true });
await loadConfig();
server.listen(PORT, () => console.log(`docs-hub listening on :${PORT}, ${projects.size} project(s) from ${CONFIG}`));
// Fetch every repo at start, then on a timer as a fallback for missed sync calls (SYNC_INTERVAL_MIN=0 turns the timer off).
syncAll().then((r) => console.log('sync:', r.map((x) => `${x.project} ${x.error ? 'failed' : x.commit?.slice(0, 7)}`).join(', ') || 'no projects'));
if (SYNC_MIN > 0) setInterval(() => syncAll().catch((e) => console.error('sync:', e.message)), SYNC_MIN * 60000).unref();
