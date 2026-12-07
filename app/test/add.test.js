// Adding projects through POST /api/projects: repos served over git's dumb HTTP protocol, webhooks on a fake GitHub API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TOKEN = 'test-token';
const WEBHOOK_TOKEN = 'gh-hook-token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-hub-add-'));
const data = path.join(tmp, 'data');
const served = path.join(tmp, 'served');
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { env });

/** A repo with the given files on `branch`, published as a bare repo under served/<name>.git. */
function repo(name, files, branch = 'main') {
  const dir = path.join(tmp, 'src', name);
  git('init', '-q', '-b', branch, dir);
  for (const [f, s] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), s);
  }
  git('-C', dir, 'add', '-A');
  git('-C', dir, 'commit', '-q', '-m', 'docs');
  const bare = path.join(served, `${name}.git`);
  git('clone', '-q', '--bare', dir, bare);
  git('--git-dir', bare, 'update-server-info');
}

// Dumb HTTP git server: static files of the bare repos.
const gitServer = http.createServer((req, res) => {
  const file = path.join(served, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(served) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
  res.writeHead(200); res.end(fs.readFileSync(file));
});

// Fake GitHub: o/hooked already has the webhook, o/denied refuses the token, others accept a new one.
const hooks = { 'o/hooked': [{ config: { url: 'PUBLIC/api/sync' } }], 'o/new': [] };
const created = [];
const api = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const json = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const m = /^\/repos\/(o\/[\w-]+)(\/hooks)?$/.exec(req.url);
  if (!m) return json(404, {});
  if (!m[2]) return json(200, { private: false });
  if (req.headers.authorization !== `Bearer ${WEBHOOK_TOKEN}`) return json(401, {});
  if (m[1] === 'o/denied') return json(403, {});
  if (req.method === 'GET') return json(200, hooks[m[1]] ?? []);
  created.push({ slug: m[1], ...JSON.parse(body) });
  return json(201, {});
});

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

let server, base, gitBase, publicUrl;
before(async () => {
  repo('alpha', { 'docs/README.md': '# Alpha\n\nFirst.\n', 'docs/guide.md': '# Guide\n' });
  repo('trunky', { 'documentation/README.md': '# Trunky\n' }, 'trunk');
  repo('hooked', { 'docs/README.md': '# Hooked\n' });
  repo('denied', { 'docs/README.md': '# Denied\n' });
  const [gitPort, apiPort, port] = await Promise.all([freePort(), freePort(), freePort()]);
  await new Promise((r) => gitServer.listen(gitPort, '127.0.0.1', r));
  await new Promise((r) => api.listen(apiPort, '127.0.0.1', r));
  gitBase = `http://127.0.0.1:${gitPort}`;
  base = `http://127.0.0.1:${port}`;
  publicUrl = 'https://docs.example.com';
  hooks['o/hooked'][0].config.url = `${publicUrl}/api/sync`;
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ note: 'kept', projects: [] }));
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server.js')], {
    env: {
      ...process.env, DATA_DIR: data, PORT: String(port), SYNC_INTERVAL_MIN: '0', API_TOKEN: TOKEN,
      WEBHOOK_TOKEN, PUBLIC_URL: publicUrl, GITHUB_API_URL: `http://127.0.0.1:${apiPort}`,
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not start');
});
after(() => { server?.kill(); gitServer.close(); api.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const add = (body, headers = { Authorization: `Bearer ${TOKEN}` }) => fetch(`${base}/api/projects`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const config = () => JSON.parse(fs.readFileSync(path.join(data, 'projects.json'), 'utf8'));

test('adding needs sign-in or the API token, and JSON', async () => {
  assert.equal((await add({ repo: `${gitBase}/alpha.git` }, {})).status, 401);
  assert.deepEqual((await (await fetch(`${base}/api/me`)).json()).canAdd, false);
  const form = await fetch(`${base}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
  assert.deepEqual(config().projects, []);
});

test('rejects bad input', async () => {
  for (const repo of ['/etc', 'file:///tmp/x.git', 'git@github.com:o/x.git', 'ext::sh -c x', '', 'https://u:p@example.com/x.git']) {
    assert.equal((await add({ repo })).status, 400, repo);
  }
  assert.equal((await add({ repo: `${gitBase}/alpha.git`, name: '../x' })).status, 400);
  assert.equal((await add({ repo: `${gitBase}/alpha.git`, dir: '../..' })).status, 400);
  assert.equal((await add({ repo: `${gitBase}/alpha.git`, branch: '--upload-pack=x' })).status, 400);
  assert.deepEqual(config().projects, []);
});

test('adds a repo, names it after the repo, and serves it right away', async () => {
  const r = await add({ repo: `${gitBase}/alpha.git` });
  assert.equal(r.status, 201);
  const out = await r.json();
  assert.equal(out.name, 'alpha');
  assert.equal(out.branch, 'main');
  assert.equal(out.pages, 2);
  assert.equal(out.webhook.status, 'manual'); // not a GitHub repo
  assert.deepEqual(config(), { note: 'kept', projects: [{ name: 'alpha', repo: `${gitBase}/alpha.git` }] });
  const page = await (await fetch(`${base}/api/page?path=alpha/guide.md`)).json();
  assert.match(page.html, /Guide/);
});

test('finds the default branch and takes a custom name and folder', async () => {
  const r = await add({ repo: `${gitBase}/trunky.git`, name: 'tr', dir: 'documentation' });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).branch, 'trunk');
  assert.deepEqual(config().projects[1], { name: 'tr', repo: `${gitBase}/trunky.git`, branch: 'trunk', dir: 'documentation' });
});

test('refuses duplicates', async () => {
  assert.equal((await add({ repo: `${gitBase}/trunky.git`, name: 'tr' })).status, 409);
  assert.equal((await add({ repo: `${gitBase}/alpha`, name: 'other' })).status, 409);
  assert.equal(config().projects.length, 2);
});

test('a repo that cannot be fetched is not kept', async () => {
  const r = await add({ repo: `${gitBase}/missing.git` });
  assert.equal(r.status, 502);
  assert.equal(config().projects.length, 2);
  assert.ok(!fs.existsSync(path.join(data, 'repos', 'missing.git')));
  assert.ok(!(await (await fetch(`${base}/api/projects`)).json()).some((p) => p.name === 'missing'));
  assert.equal((await add({ repo: `${gitBase}/alpha.git`, name: 'nobranch', branch: 'nope', dir: 'x' })).status, 502);
});

test('adds the GitHub webhook once, and reports when GitHub refuses', async () => {
  const a = await (await add({ repo: `${gitBase}/hooked.git`, github: 'o/hooked' })).json();
  assert.equal(a.webhook.status, 'exists');
  const b = await (await add({ repo: `${gitBase}/denied.git`, github: 'o/denied' })).json();
  assert.equal(b.webhook.status, 'failed');
  const c = await (await add({ repo: `${gitBase}/alpha.git`, name: 'alpha2', dir: 'docs/', github: 'o/new' })).status;
  assert.equal(c, 409); // same repo and folder as alpha
  repo('fresh', { 'docs/README.md': '# Fresh\n' });
  const d = await (await add({ repo: `${gitBase}/fresh.git`, github: 'o/new' })).json();
  assert.equal(d.webhook.status, 'created');
  assert.deepEqual(created, [{
    slug: 'o/new', name: 'web', active: true, events: ['push', 'repository'],
    config: { url: `${publicUrl}/api/sync`, content_type: 'json', secret: TOKEN, insecure_ssl: '0' },
  }]);
});
