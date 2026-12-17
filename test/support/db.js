import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { Temporal } from '@js-temporal/polyfill';
import { makeApp } from '../../server/app.js';
import { digest, token } from '../../server/auth.js';

export async function fixture(t, { staticDir = false } = {}) {
  // Migrate only a random test schema. Keep Prisma CLI outside the checkout so it cannot load .env.
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to an isolated PostgreSQL database');
  const isolated = new URL(process.env.TEST_DATABASE_URL);
  const schema = `gm_test_${token().replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
  isolated.searchParams.set('schema', schema);
  const db = new PrismaClient({ datasourceUrl: isolated.href });
  const scratch = mkdtempSync(join(tmpdir(), 'gm-migrate-'));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    try { await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await db.$disconnect(); }
  });
  try {
    cpSync('prisma', join(scratch, 'prisma'), { recursive: true });
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      cwd: scratch, env: { ...process.env, DATABASE_URL: isolated.href, CHECKPOINT_DISABLE: '1' }, stdio: 'ignore',
    });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  const admin = '100000000000000001', gm = '100000000000000002', other = '100000000000000003';
  const admins = new Map([[admin, 'admin-fixture']]);
  const config = { admins, origin: 'http://127.0.0.1', secure: false, secret: token(), clientId: admin };
  server = makeApp(db, config, { staticDir }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  config.origin = base;
  const sessions = {};
  async function login(id, gmOnly = false) {
    const raw = (gmOnly ? 'gm.' : '') + token(), csrf = token();
    await db.account.upsert({ where: { id }, update: {}, create: { id, handle: id === other ? 'same-handle' : 'fixture', timezone: 'UTC' } });
    await db.loginSession.create({ data: { hash: digest(raw), csrf, accountId: id, expiresAt: new Date(Date.now() + 3600000) } });
    sessions[id] = { cookie: `gm_session=${raw}`, origin: base, 'x-csrf-token': csrf };
  }
  async function call(path, code, { as, key, method = 'GET', body, headers } = {}) {
    const response = await fetch(base + path, { method, headers: { ...sessions[as], ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, code, `${method} ${path}: ${response.ok ? response.status : text}`);
    return text ? JSON.parse(text) : null;
  }
  const today = Temporal.Now.plainDateISO('UTC');
  const d = n => today.add({ days: n }).toString();
  const ui = '/api/ui';
  const card = async (id, as = gm) => (await call(`${ui}/campaigns`, 200, { as })).find(row => row.id === id);
  const firstRule = { effective: d(-1), firstDate: d(-1), localTime: '09:00', timezone: 'UTC', honorsDst: true, duration: 120, pattern: 'weekly' };
  const meta = { name: 'Fixture campaign', shortName: 'FC', system: 'Fixture system', description: 'Synthetic content', gmId: gm, gmName: 'same-handle' };
  const post = (code, body) => call(`${ui}/campaigns`, code, { as: admin, method: 'POST', body });
  return { db, config, base, admin, gm, other, admins, sessions, login, call, ui, today, d, meta, firstRule, card, post };
}
