import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Marked } from 'marked';
import { markedHighlight } from 'marked-highlight';
import hljs from 'highlight.js';

const DOCS = path.resolve(process.env.DOCS_DIR || '/docs');
const PORT = Number(process.env.PORT) || 3000;
const TOKEN = process.env.API_TOKEN || '';
const POLL_MS = Number(process.env.POLL_INTERVAL_MS) || 0;
const MAX_BODY = 10 * 1024 * 1024;
const PUBLIC = path.join(import.meta.dirname, 'public');
const MODULES = path.join(import.meta.dirname, 'node_modules');
const HLJS_STYLES = path.join(MODULES, 'highlight.js/styles');
const INDEX_NAMES = ['readme.md', 'index.md'];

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

/** Tree of markdown files (dirs without markdown are omitted). */
async function walk(absDir, relDir) {
  let entries;
  try { entries = await fsp.readdir(absDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (hidden(e.name)) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    const abs = path.join(absDir, e.name);
    if (e.isDirectory()) {
      const children = await walk(abs, rel);
      if (children.length) out.push({ type: 'dir', name: e.name, path: rel, children });
    } else if (e.isFile() && isMd(e.name)) {
      out.push({ type: 'file', name: e.name, path: rel });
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
async function listProjects() {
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
    let title = e.name, description = '';
    const idx = await findIndex(abs);
    if (idx) {
      const src = await fsp.readFile(idx, 'utf8').catch(() => '');
      const { meta, body } = splitFrontmatter(src);
      title = titleOf(src, e.name);
      description = meta.description || firstParagraph(body);
    }
    projects.push({ name: e.name, title, description, pages: files.length, updated });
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
  const { body } = splitFrontmatter(src);
  return { path: relp, title: titleOf(src, path.basename(abs)), html: marked.parse(body), mtime: st.mtimeMs };
}

async function search(q, project) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  const base = project ? await resolveSafe(project) : { rel: '', abs: REAL_DOCS };
  if (!base) return [];
  const results = [];
  for (const f of flat(await walk(base.abs, base.rel))) {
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
    return isMd(r.abs) ? serveFile(res, r.abs, MIME['.md']) : send(res, 404, { error: 'not found' });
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
    } else {
      await fsp.unlink(r.abs);
    }
    return send(res, 200, { ok: true, deleted: r.rel });
  }

  if (!r.rel.includes('/')) return send(res, 400, { error: 'files must live inside a project folder, e.g. myproject/README.md' });
  if (!allowedFile(r.abs)) return send(res, 400, { error: `file type not allowed; use one of ${[...ALLOWED_EXT].join(' ')}` });
  if (st?.isDirectory()) return send(res, 409, { error: 'path is a directory' });
  const body = await readBody(req);
  await atomicWrite(r.abs, body);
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
const clients = new Set();
const pending = new Set();
let flushTimer = null;

function notify(rel) {
  if (!rel) return;
  rel = rel.split(path.sep).join('/');
  if (rel.split('/').some(hidden)) return;
  // Announce only servable files by name. For anything else, announce its folder,
  // so clients still refresh without learning the names of non-public files.
  if (!allowedFile(rel)) {
    if (!rel.includes('/')) return;
    rel = rel.slice(0, rel.lastIndexOf('/'));
  }
  pending.add(rel);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    const msg = `data: ${JSON.stringify({ paths: [...pending] })}\n\n`;
    pending.clear();
    for (const c of clients) c.write(msg);
  }, 150);
}

function sse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
}
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);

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
    if (p.startsWith('/api/raw/')) return await handleRaw(req, res, p.slice('/api/raw/'.length), url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });

    if (p === '/api/events') return sse(req, res);
    if (p === '/api/projects') return send(res, 200, await listProjects());
    if (p === '/api/tree') {
      const r = await resolveSafe(q('project'));
      if (!r?.rel) return send(res, 400, { error: 'missing or invalid ?project=' });
      return send(res, 200, await walk(r.abs, r.rel));
    }
    if (p === '/api/page') {
      const page = await getPage(q('path'));
      return page ? send(res, 200, page) : send(res, 404, { error: 'not found' });
    }
    if (p === '/api/search') return send(res, 200, await search(q('q') || '', q('project')));
    if (p.startsWith('/api/')) return send(res, 404, { error: 'unknown endpoint' });
    if (p.startsWith('/files/')) {
      const r = await resolveSafe(p.slice('/files/'.length));
      if (!r) return send(res, 400, { error: 'invalid path' });
      return allowedFile(r.abs) ? await serveFile(res, r.abs) : send(res, 404, { error: 'not found' });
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
startWatcher();
server.listen(PORT, () => console.log(`docs-hub listening on :${PORT}, serving ${REAL_DOCS}`));
