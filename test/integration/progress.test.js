import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

test('processing progress is scoped, ordered, attempt-specific and visible only to superadmins', async t => {
  const { db, base, admin, gm, other, login, call, ui, post, meta, firstRule } = await fixture(t);
  await login(admin);
  await login(gm);
  await login(other);
  const { id } = await post(201, {
    ...meta, status: 'active', rule: firstRule, settings: { mode: 'full', obsidianFolder: 'Fixture notes' },
  });
  const campaign = `${ui}/campaigns/${id}`;
  const { latest, next } = await call(campaign, 200, { as: gm });
  const issue = (scopes) => call(`${ui}/admin/keys`, 201, {
    as: admin, method: 'POST', body: { label: scopes.join(', '), scopes },
  });
  const worker = await issue(['processing:write', 'workflow:read']);
  const reader = await issue(['schedule:read']);
  const notes = await issue(['notes:write']);
  const path = `/api/v1/campaigns/${id}/sessions/${latest.id}/processing`;
  const current = { attempt: 1, sequence: 1, stage: 'intake', state: 'running' };
  const put = (code, body = current, key = worker.key) => call(`${path}/progress`, code, { method: 'PUT', body, key });
  const row = async (status = 'processing') => (await call(`${ui}/admin/processing?status=${status}`, 200, { as: admin })).rows.find(r => r.id === latest.id);
  const noProgress = response => {
    for (const key of ['progressSequence', 'progressStage', 'progressState']) assert.ok(!JSON.stringify(response).includes(`"${key}"`));
  };

  await put(401, current, null);
  await put(403, current, reader.key);
  await put(403, current, notes.key);
  await put(409);
  await call(`/api/v1/campaigns/${id}/sessions/${next[0].id}/processing/progress`, 409, { method: 'PUT', body: current, key: worker.key });
  await call(`/api/v1/campaigns/${id}/sessions/00000000-0000-4000-8000-000000000099/processing/progress`, 404, { method: 'PUT', body: current, key: worker.key });
  noProgress(await call(`${path}/start`, 200, { method: 'POST', key: worker.key }));
  assert.equal((await row()).progressStage, null);
  assert.equal((await row()).progressState, null);
  for (const patch of [{ sequence: 0 }, { sequence: 2147483648 }, { sequence: 1.5 }, { sequence: '1' }, { attempt: 0 }, { attempt: '1' }, { stage: 'arbitrary text' }, { state: 'failed' }, { stage: undefined }, { extra: 'private text' }])
    await put(400, { ...current, ...patch });
  await put(409, { ...current, attempt: 2 });
  assert.deepEqual(await put(200), current);
  await put(409);
  const latestProgress = { ...current, sequence: 3, stage: 'review', state: 'attention' };
  assert.deepEqual(await put(200, latestProgress), latestProgress);
  await put(409, { ...current, sequence: 2 });
  const concurrent = await Promise.all([4, 5].map(sequence => fetch(base + `${path}/progress`, {
    method: 'PUT', headers: { authorization: `Bearer ${worker.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...current, sequence, stage: 'delivery', state: 'waiting' }),
  })));
  assert.equal(concurrent[1].status, 200);
  assert.ok([200, 409].includes(concurrent[0].status));
  assert.equal((await db.slot.findUnique({ where: { id: latest.id } })).progressSequence, 5);
  assert.deepEqual([(await row()).progressStage, (await row()).progressState], ['delivery', 'waiting']);
  await call(`${ui}/admin/processing`, 403, { as: gm });
  await call(`${ui}/admin/processing`, 403, { as: other });
  noProgress(await call(campaign, 200, { as: gm }));
  noProgress(await call(`${ui}/campaigns`, 200, { as: gm }));
  noProgress(await call(`/api/v1/campaigns/${id}/sessions`, 200, { key: worker.key }));
  noProgress(await call(`${path}/result`, 200, { method: 'PUT', key: worker.key, body: { attempt: 1, status: 'failed', reason: 'Fixture' } }));
  await put(409, { ...current, sequence: 6 });
  assert.equal((await row('failed')).progressStage, 'delivery');
  await call(`${ui}/admin/processing/${latest.id}/retry`, 200, { as: admin, method: 'POST' });
  noProgress(await call('/api/v1/processing/retries/claim', 200, { key: worker.key, method: 'POST' }));
  assert.deepEqual([(await row()).progressStage, (await row()).progressState], [null, null]);
  await put(409, { ...current, sequence: 6 });
  await put(200, { ...current, attempt: 2, stage: 'cleanup', state: 'interrupted' });
  assert.deepEqual([(await row()).progressStage, (await row()).progressState], ['cleanup', 'interrupted']);
});
