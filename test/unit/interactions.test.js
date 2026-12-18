import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { mountInteractions } from '../../server/interactions.js';
import { commands, register } from '../../server/register.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const clientId = '100000000000000001', actor = '100000000000000002';
const guild = '100000000000000003', channel = '100000000000000004';
const id = '100000000000000005';
const config = { clientId, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'), botToken: 'fixture', origin: 'https://scheduler.test' };
const stamp = () => String(Math.floor(Date.now() / 1000));
const discordGuild = { async findFirst(args) { assert.deepEqual(args, { where: { channelId: channel } }); return null; } };
function setup(db = {}, overrides = {}) {
  let handler;
  mountInteractions({ post(path, fn) { assert.equal(path, '/discord/interactions'); handler = fn; } }, db, { ...config, ...overrides });
  return async (interaction, options = {}) => {
    const body = options.raw ?? JSON.stringify({ application_id: clientId, id, ...interaction });
    const timestamp = options.timestamp ?? stamp();
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from(body)]), privateKey).toString('hex');
    const req = Readable.from([Buffer.from(options.tamper ?? body)]);
    req.headers = { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp, ...options.headers };
    let result;
    const res = { json(body) { result = { status: 200, body }; }, sendStatus(status) { result = { status }; } };
    await handler(req, res);
    return result;
  };
}

test('only fresh raw Ed25519-signed payloads for this Discord application are accepted', async () => {
  const send = setup();
  assert.deepEqual(await send({ type: 1 }), { status: 200, body: { type: 1 } });
  assert.deepEqual(await send({}, { raw: ` { "application_id": "${clientId}", "type": 1 }\n` }), { status: 200, body: { type: 1 } });
  for (const opts of [
    { headers: { 'x-signature-ed25519': undefined } }, { headers: { 'x-signature-ed25519': 'a'.repeat(128) } },
    { headers: { 'x-signature-ed25519': 'zz'.repeat(64) } }, { headers: { 'x-signature-timestamp': undefined } },
    { timestamp: 'now' }, { timestamp: String(Number(stamp()) - 301) }, { timestamp: String(Number(stamp()) + 301) },
    { tamper: '{}' },
  ]) assert.equal((await send({ type: 1 }, opts)).status, 401);
  for (const overrides of [{ publicKey: undefined }, { publicKey: 'invalid' }, { botToken: '' }, { clientId: '' }])
    assert.equal((await setup({}, overrides)({ type: 1 })).status, 401);
  assert.equal((await send({ type: 1, application_id: actor })).status, 401);
  assert.equal((await send({}, { raw: 'null' })).status, 401);
  assert.equal((await send({}, { raw: '{' })).status, 400);
  assert.equal((await send({}, { raw: ' '.repeat(65537) })).status, 413);
});

test('DM opt-out is idempotent and bound to exact identity, failures hide internals', async () => {
  const seen = new Set(), writes = [];
  const tx = {
    discordReceipt: { async createMany({ data, skipDuplicates }) {
      assert.equal(skipDuplicates, true);
      const count = Number(!seen.has(data[0].id)); seen.add(data[0].id); return { count };
    } },
    discordPreference: { async upsert(args) { writes.push(args); } },
  };
  const send = setup({ async $transaction(fn) { return fn(tx); } });
  const i = { type: 3, user: { id: actor }, data: { custom_id: 'dm:off' } };
  const response = await send(i);
  assert.equal(response.body.data.flags, 64);
  assert.deepEqual(response.body.data.allowed_mentions, { parse: [] });
  assert.match(response.body.data.content, /disabled/);
  assert.match((await send(i)).body.data.content, /already handled/);
  assert.deepEqual(writes, [{ where: { accountId: actor }, create: { accountId: actor, enabled: false }, update: { enabled: false, failed: false } }]);
  assert.match((await send({ ...i, user: { id: 'invalid' } })).body.data.content, /linked/);
  assert.match((await send({ ...i, id: 'bad' })).body.data.content, /Invalid interaction ID/);
  assert.match((await setup({ async $transaction() { throw new Error('secret database value'); } })(i)).body.data.content, /Could not complete/);
  assert.match((await send({ type: 2, user: { id: actor }, data: { name: 'out' } })).body.data.content, /campaign scheduling channel/);
});

test('routing must be unique, active, exact channel; autocomplete fails closed', async () => {
  const c = { id: 'campaign', status: 'active', gmId: actor, settings: { guildId: guild, schedulingChannelId: channel } };
  const query = { status: 'active', AND: [{ settings: { path: ['guildId'], equals: guild } }, { settings: { path: ['schedulingChannelId'], equals: channel } }] };
  const i = { type: 2, guild_id: guild, channel_id: channel, member: { user: { id: actor } }, data: { name: 'out' } };
  for (const rows of [[], [c, c]]) {
    const send = setup({ discordGuild, campaign: { async findMany(args) { assert.deepEqual(args, { where: query, take: 2 }); return rows; } } });
    assert.match((await send(i)).body.data.content, /No unique active campaign/);
    assert.deepEqual((await send({ ...i, type: 4 })).body, { type: 8, data: { choices: [] } });
    assert.match((await send({ ...i, channel_id: undefined })).body.data.content, /No active campaign/);
  }
  const tx = { discordGuild, async $queryRaw() {}, campaign: { async findUnique() { return c; }, async findMany() { return [c]; } }, castMember: { async findMany() { return []; } } };
  const send = setup({ discordGuild, campaign: tx.campaign, async $transaction(fn) { return fn(tx); } });
  const global = { async findFirst(args) { await discordGuild.findFirst(args); return { guildId: 'different guild', channelId: channel }; } };
  const globalSend = setup({ discordGuild: global, campaign: tx.campaign });
  assert.match((await globalSend(i)).body.data.content, /not a global channel/);
  assert.deepEqual((await globalSend({ ...i, type: 4 })).body, { type: 8, data: { choices: [] } });
  tx.discordGuild = global;
  assert.match((await send(i)).body.data.content, /not a global channel/);
  tx.discordGuild = discordGuild;
  assert.match((await send(i)).body.data.content, /unique active linked cast member/);
  const playerInteraction = { ...i, member: { user: { id: '100000000000000007' } } };
  tx.castMember.findMany = async ({ where }) => {
    assert.deepEqual(where, { campaignId: c.id, retired: false, discordId: playerInteraction.member.user.id });
    return [{ id: 'player1', isGm: false }, { id: 'player2', isGm: false }];
  };
  assert.match((await send(playerInteraction)).body.data.content, /unique active linked cast member/);
  tx.castMember.findMany = async () => [{ isGm: true }];
  assert.match((await send(i)).body.data.content, /Only linked players/);
  assert.match((await send({ ...i, type: 99 })).body.data.content, /Unsupported/);
});

test('autocomplete and paged outstanding chooser use only exact campaign and linked player', async () => {
  const campaign = { id: 'campaign', status: 'active', gmId: '100000000000000006', settings: { guildId: guild, schedulingChannelId: channel } };
  const slots = Array.from({ length: 27 }, (_, n) => ({ campaignId: campaign.id, id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, date: `2099-01-${String(n + 1).padStart(2, '0')}`, startsAt: new Date(Date.UTC(2099, 0, n + 1, 23, 30)), timezone: 'America/New_York', extra: n === 1, skipped: n === 0 }));
  const member = { id: 'player', isGm: false };
  const tx = {
    discordGuild,
    async $queryRaw() {},
    campaign: { async findUnique() { return campaign; }, async findMany() { return [campaign]; } },
    castMember: { async findMany({ where }) { assert.deepEqual(where, { campaignId: campaign.id, retired: false, discordId: actor }); return [member]; } },
    slot: { async findMany({ where }) { assert.equal(where.campaignId, campaign.id); assert.equal(where.cancelled, false); assert.ok(where.startsAt.gt instanceof Date); return slots.filter(s => where.skipped === undefined || where.skipped === s.skipped); }, async findUnique({ where }) { return slots.find(s => s.id === where.id); } },
    absence: { async findMany({ where }) { assert.equal(where.castId, member.id); return where.slotId.in.map(slotId => ({ slotId })); }, async findUnique() { return null; } },
  };
  const db = { discordGuild, campaign: tx.campaign, async $transaction(fn, opts) { assert.equal(opts.timeout, 2000); return fn(tx); } };
  const send = setup(db);
  const ask = (type, data) => send({ type, guild_id: guild, channel_id: channel, member: { user: { id: actor } }, data }).then(r => r.body);
  const auto = (name, value, focused = true) => ask(4, { name, options: [{ name: 'date', value, focused }] });
  const out = await auto('out', '');
  assert.equal(out.data.choices.length, 25);
  assert.deepEqual(out.data.choices[0], { name: 'Skipped · Thu 2099-01-01 · 6:30 PM EST', value: '2099-01-01' });
  assert.deepEqual(out.data.choices[1], { name: 'Next · Fri 2099-01-02 · 6:30 PM EST · extra', value: '2099-01-02' });
  assert.deepEqual((await auto('in', 'skipped')).data.choices, [out.data.choices[0]]);
  assert.deepEqual((await auto('out', '2099-01-02')).data.choices, [out.data.choices[1]]);
  assert.deepEqual((await auto('out', '', false)).data.choices, []);
  assert.deepEqual((await auto('out', 'nonexistent')).data.choices, []);
  const picker = await ask(2, { name: 'in' });
  assert.equal(picker.data.components[0].components[0].options.length, 25);
  assert.equal(picker.data.components[1].components[0].custom_id, 'in-page:1');
  const next = await ask(3, { custom_id: 'in-page:1' });
  assert.equal(next.data.components[0].components[0].options.length, 2);
  assert.equal(next.data.components[1].components[0].custom_id, 'in-page:0');
  assert.match((await ask(3, { custom_id: 'in-page:2' })).data.content, /list has changed/);
  assert.match((await ask(2, { name: 'out', options: [{ name: 'date', value: '2099-02-01' }] })).data.content, /No matching/);
  assert.match((await ask(2, { name: 'out', options: [{ name: 'private', value: 'true' }] })).data.content, /Invalid reason/);
  assert.match((await ask(2, { name: 'out', options: [{ name: 'date', value: 1 }] })).data.content, /valid session date/);
  const form = await ask(3, { custom_id: `out:${slots[1].id}` });
  assert.equal(form.type, 9);
  assert.equal(form.data.components[1].component.type, 23);
  assert.equal(form.data.components[1].component.default, false);
  assert.equal(form.data.components[1].label, 'Only share with GM and scheduler admins');
  assert.ok(form.data.components[1].label.length <= 45);
  assert.match(form.data.components[0].description, /Shared with the campaign by default/);
  assert.equal((await ask(3, { custom_id: `out:${slots[0].id}` })).type, 9);
  tx.absence.findUnique = async () => ({ reason: '', private: false });
  assert.match((await ask(3, { custom_id: `out:${slots[0].id}` })).data.content, /Attendance has changed/);
  assert.match((await ask(3, { custom_id: 'manage:invalid' })).data.content, /Invalid attendance control/);
  assert.match((await ask(3, { custom_id: 'manage:00000000-0000-4000-8000-999999999999' })).data.content, /no longer available/);
  assert.match((await ask(3, { custom_id: `skip:${slots[1].id}` })).data.content, /not available/);
  assert.match((await ask(5, { custom_id: `out-submit:${slots[1].id}`, components: [] })).data.content, /Invalid reason/);
  assert.match((await ask(5, { custom_id: `back:${slots[1].id}` })).data.content, /Invalid attendance form/);

  const adminSend = setup(db, { admins: new Set([actor]) });
  const askAdmin = (type, data) => adminSend({ type, guild_id: guild, channel_id: channel, member: { user: { id: actor } }, data }).then(r => r.body);
  assert.deepEqual(await askAdmin(4, { name: 'out', options: [{ name: 'date', value: '', focused: true }] }), out);
  tx.castMember.findMany = async () => [];
  assert.deepEqual(await askAdmin(4, { name: 'out', options: [{ name: 'date', value: '', focused: true }] }), { type: 8, data: { choices: [] } });
  assert.match((await askAdmin(3, { custom_id: `back:${slots[1].id}` })).data.content, /linked/);
  assert.match((await askAdmin(5, { custom_id: `out-submit:${slots[1].id}` })).data.content, /linked/);
  const forged = await send({ type: 3, guild_id: guild, channel_id: channel, admin: true, member: { user: { id: actor }, permissions: '8', roles: [guild] }, data: { custom_id: `manage:${slots[1].id}` } });
  assert.equal(forged.body.data.flags, 64);
  assert.match(forged.body.data.content, /linked/);
});

test('registration POSTs individual commands, validates IDs and stops on errors', async () => {
  const env = { DISCORD_GUILD_ID: guild, DISCORD_CLIENT_ID: clientId, DISCORD_BOT_TOKEN: 'fixture' };
  const calls = [];
  const request = async (url, options) => { calls.push({ url, options }); return { ok: true }; };
  await assert.rejects(register({}, request), /Set DISCORD/);
  await register(env, request);
  assert.equal(calls.length, 2);
  for (const [n, call] of calls.entries()) {
    assert.equal(call.url, `https://discord.com/api/v10/applications/${clientId}/guilds/${guild}/commands`);
    assert.equal(call.options.method, 'POST'); assert.equal(call.options.headers.authorization, 'Bot fixture');
    assert.deepEqual(JSON.parse(call.options.body), commands[n]);
    assert.equal(commands[n].options[0].autocomplete, true);
  }
  assert.equal(commands[0].options[1].max_length, 180);
  assert.equal(commands[0].options[2].description, 'Only share with GM and scheduler admins');
  await assert.rejects(register(env, async () => ({ ok: false, status: 403 })), /\/out.*403/);
});
