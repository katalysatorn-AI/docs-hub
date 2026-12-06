// OpenID Connect sign-in (authorization code flow with PKCE) and signed session cookies.
// No dependencies: discovery, token exchange and ID token checks use node:crypto and fetch.
import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const random = (n = 32) => b64u(crypto.randomBytes(n));

/** Parse a Cookie header into an object. */
export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) {
      try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip malformed */ }
    }
  }
  return out;
}

/** HMAC-signed, expiring value: base64url(JSON).signature. */
export function sign(secret, payload, maxAgeSec) {
  const data = b64u(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + maxAgeSec }));
  return `${data}.${b64u(crypto.createHmac('sha256', secret).update(data).digest())}`;
}

/** The payload of a value made by sign(), or null if it was tampered with or has expired. */
export function verify(secret, value) {
  const [data, mac] = String(value || '').split('.');
  if (!data || !mac) return null;
  const want = crypto.createHmac('sha256', secret).update(data).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return p.exp > Date.now() / 1000 ? p : null;
  } catch { return null; }
}

/** Only same-site paths are allowed as a place to return to after sign-in. */
export function safeReturn(to) {
  to = String(to || '/');
  return to.startsWith('/') && !to.startsWith('//') && !to.startsWith('/\\') ? to : '/';
}

const ALGS = {
  RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, RS512: { hash: 'sha512' },
  PS256: { hash: 'sha256', pss: 32 }, PS384: { hash: 'sha384', pss: 48 }, PS512: { hash: 'sha512', pss: 64 },
  ES256: { hash: 'sha256', ec: true }, ES384: { hash: 'sha384', ec: true }, ES512: { hash: 'sha512', ec: true },
  EdDSA: { hash: null },
};

/** Check a JWT signature against a JWK set. Returns the claims, or throws. */
export function verifyJwt(token, jwks) {
  const [h, p, s] = String(token).split('.');
  if (!h || !p || !s) throw new Error('malformed ID token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const alg = ALGS[header.alg];
  if (!alg) throw new Error(`unsupported ID token algorithm ${header.alg}`);
  const candidates = (jwks.keys || []).filter((k) => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig'));
  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  const ok = candidates.some((jwk) => {
    try {
      const key = { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }) };
      if (alg.pss) Object.assign(key, { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: alg.pss });
      if (alg.ec) key.dsaEncoding = 'ieee-p1363';
      return crypto.verify(alg.hash, data, key, sig);
    } catch { return false; }
  });
  if (!ok) throw Object.assign(new Error('ID token signature did not verify'), { unknownKid: !candidates.length });
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}

/** Check the standard ID token claims (OIDC Core 3.1.3.7). */
export function checkClaims(claims, { issuer, clientId, nonce, now = Date.now() / 1000, skew = 60 }) {
  if (claims.iss !== issuer) throw new Error('ID token issuer mismatch');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new Error('ID token audience mismatch');
  if (aud.length > 1 && claims.azp && claims.azp !== clientId) throw new Error('ID token azp mismatch');
  if (!(claims.exp > now - skew)) throw new Error('ID token expired');
  if (claims.iat && claims.iat > now + skew) throw new Error('ID token issued in the future');
  if (claims.nonce !== nonce) throw new Error('ID token nonce mismatch');
  if (!claims.sub) throw new Error('ID token has no sub');
  return claims;
}

/**
 * Create the OIDC client from configuration. Returns null when OIDC is not configured.
 * cfg: { issuer, clientId, clientSecret, publicUrl, scopes, allowedUsers: string[], secret, sessionHours }
 */
export function createAuth(cfg) {
  if (!cfg.issuer || !cfg.clientId || !cfg.publicUrl) return null;
  const issuer = cfg.issuer.replace(/\/+$/, '');
  const base = cfg.publicUrl.replace(/\/+$/, '');
  const redirectUri = `${base}/auth/callback`;
  const secure = base.startsWith('https://');
  const secret = cfg.secret || crypto.randomBytes(32);
  const sessionSec = Math.round((cfg.sessionHours || 168) * 3600);
  const allowed = (cfg.allowedUsers || []).map((u) => u.trim().toLowerCase()).filter(Boolean);
  const SESSION = secure ? '__Host-docs_session' : 'docs_session';
  const FLOW = secure ? '__Host-docs_oidc' : 'docs_oidc';

  let discovery = null, jwks = null;
  async function getJson(url, init) {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`${init?.method || 'GET'} ${url}: HTTP ${r.status}`);
    return r.json();
  }
  async function meta() {
    if (!discovery) {
      const d = await getJson(`${issuer}/.well-known/openid-configuration`);
      if (d.issuer?.replace(/\/+$/, '') !== issuer) throw new Error('discovery issuer does not match OIDC_ISSUER');
      discovery = d;
    }
    return discovery;
  }
  async function keys(refresh = false) {
    if (!jwks || refresh) jwks = await getJson((await meta()).jwks_uri);
    return jwks;
  }

  const cookie = (name, value, maxAge) =>
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

  /** The signed-in user ({ sub, name, email }) for a request, or null. */
  function user(req) {
    return verify(secret, parseCookies(req.headers.cookie)[SESSION]);
  }

  /** Start sign-in: redirect to the identity provider. */
  async function login(req, res, returnTo) {
    const d = await meta();
    const flow = { state: random(), nonce: random(), verifier: random(48), to: safeReturn(returnTo) };
    const challenge = b64u(crypto.createHash('sha256').update(flow.verifier).digest());
    const u = new URL(d.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: 'code', client_id: cfg.clientId, redirect_uri: redirectUri, scope: cfg.scopes || 'openid profile email',
      state: flow.state, nonce: flow.nonce, code_challenge: challenge, code_challenge_method: 'S256',
    })) u.searchParams.set(k, v);
    res.writeHead(302, { Location: u.href, 'Set-Cookie': cookie(FLOW, sign(secret, flow, 600), 600), 'Cache-Control': 'no-store' });
    res.end();
  }

  /** Finish sign-in: check state, exchange the code, verify the ID token, set the session cookie. */
  async function callback(req, res, url) {
    const flow = verify(secret, parseCookies(req.headers.cookie)[FLOW]);
    const clear = cookie(FLOW, '', 0);
    const fail = (status, msg) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Set-Cookie': clear, 'Cache-Control': 'no-store' });
      res.end(`Sign-in failed: ${msg}\n`);
    };
    if (url.searchParams.get('error')) return fail(401, String(url.searchParams.get('error')).slice(0, 100));
    if (!flow || url.searchParams.get('state') !== flow.state) return fail(400, 'sign-in expired or state mismatch; try again');
    const code = url.searchParams.get('code');
    if (!code) return fail(400, 'no authorization code');

    const d = await meta();
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: flow.verifier });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    const methods = d.token_endpoint_auth_methods_supported || ['client_secret_basic'];
    if (cfg.clientSecret && methods.includes('client_secret_basic')) {
      const enc = (s) => encodeURIComponent(s);
      headers.Authorization = 'Basic ' + Buffer.from(`${enc(cfg.clientId)}:${enc(cfg.clientSecret)}`).toString('base64');
    } else {
      body.set('client_id', cfg.clientId);
      if (cfg.clientSecret) body.set('client_secret', cfg.clientSecret);
    }
    let claims;
    try {
      const tok = await getJson(d.token_endpoint, { method: 'POST', headers, body });
      if (!tok.id_token) throw new Error('token response has no id_token');
      let raw;
      try { raw = verifyJwt(tok.id_token, await keys()); } catch (e) {
        if (!e.unknownKid) throw e;
        raw = verifyJwt(tok.id_token, await keys(true)); // the provider rotated its keys
      }
      claims = checkClaims(raw, { issuer: d.issuer, clientId: cfg.clientId, nonce: flow.nonce });
    } catch (e) {
      console.error('oidc:', e.message);
      return fail(502, 'could not verify the identity provider response');
    }
    const email = claims.email && claims.email_verified !== false ? String(claims.email).toLowerCase() : null;
    if (allowed.length && !allowed.includes(claims.sub.toLowerCase()) && !(email && allowed.includes(email))) {
      return fail(403, 'this account is not allowed to sign in here');
    }
    const session = { sub: claims.sub, name: claims.name || claims.preferred_username || email || claims.sub, email };
    res.writeHead(302, {
      Location: flow.to, 'Cache-Control': 'no-store',
      'Set-Cookie': [clear, cookie(SESSION, sign(secret, session, sessionSec), sessionSec)],
    });
    res.end();
  }

  function logout(req, res) {
    res.writeHead(302, { Location: '/', 'Set-Cookie': cookie(SESSION, '', 0), 'Cache-Control': 'no-store' });
    res.end();
  }

  return { user, login, callback, logout };
}
