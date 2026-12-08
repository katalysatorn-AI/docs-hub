// Projects follow their GitHub repo's visibility: checked against a fake GitHub API and through signed webhooks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TOKEN = 'test-token';
const GIT_TOKEN = 'gh-read-token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-hub-vis-'));
const data = path.join(tmp, 'data');
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

// Fake GitHub: o/pub is public, o/priv is private, o/down errors, anything else is 404.
const seenAuth = [];
const authBySlug = {};
const visibility = { 'o/pub': false, 'o/priv': true, 'o/forced': true, 'ai/named': false };
const api = http.createServer((req, res) => {
  seenAuth.push(req.headers.authorization);
  const slug = req.url.replace(/^\/repos\//, '');
  authBySlug[slug] = req.headers.authorization;
  if (slug === 'o/down') { res.writeHead(500); return res.end(); }
  if (!(slug in visibility)) { res.writeHead(404); return res.end('{}'); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ full_name: slug, private: visibility[slug] }));
});

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function repo(name) {
  const dir = path.join(tmp, name);
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { env });
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs/README.md'), `# ${name}\n`);
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'add', '-A'], { env });
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'docs'], { env });
  return dir;
}

let server, base;
before(async () => {
  const apiPort = await freePort();
  await new Promise((r) => api.listen(apiPort, '127.0.0.1', r));
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ projects: [
    { name: 'pub', repo: repo('pub'), github: 'o/pub' },
    { name: 'priv', repo: repo('priv'), github: 'o/priv' },
    { name: 'gone', repo: repo('gone'), github: 'o/gone' },
    { name: 'down', repo: repo('down'), github: 'o/down' },
    { name: 'forced', repo: repo('forced'), github: 'o/forced', private: false },
    { name: 'local', repo: repo('local') },
    { name: 'named', repo: repo('named'), github: 'ai/named', token: 'ai-org', madeBy: 'Claude' },
  ] }));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server.js')], {
    env: { ...env, DATA_DIR: data, PORT: String(port), API_TOKEN: TOKEN, GIT_TOKEN, GIT_TOKEN_AI_ORG: 'ai-read-token', SYNC_INTERVAL_MIN: '0', GITHUB_API_URL: `http://127.0.0.1:${apiPort}` },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    const all = await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) => r.json(), () => []);
    if (all.length === 7) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not come up');
});

after(() => {
  server?.kill();
  api.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const publicNames = async () => (await (await fetch(`${base}/api/projects`)).json()).map((p) => p.name);

test('projects follow their GitHub repo; unknown visibility fails closed', async () => {
  // gone (404) and down (error) stay private; forced is public by config; local has no GitHub repo.
  assert.deepEqual(await publicNames(), ['forced', 'local', 'named', 'pub']);
  assert.equal((await fetch(`${base}/api/page?path=priv`)).status, 404);
  assert.ok(seenAuth.includes(`Bearer ${GIT_TOKEN}`), 'GIT_TOKEN is used for the visibility check');
});

test('a signed webhook applies a visibility change right away', async () => {
  const hook = async (full, priv) => {
    const payload = JSON.stringify({ repository: { full_name: full, private: priv } });
    const sig = 'sha256=' + crypto.createHmac('sha256', TOKEN).update(payload).digest('hex');
    return fetch(`${base}/api/sync`, { method: 'POST', body: payload, headers: { 'X-GitHub-Event': 'repository', 'X-Hub-Signature-256': sig } });
  };
  visibility['o/pub'] = true; // the API agrees, so the sync's own check keeps it private
  assert.equal((await hook('O/Pub', true)).status, 200);
  assert.deepEqual(await publicNames(), ['forced', 'local', 'named']);
  visibility['o/pub'] = false;
  assert.equal((await hook('o/pub', false)).status, 200);
  assert.deepEqual(await publicNames(), ['forced', 'local', 'named', 'pub']);
});

test('an unsigned webhook cannot change visibility', async () => {
  const payload = JSON.stringify({ repository: { full_name: 'o/priv', private: false } });
  const r = await fetch(`${base}/api/sync`, { method: 'POST', body: payload, headers: { 'X-GitHub-Event': 'repository' } });
  assert.equal(r.status, 401);
  assert.ok(!(await publicNames()).includes('priv'));
});

test('a project with "token" uses its own named token, and shows who made it', async () => {
  assert.equal(authBySlug['ai/named'], 'Bearer ai-read-token');
  assert.equal(authBySlug['o/pub'], `Bearer ${GIT_TOKEN}`);
  const all = await (await fetch(`${base}/api/projects`)).json();
  assert.equal(all.find((p) => p.name === 'named').madeBy, 'Claude');
  assert.equal(all.find((p) => p.name === 'pub').madeBy, null);
});
