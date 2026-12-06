import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sign, verify, safeReturn, parseCookies, verifyJwt, checkClaims } from '../auth.js';

const jwt = (claims, privateKey, kid = 'k1', alg = 'RS256') => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc({ alg, kid, typ: 'JWT' })}.${enc(claims)}`;
  const opts = alg === 'ES256' ? { key: privateKey, dsaEncoding: 'ieee-p1363' } : privateKey;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), opts).toString('base64url')}`;
};

test('signed values round-trip and reject tampering and expiry', () => {
  const v = sign('s', { a: 1 }, 60);
  assert.equal(verify('s', v).a, 1);
  assert.equal(verify('other', v), null);
  assert.equal(verify('s', v.replace(/^./, 'x')), null);
  assert.equal(verify('s', sign('s', { a: 1 }, -1)), null);
  assert.equal(verify('s', 'garbage'), null);
});

test('safeReturn only allows same-site paths', () => {
  assert.equal(safeReturn('/p/x?v=1'), '/p/x?v=1');
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', '', null]) assert.equal(safeReturn(bad), '/');
});

test('parseCookies', () => {
  assert.deepEqual(parseCookies('a=1; b=%20x; bad'), { a: '1', b: ' x' });
});

test('verifyJwt checks RS256 and ES256 signatures against the JWK set', () => {
  for (const [type, alg, opts] of [['rsa', 'RS256', { modulusLength: 2048 }], ['ec', 'ES256', { namedCurve: 'P-256' }]]) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync(type, opts);
    const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] };
    assert.equal(verifyJwt(jwt({ sub: 'u' }, privateKey, 'k1', alg), jwks).sub, 'u');
    const other = crypto.generateKeyPairSync(type, opts).privateKey;
    assert.throws(() => verifyJwt(jwt({ sub: 'u' }, other, 'k1', alg), jwks), /did not verify/);
    assert.throws(() => verifyJwt(jwt({ sub: 'u' }, privateKey, 'k2', alg), jwks), (e) => e.unknownKid);
  }
});

test('checkClaims enforces issuer, audience, expiry and nonce', () => {
  const now = 1000, ok = { iss: 'https://id', aud: 'c', exp: 2000, iat: 990, nonce: 'n', sub: 'u' };
  const opts = { issuer: 'https://id', clientId: 'c', nonce: 'n', now };
  assert.equal(checkClaims(ok, opts).sub, 'u');
  assert.throws(() => checkClaims({ ...ok, iss: 'https://x' }, opts), /issuer/);
  assert.throws(() => checkClaims({ ...ok, aud: ['x'] }, opts), /audience/);
  assert.throws(() => checkClaims({ ...ok, exp: 900 }, opts), /expired/);
  assert.throws(() => checkClaims({ ...ok, nonce: 'm' }, opts), /nonce/);
});
