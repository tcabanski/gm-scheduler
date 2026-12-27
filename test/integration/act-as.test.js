import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

const campaign = async (f, extra = {}) =>
  (await f.post(201, { ...f.meta, rule: f.firstRule, status: 'active', ...extra })).id;

test('act-as list and lifecycle require unrestricted admin and rotate session credentials', async t => {
  const f = await fixture(t);
  const { db, admin, gm, ui, login, call, actAs, stopActing } = f;
  await login(admin);
  await login(gm);
  await db.account.update({ where: { id: gm }, data: { handle: 'gm-handle' } });
  const never = '100000000000000098';
  const unassigned = '100000000000000099';
  await campaign(f, { name: 'GM one', shortName: 'G1', gmId: gm });
  await campaign(f, { name: 'GM two', shortName: 'G2', gmId: gm });
  const selfCampaign = await campaign(f, { name: 'Admin self', shortName: 'AS', gmId: admin });
  await campaign(f, { name: 'Never signed in', shortName: 'NS', gmId: never, gmName: 'never-handle' });

  const actAsPath = `${ui}/act-as`;
  const rows = await call(actAsPath, 200, { as: admin });
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['count', 'handle', 'id']);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  const byId = new Map(rows.map(row => [row.id, row]));
  assert.deepEqual(byId.get(gm), { id: gm, handle: 'gm-handle', count: 2 });
  assert.equal(byId.get(admin)?.count, 1);
  assert.deepEqual(byId.get(never), { id: never, handle: 'never-handle', count: 1 });
  assert.equal(byId.has(unassigned), false);

  for (const [method, path, body] of [
    ['GET', actAsPath],
    ['POST', actAsPath, { gmId: gm }],
    ['POST', `${actAsPath}/stop`, {}],
  ]) await call(path, 403, { as: gm, method, body });
  await call(`${actAsPath}/stop`, 403, { as: admin, method: 'POST', body: {} });
  await call(actAsPath, 404, { as: admin, method: 'POST', body: { gmId: unassigned } });

  const acting = await actAs(admin, gm);
  assert.equal(acting.id, gm);
  assert.equal(acting.handle, 'gm-handle');
  assert.equal(acting.admin, false);
  assert.equal(acting.actingAs, true);
  assert.ok(!('adminHandle' in acting) && !('botLookup' in acting));

  await call(actAsPath, 403, { as: admin });
  await call(actAsPath, 403, { as: admin, method: 'POST', body: { gmId: gm } });
  assert.equal((await call(`${ui}/me`, 200, { as: admin })).actingAs, true);

  const direct = await stopActing(admin);
  assert.equal(direct.id, admin);
  assert.equal(direct.admin, true);
  assert.notEqual(direct.actingAs, true);
  await call(`${actAsPath}/stop`, 403, { as: admin, method: 'POST', body: {} });

  const selfActing = await actAs(admin, admin);
  assert.deepEqual([selfActing.id, selfActing.admin, selfActing.actingAs], [admin, false, true]);
  assert.ok(!('adminHandle' in selfActing) && !('botLookup' in selfActing));
  assert.deepEqual((await call(`${ui}/campaigns`, 200, { as: admin })).map(row => row.id), [selfCampaign]);
  await call(actAsPath, 403, { as: admin });
  await call(actAsPath, 403, { as: admin, method: 'POST', body: { gmId: gm } });
  await call(`${ui}/admin/processing`, 403, { as: admin });
  const selfStopped = await stopActing(admin);
  assert.equal(selfStopped.id, admin);
  assert.equal(selfStopped.admin, true);
  assert.equal('actingAs' in selfStopped, false);

  for (const actingAs of [gm, admin]) {
    const events = await db.actingEvent.findMany({ where: { actor: admin, actingAs } });
    assert.deepEqual(events.map(event => event.action).sort(), ['started', 'stopped']);
    assert.ok(events.every(event => event.actor === admin && event.actingAs === actingAs));
  }
});

test('acting as a GM of A and player of B limits management, redacts B reasons, and audits the real admin', async t => {
  const f = await fixture(t);
  const { admin, gm, other, ui, login, call, actAs, stopActing } = f;
  await login(admin);
  await login(gm);
  const a = await campaign(f, { name: 'Campaign A', shortName: 'CA', gmId: gm });
  const b = await campaign(f, { name: 'Campaign B', shortName: 'CB', gmId: other, gmName: 'other-handle' });
  const peer = '100000000000000004';
  const addPlayer = body => call(`${ui}/campaigns/${b}/cast`, 200, { as: admin, method: 'POST', body });
  const targetCast = await addPlayer({ discordName: 'Acting player', discordId: gm, characterName: 'Acting Player' });
  const peerCast = await addPlayer({ discordName: 'Peer player', discordId: peer, characterName: 'Peer Player' });
  const { next: [slotB] } = await call(`${ui}/campaigns/${b}`, 200, { as: admin });
  await call(`${ui}/attendance/${slotB.id}`, 200, {
    as: admin, method: 'PUT',
    body: { out: true, reason: 'Private B reason', private: true, castId: peerCast.id },
  });

  assert.deepEqual(
    (await call(`${ui}/campaigns`, 200, { as: admin })).map(row => row.id).sort(),
    [a, b].sort(),
  );
  const directRow = (await call(`${ui}/attendance`, 200, { as: admin })).find(row => row.slotId === slotB.id);
  const directPeer = directRow.out.find(row => row.castId === peerCast.id);
  assert.deepEqual([directRow.gm, directPeer.reason, directPeer.private], [true, 'Private B reason', true]);
  const normalGmCampaigns = await call(`${ui}/campaigns`, 200, { as: gm });
  const normalGmAttendance = await call(`${ui}/attendance`, 200, { as: gm });

  const aDetail = await call(`${ui}/campaigns/${a}`, 200, { as: admin });
  const gmCast = aDetail.cast.find(row => row.isGm);
  const acting = await actAs(admin, gm);
  assert.deepEqual([acting.id, acting.admin, acting.actingAs], [gm, false, true]);

  assert.deepEqual(await call(`${ui}/campaigns`, 200, { as: admin }), normalGmCampaigns);
  assert.deepEqual(await call(`${ui}/attendance`, 200, { as: admin }), normalGmAttendance);
  assert.deepEqual((await call(`${ui}/campaigns`, 200, { as: admin })).map(row => row.id), [a]);
  await call(`${ui}/campaigns/${a}`, 200, { as: admin });
  await call(`${ui}/campaigns/${b}`, 404, { as: admin });
  await call(`${ui}/campaigns/${a}/audit`, 403, { as: admin });
  for (const path of ['/admin/discord', '/admin/keys', '/admin/processing', '/admin/calendar'])
    await call(`${ui}${path}`, 403, { as: admin });
  await call(`${ui}/campaigns/${a}`, 403, {
    as: admin, method: 'PATCH',
    body: { ...f.meta, name: 'Campaign A', shortName: 'CA', gmId: gm, status: 'active' },
  });

  const bRow = (await call(`${ui}/attendance`, 200, { as: admin })).find(row => row.slotId === slotB.id);
  assert.equal(bRow.gm, false);
  assert.equal(bRow.castId, targetCast.id);
  const peerOut = bRow.out.find(row => row.castId === peerCast.id);
  assert.deepEqual([peerOut.reason, peerOut.private], ['', false]);
  await call(`${ui}/attendance/${slotB.id}`, 200, {
    as: admin, method: 'PUT', body: { out: true, reason: 'Own B reason' },
  });
  await call(`${ui}/attendance/${slotB.id}`, 403, {
    as: admin, method: 'PUT', body: { out: true, castId: peerCast.id },
  });
  const ownOut = (await call(`${ui}/attendance`, 200, { as: admin }))
    .find(row => row.slotId === slotB.id).out.find(row => row.castId === targetCast.id);
  assert.deepEqual([ownOut.reason, ownOut.private], ['Own B reason', false]);

  const edited = await call(`${ui}/campaigns/${a}/cast/${gmCast.id}`, 200, {
    as: admin, method: 'PATCH', body: { realName: 'Edited while acting' },
  });
  assert.equal(edited.realName, 'Edited while acting');

  await stopActing(admin);
  const audit = await call(`${ui}/campaigns/${a}/audit`, 200, { as: admin });
  const row = audit.rows.find(item => item.action === 'cast.updated' && item.detail?.id === gmCast.id);
  assert.ok(row, 'acting edit audited');
  assert.deepEqual([row.actor, row.actingAs], [admin, gm]);
  const bAudit = await call(`${ui}/campaigns/${b}/audit`, 200, { as: admin });
  const attendanceRow = bAudit.rows.find(item =>
    item.action === 'attendance.updated' && item.detail?.slotId === slotB.id);
  assert.ok(attendanceRow, 'acting attendance edit audited');
  assert.deepEqual([attendanceRow.actor, attendanceRow.actingAs, attendanceRow.detail],
    [admin, gm, { slotId: slotB.id }]);
  assert.ok(!JSON.stringify(bAudit).includes('Own B reason'));
  assert.ok(!JSON.stringify(bAudit).includes('Private B reason'));
});

test('acting session returns 401 when the target loses GM assignment mid-session', async t => {
  const f = await fixture(t);
  const { db, admin, gm, other, ui, login, call, actAs } = f;
  await login(admin);
  await login(gm);
  const a = await campaign(f, { name: 'Assignment A', shortName: 'AA', gmId: gm });
  await actAs(admin, gm);
  await db.campaign.update({ where: { id: a }, data: { gmId: other } });
  await call(`${ui}/me`, 401, { as: admin });
  await call(`${ui}/campaigns`, 401, { as: admin });
});

test('acting session returns 401 when the actual admin is removed mid-session', async t => {
  const f = await fixture(t);
  const { config, admin, gm, ui, login, call, actAs } = f;
  await login(admin);
  await login(gm);
  await campaign(f, { name: 'Admin A', shortName: 'ADA', gmId: gm });
  await actAs(admin, gm);
  config.admins.delete(admin);
  await call(`${ui}/me`, 401, { as: admin });
  await call(`${ui}/campaigns`, 401, { as: admin });
});

test('logging out while acting invalidates the session and records a logout acting event', async t => {
  const f = await fixture(t);
  const { db, admin, gm, ui, login, call, actAs } = f;
  await login(admin);
  await login(gm);
  await campaign(f, { name: 'Logout GM', shortName: 'LG', gmId: gm });
  await actAs(admin, gm);
  await call(`${ui}/logout`, 204, { as: admin, method: 'POST' });
  await call(`${ui}/me`, 401, { as: admin });
  const events = await db.actingEvent.findMany({ where: { actor: admin, actingAs: gm, action: 'logout' } });
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].actor, events[0].actingAs, events[0].action], [admin, gm, 'logout']);
});

test('act-as supports a never-signed-in GM without creating their login session and persists profile preferences', async t => {
  const f = await fixture(t);
  const { db, admin, ui, login, call, actAs, stopActing } = f;
  await login(admin);
  const never = '100000000000000098';
  assert.equal(await db.account.findUnique({ where: { id: never } }), null);
  assert.equal(await db.loginSession.count({ where: { accountId: never } }), 0);
  await campaign(f, { name: 'Never campaign', shortName: 'NC', gmId: never, gmName: 'never-handle' });
  assert.deepEqual(
    (await call(`${ui}/act-as`, 200, { as: admin })).find(row => row.id === never),
    { id: never, handle: 'never-handle', count: 1 },
  );

  const acting = await actAs(admin, never);
  assert.equal(acting.id, never);
  assert.equal(acting.handle, 'never-handle');
  assert.equal(acting.admin, false);
  assert.equal(acting.actingAs, true);
  assert.equal(await db.account.findUnique({ where: { id: never } }), null);
  assert.equal(await db.loginSession.count({ where: { accountId: never } }), 0);

  await call(`${ui}/campaigns`, 200, { as: admin });
  assert.equal(await db.account.findUnique({ where: { id: never } }), null);
  const savedProfile = await call(`${ui}/me`, 200, { as: admin, method: 'PATCH', body: { timezone: 'Asia/Tokyo' } });
  assert.equal(savedProfile.timezone, 'Asia/Tokyo');
  const saved = await db.account.findUnique({ where: { id: never } });
  assert.deepEqual([saved.id, saved.handle, saved.timezone], [never, 'never-handle', 'Asia/Tokyo']);
  assert.equal(await db.loginSession.count({ where: { accountId: never } }), 0);
  const direct = await stopActing(admin);
  assert.deepEqual([direct.id, direct.admin, direct.timezone], [admin, true, 'UTC']);

  const again = await actAs(admin, never);
  assert.equal(again.id, never);
  assert.equal(again.admin, false);
  assert.equal(again.actingAs, true);
  assert.equal(again.timezone, 'Asia/Tokyo');
  assert.equal(await db.loginSession.count({ where: { accountId: never } }), 0);
});
