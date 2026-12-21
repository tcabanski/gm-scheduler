import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture } from '../support/db.js';

const guildId = '700000000000000001';
const notesChannelId = '700000000000000002';
const messageId = '700000000000000003';
const settings = { mode: 'full', notesDelivery: true, guildId, notesChannelId };
const channel = `https://discord.com/api/v10/channels/${notesChannelId}`;
const cdn = 'https://cdn.discordapp.com';
const pdf = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF');
const otherPdf = Buffer.from('%PDF-1.7\nOther synthetic fixture\n%%EOF');
const documents = [['A recap.pdf', pdf], ['B-notes.pdf', otherPdf]];
const hashes = files => files.map(([filename, bytes]) => ({ filename, sha256: createHash('sha256').update(bytes).digest('hex') }));

function form(files = documents, attempt = '1') {
  const body = new FormData();
  if (attempt !== null) body.append('attempt', attempt);
  for (const [name, bytes] of files) body.append('files', new Blob([bytes], { type: 'application/pdf' }), name);
  return body;
}

async function setup(t) {
  const f = await fixture(t);
  const { db, meta, config, admin, base } = f;
  config.botToken = 'fixture-bot';
  await f.login(admin);
  const keyFor = async scope => (await f.call(`${f.ui}/admin/keys`, 201, {
    as: admin, method: 'POST', body: { label: scope, scopes: [scope] },
  })).key;
  const key = await keyFor('notes:write');
  const wrongKey = await keyFor('processing:write');
  const c = await db.campaign.create({ data: {
    ...Object.fromEntries(['name', 'shortName', 'system', 'description', 'gmId'].map(k => [k, meta[k]])),
    status: 'active', startNumber: 1, settings,
  } });
  let number = 0;
  async function makeSlot(data = {}) {
    const n = ++number;
    const startsAt = new Date(Date.now() - (n + 1) * 86400_000);
    await db.content.create({ data: { campaignId: c.id, number: n, title: 'Fixture @everyone\n**<@700000000000000099>**' } });
    return db.slot.create({ data: {
      campaignId: c.id, number: n, startsAt, date: startsAt.toISOString().slice(0, 10),
      timezone: 'UTC', duration: 120, processStatus: 'processing', attempts: 1, ...data,
    } });
  }
  const slot = await makeSlot();
  const path = id => `/api/v1/campaigns/${c.id}/sessions/${id}/notes`;
  async function request(method, code, { id = slot.id, attempt = '1', body, bearer = key, url = path(id), headers = {} } = {}) {
    const response = await fetch(base + url + (method === 'GET' ? `?attempt=${attempt}` : ''), {
      method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
      body: method === 'POST' ? body ?? form(documents, attempt) : undefined,
    });
    const text = await response.text();
    assert.equal(response.status, code, `${method} ${url}: ${text}`);
    return JSON.parse(text);
  }
  const get = (code, options) => request('GET', code, options);
  const post = (code, options) => request('POST', code, options);

  const calls = [], unexpected = [];
  const state = { channel: {}, postStatus: 200, readStatus: 200, changeMessage: m => m, changeBytes: b => b, pause: null, media: false };
  let sent, files;
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === base) return localFetch(input, options);
    const req = new Request(input, options);
    calls.push([req.method, url.href]);
    try {
      if (url.href === channel && req.method === 'GET') {
        assert.equal(req.headers.get('authorization'), 'Bot fixture-bot');
        return Response.json({ id: notesChannelId, type: 0, guild_id: guildId, ...state.channel }, { status: state.channelStatus ?? 200 });
      }
      if (url.href === `${channel}/messages` && req.method === 'POST') {
        assert.equal(req.headers.get('authorization'), 'Bot fixture-bot');
        assert.match(req.headers.get('content-type'), /^multipart\/form-data; boundary=/);
        const body = await req.formData();
        sent = JSON.parse(body.get('payload_json'));
        assert.deepEqual(sent.allowed_mentions.parse, []);
        assert.match(sent.content, /Session \d+ — Fixture/);
        assert.match(sent.content, /\(20\d\d-\d\d-\d\d\)/);
        assert.doesNotMatch(sent.content, /@everyone|<@\d|[\r\n]/);
        assert.equal(req.redirect, 'error');
        const intent = await db.notesPublication.findFirst({ where: { status: 'sending', messageId: '' } });
        assert.ok(intent, 'Publication intent must be committed before send');
        files = await Promise.all([...body].filter(([field]) => field !== 'payload_json').map(async ([field, file], i) => {
          assert.equal(field, `files[${i}]`);
          const id = String(700000000000000010n + BigInt(i));
          return { id, filename: file.name, bytes: Buffer.from(await file.arrayBuffer()), size: file.size,
            url: `${state.media ? 'https://media.discordapp.net' : cdn}/attachments/${notesChannelId}/${id}/${encodeURIComponent(file.name)}?ex=fixture` };
        }));
        assert.deepEqual(sent.attachments, files.map((file, id) => ({ id, filename: file.filename })));
        if (state.postThrows) throw new Error('Synthetic lost response');
        return Response.json(state.postStatus === 200 ? { id: messageId } : {}, { status: state.postStatus });
      }
      if (url.href === `${channel}/messages/${messageId}` && req.method === 'GET') {
        assert.equal(req.headers.get('authorization'), 'Bot fixture-bot');
        assert.ok(await db.notesPublication.findFirst({ where: { status: 'sending', messageId } }), 'Message ID must be committed before readback');
        if (state.pause) await state.pause();
        return Response.json(state.changeMessage({ id: messageId, channel_id: notesChannelId, guild_id: guildId,
          content: sent.content, attachments: files.map(({ bytes, ...file }) => file) }), { status: state.readStatus });
      }
      const file = files?.find(file => file.url === url.href);
      if (file && req.method === 'GET') {
        assert.equal(req.headers.has('authorization'), false);
        assert.equal(req.redirect, 'error');
        return new Response(state.changeBytes(file.bytes), { status: state.cdnStatus ?? 200 });
      }
      assert.fail(`Unexpected external fetch: ${req.method} ${url.href}`);
    } catch (err) {
      if (err.message !== 'Synthetic lost response') unexpected.push(err);
      throw err;
    }
  });
  t.after(() => assert.deepEqual(unexpected, [], 'Unexpected outbound requests or malformed Discord payload'));
  const count = method => calls.filter(([m]) => m === method).length;
  const row = (id = slot.id) => db.notesPublication.findUnique({ where: { slotId: id } });
  return { db, c, slot, makeSlot, wrongKey, post, get, calls, count, state, row, uploaded: () => files };
}

function receipt(status, id = messageId, files = documents) {
  return { status, messageId: id, attachments: hashes(files) };
}

test('notes delivery verifies multipart PDFs by message and CDN readback, persists receipt, replays across attempts', async t => {
  const { db, slot, makeSlot, post, get, row, calls, count, uploaded } = await setup(t);
  assert.equal((await get(404)).error.length > 0, true);
  assert.deepEqual(await post(200), receipt('verified'));
  assert.deepEqual(uploaded().map(f => [f.filename, f.bytes]), documents);
  assert.deepEqual(calls, [
    ['GET', channel], ['POST', `${channel}/messages`], ['GET', `${channel}/messages/${messageId}`],
    ...uploaded().map(f => ['GET', f.url]),
  ]);
  const stored = await row();
  assert.equal(stored.status, 'verified');
  assert.equal(stored.messageId, messageId);
  assert.equal(stored.channelId, notesChannelId);
  assert.equal(stored.guildId, guildId);
  assert.deepEqual(stored.attachments, hashes(documents));
  assert.deepEqual(await get(200), receipt('verified'));
  assert.deepEqual(await post(200), receipt('verified'));
  assert.deepEqual(await post(200, { body: form([...documents].reverse()) }), receipt('verified'));
  await post(409, { body: form([['A recap.pdf', otherPdf], documents[1]]) });
  await post(409, { body: form([['C.pdf', pdf], documents[1]]) });
  await db.slot.update({ where: { id: slot.id }, data: { attempts: 2 } });
  await get(409);
  await post(409);
  assert.deepEqual(await get(200, { attempt: '2' }), receipt('verified'));
  assert.deepEqual(await post(200, { attempt: '2' }), receipt('verified'));
  assert.equal(count('POST'), 1);
  assert.equal(calls.length, 5, 'replay and conflict must not contact Discord');
  const sized = Buffer.alloc(8 * 1024 * 1024 - 4 * pdf.length); pdf.copy(sized);
  const maxFiles = Array.from({ length: 5 }, (_, i) => [`${i}.pdf`, i ? pdf : sized]);
  const { id } = await makeSlot();
  assert.deepEqual(await post(200, { id, body: form(maxFiles) }), receipt('verified', messageId, maxFiles));
});

test('in-flight notes intent prevents concurrent duplicate and changed-document sends', async t => {
  const { post, get, state, row, count } = await setup(t);
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  state.pause = () => { started(); return held; };
  const first = post(200);
  try {
    await Promise.race([entered, first.then(() => assert.fail('Upload was not held'))]);
    assert.deepEqual(await get(200), receipt('sending'));
    assert.equal((await row()).status, 'sending');
    assert.deepEqual(await post(200), receipt('sending'));
    await post(409, { body: form([['Different.pdf', pdf]]) });
    assert.equal(count('POST'), 1);
  } finally { release(); await first; }
  assert.deepEqual(await first, receipt('verified'));
  assert.equal(count('POST'), 1);
});

test('notes access and eligibility apply before publication or readback', async t => {
  const { db, c, slot, wrongKey, post, get, calls, row } = await setup(t);
  const other = await db.campaign.create({ data: { name: 'Other fixture', shortName: 'Other', system: c.system,
    description: '', gmId: c.gmId, status: 'active', startNumber: 1, settings: { ...settings, notesChannelId: '700000000000000098' } } });
  for (const fn of [get, post]) {
    await fn(401, { bearer: null });
    await fn(403, { bearer: wrongKey });
    await fn(404, { id: randomUUID() });
    await fn(404, { url: `/api/v1/campaigns/${other.id}/sessions/${slot.id}/notes` });
    await fn(409, { attempt: '2' });
  }
  for (const change of [{ status: 'paused' }, { status: 'ended' }, { settings: { ...settings, mode: 'off' } },
    { settings: { ...settings, mode: 'recording-cleanup-only' } }, { settings: { ...settings, notesDelivery: false } },
    { settings: { ...settings, notesChannelId: '' } }]) {
    await db.campaign.update({ where: { id: c.id }, data: change });
    await post(409);
    await get(409);
    await db.campaign.update({ where: { id: c.id }, data: { status: 'active', settings } });
  }
  for (const [change, status] of [[{ skipped: true }, 404], [{ cancelled: true }, 404], [{ number: null }, 409],
    [{ startsAt: new Date(Date.now() - 10_000) }, 409], [{ processStatus: 'failed' }, 409], [{ processStatus: 'succeeded' }, 409]]) {
    await db.slot.update({ where: { id: slot.id }, data: change });
    await post(status);
    await get(status);
    await db.slot.update({ where: { id: slot.id }, data: { skipped: false, cancelled: false, number: slot.number, startsAt: slot.startsAt, processStatus: 'processing' } });
  }
  assert.equal(await row(), null);
  assert.deepEqual(calls, []);
});

test('notes multipart validation rejects malformed input and aggregate overflow before Discord', async t => {
  const { post, get, row, calls } = await setup(t);
  for (const attempt of [null, '', '0', '-1', '1.5', 'NaN', '99999999999999999999999']) await post(400, { body: form(documents, attempt) });
  for (const attempt of ['', '0', '-1', '1.5', 'abc']) await get(400, { attempt });
  const bad = [
    form([]), form(Array.from({ length: 6 }, (_, i) => [`${i}.pdf`, pdf])),
    form([['A.pdf', pdf], ['a.pdf', otherPdf]]), form([['../a.pdf', pdf]]), form([['a..pdf', pdf]]),
    form([['a\\b.pdf', pdf]]), form([['a?.pdf', pdf]]), form([['-a.pdf', pdf]]),
    form([[`${'a'.repeat(121)}.pdf`, pdf]]), form([['a.txt', pdf]]), form([['a.pdf', Buffer.from('not PDF')]]),
    form([['a.pdf', Buffer.alloc(0)]]),
  ];
  const duplicate = form(); duplicate.append('attempt', '1'); bad.push(duplicate);
  const extra = form(); extra.append('unexpected', 'x'); bad.push(extra);
  const textFile = form([]); textFile.append('files', '%PDF-1.7'); bad.push(textFile);
  for (const body of bad) await post(400, { body });
  await post(400, { body: 'not multipart', headers: { 'content-type': 'text/plain' } });
  await post(400, { body: '--broken\r\n', headers: { 'content-type': 'multipart/form-data; boundary=broken' } });
  const big = Buffer.alloc(4 * 1024 * 1024 + 1); pdf.copy(big);
  await post(413, { body: form([['A.pdf', big], ['B.pdf', big]]) });
  assert.equal(await row(), null);
  assert.deepEqual(calls, []);
});

test('Discord channel preflight failure never creates a sending intent or posts notes', async t => {
  const { post, get, row, state, count } = await setup(t);
  for (const change of [{ guild_id: '700000000000000099' }, { type: 2 }, { type: 1 }]) {
    state.channel = change;
    await post(502);
    assert.equal(await row(), null);
  }
  state.channel = {};
  state.channelStatus = 503;
  await post(502);
  await get(404);
  assert.equal(await row(), null);
  assert.equal(count('POST'), 0);
  state.channelStatus = 200;
  state.channel = { type: 5 };
  state.media = true;
  assert.deepEqual(await post(200), receipt('verified'));
});

test('abandoned sending intent becomes uncertain without resend', async t => {
  const { db, slot, post, get, row, calls } = await setup(t);
  await db.notesPublication.create({ data: { slotId: slot.id, guildId, channelId: notesChannelId,
    attachments: hashes(documents), startedAt: new Date(Date.now() - 180_000) } });
  assert.deepEqual(await get(200), receipt('uncertain', ''));
  assert.deepEqual(await post(200), receipt('uncertain', ''));
  assert.equal((await row()).status, 'uncertain');
  assert.deepEqual(calls, []);
});

test('ambiguous Discord publication results remain durable uncertain and never resend', async t => {
  const { makeSlot, post, get, row, state, count } = await setup(t);
  const cases = [
    { postThrows: true, expectedId: '' },
    { postStatus: 503, expectedId: '' },
    { readStatus: 404 },
    { changeMessage: m => ({ ...m, id: '700000000000000099' }) },
    { changeMessage: m => ({ ...m, channel_id: '700000000000000099' }) },
    { changeMessage: m => ({ ...m, guild_id: '700000000000000099' }) },
    { changeMessage: m => ({ ...m, content: 'not the sent content' }) },
    { changeMessage: m => ({ ...m, attachments: m.attachments.slice(1) }) },
    { changeMessage: m => ({ ...m, attachments: [...m.attachments, m.attachments[0]] }) },
    { changeMessage: m => ({ ...m, attachments: m.attachments.map(a => ({ ...a, size: a.size + 1 })) }) },
    { changeBytes: bytes => Buffer.alloc(bytes.length, 1) },
    { cdnStatus: 302 },
    ...[
      a => a.url.replace(cdn, 'https://evil.invalid'),
      a => a.url.replace(cdn, 'http://cdn.discordapp.com'),
      a => a.url.replace(cdn, 'https://cdn.discordapp.com.evil.invalid'),
      a => a.url.replace(cdn, 'https://fixture@cdn.discordapp.com'),
      a => a.url.replace(cdn, `${cdn}:444`),
      a => a.url.replace(notesChannelId, '700000000000000099'),
      a => a.url.replace(a.id, '700000000000000099'),
      a => a.url.replace(encodeURIComponent(a.filename), 'wrong.pdf'),
    ].map(url => ({ changeMessage: m => ({ ...m, attachments: m.attachments.map(a => ({ ...a, url: url(a) })) }) })),
  ];
  for (const { expectedId = messageId, ...change } of cases) {
    Object.assign(state, { postThrows: false, postStatus: 200, readStatus: 200, changeMessage: m => m, changeBytes: b => b, cdnStatus: 200 }, change);
    const { id } = await makeSlot();
    const before = count('POST');
    const expected = receipt('uncertain', expectedId);
    assert.deepEqual(await post(200, { id }), expected);
    assert.deepEqual(await get(200, { id }), expected);
    assert.deepEqual(await post(200, { id }), expected);
    await post(409, { id, body: form([['Changed.pdf', pdf]]) });
    assert.equal(count('POST'), before + 1);
    const stored = await row(id);
    assert.equal(stored.status, 'uncertain');
    assert.equal(stored.messageId, expectedId);
    assert.deepEqual(stored.attachments, hashes(documents));
  }
});
