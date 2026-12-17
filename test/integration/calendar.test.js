import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

const zone = 'America/Los_Angeles';
const today = '2026-11-01';
const maxDate = '2027-11-01';
const now = new Date('2026-11-02T07:30:00Z');

async function calendarFixture(t) {
  const { db, admin, login, call, ui, gm } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now });
  await login(admin);
  await call(`${ui}/me`, 200, { as: admin, method: 'PATCH', body: { timezone: zone } });
  const get = (query = '', status = 200) => call(`${ui}/admin/calendar${query}`, status, { as: admin });
  const campaign = (status) => db.campaign.create({ data: {
    name: `${status} campaign`, shortName: status, system: 'System', description: 'Private description',
    gmId: gm, status, startNumber: 1, settings: { obsidianFolder: 'Private folder' },
  } });
  const slot = ({ id: campaignId }, date, instant, data = {}) => db.slot.create({ data: {
    campaignId, date, startsAt: new Date(instant), timezone: 'UTC', duration: 60, ...data,
  } });
  return { db, gm, get, campaign, slot };
}

test('calendar anchors use the viewer date and inclusive rolling bounds', async (t) => {
  const { get } = await calendarFixture(t);
  const bounds = { today, minDate: today, maxDate, monday: '2026-10-26', rows: [] };
  assert.deepEqual(await get(), bounds);
  assert.deepEqual(await get(`?date=${today}`), bounds);
  assert.deepEqual(await get(`?date=${maxDate}`), { ...bounds, monday: maxDate });
  for (const query of ['?date=', '?date=2026-11-1', '?date=2026-02-30', '?date=2026-10-31',
    '?date=2027-11-02', '?date=2026-11-01&date=2026-11-01']) {
    await get(query, 400);
  }
});

test('calendar returns persisted weekly slots across statuses without mutating schedules', async (t) => {
  const { db, gm, get, campaign, slot } = await calendarFixture(t);
  const active = await campaign('active');
  const paused = await campaign('paused');
  const setup = await campaign('setup');
  const ended = await campaign('ended');
  await db.castMember.createMany({ data: [
    { campaignId: active.id, isGm: true, discordId: gm, discordName: 'current-gm', realName: 'Private', characterName: 'GM', companions: [] },
    { campaignId: active.id, isGm: true, retired: true, discordName: 'old-gm', realName: '', characterName: 'GM', companions: [] },
  ] });
  await db.content.create({ data: { campaignId: active.id, number: 1, title: 'A story', teaser: 'A hint' } });
  await db.rule.create({ data: {
    campaignId: active.id, effective: '2026-10-28', firstDate: '2026-10-28', localTime: '12:00',
    timezone: 'UTC', honorsDst: true, duration: 60, pattern: 'weekly',
  } });
  const old = await slot(ended, '2001-01-02', '2001-01-02T01:00:00Z');
  await slot(active, '2000-01-01', '2000-01-01T12:00:00Z', { cancelled: true });
  const carry = await slot(active, '2026-10-26', '2026-10-26T06:30:00Z', { number: 1, processStatus: 'failed', lastError: 'Private error' });
  await slot(paused, '2026-10-26', '2026-10-26T06:00:00Z'); // Ends exactly at Monday's local start.
  const skipped = await slot(paused, '2026-10-27', '2026-10-27T12:00:00Z', { skipped: true });
  const extra = await slot(setup, '2026-10-28', '2026-10-28T12:00:00Z', { extra: true, duration: 1440 });
  await slot(active, '2026-10-29', '2026-10-29T12:00:00Z', { cancelled: true });
  const archived = await slot(ended, '2026-10-30', '2026-10-30T12:00:00Z', { duration: 1 });
  await slot(ended, '2026-11-02', '2026-11-02T07:40:00Z'); // Still Sunday locally, but not started.
  const lateSunday = await slot(active, '2026-11-02', '2026-11-02T07:40:00Z');
  await slot(setup, '2026-11-02', '2026-11-02T08:00:00Z'); // Monday after DST ends.
  const last = await slot(active, '2027-11-02', '2027-11-02T06:30:00Z');
  await slot(paused, '2027-11-02', '2027-11-02T07:00:00Z'); // Outside the local horizon.
  const before = await db.slot.findMany({ orderBy: { id: 'asc' } });

  const week = await get();
  assert.deepEqual(week, {
    today, minDate: '2001-01-01', maxDate, monday: '2026-10-26',
    rows: [carry, skipped, extra, archived, lateSunday].map((s, i) => {
      const c = [active, paused, setup, ended, active][i];
      return {
        id: s.id, campaignId: c.id, name: c.name, status: c.status, gm: c === active ? 'current-gm' : gm,
        startsAt: s.startsAt.toISOString(), duration: s.duration, number: s.number, skipped: s.skipped, extra: s.extra,
        title: s === carry ? 'A story' : '', teaser: s === carry ? 'A hint' : '',
      };
    }),
  });
  assert.deepEqual((await get('?date=2001-01-01')).rows.map((s) => s.id), [old.id]);
  await get('?date=2000-12-31', 400);
  const finalWeek = await get(`?date=${maxDate}`);
  assert.deepEqual(finalWeek.rows.map(({ id, duration }) => [id, duration]), [[last.id, last.duration]]);
  assert.deepEqual(await db.slot.findMany({ orderBy: { id: 'asc' } }), before);
  assert.equal(await db.audit.count(), 0);
});

test('archive freezes calendar history even after unused future slots pass', async t => {
  const { db, campaign, slot, get } = await calendarFixture(t);
  const ended = await campaign('ended');
  const played = await slot(ended, '2026-10-27', '2026-10-27T12:00:00Z');
  await slot(ended, '2026-10-30', '2026-10-30T12:00:00Z');
  for (const date of ['2026-10-28', '2026-10-31']) {
    await db.audit.create({ data: {
      campaignId: ended.id, actor: 'admin', action: 'campaign.updated',
      detail: { status: 'ended' }, at: new Date(`${date}T15:00:00Z`),
    } });
  }
  assert.deepEqual((await get()).rows.map(row => row.id), [played.id]);
  assert.equal(await db.slot.count(), 2);
});
