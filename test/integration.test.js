import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { Temporal } from '@js-temporal/polyfill';
import { makeApp } from '../server/app.js';
import { digest, token } from '../server/auth.js';

const url = process.env.TEST_DATABASE_URL;
test('PostgreSQL: browser authorization, scheduling, scoped keys and retry lifecycle', { skip: !url }, async t => {
  // Use a fresh schema even on repeated runs. Never read DATABASE_URL or a local .env.
  const isolated = new URL(url);
  const schema = `gm_test_${token().replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
  isolated.searchParams.set('schema', schema);
  const db = new PrismaClient({ datasourceUrl: isolated.href });
  t.after(async () => { try { await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await db.$disconnect(); } });
  const scratch = mkdtempSync(join(tmpdir(), 'gm-migrate-'));
  try {
    cpSync('prisma', join(scratch, 'prisma'), { recursive: true });
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      cwd: scratch, env: { ...process.env, DATABASE_URL: isolated.href, CHECKPOINT_DISABLE: '1' }, stdio: 'pipe',
    });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  const admin = '100000000000000001', gm = '100000000000000002', other = '100000000000000003';
  const admins = new Map([[admin, 'admin-fixture']]);
  const config = { admins, origin: 'http://127.0.0.1', secure: false, secret: token(), clientId: admin };
  const server = makeApp(db, config, { staticDir: false }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  config.origin = base;
  const sessions = {};
  async function login(id) {
    const raw = token(), csrf = token();
    await db.account.create({ data: { id, handle: id === other ? 'same-handle' : 'fixture', timezone: 'UTC' } });
    await db.loginSession.create({ data: { hash: digest(raw), csrf, accountId: id, expiresAt: new Date(Date.now() + 3600000) } });
    sessions[id] = { cookie: `gm_session=${raw}`, origin: base, 'x-csrf-token': csrf };
  }
  async function call(path, code, { as, key, method = 'GET', body, headers } = {}) {
    const response = await fetch(base + path, { method, headers: { ...sessions[as], ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, code, `${method} ${path}: ${text}`);
    return text ? JSON.parse(text) : null;
  }
  await login(admin);
  await login(other);
  await call('/api/ui/me', 401);
  const authStart = await fetch(`${base}/auth/login?tz=Asia%2FTokyo`, { redirect: 'manual' });
  assert.equal(authStart.status, 302);
  const redirect = new URL(authStart.headers.get('location'));
  assert.equal(redirect.origin, 'https://discord.com');
  assert.equal(redirect.searchParams.get('scope'), 'identify');
  assert.equal(redirect.searchParams.get('redirect_uri'), `${base}/auth/callback`);
  assert.equal(redirect.searchParams.get('state').length, 43);
  const oauthCookie = authStart.headers.get('set-cookie');
  assert.match(oauthCookie, /HttpOnly; SameSite=Lax/i);
  await call('/auth/callback?code=fixture&state=wrong', 400, { headers: { cookie: oauthCookie.split(';')[0] } });
  const today = Temporal.Now.plainDateISO('UTC');
  const d = n => today.add({ days: n }).toString();
  const ui = '/api/ui';
  const weekday = date => new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' }).format(new Date(date));
  const card = async (id, as = gm) => (await call(`${ui}/campaigns`, 200, { as })).find(row => row.id === id);
  const firstRule = { effective: d(-1), firstDate: d(-1), localTime: '09:00', timezone: 'UTC', honorsDst: true, duration: 120, pattern: 'weekly' };
  const meta = { name: 'Fixture campaign', shortName: 'FC', system: 'Fixture system', description: 'Synthetic content', gmId: gm, gmName: 'same-handle' };
  await call(`${ui}/campaigns`, 403, { as: admin, method: 'POST', body: {}, headers: { 'x-csrf-token': '' } });
  const { id } = await call(`${ui}/campaigns`, 201, { as: admin, method: 'POST', body: { ...meta, rule: firstRule } });
  const c = `${ui}/campaigns/${id}`, api = `/api/v1/campaigns/${id}`;
  assert.equal((await call(c, 200, { as: admin })).status, 'setup');
  assert.deepEqual(await call(`${ui}/campaigns`, 200, { as: other }), []);
  await call(c, 404, { as: other });
  await login(gm);
  await call(c, 200, { as: admin, method: 'PATCH', body: { ...meta, status: 'active' } });
  const gmView = await call(c, 200, { as: gm });
  assert.equal(gmView.cast[0].isGm, true);
  assert.equal(gmView.cast[0].characterName, 'GM');
  assert.deepEqual(gmView.cast[0].companions, []);
  for (const change of [{ characterName: 'Player' }, { companions: [{ name: 'Pip', type: 'Familiar' }] }]) {
    await call(`${c}/cast/${gmView.cast[0].id}`, 400, { as: gm, method: 'PATCH', body: { realName: 'GM', ...change } });
  }
  await call(`${c}/settings`, 400, { as: admin, method: 'PUT', body: { obsidianFolder: '../unrelated' } });
  assert.equal(gmView.settings, undefined);
  assert.equal(gmView.latest.number, 0);
  assert.equal(gmView.next.length, 4);
  const slotCount = await db.slot.count({ where: { campaignId: id } });
  assert.deepEqual((await call(c, 200, { as: gm })).next.map(s => s.id), gmView.next.map(s => s.id));
  assert.equal(await db.slot.count({ where: { campaignId: id } }), slotCount);
  await call(`${c}/settings`, 403, { as: gm, method: 'PUT', body: {} });
  await call(`${ui}/admin/processing`, 403, { as: gm });
  const player = { discordName: 'player.fixture', characterName: 'Rook', companions: [{ type: 'Familiar', name: 'Pip' }] };
  const addCast = (path, code, body, as = gm) => call(`${path}/cast`, code, { as, method: 'POST', body });
  const editCast = (member, code, body) => call(`${c}/cast/${member}`, code, { as: gm, method: 'PATCH', body });
  const rook = await addCast(c, 200, player);
  assert.match((await addCast(c, 409, { ...player, discordName: ' PLAYER.FIXTURE ', characterName: 'Bard' })).error, /Discord username.*player\.fixture.*Rook/);
  assert.match((await addCast(c, 409, { ...player, discordName: 'other.fixture', characterName: ' rOoK ' })).error, /Character name.*player\.fixture.*Rook/);
  assert.match((await addCast(c, 409, { ...player, discordName: 'other.fixture', characterName: ' gm ' })).error, /Character name.*GM/);
  await addCast(c, 404, player, other);
  await editCast(rook.id, 200, { ...player, retired: false });
  await editCast(rook.id, 409, { ...player, discordName: ' FIXTURE ', retired: false });
  await editCast(rook.id, 200, { ...player, retired: true });
  const reused = await addCast(c, 200, player);
  await editCast(rook.id, 409, { ...player, retired: false });
  await editCast(reused.id, 200, { ...player, retired: true });
  await editCast(rook.id, 200, { ...player, retired: false });
  const [one, two] = gmView.next;
  await call(`${c}/content/1`, 200, { as: gm, method: 'PATCH', body: { title: 'Manual title' } });
  await call(`${c}/slots/${two.id}`, 200, { as: gm, method: 'PATCH', body: { duration: 90 } });
  await call(`${c}/slots/${one.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: true } });
  const moved = (await call(c, 200, { as: gm })).next[0];
  assert.deepEqual([moved.id, moved.number, moved.duration, moved.content.title], [two.id, 1, 90, 'Manual title']);
  const skippedCard = await card(id);
  assert.equal(skippedCard.next.id, two.id);
  assert.equal(skippedCard.recurrence, `${weekday(firstRule.firstDate)} · Weekly`);
  for (const as of [gm, admin]) {
    assert.deepEqual(Object.keys(await card(id, as)).sort(),
      ['description', 'gm', 'id', 'name', 'next', 'recurrence', 'shortName', 'status', 'system']);
  }
  await call(`${c}/slots/${one.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: false } });
  await call(`${c}/rule`, 200, { as: admin, method: 'PUT', body: { ...firstRule, effective: d(7), firstDate: d(13), duration: 150, pattern: 'biweekly' } });
  const revised = await call(c, 200, { as: gm });
  assert.equal(revised.latest.id, gmView.latest.id);
  assert.equal(revised.next[1].duration, 90);
  assert.equal(revised.next[1].id, two.id);
  assert.equal((await card(id)).recurrence, `${weekday(firstRule.firstDate)} · Weekly`);
  const folder = '5 Friday - Blood Lords';
  const titlePrefix = 'Act I:';
  const fullSettings = { mode: 'full', obsidianFolder: folder, titlePrefix, updateNextTitle: true, updateNextTeaser: true, fixedTeaser: 'Fixed', foundryWorld: 'bloodlords', guildId: admin, schedulingChannelId: other };
  const beforeSettings = await call(c, 200, { as: admin });
  await call(c, 200, { as: admin, method: 'PATCH', body: { ...meta, status: 'active', settings: fullSettings } });
  const afterSettings = await call(c, 200, { as: admin });
  assert.deepEqual(afterSettings.rules, beforeSettings.rules);
  assert.equal(afterSettings.settings.obsidianFolder, folder);
  await call(c, 409, { as: admin, method: 'PATCH', body: { ...meta, status: 'active', startNumber: 2 } });
  await call(`${c}/audit`, 403, { as: gm });
  const keyPath = `${ui}/admin/keys`;
  const issue = (label, scopes) => call(keyPath, 201, { as: admin, method: 'POST', body: { label, scopes } });
  const reader = await issue('schedule fixture', ['schedule:read']);
  const worker = await issue('worker fixture', ['workflow:read', 'processing:write', 'content:write']);
  assert.equal(await db.apiKey.count({ where: { hash: digest(reader.key) } }), 1);
  assert.ok((await call(keyPath, 200, { as: admin })).every(k => !k.key && !k.hash));
  await call(`${api}/schedule`, 401);
  await call(`${api}/workflow`, 403, { key: reader.key });
  await call('/api/v1/campaigns', 403, { key: reader.key });
  const all = await call('/api/v1/campaigns', 200, { key: worker.key });
  assert.deepEqual(all.map(row => row.id), [id]);
  const legacySettings = { ...afterSettings.settings, driveFolder: 'fixture-drive', foundryServer: 'fixture-foundry' };
  await db.campaign.update({ where: { id }, data: { settings: legacySettings } });
  const adminView = await call(c, 200, { as: admin });
  assert.deepEqual(adminView.settings, afterSettings.settings);
  const workflow = await call(`${api}/workflow`, 200, { key: worker.key });
  assert.deepEqual(workflow.settings, adminView.settings);
  assert.equal(workflow.settings.foundryWorld, 'bloodlords');
  assert.deepEqual((await db.campaign.findUnique({ where: { id } })).settings, legacySettings);
  await call(c, 400, { as: admin, method: 'PATCH', body: { ...meta, status: 'active', settings: legacySettings } });
  await call(c, 200, { as: admin, method: 'PATCH', body: { ...meta, status: 'active', settings: adminView.settings } });
  assert.equal(workflow.startNumber, 0);
  assert.equal(workflow.rules[0].pattern, 'biweekly');
  assert.equal(workflow.cast[0].characterName, 'GM');
  assert.equal(workflow.titlePrefix, titlePrefix);
  assert.equal(workflow.settings.titlePrefix, titlePrefix);
  const [listed] = await call('/api/v1/schedule', 200, { key: reader.key });
  assert.deepEqual(listed, { id, name: meta.name, titlePrefix, shortName: meta.shortName, system: meta.system, status: 'active', routing: { guildId: admin, schedulingChannelId: other } });
  const { sessions: publicSessions, ...publicView } = await call(`${api}/schedule`, 200, { key: reader.key });
  assert.deepEqual(publicView, listed);
  assert.equal(publicSessions[0].startsAt, one.startsAt);
  const updated = await call(`${api}/next-content`, 200, { key: worker.key, method: 'PATCH', body: { slotId: one.id, number: 1, title: 'Ignored', teaser: 'Substituted' } });
  assert.deepEqual(updated.updated, ['teaser']);
  const current = (await call(c, 200, { as: gm })).next[0].content;
  assert.deepEqual([current.title, current.teaser], ['Manual title', 'Fixed']);
  const processPath = `${api}/sessions/${gmView.latest.id}/processing`;
  const start = await call(`${processPath}/start`, 200, { key: worker.key, method: 'POST' });
  assert.equal(start.attempts, 1);
  await call(`${c}/slots/${gmView.latest.id}/skip`, 409, { as: gm, method: 'PUT', body: { skipped: true } });
  const error = 'synthetic private processing error';
  await call(`${processPath}/result`, 200, { key: worker.key, method: 'PUT', body: { attempt: 1, status: 'failed', lastError: error } });
  assert.equal((await call(`${ui}/admin/processing`, 200, { as: admin })).rows[0].lastError, error);
  assert.ok(!JSON.stringify(await call(c, 200, { as: gm })).includes(error));
  const history = await call(`${c}/audit`, 200, { as: admin });
  assert.ok(history.rows.some(row => row.action === 'processing.result' && row.actor.startsWith('key:')));
  assert.ok(history.rows.some(row => row.action === 'settings.saved'));
  assert.ok(history.rows.some(row => row.action === 'content.edited' && row.actor === gm));
  const sessionList = await call(`${api}/sessions`, 200, { key: worker.key });
  assert.equal(sessionList.rows.find(s => s.id === gmView.latest.id).processing.lastError, error);
  const retry = `${ui}/admin/processing/${gmView.latest.id}/retry`;
  await call(retry, 200, { as: admin, method: 'POST' });
  await call(retry, 409, { as: admin, method: 'POST' });
  const claim = '/api/v1/processing/retries/claim';
  const claims = await Promise.all([1, 2].map(() => fetch(base + claim, { method: 'POST', headers: { authorization: `Bearer ${worker.key}` } })));
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 204]);
  assert.equal((await claims.find(r => r.status === 200).json()).attempts, 2);
  await call(`${processPath}/result`, 409, { key: worker.key, method: 'PUT', body: { attempt: 1, status: 'succeeded' } });
  await call(`${processPath}/result`, 200, { key: worker.key, method: 'PUT', body: { attempt: 2, status: 'succeeded' } });
  const rotated = await call(`${keyPath}/${reader.id}/rotate`, 201, { as: admin, method: 'POST' });
  await call('/api/v1/schedule', 401, { key: reader.key });
  await call('/api/v1/schedule', 200, { key: rotated.key });
  await call(`${keyPath}/${rotated.id}`, 204, { as: admin, method: 'DELETE' });
  await call('/api/v1/schedule', 401, { key: rotated.key });
  const post = (code, body) => call(`${ui}/campaigns`, code, { as: admin, method: 'POST', body });
  const futureRule = { ...firstRule, firstDate: d(10), effective: d(10) };
  const setup = { ...meta, status: 'active', startNumber: 1, rule: futureRule };
  const editFolder = ' 6 Friday - Exact folder ';
  await post(400, { ...setup, settings: { mode: 'full', obsidianFolder: '   ' } });
  assert.match((await post(409, { ...setup, settings: { obsidianFolder: folder } })).error, /already used/);
  assert.equal(await db.campaign.count(), 1);
  const { id: secondId } = await post(201, { ...setup, settings: { mode: 'full', obsidianFolder: editFolder } });
  const secondPath = `${ui}/campaigns/${secondId}`;
  const read = () => call(secondPath, 200, { as: admin });
  const patch = (code, body) => call(secondPath, code, { as: admin, method: 'PATCH', body });
  const before = await read();
  assert.deepEqual([before.status, before.next[0].number, before.settings.obsidianFolder], ['active', 1, editFolder]);
  assert.equal(before.settings.titlePrefix, '');
  await call(`${secondPath}/settings`, 409, { as: admin, method: 'PUT', body: { obsidianFolder: folder } });
  await call(`${secondPath}/settings`, 200, { as: admin, method: 'PUT', body: before.settings });
  const changes = { ...meta, name: 'Edited together', status: 'paused', startNumber: 4,
    settings: { obsidianFolder: editFolder, mode: 'full', foundryWorld: 'New world' },
    rule: { ...futureRule, pattern: 'biweekly' } };
  await patch(409, { ...changes, settings: { obsidianFolder: folder } });
  await patch(409, { ...changes, rule: firstRule });
  assert.deepEqual(await read(), before);
  await patch(200, changes);
  const after = await read();
  assert.deepEqual([after.name, after.status, after.next[0].number, after.settings.foundryWorld, after.rules[0].pattern],
    ['Edited together', 'paused', 4, 'New world', 'biweekly']);
  const extra = await call(`${secondPath}/slots`, 200, { as: gm, method: 'POST', body: {
    startsAt: `${d(2)}T12:00:00Z`, duration: 90,
  } });
  const extraCard = await card(secondId);
  assert.equal(extraCard.next.id, extra.id);
  assert.equal(extraCard.recurrence, `${weekday(futureRule.firstDate)} · Every 2 weeks`);
  const regular = after.next[0];
  await call(`${secondPath}/slots/${regular.id}`, 200, {
    as: admin, method: 'PATCH', body: { startsAt: `${regular.date}T12:00:00Z` },
  });
  await call(`${ui}/me`, 200, { as: gm, method: 'PATCH', body: { timezone: 'Pacific/Honolulu' } });
  const localRecurrence = `${weekday(d(9))} · Every 2 weeks`;
  const localCard = await card(secondId);
  assert.equal(localCard.recurrence, localRecurrence);
  assert.deepEqual(localCard.next, extraCard.next);
  assert.equal((await card(secondId, admin)).recurrence, extraCard.recurrence);
  await call(`${ui}/me`, 200, { as: admin, method: 'PATCH', body: { timezone: 'Pacific/Honolulu' } });
  assert.equal((await card(secondId, admin)).recurrence, localRecurrence);
  await call(`${ui}/me`, 200, { as: admin, method: 'PATCH', body: { timezone: 'UTC' } });
  assert.equal(await card(secondId, other), undefined);
  await call(`${secondPath}/slots/${extra.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: true } });
  const regularCard = await card(secondId);
  assert.equal(regularCard.recurrence, localRecurrence);
  assert.equal(regularCard.next.startsAt, `${regular.date}T12:00:00.000Z`);
  await call(`${ui}/me`, 200, { as: gm, method: 'PATCH', body: { timezone: 'UTC' } });

  const recordingChannelId = '123456789012345699';
  const putSettings = (path, code, body) => call(`${path}/settings`, code, { as: admin, method: 'PUT', body });
  const claimsSettings = { foundryWorld: 'bloodlords', recordingChannelId };
  await putSettings(c, 200, { ...adminView.settings, mode: 'off', recordingChannelId: ` ${recordingChannelId} ` });
  assert.equal((await call(c, 200, { as: admin })).settings.recordingChannelId, recordingChannelId);
  await post(400, { ...setup, status: 'setup', settings: { foundryPosting: true, foundryWorld: ' ' } });
  await putSettings(secondPath, 400, { foundryPosting: true });
  for (const [key, label] of [['foundryWorld', 'Foundry world ID'], ['recordingChannelId', 'Recording channel ID']]) {
    const { error } = await post(409, { ...setup, settings: { [key]: claimsSettings[key] } });
    assert.ok(error.includes(label) && error.includes(meta.name) && error.includes(id), error);
  }
  const { id: sharedId } = await post(201, { ...setup, status: 'setup', settings: claimsSettings });
  const sharedPath = `${ui}/campaigns/${sharedId}`;
  await addCast(sharedPath, 200, player);
  await addCast(sharedPath, 409, player);
  await patch(200, { ...meta, status: 'paused', settings: claimsSettings });
  const blockingPlayer = { ...player, discordName: 'same-handle' };
  const blocker = await addCast(secondPath, 200, blockingPlayer);
  await addCast(secondPath, 409, { ...blockingPlayer, characterName: 'Other' });
  assert.match((await patch(409, { ...meta, status: 'paused', gmId: other })).error, /Discord username.*same-handle/);
  await patch(400, { ...meta, status: 'paused', settings: { foundryPosting: true, foundryWorld: ' ' } });
  await patch(409, { ...meta, status: 'active' });
  await call(sharedPath, 409, { as: admin, method: 'PATCH', body: { ...meta, status: 'active' } });
  await patch(409, { ...meta, status: 'active', settings: { recordingChannelId } });
  await patch(200, { ...meta, status: 'active', settings: {} });
  await putSettings(secondPath, 409, { recordingChannelId });
  await putSettings(secondPath, 409, { foundryWorld: '  BloodLORDS  ' });
  await call(`${secondPath}/cast/${blocker.id}`, 200, { as: gm, method: 'PATCH', body: { ...blockingPlayer, retired: true } });
  const replacementId = '100000000000000004';
  await patch(200, { ...meta, status: 'ended', settings: claimsSettings, gmId: replacementId });
  assert.equal((await read()).cast.find(row => row.isGm && !row.retired).discordId, replacementId);
  await call(secondPath, 404, { as: gm });
  await putSettings(c, 200, { ...adminView.settings, foundryWorld: '' });
  await call(sharedPath, 200, { as: admin, method: 'PATCH', body: { ...meta, status: 'active' } });

  for (const settings of [
    { obsidianFolder: 'Concurrent folder' },
    { foundryWorld: 'concurrent-world' },
    { recordingChannelId: '123456789012345698' },
  ]) {
    const races = await Promise.all([1, 2].map(() => fetch(`${base}${ui}/campaigns`, {
      method: 'POST', headers: { ...sessions[admin], 'content-type': 'application/json' },
      body: JSON.stringify({ ...setup, settings }),
    })));
    assert.deepEqual(races.map(r => r.status).sort(), [201, 409]);
  }

  const { id: draftId } = await post(201, { ...meta, rule: futureRule, settings: { obsidianFolder: '   ' } });
  await post(201, { ...meta, rule: futureRule, settings: { obsidianFolder: '   ' } });
  const draftPath = `${ui}/campaigns/${draftId}`;
  const draft = await call(draftPath, 200, { as: admin });
  await call(draftPath, 409, { as: admin, method: 'PATCH', body: {
    ...meta, name: 'Must roll back', status: 'active', rule: firstRule, settings: { obsidianFolder: 'Unused' },
  } });
  assert.deepEqual(await call(draftPath, 200, { as: admin }), draft);
  await call(draftPath, 200, { as: admin, method: 'PATCH', body: {
    ...meta, status: 'active', rule: { ...futureRule, duration: 90 },
  } });
  const launched = await call(draftPath, 200, { as: admin });
  assert.equal(launched.status, 'active');
  assert.deepEqual(launched.rules.map(r => r.duration), [90]);
  const { id: manualId } = await post(201, { ...setup, rule: { ...firstRule, pattern: 'manual' } });
  const monthly = { ...futureRule, effective: d(360), firstDate: d(360), pattern: 'monthly', ordinal: 2 };
  const monthlyPath = `${ui}/campaigns/${manualId}`;
  for (const [ordinal, label] of [[2, 'Second'], [-1, 'Last']]) {
    await call(`${monthlyPath}/rule`, 200, { as: admin, method: 'PUT', body: { ...monthly, ordinal } });
    assert.equal((await card(manualId)).recurrence, `${label} ${weekday(monthly.firstDate)} · Monthly`);
  }
  const { next } = await card(manualId);
  await call(`${monthlyPath}/slots/${next.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: true } });
  const manualCard = await card(manualId);
  assert.equal(manualCard.next, undefined);
  assert.equal(manualCard.recurrence, 'No fixed schedule');
  await call(`${ui}/logout`, 204, { as: gm, method: 'POST' });
  await call(c, 401, { as: gm });

  const localFetch = fetch;
  let oauthHandle = 'same-handle';
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === 'https://discord.com/api/v10/oauth2/token')
      return Response.json({ access_token: options.body.get('code') });
    if (url === 'https://discord.com/api/v10/users/@me')
      return Response.json({ id: options.headers.Authorization.slice('Bearer '.length), username: oauthHandle });
    assert.equal(new URL(url).origin, base);
    return localFetch(url, options);
  });
  async function discordLogin(id, gmOnly, as, status = 302, tz) {
    const query = new URLSearchParams(gmOnly ? { mode: 'gm' } : {});
    if (tz) query.set('tz', tz);
    const start = await fetch(`${base}/auth/login${query.size ? `?${query}` : ''}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const oauth = start.headers.get('set-cookie').split(';')[0];
    // A conflicting callback mode must have no effect in either direction.
    const path = `/auth/callback?code=${id}&state=${state}&mode=${gmOnly ? 'admin' : 'gm'}`;
    const prior = sessions[as]?.cookie;
    const response = await fetch(base + path, { redirect: 'manual', headers: { cookie: prior ? `${oauth}; ${prior}` : oauth } });
    assert.equal(response.status, status);
    if (status === 302) {
      const cookie = response.headers.getSetCookie().find(value => value.startsWith('gm_session=')).split(';')[0];
      const { csrf } = await call(`${ui}/me`, 200, { headers: { cookie } });
      if (prior) await call(`${ui}/me`, 401, { as });
      return { cookie, origin: base, 'x-csrf-token': csrf };
    }
  }
  const [payload, signature] = oauthCookie.split(';')[0].slice('gm_oauth='.length).split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), gm: true })).toString('base64url');
  await call(`/auth/callback?code=${admin}&state=${redirect.searchParams.get('state')}`, 400,
    { headers: { cookie: `gm_oauth=${forged}.${signature}` } });
  await discordLogin(other, true, undefined, 403);
  const first = '100000000000000005';
  admins.set(first, 'first-login-fixture');
  sessions[first] = await discordLogin(first, false, undefined, 302, 'Asia/Tokyo');
  assert.equal((await call(`${ui}/me`, 200, { as: first })).timezone, 'Asia/Tokyo');
  await call(`${ui}/me`, 200, { as: first, method: 'PATCH', body: { timezone: 'UTC' } });
  sessions[first] = await discordLogin(first, false, first, 302, 'Pacific/Pago_Pago');
  assert.equal((await call(`${ui}/me`, 200, { as: first })).timezone, 'UTC');
  await addCast(sharedPath, 200, { ...player, discordName: ' Same-Handle ', characterName: 'Bard' }, admin);
  sessions[gm] = await discordLogin(gm, true);
  assert.match(sessions[gm].cookie, /^gm_session=[\w-]{43}$/);
  assert.equal((await call(c, 200, { as: gm })).cast.find(row => row.isGm).discordName, 'same-handle');
  assert.equal((await call(sharedPath, 200, { as: gm })).cast.find(row => row.isGm).discordName, 'fixture');
  sessions.restricted = await discordLogin(admin, true, admin);
  const me = await call(`${ui}/me`, 200, { as: 'restricted' });
  assert.deepEqual([me.id, me.admin], [admin, false]);
  assert.deepEqual(await call(`${ui}/campaigns`, 200, { as: 'restricted' }), []);

  sessions[admin] = await discordLogin(admin, false, 'restricted');
  assert.match(sessions[admin].cookie, /^gm_session=[\w-]{43}$/);
  assert.equal((await call(`${ui}/me`, 200, { as: admin })).admin, true);
  const { id: ownId } = await post(201, { ...meta, gmId: admin, rule: futureRule });
  const ownPath = `${ui}/campaigns/${ownId}`;
  const collision = await addCast(ownPath, 200, { ...player, discordName: 'New-Handle' }, admin);
  oauthHandle = 'new-handle';
  sessions[admin] = await discordLogin(admin, false, admin);
  assert.equal((await call(`${ui}/me`, 200, { as: admin })).admin, true);
  const ownCast = (await call(ownPath, 200, { as: admin })).cast;
  assert.equal(ownCast.find(row => row.isGm).discordName, 'same-handle');
  assert.equal(ownCast.find(row => row.id === collision.id).discordName, 'New-Handle');
  assert.equal((await db.account.findUnique({ where: { id: admin } })).handle, 'new-handle');
  const ownPatch = { ...meta, gmId: admin, status: 'setup' };
  assert.match((await call(ownPath, 409, { as: admin, method: 'PATCH', body: ownPatch })).error, /Discord username.*New-Handle/);
  await call(`${ownPath}/cast/${collision.id}`, 200, { as: admin, method: 'PATCH', body: { ...player, discordName: 'New-Handle', retired: true } });
  sessions.restricted = await discordLogin(admin, true, admin);
  assert.equal((await call(ownPath, 200, { as: 'restricted' })).cast.find(row => row.isGm).discordName, 'new-handle');
  assert.deepEqual((await call(`${ui}/campaigns`, 200, { as: 'restricted' })).map(row => row.id), [ownId]);
  await call(c, 404, { as: 'restricted' });
  await call(`${ui}/campaigns/${ownId}/audit`, 403, { as: 'restricted' });
  await call(`${ui}/admin/processing`, 403, { as: 'restricted' });
  await call(`${ui}/me`, 400, { as: 'restricted', method: 'PATCH', body: { timezone: 'UTC', admin: true } });
  await call(`${ui}/me`, 200, { as: 'restricted', method: 'PATCH', body: { timezone: 'Asia/Tokyo' } });
  await call(`${ui}/admin/processing?mode=admin`, 403, { as: 'restricted' });
  const cookie = sessions.restricted.cookie;
  assert.match(cookie, /^gm_session=gm\.[\w-]{43}$/);
  for (const prefix of ['', 'GM.', 'gm.gm.'])
    await call(`${ui}/me`, 401, { headers: { cookie: cookie.replace('gm.', prefix) } });
  await call(`${ui}/logout`, 204, { as: 'restricted', method: 'POST' });
  await call(`${ui}/me`, 401, { as: 'restricted' });
});
