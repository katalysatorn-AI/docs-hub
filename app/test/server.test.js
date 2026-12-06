// End-to-end: runs server.js against a temporary docs folder and a fake OpenID provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// ---- fake OpenID provider ----
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const codes = new Map(); // code -> { nonce, challenge, sub, email }
let issuer;
const idp = http.createServer(async (req, res) => {
  const url = new URL(req.url, issuer);
  const json = (o, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (url.pathname === '/.well-known/openid-configuration') {
    return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
  }
  if (url.pathname === '/jwks') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] });
  if (url.pathname === '/token') {
    let body = ''; for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const auth = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
    const c = codes.get(f.get('code'));
    codes.delete(f.get('code'));
    const verifier = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
    if (auth !== 'docs:s3cret' || !c || verifier !== c.challenge) return json({ error: 'invalid_grant' }, 400);
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const data = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc({ iss: issuer, aud: 'docs', sub: c.sub, email: c.email, email_verified: true, name: 'Ada', nonce: c.nonce, iat: now, exp: now + 300 })}`;
    return json({ id_token: `${data}.${crypto.sign('sha256', Buffer.from(data), privateKey).toString('base64url')}`, token_type: 'Bearer' });
  }
  res.writeHead(404); res.end();
});

// ---- docs-hub under test ----
const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-hub-test-'));
const write = (rel, s) => { fs.mkdirSync(path.dirname(path.join(docs, rel)), { recursive: true }); fs.writeFileSync(path.join(docs, rel), s); };
write('pub/README.md', '# Public\n\nOpen docs.\n');
write('priv/README.md', '---\nprivate: true\n---\n\n# Secret\n\nHidden docs.\n');
write('priv/page.md', '# Page\n\nzebrafish\n');
write('priv/img.png', 'png');

let base, child;
const TOKEN = 'test-token';
test.before(async () => {
  const idpPort = await freePort();
  issuer = `http://127.0.0.1:${idpPort}`;
  await new Promise((r) => idp.listen(idpPort, '127.0.0.1', r));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server.js')], {
    env: {
      ...process.env, DOCS_DIR: docs, PORT: String(port), HISTORY: '0', API_TOKEN: TOKEN,
      OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'docs', OIDC_CLIENT_SECRET: 's3cret', PUBLIC_URL: base,
      OIDC_ALLOWED_USERS: 'ada@example.com, user-2',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not start');
});
test.after(() => { child?.kill(); idp.close(); fs.rmSync(docs, { recursive: true, force: true }); });

const get = (p, headers = {}) => fetch(base + p, { headers, redirect: 'manual' });
const PRIVATE_URLS = [
  '/api/page?path=priv', '/api/page?path=priv/page.md', '/api/tree?project=priv', '/api/versions?project=priv',
  '/api/history?path=priv/page.md', '/api/history?project=priv', '/api/raw/priv/page.md', '/files/priv/img.png',
  '/api/page?path=/priv/page.md',
];

/** Sign in through the fake provider as the given user; returns the session Cookie header. */
async function signIn({ sub = 'user-1', email = 'ada@example.com', ret = '/p/priv' } = {}) {
  const start = await get('/auth/login?return=' + encodeURIComponent(ret));
  assert.equal(start.status, 302);
  const auth = new URL(start.headers.get('location'));
  assert.equal(auth.origin + auth.pathname, `${issuer}/authorize`);
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.get('redirect_uri'), `${base}/auth/callback`);
  const flowCookie = start.headers.getSetCookie()[0].split(';')[0];
  const code = crypto.randomBytes(8).toString('hex');
  codes.set(code, { nonce: auth.searchParams.get('nonce'), challenge: auth.searchParams.get('code_challenge'), sub, email });
  const cb = await get(`/auth/callback?code=${code}&state=${auth.searchParams.get('state')}`, { Cookie: flowCookie });
  const session = cb.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('docs_session=') && c.length > 14);
  return { cb, cookie: session };
}

test('signed out: private projects are hidden everywhere', async () => {
  const projects = await (await get('/api/projects')).json();
  assert.deepEqual(projects.map((p) => p.name), ['pub']);
  assert.equal(projects[0].private, false);
  for (const u of PRIVATE_URLS) assert.equal((await get(u)).status, 404, u);
  assert.deepEqual(await (await get('/api/search?q=zebrafish')).json(), []);
  assert.deepEqual(await (await get('/api/search?q=zebrafish&project=priv')).json(), []);
  assert.equal((await get('/api/page?path=pub')).status, 200);
  assert.deepEqual(await (await get('/api/me')).json(), { signIn: true, user: null });
});

test('the API token reads private projects', async () => {
  const h = { Authorization: `Bearer ${TOKEN}` };
  assert.equal(await (await get('/api/raw/priv/page.md', h)).text(), '# Page\n\nzebrafish\n');
  assert.equal((await (await get('/api/projects', h)).json()).length, 2);
});

test('signing in through OIDC unlocks private projects', async () => {
  const { cb, cookie } = await signIn();
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/p/priv');
  assert.ok(cookie, 'session cookie set');
  const h = { Cookie: cookie };
  const me = await (await get('/api/me', h)).json();
  assert.deepEqual(me.user, { name: 'Ada', email: 'ada@example.com' });
  const projects = await (await get('/api/projects', h)).json();
  assert.equal(projects.find((p) => p.name === 'priv').private, true);
  for (const u of PRIVATE_URLS) assert.equal((await get(u, h)).status, 200, u);
  assert.equal((await (await get('/api/search?q=zebrafish', h)).json()).length, 1);

  const out = await get('/auth/logout', h);
  assert.match(out.headers.getSetCookie()[0], /Max-Age=0/);
});

test('sign-in refuses users not on OIDC_ALLOWED_USERS, but allows them by sub', async () => {
  const denied = await signIn({ sub: 'user-3', email: 'eve@example.com' });
  assert.equal(denied.cb.status, 403);
  assert.equal(denied.cookie, undefined);
  const bySub = await signIn({ sub: 'user-2', email: 'bob@example.com' });
  assert.equal(bySub.cb.status, 302);
});

test('sign-in rejects a bad state, a forged session and an off-site return', async () => {
  assert.equal((await get('/auth/callback?code=x&state=y')).status, 400);
  const { cookie } = await signIn({ ret: '//evil.example' });
  const forged = cookie.replace(/\.[^.]+$/, '.AAAA');
  assert.equal((await get('/api/page?path=priv', { Cookie: forged })).status, 404);
  const { cb } = await signIn({ ret: 'https://evil.example/' });
  assert.equal(cb.headers.get('location'), '/');
});

test('live updates leave out private files for signed-out readers', async () => {
  const listen = async (headers) => {
    const ctrl = new AbortController();
    const r = await fetch(`${base}/api/events`, { headers, signal: ctrl.signal });
    const reader = r.body.getReader();
    let buf = '';
    return {
      async next() {
        while (!buf.includes('data: {')) buf += new TextDecoder().decode((await reader.read()).value);
        const msg = JSON.parse(buf.slice(buf.indexOf('data: {') + 6).split('\n')[0]);
        buf = '';
        return msg.paths;
      },
      close: () => ctrl.abort(),
    };
  };
  const anon = await listen({});
  const admin = await listen({ Authorization: `Bearer ${TOKEN}` });
  await new Promise((r) => setTimeout(r, 100));
  write('priv/new.md', '# New\n');
  assert.deepEqual(await admin.next(), ['priv/new.md']);
  write('pub/new.md', '# New\n');
  assert.deepEqual(await anon.next(), ['pub/new.md']); // the private change never arrived
  anon.close(); admin.close();
});
