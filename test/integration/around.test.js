import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

const date = (day) => `2026-01-${String(day).padStart(2, '0')}`;
const startsAt = (day) => new Date(`${date(day)}T12:00:00Z`);

async function setup(t, today) {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: startsAt(today) });
  await f.login(f.gm);
  await f.login(f.admin);
  await f.login(f.other);
  const campaign = (status = 'active', gmId = f.gm) => f.db.campaign.create({ data: {
    name: 'Focus fixture', shortName: 'FF', system: 'System', description: '',
    gmId, status, settings: {}, startNumber: 1,
  } });
  const slot = ({ id: campaignId }, day, data = {}) => f.db.slot.create({ data: {
    campaignId, date: date(day), startsAt: startsAt(day), timezone: 'UTC', duration: 60, ...data,
  } });
  const get = (c, suffix = '', as = f.gm, status = 200) =>
    f.call(`${f.ui}/campaigns/${c.id}${suffix}`, status, { as });
  return { ...f, campaign, slot, get };
}

const around = (slot) => `?around=${slot.id}`;
const ids = (focus) => focus.rows.map((row) => row.id);

test('campaign focus steps through past, skipped, extra and future slots with slot-list permissions', async (t) => {
  const { db, campaign, slot, get, admin, gm, other } = await setup(t, 4);
  const c = await campaign();
  const first = await slot(c, 1);
  const old = await slot(c, 2);
  const latest = await slot(c, 3);
  const cancelled = await slot(c, 4, { cancelled: true });
  const skipped = await slot(c, 5, { skipped: true });
  const extra = await slot(c, 6, { extra: true });
  await db.content.create({ data: { campaignId: c.id, number: 5, title: 'Synthetic title' } });
  const locked = await slot(c, 7, { number: 5, attempts: 1, lastError: 'Synthetic private error' });
  const last = await slot(c, 8);
  const foreign = await campaign('active', other);
  const foreignSlot = await slot(foreign, 5);

  const { focus, ...overview } = await get(c, around(skipped));
  assert.deepEqual(await get(c), overview);
  assert.deepEqual(ids(focus), [old.id, latest.id, skipped.id, extra.id, locked.id]);
  assert.equal(focus.earlier, latest.id);
  assert.equal(focus.later, extra.id);
  assert.equal(focus.rows[2].skipped, true);
  assert.equal(focus.rows[3].extra, true);
  assert.equal(focus.rows[4].content.title, 'Synthetic title');
  assert.deepEqual(focus.rows.map((s) => [s.canEditSlot, s.canSkip]), [
    [false, false], [false, true], [true, true], [true, true], [false, false],
  ]);
  const listed = new Map();
  for (const type of ['started', 'skipped', 'upcoming']) {
    for (const row of (await get(c, `/slots?type=${type}`)).rows) listed.set(row.id, row);
  }
  for (const row of focus.rows) {
    assert.deepEqual(row, listed.get(row.id));
    assert.deepEqual(Object.keys(row).sort(), [
      'id', 'date', 'startsAt', 'duration', 'skipped', 'extra', 'sessionZero', 'number', 'content',
      'canEditSlot', 'canSkip',
    ].sort());
  }

  const start = (await get(c, around(first))).focus;
  assert.deepEqual([ids(start), start.earlier, start.later], [[first.id, old.id, latest.id], null, old.id]);
  const end = (await get(c, around(last))).focus;
  assert.deepEqual([ids(end), end.earlier, end.later], [[extra.id, locked.id, last.id], locked.id, null]);
  for (const query of ['?around=', '?around=bad', `?around=${randomUUID()}`, around(cancelled),
    around(foreignSlot), `${around(skipped)}&around=${extra.id}`]) {
    assert.equal((await get(c, query)).focus, null);
  }
  assert.deepEqual((await get(c, around(skipped), admin)).focus, focus);
  await get(c, around(skipped), other, 404);
  await get(foreign, around(foreignSlot), gm, 404);
});

test('archive focus keeps history through the first archive cutoff, not later unused dates', async (t) => {
  const { db, campaign, slot, get } = await setup(t, 10);
  const c = await campaign('ended');
  const played = await slot(c, 1);
  const atCutoff = await slot(c, 3, { skipped: true });
  const unused = await slot(c, 5);
  const future = await slot(c, 12);
  await db.audit.createMany({ data: [3, 7].map((day) => ({
    campaignId: c.id, actor: 'synthetic', action: 'campaign.updated', detail: { status: 'ended' }, at: startsAt(day),
  })) });

  const { focus, ...overview } = await get(c, around(atCutoff));
  assert.deepEqual(await get(c), overview);
  assert.equal(overview.latest.id, unused.id);
  assert.equal(overview.next[0].id, future.id);
  assert.deepEqual([ids(focus), focus.earlier, focus.later], [[played.id, atCutoff.id], played.id, null]);
  const [started, skipped] = await Promise.all([get(c, '/slots?type=started'), get(c, '/slots?type=skipped')]);
  assert.deepEqual(focus.rows, [started.rows.find((s) => s.id === played.id), skipped.rows[0]]);
  for (const row of focus.rows) assert.deepEqual([row.canEditSlot, row.canSkip], [false, false]);
  assert.equal((await get(c, around(unused))).focus, null);
  assert.equal((await get(c, around(future))).focus, null);
});
