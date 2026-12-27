import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFromEnv } from '../../server/auth.js';
import { fixture } from '../support/db.js';

test('Discord public key is optional and requires exactly 64 hexadecimal characters', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-discord-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'synthetic-roles.json');
  await writeFile(file, JSON.stringify([{ id: '100000000000000001', handle: 'Fixture' }]));
  const env = { APP_ORIGIN: 'https://scheduler.test', COOKIE_SECRET: 'x'.repeat(32), DISCORD_CLIENT_ID: '100000000000000001', DISCORD_CLIENT_SECRET: 'fixture', ADMINS_FILE: file };
  assert.equal((await configFromEnv(env)).publicKey, undefined);
  assert.equal((await configFromEnv({ ...env, DISCORD_PUBLIC_KEY: '' })).publicKey, undefined);
  const key = 'aF'.repeat(32);
  assert.equal((await configFromEnv({ ...env, DISCORD_PUBLIC_KEY: key })).publicKey, key);
  for (const value of ['a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64)])
    await assert.rejects(configFromEnv({ ...env, DISCORD_PUBLIC_KEY: value }), { status: 400 });
});

async function roster(f, campaignId, discordId, discordName) {
  return f.db.castMember.create({ data: { campaignId, discordId, discordName, realName: `PRIVATE ${discordName}`, characterName: discordName, companions: [] } });
}

async function setup(f, extra = {}) {
  return (await f.post(201, { ...f.meta, rule: f.firstRule, status: 'active', ...extra })).id;
}

test('attendance scopes rows, private reasons, and changes to assigned GM, scheduler admins and linked players', async t => {
  const f = await fixture(t);
  const { db, config, gm, other, admin, call, login, actAs, ui } = f;
  for (const id of [gm, other, admin]) await login(id);
  const id = await setup(f);
  const hidden = await setup(f, { gmId: admin });
  const player = await roster(f, id, other, 'Player');
  const unlinked = await roster(f, id, null, 'Unlinked');
  const retired = await roster(f, id, null, 'Retired');
  await db.castMember.update({ where: { id: retired.id }, data: { retired: true } });
  const { next: [slot, skipped, cancelled], latest } = await call(`${ui}/campaigns/${id}`, 200, { as: gm });
  await db.slot.update({ where: { id: skipped.id }, data: { skipped: true, number: null } });
  await db.slot.update({ where: { id: cancelled.id }, data: { cancelled: true, number: null } });
  await db.absence.createMany({ data: [
    { slotId: slot.id, castId: retired.id, reason: 'Retired', private: false },
    { slotId: skipped.id, castId: player.id, reason: 'Skipped date only', private: false },
    { slotId: cancelled.id, castId: player.id, reason: 'Cancelled date only', private: false },
  ] });
  const path = `${ui}/attendance`, target = `${path}/${slot.id}`;
  const put = (as, body, status = 200, route = target) => call(route, status, { as, method: 'PUT', body });
  const row = async as => (await call(path, 200, { as })).find(r => r.slotId === slot.id);
  assert.deepEqual(await row(admin), await row(gm));
  const all = await call(path, 200, { as: other });
  assert.ok(all.every(r => r.campaignId === id && new Date(r.startsAt) > new Date()));
  const skippedRow = all.find(r => r.slotId === skipped.id);
  assert.equal(skippedRow.skipped, true);
  assert.equal(skippedRow.count, 1);
  assert.deepEqual(skippedRow.out, [{ castId: player.id, name: 'Player', reason: 'Skipped date only', private: false }]);
  assert.ok(!all.some(r => r.slotId === cancelled.id || r.slotId === latest.id));
  const initial = await row(other);
  assert.deepEqual([initial.gm, initial.castId, initial.count, initial.total], [false, player.id, 2, 2]);
  assert.deepEqual(initial.players.map(p => p.castId).sort(), [player.id, unlinked.id].sort());
  assert.ok(!JSON.stringify(initial).includes('PRIVATE'));
  const own = await row(gm);
  assert.equal(own.gm, true);
  assert.equal(own.castId, null);
  const adminRows = await call(path, 200, { as: admin });
  assert.deepEqual([...new Set(adminRows.map(r => r.campaignId))].sort(), [id, hidden].sort());
  assert.ok(adminRows.every(r => r.gm && r.castId === null));
  assert.ok(!adminRows.some(r => r.slotId === cancelled.id || r.slotId === latest.id));
  await put(other, { out: true, reason: 'x'.repeat(181) }, 400);
  assert.deepEqual(await put(other, { out: true, reason: 'Private player reason', private: true }), { changed: true });
  assert.deepEqual(await put(other, { out: true, edit: true, reason: 'x'.repeat(180), private: true }), { changed: true });
  assert.equal((await row(other)).out[0].reason, 'x'.repeat(180));
  assert.deepEqual(await put(other, { out: true, edit: true, reason: 'Updated player reason', private: true }), { changed: true });
  assert.deepEqual(await put(gm, { out: true, castId: unlinked.id, reason: 'Private GM reason', private: true }), { changed: true });
  const filtered = await row(other);
  assert.equal(filtered.count, 0);
  assert.deepEqual(filtered.out.find(r => r.castId === unlinked.id), { castId: unlinked.id, name: 'Unlinked', reason: '', private: false });
  assert.equal(filtered.out.find(r => r.castId === player.id).reason, 'Updated player reason');
  assert.equal((await row(gm)).out.find(r => r.castId === unlinked.id).reason, 'Private GM reason');
  await put(other, { out: false, castId: unlinked.id }, 403);
  assert.deepEqual(await row(admin), await row(gm));
  await put(other, { out: false, castId: unlinked.id, admin: true }, 400);
  await put(admin, { out: true }, 403);
  assert.deepEqual(await put(admin, { out: true, edit: true, castId: unlinked.id, reason: 'Admin override', private: false }), { changed: true });
  assert.deepEqual((await row(admin)).out.find(r => r.castId === unlinked.id), { castId: unlinked.id, name: 'Unlinked', reason: 'Admin override', private: true });
  assert.deepEqual((await row(other)).out.find(r => r.castId === unlinked.id), { castId: unlinked.id, name: 'Unlinked', reason: '', private: false });
  const jobs = await db.discordJob.findMany({ where: { kind: 'attendance' } });
  assert.ok(jobs.some(({ payload }) => payload.actor === admin && payload.gmId === gm && payload.castId === unlinked.id && payload.action === 'edit' && payload.slotId === slot.id));
  assert.deepEqual(await put(admin, { out: false, castId: unlinked.id }), { changed: true });
  assert.deepEqual(await put(admin, { out: true, castId: unlinked.id, reason: 'Admin out', private: false }), { changed: true });
  assert.equal((await row(admin)).out.find(r => r.castId === unlinked.id).private, true);
  const selfActing = await actAs(admin, admin);
  assert.deepEqual([selfActing.id, selfActing.admin, selfActing.actingAs], [admin, false, true]);
  assert.equal(await row(admin), undefined);
  assert.ok((await call(path, 200, { as: admin })).every(r => r.campaignId === hidden && r.gm));
  await put(admin, { out: false, castId: player.id }, 404);
  await login(admin);
  const adminRole = config.admins.get(admin);
  config.admins.delete(admin);
  assert.equal(await row(admin), undefined);
  await put(admin, { out: false, castId: unlinked.id }, 404);
  config.admins.set(admin, adminRole);
  await put(other, { out: false }, 404, `${path}/${latest.id}`);
  await put(other, { out: false }, 404, `${path}/${cancelled.id}`);
  await put(other, { out: 'false' }, 400);
  await put(other, { out: false, actor: gm }, 400);
  await put(other, { out: false }, 400, `${path}/invalid`);
  await call(target, 403, { as: other, method: 'PUT', body: { out: false }, headers: { origin: 'https://invalid.test' } });
  assert.deepEqual(await put(other, { out: false }), { changed: true });
  assert.deepEqual(await put(other, { out: false }), { changed: false });
  assert.equal((await row(gm)).count, 1);
  await db.castMember.update({ where: { id: player.id }, data: { retired: true } });
  assert.deepEqual(await call(path, 200, { as: other }), []);
  await put(other, { out: true }, 404);
  await db.campaign.update({ where: { id }, data: { status: 'paused' } });
  assert.equal(await row(gm), undefined);
  assert.equal(await row(admin), undefined);
  await put(gm, { out: false, castId: unlinked.id }, 404);
  await put(admin, { out: false, castId: unlinked.id }, 404);
});

test('Discord global settings are admin-only, validated, and cannot reuse scheduling channels', async t => {
  const f = await fixture(t);
  const { admin, gm, other, ui, call, login } = f;
  await login(admin);
  await login(gm);
  await setup(f, { settings: { guildId: admin, schedulingChannelId: other } });
  const path = `${ui}/admin/discord`;
  const data = { guildId: admin, channelId: gm, timezone: 'America/Chicago', hour: 8 };
  const put = (body, status = 200, as = admin) => call(path, status, { as, method: 'PUT', body });
  assert.deepEqual(await call(path, 200, { as: admin }), []);
  await call(path, 403, { as: gm });
  await put(data, 403, gm);
  for (const body of [{ ...data, guildId: 'bad' }, { ...data, channelId: 'bad' }, { ...data, timezone: 'bad' },
    { ...data, hour: -1 }, { ...data, hour: 24 }, { ...data, hour: '8' }, { ...data, token: 'bad' }]) await put(body, 400);
  await put({ ...data, channelId: other }, 409);
  assert.deepEqual(await put(data), data);
  await put({ ...data, guildId: gm }, 409);
  const updated = { ...data, hour: 0, timezone: 'UTC' };
  assert.deepEqual(await put(updated), updated);
  assert.deepEqual(await call(path, 200, { as: admin }), [updated]);
});

test('notification preferences are own-account only and test DMs fail safely', async t => {
  const { db, config, base, admin, gm, ui, login, call } = await fixture(t);
  await login(admin);
  await login(gm);
  const path = `${ui}/notifications`;
  const post = (body, status = 200) => call(path, status, { as: gm, method: 'POST', body });
  const empty = { enabled: false, failed: false, configured: false };
  assert.deepEqual(await call(path, 200, { as: gm }), empty);
  await post({ enabled: true, accountId: admin }, 400);
  await post({ enabled: 'true' }, 400);
  await call(path, 403, { as: gm, method: 'POST', body: { enabled: true }, headers: { 'x-csrf-token': '' } });
  const local = fetch;
  let success = false, discordCalls = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).origin === base) return local(url, options);
    assert.equal(new URL(url).origin, 'https://discord.com');
    discordCalls++;
    if (!success) return new Response(null, { status: 403 });
    if (new URL(url).pathname === '/api/v10/users/@me/channels') {
      assert.deepEqual(JSON.parse(options.body), { recipient_id: gm });
      return Response.json({ id: admin, type: 1, recipients: [{ id: gm }] });
    }
    assert.equal(new URL(url).pathname, `/api/v10/channels/${admin}/messages`);
    return Response.json({ id: admin });
  });
  const preference = () => db.discordPreference.findUnique({ where: { accountId: gm } });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.deepEqual(await post({ enabled: true }), { enabled: true, failed: true, configured: false });
  assert.equal(discordCalls, 0);
  assert.deepEqual((await preference()).enabledAt, new Date());
  config.botToken = 'fixture-bot';
  config.publicKey = 'a'.repeat(64);
  assert.deepEqual(await post({ enabled: true }), { enabled: true, failed: true, configured: true });
  assert.ok(discordCalls > 0);
  assert.deepEqual((await preference()).enabledAt, new Date());
  const failedCalls = discordCalls;
  await post({ enabled: true }, 429);
  assert.equal(discordCalls, failedCalls);
  t.mock.timers.tick(60_000);
  success = true;
  assert.deepEqual(await post({ enabled: true }), { enabled: true, failed: false, configured: true });
  assert.deepEqual(await call(path, 200, { as: admin }), { ...empty, configured: true });
  assert.deepEqual(await preference(), { accountId: gm, enabled: true, failed: false, enabledAt: new Date() });
  const before = discordCalls;
  await post({ enabled: true }, 429);
  assert.deepEqual(await post({ enabled: false }), { ...empty, configured: true });
  assert.deepEqual(await preference(), { accountId: gm, enabled: false, failed: false, enabledAt: null });
  await post({ enabled: true }, 429);
  assert.equal(discordCalls, before);
});

test('OAuth uses signed player mode, genuine own links, and permanently limited tokens', async t => {
  const f = await fixture(t);
  const { db, config, base, admin, gm, other, ui, call, login, sessions } = f;
  await login(admin);
  const id = await setup(f);
  const player = await roster(f, id, other, 'Linked player');
  const local = fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === 'https://discord.com/api/v10/oauth2/token') return Response.json({ access_token: options.body.get('code') });
    if (url === 'https://discord.com/api/v10/users/@me') return Response.json({ id: options.headers.Authorization.slice(7), username: 'fixture-player' });
    assert.equal(new URL(url).origin, base);
    return local(url, options);
  });
  async function oauth(actor, mode, status = 302) {
    const start = await fetch(`${base}/auth/login?mode=${mode}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const response = await fetch(`${base}/auth/callback?state=${state}&code=${actor}&mode=admin`, { redirect: 'manual', headers: { cookie } });
    assert.equal(response.status, status);
    if (status !== 302) return;
    const session = response.headers.getSetCookie().find(v => v.startsWith('gm_session=')).split(';')[0];
    const me = await call(`${ui}/me`, 200, { headers: { cookie: session } });
    sessions[actor] = { cookie: session, origin: base, 'x-csrf-token': me.csrf };
    return me;
  }
  const unrelated = '100000000000000019';
  await oauth(unrelated, 'normal', 403);
  const legacyGmMode = await oauth(other, 'gm');
  assert.deepEqual([legacyGmMode.id, legacyGmMode.admin, legacyGmMode.playerOnly], [other, false, true]);
  assert.match(sessions[other].cookie, /^gm_session=player\.[\w-]{43}$/);
  assert.equal((await oauth(other, 'normal')).playerOnly, true);
  assert.match(sessions[other].cookie, /^gm_session=player\.[\w-]{43}$/);
  await call(`${ui}/campaigns/${id}`, 403, { as: other });
  assert.ok((await call(`${ui}/attendance`, 200, { as: other })).length);
  const own = await setup(f, { gmId: admin });
  const start = await fetch(`${base}/auth/login?mode=player`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const [payload, signature] = start.headers.get('set-cookie').split(';')[0].slice('gm_oauth='.length).split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), player: false })).toString('base64url');
  await call(`/auth/callback?state=${state}&code=${admin}`, 400, { headers: { cookie: `gm_oauth=${forged}.${signature}` } });
  const me = await oauth(admin, 'player');
  assert.deepEqual([me.admin, me.playerOnly], [false, true]);
  assert.deepEqual(await call(`${ui}/attendance`, 200, { as: admin }), []);
  await call(`${ui}/campaigns/${own}`, 403, { as: admin });
  await call(`${ui}/admin/discord`, 403, { as: admin });
  config.botToken = 'fixture-bot';
  config.publicKey = 'a'.repeat(64);
  const adminPreference = { accountId: admin, enabled: true, failed: false, enabledAt: new Date() };
  await db.discordPreference.create({ data: adminPreference });
  for (const as of [admin, other]) {
    await call(`${ui}/notifications`, 403, { as });
    await call(`${ui}/notifications`, 403, { as, method: 'POST', body: { enabled: true } });
    await call(`${ui}/notifications`, 403, { as, method: 'POST', body: { enabled: false } });
  }
  assert.deepEqual(await db.discordPreference.findUnique({ where: { accountId: admin } }), adminPreference);
  for (const prefix of ['', 'gm.', 'player.player.', 'acting.']) await call(`${ui}/me`, 401, { headers: { cookie: sessions[admin].cookie.replace('player.', prefix) } });
  const adminCast = await roster(f, id, admin, 'Linked admin');
  const rows = await call(`${ui}/attendance`, 200, { as: admin });
  assert.ok(rows.length && rows.every(r => !r.gm && r.castId === adminCast.id && r.campaignId === id));
  const target = `${ui}/attendance/${rows[0].slotId}`;
  await call(target, 403, { as: admin, method: 'PUT', body: { out: true, castId: player.id } });
  assert.deepEqual(await call(target, 200, { as: admin, method: 'PUT', body: { out: true, reason: 'Own linked seat' } }), { changed: true });
  const absence = await db.absence.findUnique({ where: { slotId_castId: { slotId: rows[0].slotId, castId: adminCast.id } } });
  assert.equal(absence.reason, 'Own linked seat');
  assert.equal(absence.private, false);
  await db.castMember.update({ where: { id: player.id }, data: { retired: true } });
  assert.deepEqual(await call(`${ui}/attendance`, 200, { as: other }), []);
  await db.campaign.update({ where: { id }, data: { gmId: other } });
  await call(`${ui}/campaigns/${id}`, 403, { as: other });
  assert.equal((await call(`${ui}/me`, 200, { as: other })).playerOnly, true);
  await oauth(other, 'player', 403);
  assert.equal((await oauth(gm, 'normal', 403)), undefined);
});
