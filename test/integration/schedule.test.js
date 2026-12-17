import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extendAll } from '../../server/app.js';
import { fixture } from '../support/db.js';

async function scheduled(t, start = -1) {
  const f = await fixture(t);
  const { login, admin, gm, post, ui, meta, firstRule, d, call } = f;
  await login(admin);
  await login(gm);
  const rule = { ...firstRule, firstDate: d(start), effective: d(start) };
  const { id } = await post(201, { ...meta, rule, startNumber: 1, status: 'active' });
  const path = `${ui}/campaigns/${id}`;
  const get = (suffix = '', code = 200) => call(path + suffix, code, { as: gm });
  const patch = (suffix, body, code = 200) => call(path + suffix, code, { as: gm, method: 'PATCH', body });
  const skip = (slot, skipped = true) => call(`${path}/slots/${slot.id}/skip`, 200, { as: gm, method: 'PUT', body: { skipped } });
  return { ...f, id, path, get, patch, skip };
}

test('slot pages partition dates, order correctly and expose only allowed actions', async t => {
  const { get, d, skip } = await scheduled(t, -22);
  const { latest, next } = await get();
  await skip(next[0]);
  await skip(next[2]);
  const page = query => get(`/slots?limit=2&${query}`);
  const future = await page('type=upcoming');
  assert.equal(future.more, true);
  assert.deepEqual(future.rows.map(s => s.id), [next[1].id, next[3].id]);
  assert.ok(future.rows.every(s => s.canEditSlot && s.canSkip && !('processStatus' in s)));
  const past = await page('type=started');
  assert.equal(past.rows[0].id, latest.id);
  assert.deepEqual(past.rows.map(s => [s.canEditSlot, s.canSkip]), [[false, true], [false, false]]);
  const older = await page('type=started&offset=2');
  assert.deepEqual(older.rows.map(s => s.date), [d(-15), d(-22)]);
  assert.equal(older.more, false);
  const skipped = await page('type=skipped');
  assert.deepEqual(skipped.rows.map(s => s.id), [next[2].id, next[0].id]);
  assert.equal(skipped.more, false);
  assert.deepEqual(await page('type=skipped&offset=2'), { rows: [], more: false });
  for (const query of ['limit=0', 'limit=101', 'offset=-1', 'type=invalid']) await get(`/slots?${query}`, 400);
});

test('rolling extension fills missing dates once and ignores archived campaigns', async t => {
  const { db, id, meta, firstRule, post } = await scheduled(t);
  const ended = await post(201, { ...meta, rule: firstRule });
  await db.campaign.update({ where: { id: ended.id }, data: { status: 'ended' } });
  const list = campaignId => db.slot.findMany({ where: { campaignId }, orderBy: { date: 'asc' }, select: { date: true, number: true } });
  const expected = await list(id);
  assert.ok(expected.length >= 52);
  await db.slot.deleteMany({ where: { date: { gte: expected.at(-2).date } } });
  const archived = await list(ended.id);
  await extendAll(db);
  assert.deepEqual(await list(id), expected);
  await extendAll(db);
  assert.deepEqual(await list(id), expected);
  assert.deepEqual(await list(ended.id), archived);
});

test('concurrent skip and content edits preserve both fields on the renumbered session', async t => {
  const { get, patch, skip, db, id } = await scheduled(t);
  const [a, b] = (await get()).next;
  await Promise.all([skip(a), skip(a), patch(`/content/${a.number}`, { title: 'Arrival' }), patch(`/content/${a.number}`, { teaser: 'Bring dice' })]);
  const [moved] = (await get()).next;
  assert.deepEqual([moved.id, moved.number, moved.content.title, moved.content.teaser], [b.id, a.number, 'Arrival', 'Bring dice']);
  assert.equal(await db.audit.count({ where: { campaignId: id, action: 'slot.skipped' } }), 1);
  await skip(a, false);
  assert.equal((await get()).next[0].content.title, 'Arrival');
});

test('rule replacement preserves overrides, skipped games and extras, leaving a deliberate gap', async t => {
  const { get, patch, skip, admin, gm, firstRule, d, call, path } = await scheduled(t);
  const { next: [first, second, third, fourth] } = await get();
  await patch(`/slots/${second.id}`, { startsAt: `${second.date}T11:00:00Z`, duration: 75 });
  await skip(third);
  const extra = await call(`${path}/slots`, 200, { as: gm, method: 'POST', body: { startsAt: `${d(10)}T18:00:00Z`, duration: 95 } });
  await call(`${path}/rule`, 200, { as: admin, method: 'PUT', body: {
    ...firstRule, effective: first.date, firstDate: second.date, localTime: '15:00', duration: 180,
  } });
  const { next } = await get();
  assert.deepEqual(next.slice(0, 3).map(row => [row.id, row.duration]), [[extra.id, 95], [second.id, 75], [fourth.id, 180]]);
  assert.equal(next[1].startsAt, `${second.date}T11:00:00.000Z`);
  assert.equal(next[2].startsAt, `${fourth.date}T15:00:00.000Z`);
  assert.equal((await get('/slots?type=skipped')).rows[0].id, third.id);
});

test('time edits must keep both the campaign date and the viewer date', async t => {
  const { get, patch, gm, ui, call, d } = await scheduled(t);
  const [slot] = (await get()).next;
  await call(`${ui}/me`, 200, { as: gm, method: 'PATCH', body: { timezone: 'Pacific/Honolulu' } });
  await patch(`/slots/${slot.id}`, { startsAt: `${slot.date}T10:00:00Z` }, 409);
  await patch(`/slots/${slot.id}`, { startsAt: `${d(5)}T23:00:00Z` }, 409);
  assert.equal((await get()).next[0].startsAt, slot.startsAt);
  await patch(`/slots/${slot.id}`, { startsAt: `${slot.date}T08:00:00Z` });
});

test('Session 0 is unique, comes first, and never shifts Session 1', async t => {
  const { get, gm, path, d, call } = await scheduled(t, 8);
  const add = (day, code) => call(`${path}/slots`, code, { as: gm, method: 'POST', body: {
    startsAt: `${d(day)}T20:00:00Z`, duration: 90, sessionZero: true,
  } });
  await add(10, 409);
  await add(3, 200);
  await add(4, 409);
  assert.deepEqual((await get()).next.map(s => s.number), [0, 1, 2, 3]);
});
