import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

test('Cast Discord IDs can be linked, replaced, preserved, cleared and reused after retirement', async t => {
  const { admin, gm, login, call, ui, meta, firstRule, post } = await fixture(t);
  await login(admin);
  await login(gm);
  const { id } = await post(201, { ...meta, rule: firstRule, status: 'active' });
  const campaign = `${ui}/campaigns/${id}`;
  const cast = `${campaign}/cast`;
  const add = (body, status = 200) => call(cast, status, { as: gm, method: 'POST', body });
  const edit = (member, body, status = 200) => call(`${cast}/${member}`, status, { as: gm, method: 'PATCH', body });
  const player = { discordName: 'exact.player', characterName: 'Rook' };
  const second = { discordName: 'second.player', characterName: 'Wren' };
  const original = '12345678901234567';
  const replacement = '12345678901234567890';
  const member = await add({ ...player, discordId: original });
  assert.equal(member.discordId, original);
  assert.equal(member.discordName, player.discordName);

  const active = { ...player, retired: false };
  assert.equal((await edit(member.id, { ...active, discordId: replacement })).discordId, replacement);
  assert.equal((await edit(member.id, { ...active, realName: 'Updated' })).discordId, replacement);
  for (const discordId of ['', '1234567890123456', '123456789012345678901', '1234567890123456x', 12345678901234567]) {
    await add({ ...second, discordId }, 400);
    await edit(member.id, { ...active, discordId }, 400);
  }
  const detail = await call(campaign, 200, { as: gm });
  assert.equal(detail.cast.find(row => row.id === member.id).discordId, replacement);
  const gmMember = detail.cast.find(row => row.isGm && !row.retired);
  await edit(gmMember.id, { realName: 'GM', discordId: original }, 400);

  await add({ ...second, discordId: replacement }, 409);
  const unlinked = await add(second);
  assert.equal(unlinked.discordId, null);
  await edit(unlinked.id, { ...second, retired: false, discordId: replacement }, 409);
  assert.equal((await edit(member.id, { ...active, discordId: null })).discordId, null);
  assert.equal((await edit(unlinked.id, { ...second, retired: false, discordId: replacement })).discordId, replacement);
  assert.equal((await edit(unlinked.id, { ...second, retired: true })).retired, true);
  assert.equal((await edit(member.id, { ...active, discordId: replacement })).discordId, replacement);
  await edit(unlinked.id, { ...second, retired: false }, 409);
  const final = await call(campaign, 200, { as: gm });
  assert.equal(final.cast.find(row => row.id === unlinked.id).retired, true);
  assert.equal(final.cast.find(row => row.id === unlinked.id).discordId, replacement);
  assert.equal(final.cast.find(row => row.id === member.id).discordId, replacement);
});
