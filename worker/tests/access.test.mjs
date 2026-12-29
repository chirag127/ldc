import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAccessVerifier } from '../src/access.mjs';

const issuer = 'https://synthetic-team.cloudflareaccess.com';
const audience = 'synthetic-application';
const epoch = 1800000000000;
const fixtures = Promise.all(['first', 'second'].map(async kid => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  return { privateKey, jwk: { ...await exportJWK(publicKey), kid, alg: 'RS256', use: 'sig' } };
}));
const encode = text => Buffer.from(text).toString('base64url');
async function token(key, claims = {}, header = {}) {
  return new SignJWT({ iss: issuer, aud: audience, exp: epoch / 1000 + 1000, nbf: epoch / 1000 - 1, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: key.jwk.kid, typ: 'JWT', ...header }).sign(key.privateKey);
}
const response = keys => new Response(JSON.stringify({ keys }));

test('validates a synthetic signature and exact claims', async () => {
  const [key] = await fixtures;
  let calls = 0;
  const validate = createAccessVerifier({ issuer, audience, clock: () => epoch,
    fetcher: async (url, options) => {
      calls++;
      assert.equal(url, `${issuer}/cdn-cgi/access/certs`);
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers['Accept-Encoding'], 'identity');
      assert.ok(options.signal instanceof AbortSignal);
      return response([key.jwk]);
    } });
  assert.equal(await validate(await token(key)), true);
  assert.equal(await validate(await token(key, { aud: ['other', audience] })), true);
  for (const claims of [
    { iss: `${issuer}/` }, { iss: 'https://other.cloudflareaccess.com' }, { aud: 'other' },
    { aud: [audience, 1] }, { aud: [] }, { exp: epoch / 1000 },
    { exp: '1800001000' }, { exp: null }, { nbf: epoch / 1000 + 1 }, { nbf: null },
  ]) assert.equal(await validate(await token(key, claims)), false);
  for (const header of [{ typ: 'jwt' }, { typ: 'other' }, { kid: '' }]) {
    assert.equal(await validate(await token(key, {}, header)), false);
  }
  assert.equal(calls, 1);
});

test('rejects malformed encodings, duplicate members and signature tampering', async () => {
  const [key, other] = await fixtures;
  let calls = 0;
  const validate = createAccessVerifier({ issuer, audience, clock: () => epoch,
    fetcher: async () => { calls++; return response([key.jwk]); } });
  for (const value of [null, '', 'x'.repeat(16385), 'a.b', 'a.b.c.d', 'a=.b.c', 'e30.e30.e30',
    `${encode('{"alg":"none","alg":"RS256","kid":"first"}')}.e30.e30`,
    `${encode('{"alg":"RS256","kid":"first","crit":[]}')}.e30.e30`,
  ]) assert.equal(await validate(value), false);
  assert.equal(calls, 0);
  assert.equal(await validate(await token(other, {}, { kid: key.jwk.kid })), false);
  const parts = (await token(key)).split('.');
  parts[1] = encode(JSON.stringify({ iss: issuer, aud: audience, nbf: epoch / 1000 - 1, exp: epoch / 1000 + 2000 }));
  assert.equal(await validate(parts.join('.')), false);
});

test('rejects missing and unsafe configuration', () => {
  for (const badIssuer of ['', 'http://synthetic-team.cloudflareaccess.com', `${issuer}/`, `${issuer}:443`,
    'https://a.b.cloudflareaccess.com', 'https://a.cloudflareaccess.com@evil.example', 'https://A.cloudflareaccess.com']) {
    assert.throws(() => createAccessVerifier({ issuer: badIssuer, audience }));
  }
  for (const badAudience of ['', ' ', 'a\nb', 'x'.repeat(257), null]) {
    assert.throws(() => createAccessVerifier({ issuer, audience: badAudience }));
  }
});

test('rotates atomically, throttles misses and expires cached keys', async () => {
  const [first, second] = await fixtures;
  let now = epoch;
  let calls = 0;
  let available = [first.jwk];
  const validate = createAccessVerifier({ issuer, audience, clock: () => now,
    fetcher: async () => { calls++; return response(available); } });
  const oldToken = await token(first);
  const newToken = await token(second);
  assert.equal(await validate(oldToken), true);
  available = [second.jwk];
  assert.equal(await validate(newToken), false);
  assert.equal(calls, 1);
  now += 30000;
  assert.equal(await validate(newToken), true);
  assert.equal(await validate(oldToken), false);
  assert.equal(calls, 2);
  now += 300000;
  available = [];
  assert.equal(await validate(newToken), false);
  assert.equal(await validate(newToken), false);
  assert.equal(calls, 3);
});

test('shares an in-flight fetch and throttles fetch failures', async () => {
  const [key] = await fixtures;
  const jwt = await token(key);
  let release;
  let calls = 0;
  const validate = createAccessVerifier({ issuer, audience, clock: () => epoch,
    fetcher: () => { calls++; return new Promise(resolve => { release = resolve; }); } });
  const results = [validate(jwt), validate(jwt), validate(jwt)];
  release(response([key.jwk]));
  assert.deepEqual(await Promise.all(results), [true, true, true]);
  assert.equal(calls, 1);
  let failures = 0;
  const broken = createAccessVerifier({ issuer, audience, clock: () => epoch,
    fetcher: async () => { failures++; throw new Error('Unavailable'); } });
  assert.equal(await broken(jwt), false);
  assert.equal(await broken(jwt), false);
  assert.equal(failures, 1);
});

test('bounds streamed JWKS and rejects unsafe or ambiguous keys', async () => {
  const [key] = await fixtures;
  const jwt = await token(key);
  const cases = [
    () => new Response('redirect', { status: 302, headers: { Location: 'https://example.com' } }),
    () => new Response('{}', { headers: { 'content-encoding': 'gzip' } }),
    () => new Response('{}', { headers: { 'content-length': '65537' } }),
    () => new Response('{}', { headers: { 'content-length': '-1' } }),
    () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(40000));
      controller.enqueue(new Uint8Array(30000));
      controller.close();
    } })),
    () => response(Array.from({ length: 9 }, (_, i) => ({ ...key.jwk, kid: String(i) }))),
    () => response([key.jwk, key.jwk]),
    () => new Response('{"keys":[],"keys":[]}'),
    () => new Response('{"keys":[{"kid":"first","k\\u0069d":"first"}]}'),
    ...[{ alg: 'RS512' }, { use: 'enc' }, { key_ops: ['sign'] }, { n: 'AQ' }, { e: 'Ag' },
      { d: 'AQ' }].map(change => () => response([{ ...key.jwk, ...change }])),
  ];
  for (const fetcher of cases) {
    const validate = createAccessVerifier({ issuer, audience, clock: () => epoch, fetcher });
    assert.equal(await validate(jwt), false);
  }
});

test('rechecks expiry after fetching keys', async () => {
  const [key] = await fixtures;
  let now = epoch;
  const validate = createAccessVerifier({ issuer, audience, clock: () => now,
    fetcher: async () => { now += 2000; return response([key.jwk]); } });
  assert.equal(await validate(await token(key, { exp: epoch / 1000 + 1 })), false);
});

test('deadline includes a stalled streamed response body', async t => {
  const [key] = await fixtures;
  const jwt = await token(key);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  const validate = createAccessVerifier({ issuer, audience, clock: () => epoch,
    fetcher: async () => new Response(new ReadableStream({
      pull() { started(); return new Promise(() => {}); },
      cancel() { cancelled = true; },
    })) });
  const result = validate(jwt);
  await reading;
  t.mock.timers.tick(5000);
  assert.equal(await result, false);
  assert.equal(cancelled, true);
});
