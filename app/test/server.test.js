// End-to-end tests: build a git repo with docs/, point docs-hub at it, and query the HTTP API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const TOKEN = 'test-token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-hub-test-'));
const repo = path.join(tmp, 'repo');
const repo256 = path.join(tmp, 'repo256');
const data = path.join(tmp, 'data');
let server, base;

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const g = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { env, encoding: 'utf8' }).trim();
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
let clock = 1_700_000_000;
const commit = (msg) => {
  clock += 60;
  const d = `${clock} +0000`;
  execFileSync('git', ['-C', repo, 'add', '-A'], { env });
  execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', msg],
    { env: { ...env, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d } });
  return g('rev-parse', 'HEAD');
};

const get = async (p) => {
  const r = await fetch(base + p);
  const type = r.headers.get('content-type') || '';
  return { status: r.status, body: type.includes('json') ? await r.json() : await r.text() };
};
const sync = (headers = { Authorization: `Bearer ${TOKEN}` }, body = '', q = '') =>
  fetch(`${base}/api/sync${q}`, { method: 'POST', headers, body }).then(async (r) => ({ status: r.status, body: await r.json() }));

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const c = {};
before(async () => {
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  write('README.md', '# Repo root readme\n\nNot part of the docs.\n');
  write('src/secret.js', 'export const secret = "do-not-serve";\n');
  write('docs/README.md', '# Sample\n\nSample project summary.\n');
  write('docs/guide.md', '# Guide\n\nFirst version.\n');
  write('docs/.hidden.md', '# Hidden\n');
  c.first = commit('Add docs');
  g('tag', 'v1.0.0');
  write('docs/guide.md', '# Guide\n\nSecond version.\n');
  write('docs/sub/page.md', '# Sub page\n\nNested.\n');
  write('docs/images/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  c.second = commit('Edit guide');
  g('tag', '-a', 'v1.1.0', '-m', 'release');
  write('docs/guide.md', '# Guide\n\nUnreleased version.\n');
  write('docs/old.md', '# Old\n');
  c.third = commit('More docs');
  fs.rmSync(path.join(repo, 'docs/old.md'));
  c.fourth = commit('Remove old page');

  execFileSync('git', ['init', '-q', '-b', 'main', '--object-format=sha256', repo256], { env });
  fs.mkdirSync(path.join(repo256, 'docs'));
  fs.writeFileSync(path.join(repo256, 'docs/README.md'), '# Two five six\n');
  execFileSync('git', ['-C', repo256, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'add', '-A'], { env });
  execFileSync('git', ['-C', repo256, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'docs'], { env });
  c.sha256 = execFileSync('git', ['-C', repo256, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim();

  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ projects: [{ name: 'sample', repo, branch: 'main' }, { name: 'sha256', repo: repo256 }] }));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server.js')], {
    env: { ...env, DATA_DIR: data, PORT: String(port), API_TOKEN: TOKEN, SYNC_INTERVAL_MIN: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    const r = await get('/api/projects').catch(() => null);
    if (r?.body?.length === 2) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('server did not come up with the sample project');
});

after(() => {
  server?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('lists the project from its docs README, with latest release and head commit', async () => {
  const { body } = await get('/api/projects');
  assert.deepEqual(body.map((p) => p.name), ['sample', 'sha256']);
  assert.equal(body[0].title, 'Sample');
  assert.equal(body[0].description, 'Sample project summary.');
  assert.equal(body[0].pages, 3);
  assert.equal(body[0].version, '1.1.0');
  assert.equal(body[0].commit, c.fourth);
});

test('tree holds only pages under docs/, without hidden files', async () => {
  const { body } = await get('/api/tree?project=sample');
  const flat = (t) => t.flatMap((n) => (n.children ? flat(n.children) : [n.path]));
  assert.deepEqual(flat(body).sort(), ['sample/README.md', 'sample/guide.md', 'sample/sub/page.md']);
});

test('serves a page with the commit and release that last changed it', async () => {
  const { status, body } = await get('/api/page?path=sample/guide');
  assert.equal(status, 200);
  assert.match(body.html, /Unreleased version/);
  assert.equal(body.commit, c.third);
  assert.equal(body.version, null);
  const sub = await get('/api/page?path=sample/sub/page.md');
  assert.equal(sub.body.commit, c.second);
  assert.equal(sub.body.version, '1.1.0');
});

test('never serves anything outside docs/', async () => {
  for (const p of ['/api/raw/sample/../README.md', '/api/raw/sample/src/secret.js', '/files/sample/../src/secret.js',
    '/files/sample/.hidden.md', '/api/raw/sample/.hidden.md', '/files/sample/.git/config', '/api/page?path=sample/../src',
    '/files/sample/%2e%2e/src/secret.js']) {
    const r = await get(p);
    assert.notEqual(r.status, 200, p);
    assert.doesNotMatch(JSON.stringify(r.body), /do-not-serve|Repo root readme/, p);
  }
  const search = await get('/api/search?q=do-not-serve');
  assert.deepEqual(search.body, []);
  assert.equal((await get('/api/search?q=do-not-serve&project=sample')).body.length, 0);
});

test('serves images from docs/ with a sandboxing CSP for SVG', async () => {
  const r = await fetch(`${base}/files/sample/images/logo.svg`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /sandbox/);
});

test('page history comes from git, newest first', async () => {
  const { body } = await get('/api/history?path=sample/guide.md');
  assert.deepEqual(body.versions.map((v) => [v.event, v.commit, v.version]), [
    ['update', c.third, null], ['update', c.second, '1.1.0'], ['create', c.first, '1.0.0'],
  ]);
  const old = await get(`/api/page?path=sample/guide.md&rev=${c.first.slice(0, 7)}`);
  assert.match(old.body.html, /First version/);
  const raw = await get(`/api/raw/sample/guide.md?rev=${c.second}`);
  assert.match(raw.body, /Second version/);
});

test('deleted pages keep their history and old versions', async () => {
  assert.equal((await get('/api/page?path=sample/old.md')).status, 404);
  const { body } = await get('/api/history?path=sample/old.md');
  assert.deepEqual(body.versions.map((v) => v.event), ['delete', 'create']);
  const raw = await get(`/api/raw/sample/old.md?rev=${c.third}`);
  assert.match(raw.body, /# Old/);
});

test('release views read the docs at each tag', async () => {
  const versions = await get('/api/versions?project=sample');
  assert.deepEqual(versions.body.map((v) => [v.version, v.pages]), [['1.1.0', 2], ['1.0.0', 2]]);
  const v1 = await get('/api/page?path=sample/guide.md&version=1.0.0');
  assert.match(v1.body.html, /First version/);
  assert.equal(v1.body.version, '1.0.0');
  const readme = await get('/api/page?path=sample/README.md&version=v1.1.0');
  assert.equal(readme.body.version, '1.0.0', 'unchanged since 1.0.0');
  assert.equal((await get('/api/page?path=sample/sub/page.md&version=1.0.0')).status, 404);
  const changes = await get('/api/history?project=sample&version=1.1.0');
  assert.deepEqual(changes.body.map((e) => e.path).sort(), ['sample/guide.md', 'sample/sub/page.md']);
  const byCommit = await get(`/api/history?project=sample&commit=${c.fourth.slice(0, 8)}`);
  assert.deepEqual(byCommit.body.map((e) => [e.path, e.event]), [['sample/old.md', 'delete']]);
});

test('works with SHA-256 repositories', async () => {
  assert.equal(c.sha256.length, 64);
  const { body } = await get('/api/history?path=sha256/README.md');
  assert.equal(body.versions[0].commit, c.sha256);
  assert.match((await get(`/api/raw/sha256/README.md?rev=${c.sha256}`)).body, /Two five six/);
});

test('write API is gone', async () => {
  const r = await fetch(`${base}/api/raw/sample/new.md`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}` }, body: '# x' });
  assert.equal(r.status, 405);
});

test('sync needs the token or a valid webhook signature', async () => {
  assert.equal((await sync({})).status, 401);
  assert.equal((await sync({ Authorization: 'Bearer wrong' })).status, 401);
  const payload = JSON.stringify({ repository: { full_name: 'nobody/else' } });
  const bad = { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) };
  assert.equal((await sync(bad, payload)).status, 401);
  assert.equal((await sync({}, '', '?project=sample')).status, 401);
});

test('sync picks up new commits, by token and by signed webhook', async () => {
  write('docs/new.md', '# New page\n');
  const added = commit('Add new page');
  const r = await sync();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.synced.find((s) => s.project === 'sample'), { project: 'sample', commit: added, changed: 1 });
  assert.equal((await get('/api/page?path=sample/new')).status, 200);

  write('docs/new.md', '# New page\n\nEdited.\n');
  const edited = commit('Edit new page');
  const payload = JSON.stringify({ repository: { full_name: 'x/y' } });
  const sig = 'sha256=' + crypto.createHmac('sha256', TOKEN).update(payload).digest('hex');
  const hook = await sync({ 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sig, 'Content-Type': 'application/json' }, payload, '?project=sample');
  assert.equal(hook.status, 200);
  assert.equal(hook.body.synced[0].commit, edited);
  assert.match((await get('/api/raw/sample/new.md')).body, /Edited/);
  assert.equal((await sync(undefined, '', '?project=nope')).status, 404);
});
