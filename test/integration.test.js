import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../server/auth.js';
import { fixture } from './support/db.js';

const weekday = date => new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' }).format(new Date(date));
const player = () => ({ discordName: 'player.fixture', characterName: 'Rook', companions: [{ type: 'Familiar', name: 'Pip' }] });
const folder = '5 Friday - The Silver Lantern';
const titlePrefix = 'Act I:';
const fullSettings = ({ admin, other }) => ({
  mode: 'full', obsidianFolder: folder, titlePrefix, updateNextTitle: true, updateNextTeaser: true,
  fixedTeaser: 'Fixed', foundryWorld: 'bloodlords', guildId: admin, schedulingChannelId: other,
});
const futureSetup = ({ meta, firstRule, d }) => ({
  ...meta, status: 'active', startNumber: 1, rule: { ...firstRule, firstDate: d(10), effective: d(10) },
});

async function campaign({ post, call, ui, meta, firstRule, admin, gm }, changes = {}) {
  const { id } = await post(201, { ...meta, status: 'active', rule: firstRule, ...changes });
  const c = `${ui}/campaigns/${id}`;
  return {
    id, c, api: `/api/v1/campaigns/${id}`,
    read: (as = admin) => call(c, 200, { as }),
    patch: (code, body) => call(c, code, { as: admin, method: 'PATCH', body }),
    putSettings: (code, body) => call(`${c}/settings`, code, { as: admin, method: 'PUT', body }),
    addCast: (code, body, as = gm) => call(`${c}/cast`, code, { as, method: 'POST', body }),
  };
}

const reviseRule = ({ call, admin, firstRule, d }, c) => call(`${c}/rule`, 200, {
  as: admin, method: 'PUT', body: { ...firstRule, effective: d(7), firstDate: d(13), duration: 150, pattern: 'biweekly' },
});
const issue = ({ call, ui, admin }, label, scopes) => call(`${ui}/admin/keys`, 201, {
  as: admin, method: 'POST', body: { label, scopes },
});
const issueReader = f => issue(f, 'schedule fixture', ['schedule:read']);
const issueWorker = f => issue(f, 'worker fixture', ['workflow:read', 'processing:write', 'content:write']);

// Top-level tests run sequentially; the OAuth cases mock global fetch.
test('browser sessions enforce authentication, CSRF, and campaign permissions', async t => {
  const f = await fixture(t);
  const { admin, gm, other, login, call, ui, meta } = f;
  await login(admin);
  await login(other);
  await call(`${ui}/me`, 401);
  await call(`${ui}/campaigns`, 403, { as: admin, method: 'POST', body: {}, headers: { 'x-csrf-token': '' } });
  const { c, read, patch, addCast } = await campaign(f, { status: 'setup' });
  assert.equal((await read()).status, 'setup');
  assert.deepEqual(await call(`${ui}/campaigns`, 200, { as: other }), []);
  await call(c, 404, { as: other });
  await login(gm);
  await patch(200, { ...meta, status: 'active' });
  assert.equal((await read(gm)).settings, undefined);
  await addCast(404, player(), other);
  await call(`${c}/settings`, 403, { as: gm, method: 'PUT', body: {} });
  await call(`${ui}/admin/processing`, 403, { as: gm });
  await call(`${c}/audit`, 403, { as: gm });
  await call(`${ui}/logout`, 204, { as: gm, method: 'POST' });
  await call(c, 401, { as: gm });
});

test('roster reserves GM fields and checks normalized names across retirement', async t => {
  const f = await fixture(t);
  const { admin, gm, login, call } = f;
  await login(admin);
  await login(gm);
  const { c, read, addCast } = await campaign(f);
  const [gmMember] = (await read(gm)).cast;
  assert.equal(gmMember.isGm, true);
  assert.equal(gmMember.characterName, 'GM');
  assert.deepEqual(gmMember.companions, []);
  const editCast = (member, code, body) => call(`${c}/cast/${member}`, code, { as: gm, method: 'PATCH', body });
  for (const change of [{ characterName: 'Player' }, { companions: [{ name: 'Pip', type: 'Familiar' }] }]) {
    await editCast(gmMember.id, 400, { realName: 'GM', ...change });
  }
  const member = player();
  const rook = await addCast(200, member);
  assert.match((await addCast(409, { ...member, discordName: ' PLAYER.FIXTURE ', characterName: 'Bard' })).error, /Discord username.*player\.fixture.*Rook/);
  assert.match((await addCast(409, { ...member, discordName: 'other.fixture', characterName: ' rOoK ' })).error, /Character name.*player\.fixture.*Rook/);
  assert.match((await addCast(409, { ...member, discordName: 'other.fixture', characterName: ' gm ' })).error, /Character name.*GM/);
  await editCast(rook.id, 200, { ...member, retired: false });
  await editCast(rook.id, 409, { ...member, discordName: ' FIXTURE ', retired: false });
  await editCast(rook.id, 200, { ...member, retired: true });
  const reused = await addCast(200, member);
  await editCast(rook.id, 409, { ...member, retired: false });
  await editCast(reused.id, 200, { ...member, retired: true });
  await editCast(rook.id, 200, { ...member, retired: false });
  const draft = await campaign(f, { ...futureSetup(f), status: 'setup' });
  await draft.addCast(200, member);
  await draft.addCast(409, member);
});

test('GM reassignment rejects a roster collision and removes the old GM’s access', async t => {
  const f = await fixture(t);
  const { admin, gm, other, login, call, meta } = f;
  await login(admin);
  await login(gm);
  await login(other);
  const { c, read, patch, addCast } = await campaign(f, futureSetup(f));
  await patch(200, { ...meta, status: 'paused' });
  const blockingPlayer = { ...player(), discordName: 'same-handle' };
  const blocker = await addCast(200, blockingPlayer);
  await addCast(409, { ...blockingPlayer, characterName: 'Other' });
  assert.match((await patch(409, { ...meta, status: 'paused', gmId: other })).error, /Discord username.*same-handle/);
  await call(`${c}/cast/${blocker.id}`, 200, { as: gm, method: 'PATCH', body: { ...blockingPlayer, retired: true } });
  const replacementId = '100000000000000004';
  await patch(200, { ...meta, status: 'ended', gmId: replacementId });
  assert.equal((await read()).cast.find(row => row.isGm && !row.retired).discordId, replacementId);
  await call(c, 404, { as: gm });
});

test('schedule reads reconcile idempotently and return four upcoming sessions', async t => {
  const f = await fixture(t);
  const { db, admin, gm, login } = f;
  await login(admin);
  await login(gm);
  const { id, read } = await campaign(f);
  const gmView = await read(gm);
  assert.equal(gmView.latest.number, 0);
  assert.equal(gmView.next.length, 4);
  const slotCount = await db.slot.count({ where: { campaignId: id } });
  assert.deepEqual((await read(gm)).next.map(s => s.id), gmView.next.map(s => s.id));
  assert.equal(await db.slot.count({ where: { campaignId: id } }), slotCount);
});

test('skipping moves numbered content; rule revisions preserve history and slot overrides', async t => {
  const f = await fixture(t);
  const { admin, gm, login, call, card, firstRule } = f;
  await login(admin);
  await login(gm);
  const { id, c, read } = await campaign(f);
  const gmView = await read(gm);
  const [one, two] = gmView.next;
  await call(`${c}/content/1`, 200, { as: gm, method: 'PATCH', body: { title: 'Manual title' } });
  await call(`${c}/slots/${two.id}`, 200, { as: gm, method: 'PATCH', body: { duration: 90 } });
  await call(`${c}/slots/${one.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: true } });
  const moved = (await read(gm)).next[0];
  assert.deepEqual([moved.id, moved.number, moved.duration, moved.content.title], [two.id, 1, 90, 'Manual title']);
  const skippedCard = await card(id);
  assert.equal(skippedCard.next.id, two.id);
  assert.equal(skippedCard.recurrence, `${weekday(firstRule.firstDate)} · Weekly`);
  for (const as of [gm, admin]) {
    assert.deepEqual(Object.keys(await card(id, as)).sort(),
      ['description', 'gm', 'id', 'name', 'next', 'recurrence', 'shortName', 'status', 'system']);
  }
  await call(`${c}/slots/${one.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: false } });
  await reviseRule(f, c);
  const revised = await read(gm);
  assert.equal(revised.latest.id, gmView.latest.id);
  assert.equal(revised.next[1].duration, 90);
  assert.equal(revised.next[1].id, two.id);
  assert.equal((await card(id)).recurrence, `${weekday(firstRule.firstDate)} · Weekly`);
});

test('campaign cards use the viewer’s timezone and regular recurrence when an extra slot is next', async t => {
  const f = await fixture(t);
  const { admin, gm, other, login, call, ui, d, card, meta } = f;
  await login(admin);
  await login(gm);
  await login(other);
  const setup = futureSetup(f);
  const { id, c, read, patch } = await campaign(f, { ...setup, startNumber: 4, rule: { ...setup.rule, pattern: 'biweekly' } });
  await patch(200, { ...meta, status: 'paused' });
  const regular = (await read()).next[0];
  const extra = await call(`${c}/slots`, 200, { as: gm, method: 'POST', body: {
    startsAt: `${d(2)}T12:00:00Z`, duration: 90,
  } });
  const extraCard = await card(id);
  assert.equal(extraCard.next.id, extra.id);
  assert.equal(extraCard.recurrence, `${weekday(setup.rule.firstDate)} · Every 2 weeks`);
  await call(`${c}/slots/${regular.id}`, 200, {
    as: admin, method: 'PATCH', body: { startsAt: `${regular.date}T12:00:00Z` },
  });
  await call(`${ui}/me`, 200, { as: gm, method: 'PATCH', body: { timezone: 'Pacific/Honolulu' } });
  const localRecurrence = `${weekday(d(9))} · Every 2 weeks`;
  const localCard = await card(id);
  assert.equal(localCard.recurrence, localRecurrence);
  assert.deepEqual(localCard.next, extraCard.next);
  assert.equal((await card(id, admin)).recurrence, extraCard.recurrence);
  await call(`${ui}/me`, 200, { as: admin, method: 'PATCH', body: { timezone: 'Pacific/Honolulu' } });
  assert.equal((await card(id, admin)).recurrence, localRecurrence);
  await call(`${ui}/me`, 200, { as: admin, method: 'PATCH', body: { timezone: 'UTC' } });
  assert.equal(await card(id, other), undefined);
  await call(`${c}/slots/${extra.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: true } });
  const regularCard = await card(id);
  assert.equal(regularCard.recurrence, localRecurrence);
  assert.equal(regularCard.next.startsAt, `${regular.date}T12:00:00.000Z`);
  await call(`${ui}/me`, 200, { as: gm, method: 'PATCH', body: { timezone: 'UTC' } });
});

test('campaign cards label monthly ordinals and fall back to a manual schedule', async t => {
  const f = await fixture(t);
  const { admin, gm, login, call, d, firstRule, card } = f;
  await login(admin);
  await login(gm);
  const { id, c } = await campaign(f, { ...futureSetup(f), rule: { ...firstRule, pattern: 'manual' } });
  const monthly = { ...firstRule, effective: d(360), firstDate: d(360), pattern: 'monthly' };
  for (const [ordinal, label] of [[2, 'Second'], [-1, 'Last']]) {
    await call(`${c}/rule`, 200, { as: admin, method: 'PUT', body: { ...monthly, ordinal } });
    assert.equal((await card(id)).recurrence, `${label} ${weekday(monthly.firstDate)} · Monthly`);
  }
  const { next } = await card(id);
  await call(`${c}/slots/${next.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped: true } });
  const manualCard = await card(id);
  assert.equal(manualCard.next, undefined);
  assert.equal(manualCard.recurrence, 'No fixed schedule');
});

test('settings edits preserve rules and cannot change a started campaign’s numbering', async t => {
  const f = await fixture(t);
  const { admin, login, meta } = f;
  await login(admin);
  const { c, read, patch, putSettings } = await campaign(f);
  await reviseRule(f, c);
  await putSettings(400, { obsidianFolder: '../unrelated' });
  const beforeSettings = await read();
  await patch(200, { ...meta, status: 'active', settings: fullSettings(f) });
  const afterSettings = await read();
  assert.deepEqual(afterSettings.rules, beforeSettings.rules);
  assert.equal(afterSettings.settings.obsidianFolder, folder);
  await patch(409, { ...meta, status: 'active', startNumber: 2 });
});

test('campaign creation and compound edits enforce unique folders and roll back invalid changes', async t => {
  const f = await fixture(t);
  const { db, admin, login, meta, firstRule, post } = f;
  await login(admin);
  const setup = futureSetup(f);
  await campaign(f, { settings: { obsidianFolder: folder } });
  const editFolder = ' 6 Friday - Exact folder ';
  await post(400, { ...setup, settings: { mode: 'full', obsidianFolder: '   ' } });
  assert.match((await post(409, { ...setup, settings: { obsidianFolder: folder } })).error, /already used/);
  assert.equal(await db.campaign.count(), 1);
  const { read, patch, putSettings } = await campaign(f, { ...setup, settings: { mode: 'full', obsidianFolder: editFolder } });
  const before = await read();
  assert.deepEqual([before.status, before.next[0].number, before.settings.obsidianFolder], ['active', 1, editFolder]);
  assert.equal(before.settings.titlePrefix, '');
  await putSettings(409, { obsidianFolder: folder });
  await putSettings(200, before.settings);
  const changes = { ...meta, name: 'Edited together', status: 'paused', startNumber: 4,
    settings: { obsidianFolder: editFolder, mode: 'full', foundryWorld: 'New world' },
    rule: { ...setup.rule, pattern: 'biweekly' } };
  await patch(409, { ...changes, settings: { obsidianFolder: folder } });
  assert.deepEqual(await read(), before);
  await patch(409, { ...changes, rule: firstRule });
  assert.deepEqual(await read(), before);
  await patch(200, changes);
  const after = await read();
  assert.deepEqual([after.name, after.status, after.next[0].number, after.settings.foundryWorld, after.rules[0].pattern],
    ['Edited together', 'paused', 4, 'New world', 'biweekly']);
});

test('drafts can share blank folders and a failed launch leaves the draft unchanged', async t => {
  const f = await fixture(t);
  const { admin, login, meta, firstRule } = f;
  await login(admin);
  const { rule } = futureSetup(f);
  const draftSetup = { status: 'setup', rule, settings: { obsidianFolder: '   ' } };
  const { read, patch } = await campaign(f, draftSetup);
  await campaign(f, draftSetup);
  const draft = await read();
  await patch(409, { ...meta, name: 'Must roll back', status: 'active', rule: firstRule, settings: { obsidianFolder: 'Unused' } });
  assert.deepEqual(await read(), draft);
  await patch(200, { ...meta, status: 'active', rule: { ...rule, duration: 90 } });
  const launched = await read();
  assert.equal(launched.status, 'active');
  assert.deepEqual(launched.rules.map(r => r.duration), [90]);
});

test('active campaigns exclusively claim Foundry worlds and recording channels', async t => {
  const f = await fixture(t);
  const { admin, login, meta, post } = f;
  await login(admin);
  const setup = futureSetup(f);
  const recordingChannelId = '123456789012345699';
  const claimsSettings = { foundryWorld: 'bloodlords', recordingChannelId };
  const owner = await campaign(f, { settings: fullSettings(f) });
  const { settings } = await owner.read();
  await owner.putSettings(200, { ...settings, mode: 'off', recordingChannelId: ` ${recordingChannelId} ` });
  assert.equal((await owner.read()).settings.recordingChannelId, recordingChannelId);
  const second = await campaign(f, setup);
  await post(400, { ...setup, status: 'setup', settings: { foundryPosting: true, foundryWorld: ' ' } });
  await second.putSettings(400, { foundryPosting: true });
  for (const [key, label] of [['foundryWorld', 'Foundry world ID'], ['recordingChannelId', 'Recording channel ID']]) {
    const { error } = await post(409, { ...setup, settings: { [key]: claimsSettings[key] } });
    assert.ok(error.includes(label) && error.includes(meta.name) && error.includes(owner.id), error);
  }
  const draft = await campaign(f, { ...setup, status: 'setup', settings: claimsSettings });
  await second.patch(200, { ...meta, status: 'paused', settings: claimsSettings });
  await second.patch(400, { ...meta, status: 'paused', settings: { foundryPosting: true, foundryWorld: ' ' } });
  await second.patch(409, { ...meta, status: 'active' });
  await draft.patch(409, { ...meta, status: 'active' });
  await second.patch(409, { ...meta, status: 'active', settings: { recordingChannelId } });
  await second.patch(200, { ...meta, status: 'active', settings: {} });
  await second.putSettings(409, { recordingChannelId });
  await second.putSettings(409, { foundryWorld: '  BloodLORDS  ' });
  await second.patch(200, { ...meta, status: 'ended', settings: claimsSettings });
  await owner.putSettings(200, { ...settings, foundryWorld: '' });
  await draft.patch(200, { ...meta, status: 'active' });
});

for (const [field, value] of [
  ['obsidianFolder', 'Concurrent folder'],
  ['foundryWorld', 'concurrent-world'],
  ['recordingChannelId', '123456789012345698'],
]) {
  test(`concurrent campaign creation grants ${field} to only one campaign`, async t => {
    const f = await fixture(t);
    const { base, ui, admin, sessions, login } = f;
    await login(admin);
    const races = await Promise.all([1, 2].map(() => fetch(`${base}${ui}/campaigns`, {
      method: 'POST', headers: { ...sessions[admin], 'content-type': 'application/json' },
      body: JSON.stringify({ ...futureSetup(f), settings: { [field]: value } }),
    })));
    assert.deepEqual(races.map(r => r.status).sort(), [201, 409]);
  });
}

test('API keys enforce scopes, hide secrets, and support rotation and revocation', async t => {
  const f = await fixture(t);
  const { db, admin, login, call, ui } = f;
  await login(admin);
  const { id, api } = await campaign(f);
  const keyPath = `${ui}/admin/keys`;
  const reader = await issueReader(f);
  const worker = await issueWorker(f);
  assert.equal(await db.apiKey.count({ where: { hash: digest(reader.key) } }), 1);
  assert.ok((await call(keyPath, 200, { as: admin })).every(k => !k.key && !k.hash));
  await call(`${api}/schedule`, 401);
  await call(`${api}/workflow`, 403, { key: reader.key });
  await call('/api/v1/campaigns', 403, { key: reader.key });
  const all = await call('/api/v1/campaigns', 200, { key: worker.key });
  assert.deepEqual(all.map(row => row.id), [id]);
  const rotated = await call(`${keyPath}/${reader.id}/rotate`, 201, { as: admin, method: 'POST' });
  await call('/api/v1/schedule', 401, { key: reader.key });
  await call('/api/v1/schedule', 200, { key: rotated.key });
  await call(`${keyPath}/${rotated.id}`, 204, { as: admin, method: 'DELETE' });
  await call('/api/v1/schedule', 401, { key: rotated.key });
});

test('workflow hides legacy settings without mutating storage and rejects legacy writes', async t => {
  const f = await fixture(t);
  const { db, admin, login, call, meta } = f;
  await login(admin);
  const { id, c, api, read, patch } = await campaign(f, { settings: fullSettings(f) });
  await reviseRule(f, c);
  const { settings } = await read();
  const worker = await issueWorker(f);
  const legacySettings = { ...settings, driveFolder: 'fixture-drive', foundryServer: 'fixture-foundry' };
  await db.campaign.update({ where: { id }, data: { settings: legacySettings } });
  const adminView = await read();
  assert.deepEqual(adminView.settings, settings);
  const workflow = await call(`${api}/workflow`, 200, { key: worker.key });
  assert.deepEqual(workflow.settings, adminView.settings);
  assert.equal(workflow.settings.foundryWorld, 'bloodlords');
  assert.deepEqual((await db.campaign.findUnique({ where: { id } })).settings, legacySettings);
  await patch(400, { ...meta, status: 'active', settings: legacySettings });
  await patch(200, { ...meta, status: 'active', settings: adminView.settings });
  assert.equal(workflow.startNumber, 0);
  assert.equal(workflow.rules[0].pattern, 'biweekly');
  assert.equal(workflow.cast[0].characterName, 'GM');
  assert.equal(workflow.titlePrefix, titlePrefix);
  assert.equal(workflow.settings.titlePrefix, titlePrefix);
});

test('public schedules expose routing and agree on campaign details', async t => {
  const f = await fixture(t);
  const { admin, other, login, call, meta } = f;
  await login(admin);
  const { id, api, read } = await campaign(f, { settings: fullSettings(f) });
  const { next: [one] } = await read();
  const reader = await issueReader(f);
  const [listed] = await call('/api/v1/schedule', 200, { key: reader.key });
  assert.deepEqual(listed, { id, name: meta.name, titlePrefix, shortName: meta.shortName, system: meta.system, status: 'active', routing: { guildId: admin, schedulingChannelId: other } });
  const { sessions: publicSessions, ...publicView } = await call(`${api}/schedule`, 200, { key: reader.key });
  assert.deepEqual(publicView, listed);
  assert.equal(publicSessions[0].startsAt, one.startsAt);
});

test('worker next-content preserves a manual title and applies the fixed teaser', async t => {
  const f = await fixture(t);
  const { admin, gm, login, call } = f;
  await login(admin);
  await login(gm);
  const { c, api, read } = await campaign(f, { settings: fullSettings(f) });
  const { next: [one] } = await read(gm);
  await call(`${c}/content/1`, 200, { as: gm, method: 'PATCH', body: { title: 'Manual title' } });
  const worker = await issueWorker(f);
  const updated = await call(`${api}/next-content`, 200, { key: worker.key, method: 'PATCH', body: { slotId: one.id, number: 1, title: 'Ignored', teaser: 'Substituted' } });
  assert.deepEqual(updated.updated, ['teaser']);
  const current = (await read(gm)).next[0].content;
  assert.deepEqual([current.title, current.teaser], ['Manual title', 'Fixed']);
});

test('processing locks slots, keeps errors private, audits changes, and claims retries once', async t => {
  const f = await fixture(t);
  const { base, admin, gm, login, call, ui } = f;
  await login(admin);
  await login(gm);
  const { c, api, read, putSettings } = await campaign(f);
  await putSettings(200, fullSettings(f));
  await call(`${c}/content/1`, 200, { as: gm, method: 'PATCH', body: { title: 'Manual title' } });
  const { latest } = await read(gm);
  const worker = await issueWorker(f);
  const processPath = `${api}/sessions/${latest.id}/processing`;
  const start = await call(`${processPath}/start`, 200, { key: worker.key, method: 'POST' });
  assert.equal(start.attempts, 1);
  await call(`${c}/slots/${latest.id}/skip`, 409, { as: gm, method: 'PUT', body: { skipped: true } });
  const error = 'synthetic private processing error';
  await call(`${processPath}/result`, 200, { key: worker.key, method: 'PUT', body: { attempt: 1, status: 'failed', lastError: error } });
  assert.equal((await call(`${ui}/admin/processing`, 200, { as: admin })).rows[0].lastError, error);
  assert.ok(!JSON.stringify(await read(gm)).includes(error));
  const history = await call(`${c}/audit`, 200, { as: admin });
  assert.ok(history.rows.some(row => row.action === 'processing.result' && row.actor.startsWith('key:')));
  assert.ok(history.rows.some(row => row.action === 'settings.saved'));
  assert.ok(history.rows.some(row => row.action === 'content.edited' && row.actor === gm));
  const sessionList = await call(`${api}/sessions`, 200, { key: worker.key });
  assert.equal(sessionList.rows.find(s => s.id === latest.id).processing.lastError, error);
  const retry = `${ui}/admin/processing/${latest.id}/retry`;
  await call(retry, 200, { as: admin, method: 'POST' });
  await call(retry, 409, { as: admin, method: 'POST' });
  const claim = '/api/v1/processing/retries/claim';
  const claims = await Promise.all([1, 2].map(() => fetch(base + claim, { method: 'POST', headers: { authorization: `Bearer ${worker.key}` } })));
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 204]);
  assert.equal((await claims.find(r => r.status === 200).json()).attempts, 2);
  await call(`${processPath}/result`, 409, { key: worker.key, method: 'PUT', body: { attempt: 1, status: 'succeeded' } });
  await call(`${processPath}/result`, 200, { key: worker.key, method: 'PUT', body: { attempt: 2, status: 'succeeded' } });
});

function mockDiscord(t, { base, call, ui, sessions }, handle = () => 'same-handle') {
  const localFetch = fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === 'https://discord.com/api/v10/oauth2/token')
      return Response.json({ access_token: options.body.get('code') });
    if (url === 'https://discord.com/api/v10/users/@me')
      return Response.json({ id: options.headers.Authorization.slice('Bearer '.length), username: handle() });
    assert.equal(new URL(url).origin, base);
    return localFetch(url, options);
  });
  return async function discordLogin(id, mode, as, status = 302, tz) {
    const query = new URLSearchParams();
    if (mode) query.set('mode', mode);
    if (tz) query.set('tz', tz);
    const start = await fetch(`${base}/auth/login${query.size ? `?${query}` : ''}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const oauth = start.headers.get('set-cookie').split(';')[0];
    // A conflicting callback mode must have no effect in either direction.
    const path = `/auth/callback?code=${id}&state=${state}&mode=${mode === 'player' ? 'admin' : 'gm'}`;
    const prior = sessions[as]?.cookie;
    const response = await fetch(base + path, { redirect: 'manual', headers: { cookie: prior ? `${oauth}; ${prior}` : oauth } });
    assert.equal(response.status, status);
    if (status === 302) {
      const cookie = response.headers.getSetCookie().find(value => value.startsWith('gm_session=')).split(';')[0];
      const { csrf } = await call(`${ui}/me`, 200, { headers: { cookie } });
      if (prior) await call(`${ui}/me`, 401, { as });
      return { cookie, origin: base, 'x-csrf-token': csrf };
    }
  };
}

test('OAuth login requests identify and rejects mismatched state, tampered mode, and unassigned users', async t => {
  const f = await fixture(t);
  const { base, admin, other, call } = f;
  const discordLogin = mockDiscord(t, f);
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
  const [payload, signature] = oauthCookie.split(';')[0].slice('gm_oauth='.length).split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), gm: true })).toString('base64url');
  await call(`/auth/callback?code=${admin}&state=${redirect.searchParams.get('state')}`, 400,
    { headers: { cookie: `gm_oauth=${forged}.${signature}` } });
  await discordLogin(other, 'gm', undefined, 403);
});

test('OAuth applies the browser timezone only on first login and replaces prior sessions', async t => {
  const f = await fixture(t);
  const { admins, sessions, call, ui } = f;
  const discordLogin = mockDiscord(t, f);
  const first = '100000000000000005';
  admins.set(first, 'first-login-fixture');
  sessions[first] = await discordLogin(first, undefined, undefined, 302, 'Asia/Tokyo');
  assert.equal((await call(`${ui}/me`, 200, { as: first })).timezone, 'Asia/Tokyo');
  await call(`${ui}/me`, 200, { as: first, method: 'PATCH', body: { timezone: 'UTC' } });
  sessions[first] = await discordLogin(first, undefined, first, 302, 'Pacific/Pago_Pago');
  assert.equal((await call(`${ui}/me`, 200, { as: first })).timezone, 'UTC');
});

test('OAuth refreshes the GM handle only on rosters without a conflict', async t => {
  const f = await fixture(t);
  const { admin, gm, login, sessions } = f;
  await login(admin);
  await login(gm);
  const main = await campaign(f);
  const shared = await campaign(f, futureSetup(f));
  await shared.addCast(200, { ...player(), discordName: ' Same-Handle ', characterName: 'Bard' }, admin);
  const discordLogin = mockDiscord(t, f);
  sessions[gm] = await discordLogin(gm, 'gm');
  assert.match(sessions[gm].cookie, /^gm_session=[\w-]{43}$/);
  assert.equal((await main.read(gm)).cast.find(row => row.isGm).discordName, 'same-handle');
  assert.equal((await shared.read(gm)).cast.find(row => row.isGm).discordName, 'fixture');
});

test('OAuth profile changes persist even when a roster collision blocks the GM rename', async t => {
  const f = await fixture(t);
  const { db, admin, sessions, call, ui, meta } = f;
  let oauthHandle = 'same-handle';
  const discordLogin = mockDiscord(t, f, () => oauthHandle);
  sessions[admin] = await discordLogin(admin, undefined);
  const { c, read, patch, addCast } = await campaign(f, { ...futureSetup(f), gmId: admin, status: 'setup' });
  const member = { ...player(), discordName: 'New-Handle' };
  const collision = await addCast(200, member, admin);
  oauthHandle = 'new-handle';
  sessions[admin] = await discordLogin(admin, undefined, admin);
  assert.equal((await call(`${ui}/me`, 200, { as: admin })).admin, true);
  const ownCast = (await read()).cast;
  assert.equal(ownCast.find(row => row.isGm).discordName, 'same-handle');
  assert.equal(ownCast.find(row => row.id === collision.id).discordName, 'New-Handle');
  assert.equal((await db.account.findUnique({ where: { id: admin } })).handle, 'new-handle');
  assert.match((await patch(409, { ...meta, gmId: admin, status: 'setup' })).error, /Discord username.*New-Handle/);
  await call(`${c}/cast/${collision.id}`, 200, { as: admin, method: 'PATCH', body: { ...member, retired: true } });
  sessions[admin] = await discordLogin(admin, undefined, admin);
  assert.equal((await read(admin)).cast.find(row => row.isGm).discordName, 'new-handle');
});

test('OAuth admin login offers chooseRole until continue, ignores legacy gm mode, rejects old gm cookies, and logs out', async t => {
  const f = await fixture(t);
  const { admin, config, sessions, call, ui } = f;
  const discordLogin = mockDiscord(t, f);
  sessions[admin] = await discordLogin(admin, 'gm');
  assert.match(sessions[admin].cookie, /^gm_session=[\w-]{43}$/);
  let me = await call(`${ui}/me`, 200, { as: admin });
  assert.deepEqual([me.id, me.admin, me.chooseRole, me.playerOnly], [admin, true, true, false]);
  assert.equal(me.adminHandle, config.admins.get(admin));
  assert.equal(me.botLookup, false);
  await call(`${ui}/act-as/continue`, 403, {
    as: admin, method: 'POST', body: {}, headers: { 'x-csrf-token': '' },
  });
  await call(`${ui}/act-as/continue`, 403, {
    as: admin, method: 'POST', body: {}, headers: { origin: 'https://invalid.test' },
  });
  await call(`${ui}/act-as/continue`, 204, { as: admin, method: 'POST', body: {} });
  me = await call(`${ui}/me`, 200, { as: admin });
  assert.equal(me.admin, true);
  assert.equal('chooseRole' in me, false);
  const raw = sessions[admin].cookie.slice('gm_session='.length);
  for (const forged of [`gm.${raw}`, `GM.${raw}`, `gm.gm.${raw}`])
    await call(`${ui}/me`, 401, { headers: { cookie: `gm_session=${forged}` } });
  const sessionCookie = sessions[admin].cookie;
  await call(`${ui}/logout`, 204, { as: admin, method: 'POST' });
  await call(`${ui}/me`, 401, { as: admin });
  await call(`${ui}/me`, 401, { headers: { cookie: sessionCookie } });
});

test('OAuth player mode stays limited for admins and logout invalidates the session', async t => {
  const f = await fixture(t);
  const { admin, sessions, login, call, ui } = f;
  await login(admin);
  const { c } = await campaign(f, { ...futureSetup(f), gmId: admin, status: 'setup' });
  const discordLogin = mockDiscord(t, f);
  sessions[admin] = await discordLogin(admin, 'player', admin);
  assert.match(sessions[admin].cookie, /^gm_session=player\.[\w-]{43}$/);
  const me = await call(`${ui}/me`, 200, { as: admin });
  assert.deepEqual([me.id, me.admin, me.playerOnly], [admin, false, true]);
  assert.ok(!('chooseRole' in me) && !('adminHandle' in me) && !('botLookup' in me));
  await call(`${ui}/campaigns`, 403, { as: admin });
  await call(c, 403, { as: admin });
  await call(`${ui}/act-as`, 403, { as: admin });
  await call(`${ui}/act-as/continue`, 403, { as: admin, method: 'POST', body: {} });
  await call(`${ui}/admin/processing`, 403, { as: admin });
  await call(`${ui}/logout`, 204, { as: admin, method: 'POST' });
  await call(`${ui}/me`, 401, { as: admin });
});
