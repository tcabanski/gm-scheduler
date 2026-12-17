import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';
import { before, test } from 'node:test';
import { guardNetwork } from './no-network.js';

const config = {
  origin: 'https://scheduler.test', secure: true, secret: 'c'.repeat(32),
  clientId: '10000000000000001', clientSecret: 'fixture-client-secret', admins: new Map(),
};
const stubFetch = guardNetwork();
let makeApp;
before(async () => {
  ({ makeApp } = await import('../../server/app.js'));
});

// ponytail: Express has no native inject API; this covers GETs only. Use a maintained
// socketless injector if requests with bodies or streaming need coverage.
async function get(db, url, cookie) {
  const transport = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  transport.remoteAddress = '127.0.0.1';
  const req = new IncomingMessage(transport);
  Object.assign(req, { method: 'GET', url, httpVersion: '1.1', httpVersionMajor: 1, httpVersionMinor: 1 });
  if (cookie) req.headers.cookie = cookie;
  const res = new ServerResponse(req);
  res.assignSocket(transport);
  const end = res.end;
  let body;
  res.end = function (chunk, ...args) {
    body = chunk;
    return end.call(this, chunk, ...args);
  };
  try {
    const finished = once(res, 'finish');
    makeApp(db, config, { staticDir: false })(req, res);
    await finished;
    return { status: res.statusCode, body: JSON.parse(body), headers: res.getHeaders() };
  } finally {
    transport.destroy();
  }
}

for (const ok of [true, false]) {
  test(`GET /healthz returns ${ok ? 200 : 503} from a synthetic DB probe`, async () => {
    const probes = [];
    const db = { async $queryRaw(parts, ...args) {
      probes.push([[...parts], args]);
      if (!ok) throw new Error('fixture DB unavailable');
      return [{ '?column?': 1 }];
    } };
    const response = await get(db, '/healthz');
    assert.equal(response.status, ok ? 200 : 503);
    assert.deepEqual(response.body, { ok });
    assert.deepEqual(probes, [[['SELECT 1'], []]]);
  });
}

const now = 1_800_000_000_000;
const state = 'fixture-state';
const valid = { state, exp: now + 1, tz: 'UTC' };
const callback = `/auth/callback?state=${state}&code=fixture-code`;
const oauthCookie = '__Host-gm_oauth';
const tokenUrl = 'https://discord.com/api/v10/oauth2/token';
const profileUrl = 'https://discord.com/api/v10/users/@me';
const invalidState = 'Invalid OAuth state; sign in again';
const invalidResponse = 'Invalid or expired OAuth response; sign in again';
const upstreamError = 'Discord sign-in failed; try again';

function signedCookie(json = JSON.stringify(valid)) {
  const payload = Buffer.from(json).toString('base64url');
  const sig = createHmac('sha256', config.secret).update(payload).digest('base64url');
  return `${oauthCookie}=${payload}.${sig}`;
}

function assertOAuth(response, status, message) {
  assert.equal(response.status, status);
  assert.deepEqual(response.body, { error: message });
  const cookies = [response.headers['set-cookie']].flat();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^__Host-gm_oauth=;/);
  assert.match(cookies[0], /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
}

for (const [label, url, cookie, status, message] of [
  ['missing cookie', callback, undefined, 400, invalidState],
  ['tampered signature', callback, `${signedCookie()}x`, 400, invalidState],
  ['wrong state', '/auth/callback?state=wrong&code=fixture-code', signedCookie(), 400, invalidResponse],
  ['expired state', callback, signedCookie(JSON.stringify({ ...valid, exp: now - 1 })), 400, invalidResponse],
  ['duplicate code', `${callback}&code=other`, signedCookie(), 400, invalidResponse],
  ['oversized code', `${callback}${'x'.repeat(512)}`, signedCookie(), 400, invalidResponse],
  ['provider consent denied', `/auth/callback?state=${state}&error=access_denied`, signedCookie(), 400, invalidResponse],
  ['malformed signed JSON', callback, signedCookie('{'), 500, 'Unexpected server error'],
]) {
  test(`OAuth callback rejects ${label} without Discord or DB access`, async (t) => {
    t.mock.method(Date, 'now', () => now);
    if (status === 500) t.mock.method(console, 'error', () => {});
    const transaction = t.mock.fn();
    assertOAuth(await get({ $transaction: transaction }, url, cookie), status, message);
    assert.equal(transaction.mock.callCount(), 0);
  });
}

const tokenOk = () => ({ ok: true, json: async () => ({ access_token: 'fixture-access-token' }) });
for (const [label, steps] of [
  ['upstream token exchange denied', [[tokenUrl, () => ({ ok: false, status: 403 })]]],
  ['fetch fails', [[tokenUrl, () => { throw new Error('fixture transport error'); }]]],
  ['profile rejected', [[tokenUrl, tokenOk], [profileUrl, () => ({ ok: false })]]],
  ['malformed profile', [[tokenUrl, tokenOk], [profileUrl, () => ({ ok: true, json: async () => ({ id: 'invalid' }) })]]],
]) {
  test(`OAuth callback maps ${label} to 502 without DB access`, async (t) => {
    t.mock.method(Date, 'now', () => now);
    stubFetch(...steps);
    const transaction = t.mock.fn();
    assertOAuth(await get({ $transaction: transaction }, callback, signedCookie()), 502, upstreamError);
    assert.equal(transaction.mock.callCount(), 0);
  });
}
