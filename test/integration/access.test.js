import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../support/db.js';
import { makeApp } from '../../server/app.js';

// Express 5: require a policy row for each registered API method/path, including future routes.
function checkMatrix(prefix, cases) {
  const app = makeApp({}, {}, { staticDir: false });
  const router = app.router.stack.find(layer => layer.handle.stack && layer.match(prefix)).handle;
  const routes = router.stack.filter(layer => layer.route);
  const covered = cases.map(([, method, path]) => {
    const match = routes.find(layer => layer.route.methods[method.toLowerCase()] && layer.match(path.split('?')[0].slice(prefix.length)));
    assert.ok(match, `Unknown route in access matrix: ${method} ${path}`);
    return `${method} ${match.route.path}`;
  });
  const registered = routes.flatMap(({ route }) => Object.keys(route.methods).map(m => `${m.toUpperCase()} ${route.path}`));
  assert.deepEqual(covered.sort(), registered.sort(), `Update the ${prefix} authorization matrix`);
}

const signIn = 'Sign in with Discord';
const forbidden = 'Superadmin access required';
const notFound = 'Campaign not found';
const bearer = 'Valid API bearer key required';
const privateFolder = 'Private fixture folder';
const privateError = 'Private fixture processing error';
const settings = { mode: 'full', obsidianFolder: privateFolder, updateNextTitle: true };

async function deny(call, path, status, error, options) {
  assert.deepEqual(await call(path, status, options), { error }, path);
}

test('UI access by session, campaign assignment, and effective admin role', async t => {
  const { db, config, base, admin, gm, other, login, actAs, stopActing, call, ui, d, meta, firstRule, post } = await fixture(t);
  await login(admin);
  await login(gm);
  await login(other);

  const campaigns = `${ui}/campaigns`;
  const setup = { ...meta, rule: firstRule, status: 'active' };
  const { id } = await post(201, { ...setup, settings });
  const { id: ownId } = await post(201, { ...setup, name: 'Admin GM campaign', gmId: admin });
  const c = `${campaigns}/${id}`;
  const own = `${campaigns}/${ownId}`;
  const { cast: [member], latest, next: [slot] } = await call(c, 200, { as: gm });
  await db.slot.update({ where: { id: latest.id }, data: { processStatus: 'failed', attempts: 1, lastError: privateError } });

  const keys = `${ui}/admin/keys`;
  const keyInput = { label: 'Reader', scopes: ['schedule:read'] };
  const key = await call(keys, 201, { as: admin, method: 'POST', body: keyInput });
  const deleteKey = await call(keys, 201, { as: admin, method: 'POST', body: keyInput });
  const processing = `${ui}/admin/processing`;
  const lookup = `${ui}/admin/discord-channels/${admin}`;
  const timezone = { timezone: 'Asia/Tokyo' };
  const player = { discordName: 'player.fixture', characterName: 'Rook' };
  const attendancePlayer = await call(`${c}/cast`, 200, { as: gm, method: 'POST', body: { discordName: 'attendance.fixture', characterName: 'Attendance' } });

  const localFetch = globalThis.fetch;
  const discord = t.mock.fn(() => new Response(null, { status: 403 }));
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).origin === base) return localFetch(url, options);
    assert.equal(url, `https://discord.com/api/v10/guilds/${admin}/channels`);
    assert.equal(options.headers.Authorization, 'Bot fixture-bot');
    return discord();
  });
  assert.match((await call(lookup, 404, { as: admin })).error, /not configured/);
  assert.equal((await call(`${ui}/me`, 200, { as: admin })).botLookup, false);
  config.botToken = 'fixture-bot';
  const adminProfile = await call(`${ui}/me`, 200, { as: admin });
  assert.deepEqual([adminProfile.admin, adminProfile.botLookup], [true, true]);
  assert.ok(!JSON.stringify(adminProfile).includes(config.botToken));
  assert.match((await call(lookup, 502, { as: admin })).error, /Could not load guild channels/);
  const channels = [{ id: gm, name: 'Alpha', type: 2 }, { id: admin, name: 'Zulu', type: 0 }];
  discord.mock.mockImplementation(() => Response.json([
    { ...channels[1], topic: 'private topic' }, { id: other, name: 'Category', type: 4 }, channels[0],
  ]));

  // Policy, method, path, allowed status, body. Campaign-local admin checks run after ownership.
  const routes = [
    ['session', 'GET', `${ui}/me`, 200],
    ['session', 'PATCH', `${ui}/me`, 200, timezone],
    ['session', 'GET', campaigns, 200],
    ['session', 'GET', `${ui}/notifications`, 200],
    ['session', 'POST', `${ui}/notifications`, 200, { enabled: false }],
    ['session', 'GET', `${ui}/attendance`, 200],
    ['attendance', 'PUT', `${ui}/attendance/${slot.id}`, 200, { out: false, castId: attendancePlayer.id }],
    ['admin', 'GET', `${ui}/admin/discord`, 200],
    ['admin', 'PUT', `${ui}/admin/discord`, 200, { guildId: admin, channelId: other, timezone: 'UTC', hour: 8 }],
    ['admin', 'POST', campaigns, 201, { ...setup, name: 'Another GM campaign' }],
    ['owner', 'GET', c, 200],
    ['campaignAdmin', 'PATCH', c, 200, { ...meta, status: 'active' }],
    ['campaignAdmin', 'PUT', `${c}/rule`, 200, { ...firstRule, effective: d(7), firstDate: d(13) }],
    ['campaignAdmin', 'PUT', `${c}/settings`, 200, settings],
    ['campaignAdmin', 'GET', `${c}/audit`, 200],
    ['owner', 'POST', `${c}/cast`, 200, player],
    ['owner', 'PATCH', `${c}/cast/${member.id}`, 200, { realName: 'Updated GM' }],
    ['owner', 'GET', `${c}/slots`, 200],
    ['owner', 'POST', `${c}/slots`, 200, { startsAt: `${d(8)}T12:00:00Z`, duration: 90 }],
    ['owner', 'PATCH', `${c}/slots/${slot.id}`, 200, { duration: 90 }],
    ['owner', 'PATCH', `${c}/content/${slot.number}`, 200, { title: 'Updated title' }],
    ['owner', 'PUT', `${c}/slots/${slot.id}/skip`, 200, { skipped: true }],
    ['owner', 'GET', `${c}/slots/${slot.id}/restore-preview`, 200],
    ['admin', 'GET', lookup, 200],
    ['admin', 'GET', keys, 200],
    ['admin', 'POST', keys, 201, keyInput],
    ['admin', 'POST', `${keys}/${key.id}/rotate`, 201],
    ['admin', 'DELETE', `${keys}/${deleteKey.id}`, 204],
    ['admin', 'GET', processing, 200],
    ['admin', 'GET', `${ui}/admin/calendar`, 200],
    ['admin', 'POST', `${processing}/${latest.id}/retry`, 200],
    ['admin', 'GET', `${ui}/act-as`, 200],
    ['admin', 'POST', `${ui}/act-as/continue`, 204, {}],
    ['lifecycleStart', 'POST', `${ui}/act-as`, 204, { gmId: admin }],
    ['lifecycleStop', 'POST', `${ui}/act-as/stop`, 204, {}],
    ['session', 'POST', `${ui}/logout`, 204],
  ];

  checkMatrix(ui, routes);
  for (const [policy, method, path, ok, body] of routes) {
    const options = { method, body };
    const local = policy === 'owner' || policy === 'campaignAdmin' || policy === 'attendance';
    const lifecycle = policy === 'lifecycleStart' || policy === 'lifecycleStop';
    await deny(call, path, 401, signIn, options);
    if (policy === 'session') {
      if (method !== 'POST') await call(path, ok, { ...options, as: other });
    } else if (policy === 'lifecycleStart') {
      await deny(call, path, 403, forbidden, { ...options, as: other });
      await deny(call, path, 403, forbidden, { ...options, as: gm });
    } else if (policy === 'lifecycleStop') {
      await deny(call, path, 403, 'Not acting as a GM', { ...options, as: other });
      await deny(call, path, 403, 'Not acting as a GM', { ...options, as: gm });
      await deny(call, path, 403, 'Not acting as a GM', { ...options, as: admin });
    } else {
      await deny(call, path, local ? 404 : 403, policy === 'attendance' ? 'Session not found' : local ? notFound : forbidden, { ...options, as: other });
    }
    const adminOnly = policy === 'admin' || policy === 'campaignAdmin';
    if (adminOnly) await deny(call, path, 403, forbidden, { ...options, as: gm });
    const as = adminOnly ? admin : gm;
    const csrfAs = lifecycle ? admin : as;
    if (method !== 'GET') {
      await deny(call, path, 403, 'Invalid CSRF token or origin', { ...options, as: csrfAs, headers: { 'x-csrf-token': '' } });
      await deny(call, path, 403, 'Invalid CSRF token or origin', { ...options, as: csrfAs, headers: { origin: 'https://invalid.test' } });
    }
    if (lifecycle) continue;
    const result = await call(path, ok, { ...options, as });
    if (policy === 'attendance') {
      await deny(call, path, 403, 'Invalid CSRF token or origin', { ...options, as: admin, headers: { 'x-csrf-token': '' } });
      await deny(call, path, 403, 'Invalid CSRF token or origin', { ...options, as: admin, headers: { origin: 'https://invalid.test' } });
      await call(path, ok, { ...options, as: admin });
    }
    if (path === `${ui}/attendance`) {
      const all = await call(path, ok, { as: admin });
      assert.deepEqual([...new Set(all.map(row => row.campaignId))].sort(), [id, ownId].sort());
      assert.ok(all.every(row => row.gm));
      assert.deepEqual(await call(path, ok, { as: other }), []);
    }
    if (path === lookup) assert.deepEqual(result, channels);
    if (path === keys && method === 'GET') {
      for (const row of result) assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'id', 'label', 'revokedAt', 'scopes']);
      assert.ok(result.some(row => row.id === key.id));
    }
    if (path === processing) assert.equal(result.rows.find(row => row.id === latest.id).lastError, privateError);
    if (path === c && method === 'GET') {
      const full = await call(c, 200, { as: admin });
      assert.equal(full.settings.obsidianFolder, privateFolder);
      for (const field of ['settings', 'gmId', 'rules', 'canChangeStartNumber']) assert.ok(!(field in result), field);
      assert.ok(!JSON.stringify(result).includes(privateError));
    }
    if (path === campaigns && method === 'GET') {
      assert.deepEqual(result.map(row => row.id), [id]);
      assert.deepEqual(await call(campaigns, 200, { as: other }), []);
    }
  }

  await deny(call, c, 401, signIn, { as: gm }); // Logged out, even with the old cookie.
  await db.loginSession.updateMany({ where: { accountId: other }, data: { expiresAt: new Date(0) } });
  await deny(call, `${ui}/me`, 401, signIn, { as: other });
  await deny(call, `${ui}/me`, 401, signIn, { as: other, method: 'PATCH', body: timezone });

  const selfActing = await actAs(admin, admin);
  assert.deepEqual([selfActing.id, selfActing.admin, selfActing.actingAs], [admin, false, true]);
  assert.ok(!('adminHandle' in selfActing) && !('botLookup' in selfActing));
  for (const [policy, method, path, ok, body] of routes) {
    const options = { as: admin, method, body };
    if (method !== 'GET') {
      await deny(call, path, 403, 'Invalid CSRF token or origin', { ...options, headers: { 'x-csrf-token': '' } });
      await deny(call, path, 403, 'Invalid CSRF token or origin', { ...options, headers: { origin: 'https://invalid.test' } });
    }
    if (policy === 'session') {
      const result = await call(path, ok, options);
      if (path === `${ui}/me` && method === 'GET') {
        assert.deepEqual([result.id, result.admin, result.actingAs], [admin, false, true]);
        assert.ok(!('adminHandle' in result) && !('botLookup' in result) && !('chooseRole' in result));
        const detail = await call(own, 200, { as: admin });
        assert.ok(!('settings' in detail));
        await call(`${own}/cast/${detail.cast[0].id}`, 200, { as: admin, method: 'PATCH', body: { realName: 'GM only' } });
      }
      if (path === campaigns) assert.deepEqual(result.map(row => row.id), [ownId]);
      if (path === `${ui}/attendance` && method === 'GET') {
        assert.ok(result.length && result.every(row => row.campaignId === ownId && row.gm));
      }
    } else if (policy === 'admin' || policy === 'lifecycleStart') {
      await deny(call, path, 403, forbidden, options);
    } else if (policy === 'lifecycleStop') {
      continue;
    } else if (policy === 'attendance') {
      await deny(call, path, 404, 'Session not found', options);
    } else {
      await deny(call, path, 404, notFound, options);
      if (policy === 'campaignAdmin') await deny(call, own + path.slice(c.length), 403, forbidden, options);
    }
  }
  assert.equal(discord.mock.callCount(), 2);

  await login(admin);
  const startedAgain = await actAs(admin, admin);
  assert.deepEqual([startedAgain.id, startedAgain.admin, startedAgain.actingAs], [admin, false, true]);
  await deny(call, `${ui}/act-as/continue`, 403, forbidden, { as: admin, method: 'POST', body: {} });
  await deny(call, `${ui}/act-as`, 403, forbidden, { as: admin });
  const stopped = await stopActing(admin);
  assert.equal(stopped.id, admin);
  assert.equal(stopped.admin, true);
  assert.ok(!('actingAs' in stopped));
  await call(`${ui}/admin/processing`, 200, { as: admin });
});

test('v1 access requires the endpoint scope, not merely a browser session or another valid key', async t => {
  const { admin, login, call, ui, meta, firstRule, post } = await fixture(t);
  await login(admin);
  const { id } = await post(201, { ...meta, rule: firstRule, status: 'active', settings });
  const c = `${ui}/campaigns/${id}`;
  const { latest, next: [next] } = await call(c, 200, { as: admin });
  const keys = {};
  for (const scope of ['schedule:read', 'workflow:read', 'processing:write', 'content:write', 'notes:write']) {
    keys[scope] = (await call(`${ui}/admin/keys`, 201, {
      as: admin, method: 'POST', body: { label: scope, scopes: [scope] },
    })).key;
  }
  const v1 = '/api/v1';
  const campaign = `${v1}/campaigns/${id}`;
  const process = `${campaign}/sessions/${latest.id}/processing`;
  const claim = `${v1}/processing/retries/claim`;
  const routes = [
    ['processing:write', 'POST', `${process}/start`],
    ['processing:write', 'PUT', `${process}/progress`, { attempt: 1, sequence: 1, stage: 'intake', state: 'running' }],
    ['notes:write', 'POST', `${campaign}/sessions/${latest.id}/notes`, undefined, 400],
    ['notes:write', 'GET', `${campaign}/sessions/${latest.id}/notes?attempt=1`, undefined, 409],
    ['processing:write', 'PUT', `${process}/result`, { attempt: 1, status: 'failed', lastError: privateError }],
    ['schedule:read', 'GET', `${v1}/schedule`],
    ['schedule:read', 'GET', `${campaign}/schedule`],
    ['workflow:read', 'GET', `${v1}/campaigns`],
    ['workflow:read', 'GET', `${campaign}/workflow`],
    ['content:write', 'PATCH', `${campaign}/next-content`, { slotId: next.id, number: next.number, title: 'Automated' }],
    ['workflow:read', 'GET', `${campaign}/sessions`],
    ['processing:write', 'POST', claim],
  ];

  checkMatrix(v1, routes);
  for (const [scope, method, path, body, expected = 200] of routes) {
    const options = { method, body };
    if (path === claim) await call(`${ui}/admin/processing/${latest.id}/retry`, 200, { as: admin, method: 'POST' });
    await deny(call, path, 401, bearer, options);
    await deny(call, path, 401, bearer, { ...options, as: admin });
    for (const [otherScope, key] of Object.entries(keys)) {
      if (otherScope !== scope) await deny(call, path, 403, `Missing ${scope} scope`, { ...options, key });
    }
    const result = await call(path, expected, { ...options, key: keys[scope] });
    if (scope === 'schedule:read') {
      const row = Array.isArray(result) ? result[0] : result;
      assert.equal(row.id, id);
      for (const field of ['settings', 'cast', 'rules', 'gmId', 'description']) assert.ok(!(field in row), field);
      const text = JSON.stringify(result);
      assert.ok(!text.includes(privateFolder) && !text.includes(privateError));
    }
    if (path === `${campaign}/workflow`) assert.equal(result.settings.obsidianFolder, privateFolder);
    if (path === `${campaign}/next-content`) assert.deepEqual(result.updated, ['title']);
    if (path === `${campaign}/sessions`) assert.equal(result.rows.find(row => row.id === latest.id).processing.lastError, privateError);
    if (path === claim) assert.deepEqual([result.id, result.attempts], [latest.id, 2]);
  }
  await call(claim, 204, { key: keys['processing:write'], method: 'POST' });
});
