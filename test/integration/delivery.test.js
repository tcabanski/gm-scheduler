import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture } from '../support/db.js';
import { deliver } from '../../server/delivery.js';

const guildId = '700000000000000001';
const globalChannel = '700000000000000002';
const campaignChannel = '700000000000000003';
const dmChannel = '700000000000000004';
const player = '700000000000000005';
const player2 = '700000000000000006';
const now = new Date('2026-03-04T12:00:00Z');
const hour = 3600_000;
const config = { botToken: 'fixture', publicKey: 'fixture', origin: 'https://scheduler.invalid' };

async function scheduled(t) {
  const { db, gm, meta } = await fixture(t);
  const c = await db.campaign.create({ data: { ...Object.fromEntries(['name', 'shortName', 'system', 'description', 'gmId'].map(key => [key, meta[key]])), status: 'active', startNumber: 1,
    settings: { guildId, schedulingChannelId: campaignChannel } } });
  const cast = await Promise.all([[gm, 'GM', true], [player, 'Player One', false], [player2, 'Player Two', false]].map(([discordId, discordName, isGm]) => db.castMember.create({ data: { campaignId: c.id, discordId, discordName, isGm, realName: 'REAL SECRET', characterName: '', companions: [] } })));
  await db.content.create({ data: { campaignId: c.id, number: 1, title: 'Opening', teaser: 'SECRET TEASER' } });
  const slot = await db.slot.create({ data: { campaignId: c.id, number: 1, startsAt: new Date(+now + 24 * hour), date: '2026-03-05', timezone: 'UTC', duration: 120 } });
  await db.discordGuild.create({ data: { guildId, channelId: globalChannel, timezone: 'UTC', hour: 9 } });
  const posts = [];
  let failDM = false;
  let wrongGuild = false;
  let failChannel;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(url.startsWith('https://discord.com/api/v10/'), 'No external calls');
    assert.equal(options.headers.Authorization, 'Bot fixture');
    const path = url.slice('https://discord.com/api/v10'.length);
    if (path === '/users/@me/channels') {
      assert.equal(JSON.parse(options.body).recipient_id, gm);
      return failDM ? Response.json({}, { status: 403 }) : Response.json({ id: dmChannel, type: 1, recipients: [{ id: gm }] });
    }
    const [, channel, message] = /^\/channels\/(\d+)(?:\/messages(?:\/(\d+))?)?$/.exec(path) ?? [];
    assert.ok([campaignChannel, globalChannel, dmChannel].includes(channel));
    if (options.method === 'GET') return Response.json({ id: channel, guild_id: wrongGuild ? player : guildId, type: 0 });
    const body = JSON.parse(options.body);
    assert.deepEqual(body.allowed_mentions.parse, []);
    assert.ok(body.content.length <= 2000);
    assert.doesNotMatch(body.content, /REAL SECRET/);
    if (options.method === 'POST') {
      assert.equal(body.enforce_nonce, true);
      assert.match(body.nonce, /^[\w-]{24}$/);
    }
    posts.push({ channel, method: options.method, body, message });
    if (channel === failChannel) return Response.json({}, { status: 503 });
    return Response.json({ id: message || String(800000000000000000n + BigInt(posts.length)) });
  });
  let sequence = 0;
  const event = async (action, member = cast[1], due = new Date(+now + 1000 + sequence++)) => db.discordJob.create({ data: { key: randomUUID(), kind: 'attendance', due, payload: { campaignId: c.id, slotId: slot.id, castId: member.id, action, actor: player, gmId: gm, guildId, channelId: campaignChannel } } });
  const poll = (at = now) => deliver(db, config, at);
  const absence = (member, reason, hidden = false) => db.absence.create({ data: { slotId: slot.id, castId: member.id, reason, private: hidden } });
  const tick = new Date(+now + 5000);
  return { db, gm, c, cast, slot, posts, event, poll, absence, tick, failDM: () => { failDM = true; }, wrongGuild: () => { wrongGuild = true; }, failChannel: value => { failChannel = value; } };
}

test('durable 24h and 1h jobs send to independent routes and dedupe concurrent polls', async t => {
  const { db, slot, posts, poll, absence, cast } = await scheduled(t);
  await absence(cast[1], 'PRIVATE REASON', true);
  await absence(cast[2], 'PUBLIC REASON');
  await Promise.all([poll(), poll()]);
  assert.equal(posts.length, 2);
  const campaign = posts.find(p => p.channel === campaignChannel).body;
  const global = posts.find(p => p.channel === globalChannel).body;
  assert.match(campaign.content, /24-hour reminder/);
  assert.match(campaign.content, /SECRET TEASER/);
  assert.match(global.content, /SECRET TEASER/);
  assert.match(campaign.content, /0 of 2 expected/);
  assert.match(campaign.content, /PUBLIC REASON/);
  assert.doesNotMatch(campaign.content, /PRIVATE REASON/);
  assert.equal(campaign.components[0].components[0].custom_id, `manage:${slot.id}`);
  assert.doesNotMatch(global.content, /Attendance|Player|REASON/);
  assert.deepEqual(global.components, []);
  await poll();
  assert.equal(posts.length, 2);
  await poll(new Date(+slot.startsAt - hour));
  assert.equal(posts.length, 4);
  assert.ok(posts.slice(2).every(p => p.body.content.includes('1-hour reminder')));
  for (const { body } of posts) {
    assert.match(body.content, /SECRET TEASER/);
    assert.match(body.content, /#1 — Opening/);
    assert.match(body.content, /GM GM/);
    assert.ok(body.content.includes(`<t:${+slot.startsAt / 1000}:F>`));
    assert.ok(body.content.includes(`<t:${(+slot.startsAt + 2 * hour) / 1000}:F>`));
  }
  assert.equal(await db.discordJob.count({ where: { kind: 'reminder', sentAt: { not: null }, error: null } }), 4);
});

test('out, reason edit, return: private only in opted-in GM DM; refresh campaign reminders only', async t => {
  const { db, gm, cast, slot, posts, event, poll, absence, tick } = await scheduled(t);
  await poll();
  await db.discordPreference.create({ data: { accountId: gm, enabled: true, enabledAt: now } });
  await absence(cast[1], 'PRIVATE REASON', true);
  await absence(cast[2], 'PUBLIC REASON');
  await event('out');
  await poll(tick);
  await poll(new Date(+tick + 10000));
  const eventPosts = posts.slice(2);
  assert.equal(eventPosts.length, 3);
  assert.ok(eventPosts.every(p => p.channel !== globalChannel));
  const dm = eventPosts.find(p => p.channel === dmChannel).body;
  assert.match(dm.content, /PRIVATE REASON/);
  assert.match(dm.content, /PUBLIC REASON/);
  assert.ok(dm.components[0].components.some(b => b.custom_id === `skip:${slot.id}`));
  assert.ok(dm.components[0].components.some(b => b.url?.endsWith(`?around=${slot.id}`)));
  const channel = eventPosts.filter(p => p.channel === campaignChannel);
  assert.equal(channel.find(p => p.method === 'PATCH').message, (await db.discordJob.findFirst({ where: { kind: 'reminder', payload: { path: ['scope'], equals: 'campaign' } } })).messageId);
  const update = channel.find(p => p.method === 'POST').body;
  assert.match(update.content, /Player One is out/);
  assert.doesNotMatch(update.content, /PUBLIC REASON/);
  assert.deepEqual(update.components, []);
  assert.match(dm.content, /Player One is out/);
  assert.ok(channel.every(p => !p.body.content.includes('PRIVATE REASON')));
  const count = posts.length;
  await db.absence.update({ where: { slotId_castId: { slotId: slot.id, castId: cast[1].id } }, data: { reason: 'EDITED', private: false } });
  await event('edit');
  await db.discordPreference.update({ where: { accountId: gm }, data: { enabled: false } });
  await poll(new Date(+tick + 20000));
  await poll(new Date(+tick + 30000));
  assert.equal(posts.length, count + 1);
  assert.equal(posts.at(-1).method, 'PATCH');
  assert.match(posts.at(-1).body.content, /EDITED/);
  await db.absence.delete({ where: { slotId_castId: { slotId: slot.id, castId: cast[1].id } } });
  await event('in');
  await poll(new Date(+tick + 40000));
  await poll(new Date(+tick + 50000));
  assert.ok(posts.some(p => p.body.content.includes('Player One is back in') && p.body.content.includes('1 of 2 expected')));
});

test('immediate reversal delivers both dated changes to campaign and opted-in GM', async t => {
  const { db, gm, cast, slot, posts, event, poll, absence, tick } = await scheduled(t);
  await poll();
  await db.discordPreference.create({ data: { accountId: gm, enabled: true, enabledAt: now } });
  await absence(cast[1], 'OLD REASON');
  const out = await event('out');
  await db.absence.delete({ where: { slotId_castId: { slotId: slot.id, castId: cast[1].id } } });
  const back = await event('in', cast[1], new Date(+out.due + 1000));
  await poll(tick);
  await poll(new Date(+tick + 10000));
  const updates = posts.slice(2).filter(p => p.method === 'POST');
  assert.equal(updates.length, 4);
  for (const channel of [campaignChannel, dmChannel]) {
    for (const [label, event] of [['is out', out], ['is back in', back]]) {
      const update = updates.find(p => p.channel === channel && p.body.content.includes(label));
      assert.ok(update);
      assert.match(update.body.content, /Player One.*Event <t:/);
      assert.ok(update.body.content.includes(`<t:${Math.floor(+event.due / 1000)}:F>`));
      assert.match(update.body.content, /Current Attendance: 2 of 2 expected/);
      assert.doesNotMatch(update.body.content, /OLD REASON/);
    }
  }
});

test('unshare redacts only the tracked current out post and reminders, no DM or new announcement', async t => {
  const { db, gm, cast, slot, posts, event, poll, absence, tick } = await scheduled(t);
  await poll();
  await db.discordPreference.create({ data: { accountId: gm, enabled: true, enabledAt: now } });
  await absence(cast[1], 'SHARED FIRST');
  await event('out');
  await poll(tick);
  await poll(new Date(+tick + 10000));
  const where = { slotId_castId: { slotId: slot.id, castId: cast[1].id } };
  await db.absence.delete({ where });
  await event('in');
  await absence(cast[1], 'SHARED SECOND');
  const out = await event('out');
  await poll(new Date(+tick + 20000));
  await poll(new Date(+tick + 30000));
  const before = posts.length;
  const current = await db.discordJob.findUnique({ where: { key: `${out.key}:campaign` } });
  assert.ok(current.messageId);
  const update = posts.find(p => p.method === 'POST' && p.channel === campaignChannel && p.body.content.includes('SHARED SECOND'));
  assert.equal(update.body.content.match(/SHARED SECOND/g).length, 1);
  await db.absence.update({ where, data: { private: true } });
  await event('edit');
  await poll(new Date(+tick + 40000));
  await poll(new Date(+tick + 50000));
  const patches = posts.slice(before);
  assert.equal(patches.length, 2);
  assert.ok(patches.every(p => p.method === 'PATCH' && p.channel === campaignChannel && !p.body.content.includes('SHARED')));
  assert.ok(patches.some(p => p.message === current.messageId));
  assert.ok(patches.some(p => p.body.content.includes('24-hour reminder')));
});

for (const delay of ['fanout', 'patch']) test(`unshare survives delayed ${delay} after session start`, async t => {
  const { db, cast, slot, posts, event, poll, absence, tick } = await scheduled(t);
  await absence(cast[1], 'SHARED DELAYED');
  await poll(); // existing campaign reminder contains the shared reason
  const out = await event('out');
  await poll(tick);
  await poll(new Date(+tick + 10000));
  const announcement = await db.discordJob.findUnique({ where: { key: `${out.key}:campaign` } });
  const reminder = await db.discordJob.findFirst({ where: { kind: 'reminder', payload: { path: ['scope'], equals: 'campaign' } } });
  assert.ok([announcement.messageId, reminder.messageId].every(Boolean));
  for (const tracked of [announcement, reminder]) {
    assert.ok(posts.some(p => p.method === 'POST' && p.body.content.includes('SHARED DELAYED') &&
      p.channel === campaignChannel && posts.indexOf(p) + 1 === Number(BigInt(tracked.messageId) - 800000000000000000n)));
  }
  await db.absence.update({ where: { slotId_castId: { slotId: slot.id, castId: cast[1].id } }, data: { private: true } });
  const editAt = new Date(+slot.startsAt - 1000);
  await event('edit', cast[1], editAt);
  const before = posts.length;
  if (delay === 'patch') await poll(editAt); // fanout before the start, patches delayed
  const late = new Date(+slot.startsAt + 3 * hour);
  await poll(late);
  await poll(new Date(+late + 10000));
  const patches = posts.slice(before);
  assert.equal(patches.length, 2);
  assert.deepEqual(new Set(patches.map(p => p.message)), new Set([announcement.messageId, reminder.messageId]));
  assert.ok(patches.every(p => p.method === 'PATCH' && p.channel === campaignChannel && !p.body.content.includes('SHARED DELAYED')));
});

test('delayed unshare does not patch a former campaign route', async t => {
  const { db, c, cast, slot, posts, event, poll, absence, tick } = await scheduled(t);
  await absence(cast[1], 'FORMER ROUTE REASON');
  await poll();
  await event('out');
  await poll(tick);
  await poll(new Date(+tick + 10000));
  await db.absence.update({ where: { slotId_castId: { slotId: slot.id, castId: cast[1].id } }, data: { private: true } });
  const editAt = new Date(+slot.startsAt - 1000);
  await event('edit', cast[1], editAt);
  await poll(editAt); // queue patches while the old route is still valid
  await db.campaign.update({ where: { id: c.id }, data: { settings: { guildId, schedulingChannelId: player2 } } });
  const before = posts.length;
  await poll(new Date(+slot.startsAt + 3 * hour));
  assert.equal(posts.length, before);
});

test('queued edits redact before sending; opting in after event does not replay it', async t => {
  const { db, gm, cast, slot, posts, event, poll, absence, tick } = await scheduled(t);
  await poll();
  await absence(cast[1], 'UNSHARED');
  await event('out');
  await poll(tick);
  await db.discordPreference.create({ data: { accountId: gm, enabled: true, enabledAt: tick } });
  await db.absence.update({ where: { slotId_castId: { slotId: slot.id, castId: cast[1].id } }, data: { private: true } });
  await event('edit', cast[1], new Date(+tick + 1000));
  await poll(new Date(+tick + 10000));
  await poll(new Date(+tick + 20000));
  assert.equal(posts.slice(2).filter(p => p.method === 'POST').length, 1);
  assert.ok(posts.slice(2).every(p => p.channel === campaignChannel && !p.body.content.includes('UNSHARED')));
});

test('skip/restore fanout, failed DMs, and skipped campaign manage button', async t => {
  const { db, gm, slot, cast, event, poll, posts, tick, failDM } = await scheduled(t);
  await poll();
  await db.discordPreference.create({ data: { accountId: gm, enabled: true, enabledAt: now } });
  failDM();
  await db.slot.update({ where: { id: slot.id }, data: { skipped: true, number: null } });
  await event('skip', cast[0]);
  await poll(tick);
  await poll(new Date(+tick + 10000));
  assert.equal((await db.discordPreference.findUnique({ where: { accountId: gm } })).failed, true);
  const skipped = posts.slice(2).filter(p => p.method === 'POST');
  assert.equal(skipped.length, 2);
  assert.ok(skipped.every(p => p.body.content.includes('Session skipped')));
  assert.equal(skipped.find(p => p.channel === campaignChannel).body.components[0].components[0].custom_id, `manage:${slot.id}`);
  assert.doesNotMatch(skipped.find(p => p.channel === globalChannel).body.content, /Attendance/);
  assert.match(skipped.find(p => p.channel === campaignChannel).body.content, /2 of 2 available/);
  await db.slot.update({ where: { id: slot.id }, data: { skipped: false, number: 1 } });
  await event('restore', cast[0]);
  await poll(new Date(+tick + 20000));
  await poll(new Date(+tick + 30000));
  assert.equal(posts.filter(p => p.method === 'POST' && p.body.content.includes('Session restored')).length, 2);
});

test('unsafe guild channels, cancelled or moved events and route collision suppress delivery', async t => {
  const { db, c, slot, cast, event, poll, posts, tick, wrongGuild } = await scheduled(t);
  wrongGuild();
  await poll();
  assert.equal(posts.length, 0);
  await event('out');
  await db.slot.update({ where: { id: slot.id }, data: { cancelled: true } });
  await poll(tick);
  assert.equal(await db.discordJob.count({ where: { kind: 'announcement' } }), 0);
  await db.slot.update({ where: { id: slot.id }, data: { cancelled: false } });
  await event('skip', cast[0]);
  await db.campaign.update({ where: { id: c.id }, data: { settings: { guildId, schedulingChannelId: globalChannel } } });
  await poll(new Date(+tick + 10000));
  assert.equal(posts.length, 0);
});

test('weekly digest includes cutoff, excludes next cutoff and skipped, cancelled or earlier sessions', async t => {
  const { db, c, slot, posts, poll } = await scheduled(t);
  const monday = new Date('2026-03-02T09:00:00Z');
  await db.slot.update({ where: { id: slot.id }, data: { startsAt: monday, date: '2026-03-02' } });
  const make = (date, number, flags = {}) => db.slot.create({ data: { campaignId: c.id, number, date, startsAt: new Date(`${date}T09:00:00Z`), timezone: 'UTC', duration: 120, ...flags } });
  for (let number = 2; number <= 4; number++) await db.content.create({ data: { campaignId: c.id, number, title: `Title ${number}` } });
  await make('2026-03-09', 2);
  await make('2026-03-06', null, { skipped: true });
  await make('2026-03-07', 3, { cancelled: true });
  await make('2026-03-01', 4);
  await poll(monday);
  const digest = posts.find(p => p.body.content.includes('Weekly schedule'));
  assert.ok(digest);
  assert.equal(digest.channel, globalChannel);
  assert.match(digest.body.content, /#1 — Opening/);
  assert.doesNotMatch(digest.body.content, /Title [234]|Skipped|SECRET TEASER|Attendance/);
  await poll(monday);
  assert.equal(posts.filter(p => p.body.content.includes('Weekly schedule')).length, 1);
});

test('retry one route independently without duplicating the successful route', async t => {
  const { db, posts, poll, failChannel } = await scheduled(t);
  failChannel(campaignChannel);
  await poll();
  assert.equal(posts.length, 2);
  const pending = await db.discordJob.findFirst({ where: { sentAt: null } });
  assert.equal(pending.error, 'Discord 503');
  failChannel(null);
  await poll(new Date(+pending.due + 10));
  assert.equal(posts.length, 3);
  assert.equal(posts.at(-1).channel, campaignChannel);
  assert.equal(posts.at(-1).body.nonce, posts.find(p => p.channel === campaignChannel).body.nonce);
  assert.equal(await db.discordJob.count({ where: { sentAt: null } }), 0);
});
