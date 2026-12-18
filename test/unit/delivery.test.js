import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliver, digestWindow, startDelivery, testDM } from '../../server/delivery.js';
import { guardNetwork } from './no-network.js';

const stub = guardNetwork();
const api = 'https://discord.com/api/v10';
const gm = '111111111111111111';
const guildId = '222222222222222222';
const channelId = '333333333333333333';
const dm = '444444444444444444';
const messageId = '555555555555555555';
const config = { botToken: 'fixture', publicKey: 'fixture', origin: 'https://scheduler.invalid' };
const json = (value, status = 200) => Response.json(value, { status });
const dmResponse = { id: dm, type: 1, recipients: [{ id: gm }] };
const now = new Date('2026-03-02T15:05:00Z');
const guild = { guildId, channelId, timezone: 'America/Chicago', hour: 9 };

test('Monday digest uses inclusive cutoff and local weeks across DST', () => {
  const window = (when) => digestWindow(new Date(when), guild).map(d => d.toISOString());
  assert.deepEqual(window('2026-03-02T15:00:00Z'), ['2026-03-02T15:00:00.000Z', '2026-03-09T14:00:00.000Z']);
  assert.deepEqual(window('2026-03-02T14:59:59Z'), ['2026-02-23T15:00:00.000Z', '2026-03-02T15:00:00.000Z']);
  assert.deepEqual(window('2026-10-26T14:00:00Z'), ['2026-10-26T14:00:00.000Z', '2026-11-02T15:00:00.000Z']);
});

test('test DM is gated, verifies recipient, uses nonce, and returns false on failures', async () => {
  assert.equal(await testDM({}, gm), false);
  assert.equal(await testDM(config, '../invalid'), false);
  const open = `${api}/users/@me/channels`;
  const send = `${api}/channels/${dm}/messages`;
  stub([open, options => {
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { recipient_id: gm });
    assert.equal(options.headers.Authorization, 'Bot fixture');
    return json(dmResponse);
  }], [send, options => {
    const body = JSON.parse(options.body);
    assert.equal(body.enforce_nonce, true);
    assert.match(body.nonce, /^[\w-]{24}$/);
    assert.deepEqual(body.allowed_mentions.parse, []);
    assert.equal(body.components[0].components[0].custom_id, 'dm:off');
    return json({ id: messageId });
  }]);
  assert.equal(await testDM(config, gm), true);
  for (const response of [json({}, 403), json({ ...dmResponse, recipients: [{ id: guildId }] }), json({ ...dmResponse, type: 0 })]) {
    stub([open, () => response]);
    assert.equal(await testDM(config, gm), false);
  }
  stub([open, () => json(dmResponse)], [send, () => json({}, 403)]);
  assert.equal(await testDM(config, gm), false);
  stub([open, () => json(dmResponse)], [send, () => json({})]);
  assert.equal(await testDM(config, gm), false);
});

// Narrow queue double: actual persistence/claim races covered by postgres integration.
function fixture() {
  const jobs = [];
  const db = {
    discordGuild: { findMany: async () => [guild], findUnique: async () => guild, findFirst: async () => null },
    campaign: { findMany: async () => [] },
    slot: { findMany: async ({ where }) => where.skipped === false ? [{ campaign: { name: '@everyone *Game*', settings: { guildId }, cast: [{ discordName: 'GM' }] }, startsAt: now, duration: 120, number: 1, content: { title: 'Title', teaser: 'DO NOT SEND' } }] : [] },
    discordJob: {
      createMany: async ({ data }) => { for (const j of data) if (!jobs.some(x => x.key === j.key)) jobs.push({ id: `job${jobs.length}`, attempts: 0, sentAt: null, ...j }); },
      findMany: async ({ where }) => jobs.filter(j => where.kind ? j.kind === where.kind && j.payload[where.payload.path[0]] === where.payload.equals : !j.sentAt && (where.due.lte ? j.due <= where.due.lte : j.due > where.due.gt && where.error.in.includes(j.error))).map(j => ({ ...j })),
      findUnique: async ({ where }) => jobs.find(j => j.id === where.id || j.key === where.key),
      updateMany: async ({ where, data }) => {
        const j = jobs.find(x => x.id === where.id && +x.due === +where.due && x.attempts === where.attempts && !x.sentAt);
        if (!j) return { count: 0 };
        Object.assign(j, data, { attempts: data.attempts ? j.attempts + 1 : j.attempts });
        return { count: 1 };
      },
    },
  };
  return { db, jobs };
}
const verify = [ `${api}/channels/${channelId}`, () => json({ id: channelId, guild_id: guildId, type: 0 }) ];
const posting = `${api}/channels/${channelId}/messages`;

test('digest sends compact sanitized content once and never exposes attendance or teaser', async () => {
  const { db, jobs } = fixture();
  stub(verify, [posting, options => {
    const body = JSON.parse(options.body);
    assert.match(body.content, /Weekly schedule/);
    assert.match(body.content, /#1 — Title/);
    assert.match(body.content, /GM GM/);
    assert.doesNotMatch(body.content, /DO NOT SEND|@everyone|Attendance/);
    assert.deepEqual(body.components, []);
    return json({ id: messageId });
  }]);
  await deliver(db, config, now);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].messageId, messageId);
  await deliver(db, config, now);
  assert.equal(jobs[0].attempts, 1);
});

test('digest continuations include every slot within Discord limits and reuse page nonces on retry', async () => {
  const { db, jobs } = fixture();
  const [slot] = await db.slot.findMany({ where: { skipped: false } });
  db.slot.findMany = async ({ where }) => where.skipped === false ? Array.from({ length: 40 }, (_, i) => ({ ...slot, number: i + 1 })) : [];
  const bodies = [];
  const post = (status = 200) => [posting, options => { bodies.push(JSON.parse(options.body)); return json({ id: messageId }, status); }];
  stub(verify, post(), post(503));
  await deliver(db, config, now);
  const first = bodies.splice(0);
  assert.equal(first.length, 2);
  assert.equal(jobs[0].sentAt, null);
  stub(verify, post(), post());
  await deliver(db, config, new Date(+jobs[0].due + 1));
  assert.ok(jobs[0].sentAt);
  assert.deepEqual(bodies.slice(0, 2), first);
  assert.ok(bodies.every(b => b.content.length <= 2000 && b.enforce_nonce));
  assert.equal(new Set(bodies.map(b => b.nonce)).size, bodies.length);
  assert.deepEqual(bodies.flatMap(b => [...b.content.matchAll(/#(\d+) — Title/g)].map(m => Number(m[1]))), Array.from({ length: 40 }, (_, i) => i + 1));
  assert.ok(bodies.slice(1).every(b => b.content.includes('continued')));
  assert.ok(bodies.every(b => !b.content.includes('DO NOT SEND')));
});

function attendanceFixture() {
  const { db, jobs } = fixture();
  const campaign = { id: 'campaign', name: 'Game', gmId: gm, status: 'active', settings: { guildId, schedulingChannelId: channelId }, cast: [{ discordName: 'GM' }] };
  const slot = { id: 'slot', campaignId: campaign.id, campaign, startsAt: new Date(+now + 7200_000), duration: 120, number: 1 };
  const player = { id: 'player', discordName: 'Player' };
  db.discordGuild.findMany = async () => [];
  db.discordGuild.findUnique = async () => null;
  db.campaign.findMany = async () => [campaign];
  db.slot.findMany = async () => [];
  db.slot.findUnique = async () => slot;
  db.castMember = { findFirst: async () => player, findMany: async () => [player] };
  db.absence = { findMany: async () => [] };
  db.discordPreference = { findUnique: async () => ({ enabled: true, enabledAt: new Date(+now - 3000) }) };
  const event = (action, offset, key = action) => jobs.push({ id: key, key, kind: 'attendance', attempts: 0, sentAt: null, due: new Date(+now + offset), payload: { action, castId: player.id, campaignId: campaign.id, slotId: slot.id, gmId: gm, guildId, channelId } });
  return { db, jobs, event, player };
}

test('queued out and return both send timestamped campaign and GM updates with current attendance', async () => {
  const { db, jobs, event } = attendanceFixture();
  event('out', -2000);
  event('in', -1000);
  await deliver(db, config, now);
  const bodies = [];
  const check = label => options => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    assert.match(body.content, new RegExp(`Player is ${label}.*Event <t:`));
    assert.match(body.content, /Current Attendance: 1 of 1 expected/);
    return json({ id: messageId });
  };
  for (const label of ['out', 'back in']) {
    stub(verify, [posting, check(label)], [`${api}/users/@me/channels`, () => json(dmResponse)], [`${api}/channels/${dm}/messages`, check(label)]);
  }
  await deliver(db, config, new Date(+now + 5000));
  assert.equal(bodies.length, 4);
  assert.ok(jobs.every(j => j.sentAt && !j.error));
  assert.deepEqual(bodies[0].components, []);
  assert.deepEqual(bodies[2].components, []);
  assert.ok(bodies[1].components[0].components.some(b => b.custom_id === 'skip:slot'));
});

test('private edit patches tracked out without reasons; queued pre-consent DM is suppressed', async () => {
  const { db, jobs, event, player } = attendanceFixture();
  const absence = { castId: player.id, reason: 'SHARED', private: false };
  db.absence = { findMany: async () => [absence], findUnique: async () => absence };
  db.discordPreference.findUnique = async () => ({ enabled: true, enabledAt: now });
  event('out', -1000);
  await deliver(db, config, now);
  stub(verify, [posting, options => {
    const body = JSON.parse(options.body);
    assert.equal(body.content.match(/SHARED/g).length, 1);
    return json({ id: messageId });
  }]);
  await deliver(db, config, new Date(+now + 5000));
  assert.equal(jobs.find(j => j.kind === 'gm-dm').messageId, null);
  absence.private = true;
  event('edit', 6000);
  await deliver(db, config, new Date(+now + 7000));
  stub(verify, [`${posting}/${messageId}`, options => {
    assert.equal(options.method, 'PATCH');
    const body = JSON.parse(options.body);
    assert.doesNotMatch(body.content, /SHARED/);
    assert.match(body.content, /Player is out/);
    return json({ id: messageId });
  }]);
  await deliver(db, config, new Date(+now + 12000));
  assert.equal(jobs.find(j => j.kind === 'redact').messageId, messageId);
  assert.equal(jobs.filter(j => j.kind === 'gm-dm').length, 1);
});

test('long teaser fits both reminder routes without truncation or global attendance', async () => {
  const { db } = attendanceFixture();
  const slot = await db.slot.findUnique();
  const teaser = 'A'.repeat(3999) + '!';
  slot.content = { title: 'Title', teaser };
  slot.startsAt = new Date(+now + 24 * 3600_000);
  const globalChannel = '666666666666666666';
  const global = { ...guild, channelId: globalChannel, hour: 0 };
  db.discordGuild.findMany = async () => [global];
  db.discordGuild.findUnique = async () => global;
  db.slot.findMany = async () => [slot];
  const check = campaign => options => {
    const body = JSON.parse(options.body);
    assert.equal(body.embeds[0].description, teaser);
    assert.equal(body.flags, 0);
    assert.ok(body.content.length <= 2000);
    assert.ok(body.content.includes(`<t:${+slot.startsAt / 1000}:F>`));
    assert.ok(body.content.includes(`<t:${(+slot.startsAt + 7200_000) / 1000}:F>`));
    assert.equal(body.content.includes('Attendance:'), campaign);
    assert.equal(body.components.length, campaign ? 1 : 0);
    return json({ id: messageId });
  };
  // Avoid the Monday digest; exercise only the two reminder offsets.
  for (const offset of [24, 1]) {
    stub(verify, [posting, check(true)], [`${api}/channels/${globalChannel}`, () => json({ id: globalChannel, guild_id: guildId, type: 0 })], [`${api}/channels/${globalChannel}/messages`, check(false)]);
    await deliver(db, config, new Date(+slot.startsAt - offset * 3600_000));
  }
});

test('queued events are suppressed after GM reassignment', async () => {
  const { db, jobs, event } = attendanceFixture();
  event('out', -1000);
  await deliver(db, config, now);
  (await db.slot.findUnique()).campaign.gmId = dm;
  await deliver(db, config, new Date(+now + 5000));
  assert.equal(jobs.filter(j => j.kind !== 'attendance').length, 2);
  assert.ok(jobs.every(j => j.sentAt && !j.messageId));
});

test('ambiguous send retries within nonce lifetime but does not resend after lease expires too long', async () => {
  const { db, jobs } = fixture();
  let nonce;
  stub(verify, [posting, options => {
    nonce = JSON.parse(options.body).nonce;
    throw new Error('connection closed');
  }]);
  await deliver(db, config, now);
  assert.equal(jobs[0].sentAt, null);
  stub(verify, [posting, options => {
    assert.equal(JSON.parse(options.body).nonce, nonce);
    return json({}, 503);
  }]);
  await deliver(db, config, new Date(+jobs[0].due + 1));
  await deliver(db, config, new Date(+now + 180_000));
  assert.ok(jobs[0].sentAt);
  assert.equal(jobs[0].messageId, null);
  assert.equal(jobs[0].attempts, 3);
});

test('claim loser cannot send; startup polls immediately and stop waits for it', async () => {
  const { db, jobs } = fixture();
  const original = db.discordJob.updateMany;
  db.discordJob.updateMany = async () => ({ count: 0 });
  await deliver(db, config, now);
  assert.equal(jobs[0].attempts, 0);
  db.discordJob.updateMany = original;
  jobs.length = 0;
  let polled = false;
  const stop = startDelivery({ ...db, discordGuild: { findMany: async () => { polled = true; return []; } } }, config);
  await stop();
  assert.equal(polled, true);
});

test('rate limit persists retry deadline and retries with same nonce', async () => {
  const { db, jobs } = fixture();
  let nonce;
  stub(verify, [posting, options => {
    nonce = JSON.parse(options.body).nonce;
    return json({ retry_after: 90, global: true }, 429);
  }]);
  await deliver(db, config, now);
  assert.equal(jobs[0].sentAt, null);
  assert.equal(jobs[0].error, 'Discord global rate limit');
  assert.ok(+jobs[0].due >= +now + 90_000);
  await deliver(db, config, now);
  stub(verify, [posting, options => {
    assert.equal(JSON.parse(options.body).nonce, nonce);
    return json({ id: messageId });
  }]);
  await deliver(db, config, new Date(+jobs[0].due + 1));
  assert.equal(jobs[0].messageId, messageId);
  assert.equal(jobs[0].attempts, 2);
});

test('unsafe channel and permanent failures end delivery; inactive config and old cutoff do nothing', async () => {
  const { db, jobs } = fixture();
  await deliver(db, {}, now);
  await startDelivery(db, {})();
  await deliver(db, config, new Date(+now + 3 * 3600_000));
  assert.equal(jobs.length, 0);
  stub([verify[0], () => json({ id: channelId, guild_id: gm, type: 0 })]);
  await deliver(db, config, now);
  assert.equal(jobs[0].error, 'No current safe delivery');
  assert.ok(jobs[0].sentAt);
  jobs.length = 0;
  stub(verify, [posting, () => json({}, 403)]);
  await deliver(db, config, now);
  assert.equal(jobs[0].error, 'Discord 403');
  assert.ok(jobs[0].sentAt);
});
