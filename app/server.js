import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Marked } from 'marked';
import { markedHighlight } from 'marked-highlight';
import hljs from 'highlight.js';
import { createAuth } from './auth.js';

const DOCS = path.resolve(process.env.DOCS_DIR || '/docs');
const PORT = Number(process.env.PORT) || 3000;
const TOKEN = process.env.API_TOKEN || '';
const POLL_MS = Number(process.env.POLL_INTERVAL_MS) || 0;
const MAX_BODY = 10 * 1024 * 1024;
const PUBLIC = path.join(import.meta.dirname, 'public');
const MODULES = path.join(import.meta.dirname, 'node_modules');
const HLJS_STYLES = path.join(MODULES, 'highlight.js/styles');
const INDEX_NAMES = ['readme.md', 'index.md'];
// Page history: every saved version of a .md file is kept under <docs>/.history (HISTORY=0 turns it off).
let HISTORY = process.env.HISTORY !== '0';
const REV_RE = /^[0-9a-f]{16}$/;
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
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
};

// Only these file types are served from or written to the docs folder.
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

// Real path of the docs root, set at startup (DOCS itself may be a symlink or mount).
let REAL_DOCS = DOCS;
let HIST_ROOT = path.join(DOCS, '.history');

// ---------- helpers ----------
const hidden = (name) => name.startsWith('.') || name === 'node_modules';
const isMd = (n) => /\.(md|markdown)$/i.test(n);
const allowedFile = (n) => ALLOWED_EXT.has(path.extname(n).toLowerCase());
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const statOrNull = (p) => fsp.stat(p).catch(() => null);

function send(res, status, body, type = 'application/json; charset=utf-8') {
  if (typeof body !== 'string' && !Buffer.isBuffer(body)) body = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Resolve a docs-relative path, refusing traversal, hidden segments and symlinks.
 * Every existing component is lstat'ed: a symlink anywhere on the path is refused,
 * so nothing outside the docs root can be read or written through a planted link.
 */
async function resolveSafe(rel) {
  const parts = String(rel ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.some((p) => p === '..' || p === '.' || hidden(p) || p.includes('\0'))) return null;
  const abs = path.join(REAL_DOCS, ...parts);
  if (abs !== REAL_DOCS && !abs.startsWith(REAL_DOCS + path.sep)) return null;
  let cur = REAL_DOCS;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = await fsp.lstat(cur).catch(() => null);
    if (!st) break; // the rest does not exist yet (fine for writes)
    if (st.isSymbolicLink()) return null;
  }
  return { rel: parts.join('/'), abs };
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

/** Tree of markdown files (dirs without markdown are omitted). With titles, file nodes carry their page title. */
async function walk(absDir, relDir, titles = false) {
  let entries;
  try { entries = await fsp.readdir(absDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (hidden(e.name)) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const abs = path.join(absDir, e.name);
    if (e.isDirectory()) {
      const children = await walk(abs, rel, titles);
      if (children.length) out.push({ type: 'dir', name: e.name, path: rel, children });
    } else if (e.isFile() && isMd(e.name)) {
      const node = { type: 'file', name: e.name, path: rel };
      if (titles) node.title = titleOf(await fsp.readFile(abs, 'utf8').catch(() => ''), e.name);
      out.push(node);
    }
  }
  return out.sort(cmpEntries);
}

const flat = (tree) => tree.flatMap((n) => (n.type === 'dir' ? flat(n.children) : [n.path]));

async function findIndex(absDir) {
  const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const want of INDEX_NAMES) {
    const hit = entries.find((e) => e.isFile() && e.name.toLowerCase() === want); // Dirent: symlinks are not files
    if (hit) return path.join(absDir, hit.name);
  }
  return null;
}

// ---------- API logic ----------
async function listProjects(signedIn) {
  const entries = await fsp.readdir(REAL_DOCS, { withFileTypes: true }).catch(() => []);
  const projects = [];
  for (const e of entries) {
    if (!e.isDirectory() || hidden(e.name)) continue;
    const abs = path.join(REAL_DOCS, e.name);
    const files = flat(await walk(abs, e.name));
    let updated = (await statOrNull(abs))?.mtimeMs ?? 0;
    for (const f of files) {
      const st = await statOrNull(path.join(REAL_DOCS, f));
      if (st && st.mtimeMs > updated) updated = st.mtimeMs;
    }
    let title = e.name, description = '', version = null, commit = null, priv = false;
    const idx = await findIndex(abs);
    if (idx) {
      const src = await fsp.readFile(idx, 'utf8').catch(() => '');
      const { meta, body } = splitFrontmatter(src);
      title = titleOf(src, e.name);
      description = meta.description || firstParagraph(body);
      version = meta.version || null; commit = meta.commit || null; priv = isTrue(meta.private);
    }
    if (priv && !signedIn) continue;
    projects.push({ name: e.name, title, description, pages: files.length, updated, version, commit, private: priv });
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

async function getPage(rel) {
  const r = await resolveSafe(rel);
  if (!r || !r.rel) return null;
  let { abs, rel: relp } = r;
  let st = await statOrNull(abs);
  if (!st && !isMd(abs)) {
    const r2 = await resolveSafe(relp + '.md');
    st = r2 && await statOrNull(r2.abs);
    if (st) { abs = r2.abs; relp = r2.rel; }
  }
  if (!st) return null;

  if (st.isDirectory()) {
    const idx = await findIndex(abs);
    if (!idx) {
      const tree = await walk(abs, relp);
      const lines = [`# ${escHtml(path.basename(abs))}`, ''];
      for (const n of tree) {
        const label = n.type === 'dir' ? `${n.name}/` : n.name.replace(/\.(md|markdown)$/i, '');
        lines.push(`- [${escHtml(label).replace(/[[\]]/g, '\\$&')}](${encodeURIComponent(n.name)}${n.type === 'dir' ? '/' : ''})`);
      }
      if (!tree.length) lines.push('_No pages yet._');
      return { path: relp + '/', title: path.basename(abs), html: marked.parse(lines.join('\n')), generated: true, mtime: st.mtimeMs };
    }
    abs = idx;
    relp = `${relp}/${path.basename(idx)}`;
    st = await fsp.stat(idx);
  }
  if (!st.isFile() || !isMd(abs)) return null;
  const src = await fsp.readFile(abs, 'utf8');
  return renderDoc(relp, src, { mtime: st.mtimeMs, ...await projectMeta(relp) });
}

function renderDoc(relp, src, extra) {
  const { body } = splitFrontmatter(src);
  return { path: relp, title: titleOf(src, path.basename(relp)), html: marked.parse(body), commit: null, version: null, ...extra };
}

/**
 * The release a whole project documents: `version:` and `commit:` in the frontmatter
 * of its top-level README.md (or index.md). Takes the project name or any path inside it.
 */
async function projectMeta(rel) {
  const r = await resolveSafe(String(rel).split('/')[0]);
  const idx = r?.rel && await findIndex(r.abs);
  if (!idx) return { commit: null, version: null };
  const { meta } = splitFrontmatter(await fsp.readFile(idx, 'utf8').catch(() => ''));
  return { commit: meta.commit || null, version: meta.version || null };
}

const isTrue = (v) => /^(true|yes|1)$/i.test(String(v ?? '').trim());

/** Whether a project is private: `private: true` in the frontmatter of its top-level README.md (or index.md). */
async function isPrivate(project) {
  const r = await resolveSafe(String(project ?? '').replace(/\\/g, '/').split('/').find(Boolean));
  const idx = r?.rel && await findIndex(r.abs);
  if (!idx) return false;
  return isTrue(splitFrontmatter(await fsp.readFile(idx, 'utf8').catch(() => '')).meta.private);
}

// ---------- history ----------
// Layout: .history/<project>/<path>.md/log.jsonl (one JSON line per change)
//         .history/<project>/<path>.md/<rev>.md  (content, rev = first 16 hex of its sha256)
// Each save is stamped with the project's version and commit at that moment (see projectMeta).
const histDir = (rel) => path.join(HIST_ROOT, ...rel.split('/'));

async function readLog(rel) {
  const src = await fsp.readFile(path.join(histDir(rel), 'log.jsonl'), 'utf8').catch(() => '');
  return src.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

async function snapshotFile(rel) {
  const r = await resolveSafe(rel);
  if (!r?.rel?.includes('/') || !isMd(r.rel)) return; // only pages inside a project
  const log = await readLog(r.rel);
  const last = log.at(-1);
  const dir = histDir(r.rel);
  const st = await fsp.lstat(r.abs).catch(() => null);
  if (!st) {
    if (last && last.event !== 'delete') {
      const pm = await projectMeta(r.rel);
      if (!pm.version && !pm.commit) Object.assign(pm, { version: last.version ?? null, commit: last.commit ?? null }); // project removed
      const entry = { ts: Date.now(), event: 'delete', ...pm };
      await fsp.appendFile(path.join(dir, 'log.jsonl'), JSON.stringify(entry) + '\n');
    }
    return;
  }
  if (!st.isFile()) return;
  const buf = await fsp.readFile(r.abs);
  const rev = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  if (last?.rev === rev && last.event !== 'delete') return; // unchanged
  await fsp.mkdir(dir, { recursive: true });
  const blob = path.join(dir, `${rev}.md`);
  if (!await statOrNull(blob)) await atomicWrite(blob, buf);
  const entry = {
    rev, ts: Math.max(Math.round(st.mtimeMs), (last?.ts ?? 0) + 1), event: last && last.event !== 'delete' ? 'update' : 'create',
    size: buf.length, ...await projectMeta(r.rel),
  };
  await fsp.appendFile(path.join(dir, 'log.jsonl'), JSON.stringify(entry) + '\n');
}

// One queue per file, so two snapshots of the same page never interleave.
const histQueue = new Map();
function recordFile(rel) {
  const next = (histQueue.get(rel) || Promise.resolve())
    .then(() => snapshotFile(rel))
    .catch((e) => console.error(`history: ${rel}:`, e.message));
  histQueue.set(rel, next);
  next.then(() => { if (histQueue.get(rel) === next) histQueue.delete(rel); });
  return next;
}

/** Pages with a history log under .history/<relDir>. */
async function trackedFiles(absDir, relDir, out = []) {
  for (const e of await fsp.readdir(absDir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const abs = path.join(absDir, e.name);
    if (isMd(e.name) && await statOrNull(path.join(abs, 'log.jsonl'))) out.push(rel);
    await trackedFiles(abs, rel, out);
  }
  return out;
}

/** Bring the history of every page under a folder in line with the files on disk. */
async function reconcile(prefix = '') {
  const r = prefix ? await resolveSafe(prefix) : { rel: '', abs: REAL_DOCS };
  if (!r) return;
  const live = flat(await walk(r.abs, r.rel));
  const tracked = await trackedFiles(r.rel ? histDir(r.rel) : HIST_ROOT, r.rel);
  await Promise.all([...new Set([...live, ...tracked])].map(recordFile));
}

const histTimers = new Map();
function scheduleHistory(rel) {
  if (!HISTORY) return;
  if (!isMd(rel) && allowedFile(rel)) return; // images and PDFs are not versioned
  clearTimeout(histTimers.get(rel));
  histTimers.set(rel, setTimeout(() => {
    histTimers.delete(rel);
    // Anything that is not a page may be a folder that was created, moved or removed.
    (isMd(rel) ? recordFile(rel) : reconcile(rel)).catch((e) => console.error('history:', e.message));
  }, 300));
}

async function pageHistory(rel) {
  const r = await resolveSafe(rel);
  if (!r?.rel || !isMd(r.rel)) return null;
  return { path: r.rel, versions: (await readLog(r.rel)).reverse() };
}

async function projectHistory(project, { commit, version, limit = 200 }) {
  const r = await resolveSafe(project);
  if (!r?.rel || r.rel.includes('/')) return null;
  const out = [];
  for (const f of await trackedFiles(histDir(r.rel), r.rel)) {
    for (const e of await readLog(f)) {
      if (commit && !(e.commit || '').startsWith(commit)) continue;
      if (version && e.version !== version) continue;
      out.push({ path: f, ...e });
    }
  }
  return out.sort((a, b) => b.ts - a.ts).slice(0, limit);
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

// Like cmpVersion, but saves made before the project had a version sort first.
const cmpStamp = (a, b) => (a == null ? (b == null ? 0 : -1) : b == null ? 1 : cmpVersion(a, b));

/**
 * A page as it was for a project release: its last change while the project was at that
 * version, else its last change in the newest earlier release (it did not change for this one).
 * Returns null if that change was a delete, or the page did not exist yet.
 */
function saveForVersion(log, want) {
  let best = null;
  for (const e of log) {
    if (!e.rev && e.event !== 'delete') continue;
    if (e.version === want) { best = e; continue; }
    if (best?.version === want || (e.version != null && cmpVersion(e.version, want) > 0)) continue;
    if (!best || cmpStamp(e.version, best.version) >= 0) best = e;
  }
  return best?.rev ? best : null;
}

/** Page file a URL path points at: a folder means its README/index, a bare name means name.md. */
async function pageFile(rel) {
  const r = await resolveSafe(rel);
  if (!r?.rel) return null;
  const st = await statOrNull(r.abs);
  if (st?.isDirectory()) {
    const idx = await findIndex(r.abs);
    return idx ? `${r.rel}/${path.basename(idx)}` : null;
  }
  if (isMd(r.rel)) return r.rel;
  return (await resolveSafe(r.rel + '.md'))?.rel ?? null;
}

async function getVersionPage(rel, version) {
  const file = await pageFile(rel);
  if (!file) return null;
  const entry = saveForVersion(await readLog(file), version);
  if (!entry) return null;
  const src = await fsp.readFile(path.join(histDir(file), `${entry.rev}.md`), 'utf8').catch(() => null);
  return src == null ? null : renderDoc(file, src, {
    rev: entry.rev, mtime: entry.ts, atVersion: version, version: entry.version ?? null, commit: entry.commit ?? null,
  });
}

/** Releases a project has docs for, newest first, with how many pages changed in each. */
async function listVersions(project) {
  const r = await resolveSafe(project);
  if (!r?.rel || r.rel.includes('/')) return null;
  const files = await trackedFiles(histDir(r.rel), r.rel);
  const seen = new Map();
  for (const f of files) {
    for (const e of await readLog(f)) {
      if (!e.rev || !e.version) continue;
      const v = seen.get(e.version) || { version: e.version, pages: new Set(), updated: 0 };
      v.pages.add(f);
      v.updated = Math.max(v.updated, e.ts);
      seen.set(e.version, v);
    }
  }
  return [...seen.values()]
    .map((v) => ({ version: v.version, pages: v.pages.size, updated: v.updated }))
    .sort((a, b) => cmpVersion(b.version, a.version));
}

async function readRevision(rel, rev) {
  if (!REV_RE.test(rev || '')) return null;
  const r = await resolveSafe(rel);
  if (!r?.rel || !isMd(r.rel)) return null;
  const src = await fsp.readFile(path.join(histDir(r.rel), `${rev}.md`), 'utf8').catch(() => null);
  return src == null ? null : { rel: r.rel, src };
}

async function getRevisionPage(rel, rev) {
  const hit = await readRevision(rel, rev);
  if (!hit) return null;
  const entry = (await readLog(hit.rel)).find((e) => e.rev === rev) || {};
  return renderDoc(hit.rel, hit.src, { rev, mtime: entry.ts ?? null, version: entry.version ?? null, commit: entry.commit ?? null });
}

async function search(q, project, signedIn) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  const base = project ? await resolveSafe(project) : { rel: '', abs: REAL_DOCS };
  if (!base) return [];
  const results = [];
  const hide = new Map();
  for (const f of flat(await walk(base.abs, base.rel))) {
    const proj = f.split('/')[0];
    if (!hide.has(proj)) hide.set(proj, !signedIn && await isPrivate(proj));
    if (hide.get(proj)) continue;
    const src = await fsp.readFile(path.join(REAL_DOCS, f), 'utf8').catch(() => '');
    const lower = src.toLowerCase();
    const title = titleOf(src, path.basename(f));
    const first = lower.indexOf(q);
    const inTitle = title.toLowerCase().includes(q) || f.toLowerCase().includes(q);
    if (first < 0 && !inTitle) continue;
    let count = 0;
    for (let i = first; i >= 0; i = lower.indexOf(q, i + q.length)) count++;
    const snippet = first >= 0
      ? (first > 80 ? '…' : '') + src.slice(Math.max(0, first - 80), first + q.length + 140).replace(/\s+/g, ' ') + '…'
      : '';
    results.push({ path: f, title, snippet, count, score: (inTitle ? 100 : 0) + count });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, 50);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw httpError(413, 'body too large (max 10 MB)');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function atomicWrite(abs, buf) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tmp, buf);
  await fsp.rename(tmp, abs);
}

/** Signed in through OIDC, or holding the API token: may read private projects. */
const canReadPrivate = (req) => authorized(req) || !!AUTH?.user(req);

/** Answer 404 (not 401, so private project names do not leak) if a private project is out of reach. */
async function hiddenFrom(req, rel) {
  return !canReadPrivate(req) && await isPrivate(rel);
}

// Fail closed: with no API_TOKEN configured, the API is read-only.
function authorized(req) {
  if (!TOKEN) return false;
  const got = Buffer.from(String(req.headers.authorization || ''));
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function handleRaw(req, res, rel, url) {
  const r = await resolveSafe(rel);
  if (!r || !r.rel) return send(res, 400, { error: 'invalid path' });
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!isMd(r.abs) || await hiddenFrom(req, r.rel)) return send(res, 404, { error: 'not found' });
    const version = url.searchParams.get('version');
    if (version != null) {
      const entry = saveForVersion(await readLog(r.rel), version);
      const hit = entry && await readRevision(r.rel, entry.rev);
      return hit ? send(res, 200, hit.src, MIME['.md']) : send(res, 404, { error: `no save for version ${version}` });
    }
    const rev = url.searchParams.get('rev');
    if (rev == null) return serveFile(res, r.abs, MIME['.md']);
    const hit = await readRevision(r.rel, rev);
    return hit ? send(res, 200, hit.src, MIME['.md']) : send(res, 404, { error: 'revision not found' });
  }
  if (req.method !== 'PUT' && req.method !== 'DELETE') return send(res, 405, { error: 'use GET, PUT or DELETE' });
  if (!TOKEN) return send(res, 403, { error: 'writes disabled: server has no API_TOKEN configured' });
  if (!authorized(req)) return send(res, 401, { error: 'unauthorized: send Authorization: Bearer <API_TOKEN>' });

  const st = await statOrNull(r.abs);
  if (req.method === 'DELETE') {
    if (!st) return send(res, 404, { error: 'not found' });
    if (st.isDirectory()) {
      if (url.searchParams.get('recursive') !== '1') return send(res, 409, { error: 'is a directory; pass ?recursive=1' });
      await fsp.rm(r.abs, { recursive: true });
      if (HISTORY) await reconcile(r.rel);
    } else {
      await fsp.unlink(r.abs);
      if (HISTORY) await recordFile(r.rel);
    }
    return send(res, 200, { ok: true, deleted: r.rel });
  }

  if (!r.rel.includes('/')) return send(res, 400, { error: 'files must live inside a project folder, e.g. myproject/README.md' });
  if (!allowedFile(r.abs)) return send(res, 400, { error: `file type not allowed; use one of ${[...ALLOWED_EXT].join(' ')}` });
  if (st?.isDirectory()) return send(res, 409, { error: 'path is a directory' });
  const body = await readBody(req);
  await atomicWrite(r.abs, body);
  if (HISTORY && isMd(r.abs)) await recordFile(r.rel);
  return send(res, st ? 200 : 201, { ok: true, path: r.rel, created: !st, bytes: body.length });
}

async function serveFile(res, abs, type) {
  const st = await statOrNull(abs);
  if (!st?.isFile()) return send(res, 404, { error: 'not found' });
  const ext = path.extname(abs).toLowerCase();
  // Never let docs-folder HTML/SVG run as a page on this origin.
  let mime = type || MIME[ext] || 'application/octet-stream';
  if (!type && ext === '.html') mime = 'text/plain; charset=utf-8';
  const headers = { 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': 'no-cache' };
  if (ext === '.svg') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
  res.writeHead(200, headers);
  fs.createReadStream(abs).pipe(res);
}

function serveStatic(res, rel) {
  if (rel === 'hljs-light.css') return serveFile(res, path.join(HLJS_STYLES, 'github.css'));
  if (rel === 'hljs-dark.css') return serveFile(res, path.join(HLJS_STYLES, 'github-dark.css'));
  if (rel === 'purify.js') return serveFile(res, path.join(MODULES, 'dompurify/dist/purify.es.mjs'), MIME['.js']);
  const abs = path.join(PUBLIC, path.normalize('/' + rel));
  return serveFile(res, abs, abs.endsWith('.html') ? MIME['.html'] : undefined);
}

// ---------- live updates (SSE) ----------
const clients = new Map(); // response -> may see private projects
const pending = new Set();
let flushTimer = null;

function notify(rel) {
  if (!rel) return;
  rel = rel.split(path.sep).join('/');
  if (rel.split('/').some(hidden)) return;
  scheduleHistory(rel);
  // Announce only servable files by name. For anything else, announce its folder,
  // so clients still refresh without learning the names of non-public files.
  if (!allowedFile(rel)) {
    if (!rel.includes('/')) return;
    rel = rel.slice(0, rel.lastIndexOf('/'));
  }
  pending.add(rel);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(async () => {
    const paths = [...pending];
    pending.clear();
    // Clients that may not read private projects never hear about their files.
    const priv = new Set();
    for (const proj of new Set(paths.map((p) => p.split('/')[0]))) if (await isPrivate(proj).catch(() => true)) priv.add(proj);
    const all = `data: ${JSON.stringify({ paths })}\n\n`;
    const pub = paths.filter((p) => !priv.has(p.split('/')[0]));
    const some = `data: ${JSON.stringify({ paths: pub })}\n\n`;
    for (const [c, full] of clients) if (full) c.write(all); else if (pub.length) c.write(some);
  }, 150);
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
setInterval(() => { for (const c of clients.keys()) c.write(': ping\n\n'); }, 25000);

async function snapshot(absDir, relDir, map) {
  const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (hidden(e.name)) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const abs = path.join(absDir, e.name);
    if (e.isDirectory()) await snapshot(abs, rel, map);
    else if (e.isFile()) {
      const st = await statOrNull(abs);
      if (st) map.set(rel, `${st.mtimeMs}:${st.size}`);
    }
  }
}

function startWatcher() {
  if (!POLL_MS) {
    try {
      fs.watch(REAL_DOCS, { recursive: true }, (_ev, f) => notify(f?.toString()))
        .on('error', (e) => console.error('watcher error:', e.message));
      console.log('live updates: inotify');
      return;
    } catch (e) {
      console.warn('fs.watch unavailable, falling back to polling:', e.message);
    }
  }
  let prev = null;
  const scan = async () => {
    const next = new Map();
    await snapshot(REAL_DOCS, '', next);
    if (prev) {
      for (const [k, v] of next) if (prev.get(k) !== v) notify(k);
      for (const k of prev.keys()) if (!next.has(k)) notify(k);
    }
    prev = next;
  };
  const ms = POLL_MS || 1000;
  scan().finally(() => setInterval(() => scan().catch(() => {}), ms));
  console.log(`live updates: polling every ${ms}ms`);
}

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
    if (p.startsWith('/api/raw/')) return await handleRaw(req, res, p.slice('/api/raw/'.length), url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });

    if (p === '/api/events') return sse(req, res);
    if (p === '/api/me') {
      const u = AUTH?.user(req);
      return send(res, 200, { signIn: !!AUTH, user: u ? { name: u.name, email: u.email } : null });
    }
    if (p === '/api/projects') return send(res, 200, await listProjects(canReadPrivate(req)));
    if (p === '/api/search') return send(res, 200, await search(q('q') || '', q('project'), canReadPrivate(req)));
    // Every other endpoint reads one project, named by ?project= or the first segment of ?path=.
    if (p.startsWith('/api/') && await hiddenFrom(req, q('project') || q('path'))) return send(res, 404, { error: 'not found' });
    if (p === '/api/tree') {
      const r = await resolveSafe(q('project'));
      if (!r?.rel) return send(res, 400, { error: 'missing or invalid ?project=' });
      return send(res, 200, await walk(r.abs, r.rel, true));
    }
    if (p === '/api/page') {
      const page = q('rev') != null ? await getRevisionPage(q('path'), q('rev'))
        : q('version') != null ? await getVersionPage(q('path'), q('version'))
          : await getPage(q('path'));
      return page ? send(res, 200, page) : send(res, 404, { error: 'not found' });
    }
    if (p === '/api/history') {
      if (q('path')) {
        const h = await pageHistory(q('path'));
        return h ? send(res, 200, h) : send(res, 400, { error: 'invalid ?path= (must be a .md page)' });
      }
      const h = q('project') && await projectHistory(q('project'), {
        commit: q('commit'), version: q('version'), limit: Math.min(Number(q('limit')) || 200, 1000),
      });
      return h ? send(res, 200, h) : send(res, 400, { error: 'pass ?path=<page.md> or ?project=NAME' });
    }
    if (p === '/api/versions') {
      const v = q('project') && await listVersions(q('project'));
      return v ? send(res, 200, v) : send(res, 400, { error: 'missing or invalid ?project=' });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'unknown endpoint' });
    if (p.startsWith('/files/')) {
      const r = await resolveSafe(p.slice('/files/'.length));
      if (!r) return send(res, 400, { error: 'invalid path' });
      return allowedFile(r.abs) && !await hiddenFrom(req, r.rel) ? await serveFile(res, r.abs) : send(res, 404, { error: 'not found' });
    }
    if (p.startsWith('/static/')) return await serveStatic(res, p.slice('/static/'.length));
    return await serveStatic(res, 'index.html'); // SPA routes: /, /p/..., /search
  } catch (e) {
    if (!e.status) console.error(e);
    // Only deliberate errors carry their message; others could leak internal paths.
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
    else res.end();
  }
});

await fsp.mkdir(DOCS, { recursive: true });
REAL_DOCS = await fsp.realpath(DOCS);
HIST_ROOT = path.join(REAL_DOCS, '.history');
if (HISTORY && (await fsp.lstat(HIST_ROOT).catch(() => null))?.isSymbolicLink()) {
  console.error('history disabled: .history is a symlink');
  HISTORY = false;
}
startWatcher();
// Catch up on edits made while the server was down (first run: imports every page as its first version).
if (HISTORY) reconcile().then(() => console.log('history: up to date')).catch((e) => console.error('history:', e.message));
server.listen(PORT, () => console.log(`docs-hub listening on :${PORT}, serving ${REAL_DOCS}`));
