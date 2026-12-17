import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { guardNetwork } from './no-network.js';

guardNetwork();
let configFromEnv, rateLimit;
before(async () => {
  ({ configFromEnv, rateLimit } = await import('../../server/auth.js'));
});

const admin = { id: '10000000000000001', handle: '  Fixture GM  ' };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gm-scheduler-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    APP_ORIGIN: 'https://scheduler.test:8443/',
    COOKIE_SECRET: 'c'.repeat(32),
    DISCORD_CLIENT_ID: '10000000000000002',
    DISCORD_CLIENT_SECRET: 'fixture-client-secret',
    ADMINS_FILE: join(dir, 'admins.json'),
  };
  await writeFile(env.ADMINS_FILE, JSON.stringify([admin]));
  return env;
}

test('configFromEnv reads synthetic admins and normalizes HTTPS and loopback origins', async (t) => {
  const env = await fixture(t);
  assert.deepEqual(await configFromEnv({ ...env, TRUST_PROXY: '1', DISCORD_BOT_TOKEN: 'fixture-bot-token' }), {
    origin: 'https://scheduler.test:8443',
    secure: true,
    secret: env.COOKIE_SECRET,
    clientId: env.DISCORD_CLIENT_ID,
    clientSecret: env.DISCORD_CLIENT_SECRET,
    admins: new Map([[admin.id, 'Fixture GM']]),
    trustProxy: true,
    botToken: 'fixture-bot-token',
  });
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const origin = `http://${host}:8080`;
    const config = await configFromEnv({ ...env, APP_ORIGIN: `${origin}/`, TRUST_PROXY: 'true' });
    assert.equal(config.origin, origin);
    assert.equal(config.secure, false);
    assert.equal(config.trustProxy, false);
  }
});

test('configFromEnv rejects invalid origins and credentials', async (t) => {
  const env = await fixture(t);
  for (const APP_ORIGIN of [
    'http://scheduler.test', 'https://scheduler.test/path', 'https://scheduler.test/?x=1',
    'https://scheduler.test/#x', 'https://fixture@scheduler.test', 'ftp://localhost',
  ]) {
    await assert.rejects(configFromEnv({ ...env, APP_ORIGIN }), /APP_ORIGIN/, APP_ORIGIN);
  }
  await assert.rejects(configFromEnv({ ...env, APP_ORIGIN: 'not a URL' }), { code: 'ERR_INVALID_URL' });
  for (const change of [{ COOKIE_SECRET: 'c'.repeat(31) }, { DISCORD_CLIENT_SECRET: '' }]) {
    await assert.rejects(configFromEnv({ ...env, ...change }), /COOKIE_SECRET.*DISCORD_CLIENT_SECRET/);
  }
  await assert.rejects(configFromEnv({ ...env, DISCORD_CLIENT_ID: 'not-an-id' }), /Expected (?:a )?Discord ID/);
});

test('configFromEnv rejects invalid, malformed, and missing admin fixtures', async (t) => {
  const env = await fixture(t);
  for (const [rows, error] of [
    [[], { status: 400 }],
    [[{ ...admin, handle: ' ' }], { status: 400 }],
    [[{ ...admin, id: 'not-an-id' }], /Expected (?:a )?Discord ID/],
    [[admin, { ...admin, handle: 'Other GM' }], /Duplicate admin IDs/],
  ]) {
    await writeFile(env.ADMINS_FILE, JSON.stringify(rows));
    await assert.rejects(configFromEnv(env), error);
  }
  await writeFile(env.ADMINS_FILE, '{');
  await assert.rejects(configFromEnv(env), SyntaxError);
  await rm(env.ADMINS_FILE);
  await assert.rejects(configFromEnv(env), { code: 'ENOENT' });
});

test('rateLimit isolates IPs and rolls over at the exact boundary', (t) => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const limit = rateLimit(2, 2_500);
  const headers = new Map();
  const res = { set: (name, value) => headers.set(name, value) };
  let passed = 0;
  const request = (ip = '192.0.2.1') => {
    headers.clear();
    limit({ ip }, res, () => { passed++; });
  };

  request();
  request();
  assert.throws(request, { status: 429, message: 'Too many requests' });
  assert.equal(headers.get('Retry-After'), '3');
  request('192.0.2.2');
  now = 12_499;
  assert.throws(request, { status: 429 });
  assert.equal(headers.get('Retry-After'), '1');
  assert.equal(passed, 3);

  now = 12_500;
  request();
  assert.equal(headers.has('Retry-After'), false);
  request();
  assert.throws(request, { status: 429 });
  assert.equal(headers.get('Retry-After'), '3');
  request('192.0.2.2');
  request('192.0.2.2');
  assert.equal(passed, 7);
});
