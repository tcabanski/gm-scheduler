import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

const summary = ({ revision, ...preview }) => preview;

test('restoration preview is read-only and confirmation checks current content and changed dates', async t => {
  const { admin, gm, other, db, login, call, ui, meta, firstRule, post } = await fixture(t);
  await login(admin);
  await login(gm);
  await login(other);
  const { id } = await post(201, { ...meta, status: 'active', startNumber: 1, rule: firstRule });
  const campaign = `${ui}/campaigns/${id}`;
  const where = { campaignId: id };
  const slots = () => db.slot.findMany({ where, orderBy: { date: 'asc' } });
  const [history, target, next, later] = await slots();
  const url = `${campaign}/slots/${target.id}`;
  const previewUrl = `${url}/restore-preview`;
  const preview = () => call(previewUrl, 200, { as: gm });
  const skip = (body, code = 200) => call(`${url}/skip`, code, { as: gm, method: 'PUT', body });
  const edit = (path, body) => call(campaign + path, 200, { as: gm, method: 'PATCH', body });
  const snapshot = async () => ({
    slots: await slots(),
    content: await db.content.findMany({ where, orderBy: { number: 'asc' } }),
    audit: await db.audit.findMany({ where, orderBy: { id: 'asc' } }),
  });

  await call(previewUrl, 409, { as: gm });
  await call(`${campaign}/slots/invalid/restore-preview`, 400, { as: gm });
  await call(`${campaign}/slots/${id}/restore-preview`, 404, { as: gm });
  await call(previewUrl, 401);
  await call(previewUrl, 404, { as: other });
  await skip({ skipped: true, revision: 'not-for-skip' }, 400);
  await skip({ skipped: true });
  await skip({ skipped: true }); // Legacy retry.
  await edit(`/content/${target.number}`, { title: 'Current title', teaser: 'Private preview text' });

  // Leave a missing occurrence so an accidental reconcile would change the snapshot.
  const tail = (await slots()).at(-1);
  await db.slot.delete({ where: { id: tail.id } });
  const before = await snapshot();
  const first = await preview();
  assert.deepEqual(first, {
    number: target.number,
    title: 'Current title',
    hasTeaser: true,
    from: next.startsAt.toISOString(),
    startsAt: target.startsAt.toISOString(),
    shifted: before.slots.length - 3,
    revision: first.revision,
  });
  assert.match(first.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(await preview(), first);
  assert.deepEqual(await snapshot(), before);
  await skip({ skipped: false, revision: 42 }, 400);

  // A downstream time edit does not affect the displayed fields but changes the plan.
  const startsAt = `${later.date}T10:00:00.000Z`;
  await edit(`/slots/${later.id}`, { startsAt });
  const moved = await preview();
  assert.deepEqual(summary(moved), summary(first));
  assert.notEqual(moved.revision, first.revision);
  const afterMove = await snapshot();
  await skip({ skipped: false, revision: first.revision }, 409);
  assert.deepEqual(await snapshot(), afterMove);

  await edit(`/content/${target.number}`, { teaser: 'Revised while the dialog was open' });
  await skip({ skipped: false, revision: moved.revision }, 409);
  const revised = await preview();
  await edit(`/content/${target.number}`, { title: 'Changed title' });
  const afterEdit = await snapshot();
  await skip({ skipped: false, revision: revised.revision }, 409);
  assert.deepEqual(await snapshot(), afterEdit);
  const latest = await preview();
  assert.equal(latest.title, 'Changed title');
  assert.deepEqual(await skip({ skipped: false, revision: latest.revision }), { ok: true });
  const restored = await snapshot();
  assert.deepEqual(restored.slots[0], history);
  assert.equal(restored.slots[1].number, target.number);
  assert.equal(restored.slots[1].skipped, false);
  assert.equal(restored.slots[2].number, next.number);
  assert.equal(restored.slots[3].startsAt.toISOString(), startsAt);
  assert.equal(restored.audit.filter((row) => row.action === 'slot.restored').length, 1);
  await skip({ skipped: false, revision: latest.revision }, 409);
  assert.deepEqual(await snapshot(), restored);
  await skip({ skipped: false }); // Legacy retry succeeds without a revision.
});

test('preview uses content for an unassigned Session 0 without shifting regular sessions', async t => {
  const { admin, gm, db, login, call, ui, d, meta, firstRule, post } = await fixture(t);
  await login(admin);
  await login(gm);
  const { id } = await post(201, {
    ...meta, startNumber: 1, rule: { ...firstRule, effective: d(6), firstDate: d(6), pattern: 'manual' },
  });
  const campaign = `${ui}/campaigns/${id}`;
  const startsAt = `${d(1)}T09:00:00.000Z`;
  const { id: slot } = await call(`${campaign}/slots`, 200, {
    as: gm, method: 'POST', body: { startsAt, duration: 90, sessionZero: true },
  });
  const skip = body => call(`${campaign}/slots/${slot}/skip`, 200, { as: gm, method: 'PUT', body });
  await skip({ skipped: true });
  await call(`${campaign}/content/0`, 200, { as: gm, method: 'PATCH', body: { title: 'Prologue', teaser: 'A beginning' } });
  const where = { id: slot };
  assert.equal((await db.slot.findUnique({ where })).number, null);
  const result = await call(`${campaign}/slots/${slot}/restore-preview`, 200, { as: gm });
  assert.deepEqual(summary(result), { number: 0, title: 'Prologue', hasTeaser: true, from: null, startsAt, shifted: 0 });
  await skip({ skipped: false, revision: result.revision });
  assert.equal((await db.slot.findUnique({ where })).number, 0);
});
