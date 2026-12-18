import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { attendance, change } from '../../server/attendance.js';
import { campaignTx, discordDecision } from '../../server/campaigns.js';

const conflict = { status: 409 };
const forbidden = { status: 403 };
const playerId = '100000000000000004';
const roster = { discordName: 'player-handle', realName: 'Never display', characterName: 'Rogue', companions: [] };

async function setup(t) {
  const { fixture } = await import('../support/db.js');
  const f = await fixture(t);
  const { db, admin, gm, other, login, post, meta, firstRule, call, ui } = f;
  await login(admin);
  await login(gm);
  const { id } = await post(201, { ...meta, status: 'active', startNumber: 1, rule: firstRule });
  const path = `${ui}/campaigns/${id}`;
  const add = (body, code = 200) => call(`${path}/cast`, code, { as: gm, method: 'POST', body });
  const patch = (member, body, code = 200) => call(`${path}/cast/${member.id}`, code, { as: gm, method: 'PATCH', body });
  const player = await add({ ...roster, discordId: other });
  const second = await add({ ...roster, discordName: 'second', characterName: 'Mage', discordId: playerId });
  const unlinked = await add({ ...roster, discordName: 'unlinked', characterName: 'Fighter' });
  const [past, slot, next] = await db.slot.findMany({ where: { campaignId: id }, orderBy: { startsAt: 'asc' } });
  const tx = (work, slotId = slot.id) => campaignTx(db, id, () => true, async (dbtx, c) => {
    const current = await dbtx.slot.findUniqueOrThrow({ where: { id: slotId } });
    return work(dbtx, c, current);
  });
  const mark = (actor, data, slotId) => tx((dbtx, c, s) => change(dbtx, c, s, actor, data), slotId);
  const decide = (actor, action, rev, slotId) => tx((dbtx, c, s) => discordDecision(dbtx, c, s, actor, action, rev), slotId);
  const state = (slotId) => tx(attendance, slotId);
  const jobs = () => db.discordJob.findMany({ where: { kind: 'attendance' } });
  const skip = (skipped, revision, code = 200) => call(`${path}/slots/${slot.id}/skip`, code, {
    as: gm, method: 'PUT', body: { skipped, revision },
  });
  const preview = () => call(`${path}/slots/${slot.id}/restore-preview`, 200, { as: gm });
  return { ...f, id, path, add, patch, player, second, unlinked, past, slot, next, tx, mark, decide, state, jobs, skip, preview };
}

test('offline attendance validation, active roster and idempotence', async () => {
  const gm = '100000000000000002';
  const castId = randomUUID();
  const player = { id: castId, discordId: playerId, discordName: 'handle' };
  const c = { id: 'campaign', status: 'active', gmId: gm, settings: {} };
  const slot = { id: 'slot', campaignId: c.id, startsAt: new Date(Date.now() + 60000) };
  let row;
  const jobs = [];
  const tx = {
    castMember: { findMany: async ({ where }) => {
      assert.deepEqual(where, { campaignId: c.id, isGm: false, retired: false });
      return [player];
    } },
    absence: {
      findMany: async () => row ? [row] : [], findUnique: async () => row,
      create: async ({ data }) => { row = data; }, update: async ({ data }) => Object.assign(row, data),
      delete: async () => { row = undefined; },
    },
    discordJob: { create: async ({ data }) => jobs.push(data) },
  };
  const mark = (actor, data, admin) => change(tx, c, slot, actor, data, admin);
  await assert.rejects(mark(playerId, { out: 'true' }), { status: 400 });
  await assert.rejects(mark(playerId, { out: true, reason: 'x'.repeat(501) }), { status: 400 });
  await assert.rejects(mark(playerId, { out: true, reason: 'x'.repeat(181) }), { status: 400 });
  await assert.rejects(mark('handle', { out: true }), forbidden);
  await assert.rejects(mark(gm, { out: true }), forbidden);
  await assert.rejects(mark(playerId, { out: true, castId }), forbidden);
  assert.equal(await mark(playerId, { out: true, edit: true }), false);
  assert.equal(await mark(playerId, { out: false }), false);
  assert.equal(await mark(playerId, { out: true, reason: 'x'.repeat(180) }), true);
  assert.equal(row.reason.length, 180);
  assert.equal(await mark(playerId, { out: true, reason: 'ignored' }), false);
  assert.equal(await mark(gm, { out: true, edit: true, castId, reason: ' secret ', private: false }), true);
  assert.equal(await mark(gm, { out: true, edit: true, castId }), false);
  assert.equal(await mark(playerId, { out: true, edit: true, private: false }), false);
  assert.deepEqual(await attendance(tx, c, slot), { count: 0, total: 1, out: [{ castId, name: 'handle', reason: 'secret', private: true }] });
  await assert.rejects(attendance(tx, c, { ...slot, campaignId: 'other' }), { status: 404 });
  assert.equal(await mark(playerId, { out: false }), true);
  assert.deepEqual(await attendance(tx, c, slot), { count: 1, total: 1, out: [] });
  assert.deepEqual(jobs.map(j => j.payload.action), ['out', 'edit', 'in']);
  assert.ok(jobs.every(j => j.kind === 'attendance' && j.due instanceof Date && j.payload.guildId === '' && j.payload.channelId === '' && !('reason' in j.payload)));
  assert.equal(new Set(jobs.map(j => j.key)).size, 3);

  const admin = '100000000000000001';
  await assert.rejects(mark(admin, { out: true }, true), forbidden);
  await assert.rejects(mark(admin, { out: true, castId }), forbidden);
  await assert.rejects(mark(admin, { out: true, castId, admin: true }), { status: 400 });
  await assert.rejects(mark(admin, { out: true, castId: randomUUID() }, true), forbidden);
  assert.equal(await mark(admin, { out: true, castId, reason: 'override', private: false }, true), true);
  assert.equal(row.private, true);
  assert.equal(jobs.at(-1).payload.actor, admin);
  assert.equal(await mark(admin, { out: false, castId }, true), true);
  assert.equal(await mark(playerId, { out: true, reason: 'self', private: false }, true), true);
  assert.equal(row.private, false);
  assert.equal(jobs.at(-1).payload.actor, playerId);
  assert.equal(await mark(playerId, { out: false }, true), true);
});

test('offline scheduler admin decision previews, actor binding and permission loss', async () => {
  const gm = '100000000000000002';
  const admin = '100000000000000001';
  const admins = new Set([admin]);
  const c = { id: 'campaign', status: 'active', gmId: gm, startNumber: 1 };
  const slot = { id: 'slot', campaignId: c.id, date: '2099-01-01', startsAt: new Date('2099-01-01'), duration: 120, number: 1, skipped: false, processStatus: 'pending' };
  const next = { ...slot, id: 'next', date: '2099-01-08', startsAt: new Date('2099-01-08'), number: 2 };
  const last = { ...next, id: 'last', date: '2099-01-15', startsAt: new Date('2099-01-15'), number: 3 };
  const slots = [slot, next, last];
  const tx = {
    slot: { findMany: async () => slots },
    castMember: { findMany: async () => [] },
    absence: { findMany: async () => [] },
    content: { findUnique: async () => ({ title: 'Title', teaser: '' }) },
  };
  const decide = (actor, action, revision, target = slot) => discordDecision(tx, c, target, actor, action, revision, admins);
  await assert.rejects(decide(playerId, 'skip'), forbidden);
  const preview = await decide(admin, 'skip');
  assert.match(preview.movement, /Session 1 and its title move to 2099-01-08\. 2 later sessions renumbered\./);
  assert.ok(preview.summary.endsWith(preview.movement));
  await assert.rejects(decide(gm, 'skip', preview.revision), conflict);
  admins.delete(admin);
  await assert.rejects(decide(admin, 'skip', preview.revision), forbidden);
  assert.match((await decide(gm, 'skip', undefined, last)).movement, /remain unscheduled\. 0 later sessions renumbered\./);
  Object.assign(slot, { skipped: true, number: null });
  next.number = 1;
  last.number = 2;
  const restore = await decide(gm, 'restore');
  assert.match(restore.movement, /move from 2099-01-08 to 2099-01-01\. 1 later sessions shifted: their numbers and titles shift to earlier dates/);
  assert.ok(restore.summary.endsWith(restore.movement));
});

test('attendance locks duplicate writes and validates campaign, slot and actor; jobs roll back with state', async t => {
  const { db, id, gm, admin, other, player, second, unlinked, past, slot, tx, mark, state, jobs } = await setup(t);
  const status = { out: true, reason: 'private reason', private: true };
  assert.deepEqual(await state(), { count: 3, total: 3, out: [] });
  for (const actor of [gm, admin, 'player-handle', 'unlinked']) await assert.rejects(mark(actor, status), forbidden);
  await assert.rejects(mark(other, { ...status, castId: player.id }), forbidden);
  await assert.rejects(mark(gm, { ...status, castId: randomUUID() }), forbidden);
  await assert.rejects(mark(other, status, past.id), conflict);
  await assert.rejects(tx((dbtx, c, s) => change(dbtx, c, { ...s, campaignId: randomUUID() }, other, status)), { status: 404 });
  await db.slot.update({ where: { id: slot.id }, data: { cancelled: true } });
  await assert.rejects(mark(other, status), conflict);
  await db.slot.update({ where: { id: slot.id }, data: { cancelled: false } });
  for (const statusName of ['paused', 'setup', 'ended']) {
    await db.campaign.update({ where: { id }, data: { status: statusName } });
    await assert.rejects(mark(other, status), conflict);
  }
  const guildId = '100000000000000010', channelId = '100000000000000011';
  await db.campaign.update({ where: { id }, data: { status: 'active', settings: { guildId, schedulingChannelId: channelId } } });
  assert.equal((await jobs()).length, 0);
  await assert.rejects(tx(async (dbtx, c, s) => {
    assert.equal(await change(dbtx, c, s, other, status), true);
    throw new Error('rollback');
  }), /rollback/);
  assert.deepEqual(await state(), { count: 3, total: 3, out: [] });
  assert.equal((await jobs()).length, 0);
  assert.deepEqual((await Promise.all([mark(other, status), mark(other, status)])).sort(), [false, true]);
  assert.equal(await mark(other, { out: true, reason: 'different' }), false);
  const [job] = await jobs();
  assert.deepEqual(job.payload, { campaignId: id, slotId: slot.id, castId: player.id, actor: other, gmId: gm, action: 'out', guildId, channelId });
  assert.equal(await mark(gm, { out: true, castId: second.id, reason: 'GM note', private: false }), true);
  assert.equal(await mark(gm, { out: true, castId: unlinked.id }), true);
  const current = await state();
  assert.equal(current.count, 0);
  assert.ok(current.out.every(row => row.private));
  assert.equal(await mark(other, { out: true, edit: true, private: false, reason: 'public' }), true);
  assert.equal(await mark(other, { out: true, edit: true }), false);
  assert.equal(await mark(other, { out: false }), true);
  assert.equal(await mark(other, { out: false }), false);
  assert.equal((await jobs()).length, 5);
  assert.deepEqual(await db.slot.findUnique({ where: { id: slot.id } }), slot);
});

test('web and Discord attendance mutations share idempotence and private state', async t => {
  const { login, call, ui, gm, other, player, second, slot, mark, state, jobs } = await setup(t);
  await login(other);
  const url = `${ui}/attendance/${slot.id}`;
  const put = (as, body, code = 200) => call(url, code, { as, method: 'PUT', body });
  await put(other, { out: true, reason: 'x'.repeat(181) }, 400);
  assert.deepEqual(await put(other, { out: true, reason: 'public' }), { changed: true });
  assert.equal(await mark(other, { out: true, reason: 'ignored' }), false);
  assert.equal(await mark(other, { out: true, edit: true, reason: 'edited' }), true);
  assert.deepEqual((await state()).out, [{ castId: player.id, name: player.discordName, reason: 'edited', private: false }]);
  assert.deepEqual(await put(other, { out: false }), { changed: true });
  assert.equal(await mark(other, { out: false }), false);
  assert.deepEqual(await put(gm, { out: true, castId: second.id, reason: 'private GM note' }), { changed: true });
  assert.equal(await mark(gm, { out: true, castId: second.id }), false);
  assert.deepEqual((await state()).out, [{ castId: second.id, name: second.discordName, reason: 'private GM note', private: true }]);
  assert.equal((await jobs()).length, 4);
});

test('cast links are unique, rename preserves attendance, retirement and relinking clear future state', async t => {
  const { db, id, gm, other, admin, meta, call, path, player, second, add, patch, mark, state } = await setup(t);
  const newCast = { ...roster, discordName: 'new', characterName: 'New' };
  await add({ ...newCast, discordId: other }, 409);
  await add({ ...newCast, discordId: gm }, 409);
  await add({ ...newCast, discordId: 'not-a-snowflake' }, 400);
  await assert.rejects(db.castMember.create({ data: { ...newCast, campaignId: id, discordId: playerId } }), { code: 'P2002' });
  await mark(other, { out: true, reason: 'secret', private: true });
  const assign = (gmId, code = 200) => call(path, code, { as: admin, method: 'PATCH', body: { ...meta, gmId, status: 'active' } });
  assert.match((await assign(other, 409)).error, /Discord ID already used/);
  assert.equal((await db.campaign.findUnique({ where: { id } })).gmId, gm);
  const newGm = '100000000000000019';
  await assign(newGm);
  await assert.rejects(mark(gm, { out: true, edit: true, castId: player.id, private: false }), forbidden);
  assert.equal(await mark(newGm, { out: true, edit: true, castId: player.id, private: false }), false);
  assert.equal(await mark(other, { out: true, edit: true, private: false }), false);
  assert.deepEqual((await state()).out, [{ castId: player.id, name: player.discordName, reason: 'secret', private: true }]);
  await assign(gm);
  await patch(player, { ...roster, discordName: 'renamed', retired: false });
  assert.deepEqual((await state()).out, [{ castId: player.id, name: 'renamed', reason: 'secret', private: true }]);
  await patch(player, { ...roster, retired: false, discordId: playerId }, 409);
  await patch(player, { ...roster, retired: false, discordId: gm }, 409);
  const replacement = '100000000000000009';
  await patch(player, { ...roster, retired: false, discordId: replacement });
  assert.equal((await state()).count, 3);
  await assert.rejects(mark(other, { out: true }), forbidden);
  await mark(replacement, { out: true });
  await patch(player, { ...roster, retired: true });
  assert.equal((await state()).total, 2);
  await assert.rejects(mark(replacement, { out: true }), forbidden);
  await patch(second, { ...roster, discordName: 'second', characterName: 'Mage', retired: false, discordId: replacement });
  await patch(player, { ...roster, retired: false }, 409);
  await patch(player, { ...roster, retired: false, discordId: '' }, 400);
  await patch(player, { ...roster, retired: false, discordId: null });
  assert.deepEqual(await state(), { count: 3, total: 3, out: [] });
});

test('campaign scheduling channels cannot collide with global channels or other active campaigns', async t => {
  const { admin, call, path, ui, meta, firstRule, post } = await setup(t);
  const guildId = '100000000000000010', channelId = '100000000000000011';
  const globalChannel = '100000000000000012';
  const save = (settings, code = 200) => call(`${path}/settings`, code, { as: admin, method: 'PUT', body: settings });
  const global = (channelId, code = 200) => call(`${ui}/admin/discord`, code, { as: admin, method: 'PUT', body: { guildId, channelId, timezone: 'UTC', hour: 8 } });
  await global(globalChannel);
  await save({ guildId: '100000000000000013', schedulingChannelId: globalChannel }, 409);
  await post(409, { ...meta, rule: firstRule, settings: { guildId, schedulingChannelId: globalChannel } });
  const settings = { guildId, schedulingChannelId: channelId };
  await save(settings);
  await global(channelId, 409);
  const { id: draft } = await post(201, { ...meta, name: 'Draft', status: 'setup', rule: firstRule, settings: { ...settings, guildId: '100000000000000013' } });
  const activate = (code) => call(`${ui}/campaigns/${draft}`, code, { as: admin, method: 'PATCH', body: { ...meta, status: 'active' } });
  await activate(409);
  await post(409, { ...meta, status: 'active', rule: firstRule, settings });
  await save({});
  await activate(200);
  await save(settings, 409);
});

test('Discord decisions and web skip routes share policy, numbering, audit and stale attendance checks', async t => {
  const { db, id, gm, other, admin, slot, next, past, tx, mark, decide, state, jobs, skip, preview } = await setup(t);
  await assert.rejects(decide(admin, 'skip'), forbidden);
  await assert.rejects(decide(gm, 'unknown'), { status: 400 });
  await assert.rejects(decide(gm, 'restore'), conflict);
  await assert.rejects(decide(gm, 'skip', undefined, past.id), conflict);
  await assert.rejects(tx((dbtx, c, s) => discordDecision(dbtx, c, { ...s, campaignId: randomUUID() }, gm, 'skip')), { status: 404 });
  await db.slot.update({ where: { id: slot.id }, data: { attempts: 1 } });
  await assert.rejects(decide(gm, 'skip'), conflict);
  await db.slot.update({ where: { id: slot.id }, data: { attempts: 0, cancelled: true } });
  await assert.rejects(decide(gm, 'skip'), conflict);
  await db.slot.update({ where: { id: slot.id }, data: { cancelled: false } });
  await db.campaign.update({ where: { id }, data: { status: 'paused' } });
  await assert.rejects(decide(gm, 'skip'), conflict);
  await db.campaign.update({ where: { id }, data: { status: 'active' } });
  const original = await decide(gm, 'skip');
  await db.slot.update({ where: { id: slot.id }, data: { duration: slot.duration + 15 } });
  await assert.rejects(decide(gm, 'skip', original.revision), conflict);
  await db.slot.update({ where: { id: slot.id }, data: { duration: slot.duration } });
  await db.content.update({ where: { campaignId_number: { campaignId: id, number: slot.number } }, data: { title: 'Updated' } });
  await assert.rejects(decide(gm, 'skip', original.revision), conflict);
  const first = await decide(gm, 'skip');
  assert.match(first.revision, /^[\w-]{1,20}$/);
  assert.match(first.summary, /3\/3/);
  assert.ok(first.summary.includes(`Session ${slot.number} and its title move to ${next.date}`));
  assert.equal((await jobs()).length, 0);
  await mark(other, { out: true, reason: 'secret', private: true });
  await assert.rejects(decide(gm, 'skip', first.revision), conflict);
  const updated = await decide(gm, 'skip');
  assert.match(updated.summary, /2\/3/);
  assert.ok(!updated.summary.includes('secret'));
  const simultaneous = await Promise.allSettled([
    decide(gm, 'skip', updated.revision), decide(gm, 'skip', updated.revision),
  ]);
  assert.equal(simultaneous.filter(r => r.status === 'fulfilled' && r.value === true).length, 1);
  assert.equal(simultaneous.filter(r => r.status === 'rejected' && r.reason.status === 409).length, 1);
  await assert.rejects(decide(gm, 'skip', updated.revision), conflict);
  assert.equal((await db.slot.findUnique({ where: { id: slot.id } })).number, null);
  assert.equal((await db.slot.findUnique({ where: { id: next.id } })).number, slot.number);
  const oldRestore = await decide(gm, 'restore');
  await db.content.update({ where: { campaignId_number: { campaignId: id, number: slot.number } }, data: { title: 'Restore updated' } });
  await assert.rejects(decide(gm, 'restore', oldRestore.revision), conflict);
  const web = await preview();
  const bot = await decide(gm, 'restore');
  assert.ok(bot.summary.includes(`Session ${slot.number} and its title move from ${next.date} to ${slot.date}`));
  assert.match(bot.summary, /shift to earlier dates/);
  assert.doesNotMatch(bot.summary, /secret|Never display/);
  await mark(other, { out: true, edit: true, reason: 'changed' });
  await assert.rejects(decide(gm, 'restore', bot.revision), conflict);
  await skip(false, web.revision, 409);
  await skip(false, (await preview()).revision);
  await skip(false);
  assert.equal((await db.slot.findUnique({ where: { id: slot.id } })).number, slot.number);
  assert.equal((await db.slot.findUnique({ where: { id: next.id } })).number, next.number);
  assert.equal((await state()).out[0].reason, 'changed');
  await skip(true);
  await skip(true);
  assert.equal(await decide(gm, 'restore', (await decide(gm, 'restore')).revision), true);
  assert.equal((await state()).out[0].reason, 'changed');
  const queue = await jobs();
  assert.equal(queue.length, 6);
  assert.equal(queue.filter(j => j.payload.action === 'skip').length, 2);
  assert.equal(queue.filter(j => j.payload.action === 'restore').length, 2);
  assert.ok(queue.filter(j => ['skip', 'restore'].includes(j.payload.action)).every(j => j.payload.castId === '' && j.payload.slotId === slot.id));
  const audits = await db.audit.findMany({ where: { campaignId: id, action: { in: ['slot.skipped', 'slot.restored'] } } });
  assert.equal(audits.length, 4);
  assert.ok(audits.every(a => a.actor === gm && a.detail.id === slot.id));
});
