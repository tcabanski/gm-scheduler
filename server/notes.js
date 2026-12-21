import express from 'express';
import { createHash } from 'node:crypto';
import { campaignTx, fail } from './campaigns.js';
import { parse, snowflake, uuid } from './input.js';
import { scoped } from './workflows.js';

const cap = 8 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const discordId = value => snowflake.safeParse(value).success;
const attemptNumber = value => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value) || +value > 2147483647)
    fail(400, 'Expected positive attempt');
  return +value;
};
const receipt = ({ status, messageId, attachments }) => ({ status, messageId, attachments });
const same = (a, b) => a.length === b.length && a.every((item, i) =>
  item.filename === b[i].filename && item.sha256 === b[i].sha256);

async function documents(req) {
  if (!req.is('multipart/form-data') || !Buffer.isBuffer(req.body)) fail(400, 'Expected multipart form-data');
  let form;
  try {
    form = await new Request('http://localhost', {
      method: 'POST', headers: { 'Content-Type': req.get('content-type') }, body: req.body,
    }).formData();
  } catch { fail(400, 'Invalid multipart form-data'); }
  const attempt = attemptNumber(form.get('attempt'));
  if (form.getAll('attempt').length !== 1 || [...form.keys()].some(key => !['attempt', 'files'].includes(key)))
    fail(400, 'Expected one attempt and files only');
  const files = form.getAll('files');
  if (!files.length || files.length > 5) fail(400, 'Expected 1–5 PDF files');
  const names = new Set();
  let total = 0;
  const docs = [];
  for (const file of files) {
    if (!(file instanceof File) || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,115}\.pdf$/.test(file.name) || !file.name.endsWith('.pdf') ||
        file.name.includes('..') || names.has(file.name.toLowerCase())) fail(400, 'Expected unique safe PDF filenames');
    names.add(file.name.toLowerCase());
    total += file.size;
    if (total > cap) fail(413, 'PDFs exceed 8 MiB total');
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) fail(400, 'Invalid PDF signature');
    docs.push({ filename: file.name, sha256: sha256(bytes), file, size: bytes.length });
  }
  docs.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
  return { attempt, docs, attachments: docs.map(({ filename, sha256 }) => ({ filename, sha256 })) };
}

async function eligible(tx, c, slotId, attempt, now) {
  const slot = await tx.slot.findFirst({ where: { id: slotId, campaignId: c.id, skipped: false, cancelled: false }, include: { content: true } });
  if (!slot) fail(404, 'Session not found');
  const { mode, notesDelivery, guildId, notesChannelId: channelId } = c.settings;
  if (c.status !== 'active' || mode !== 'full' || notesDelivery !== true || !discordId(guildId) || !discordId(channelId))
    fail(409, 'Notes delivery disabled or unconfigured');
  if (slot.number === null || +slot.startsAt + slot.duration * 60_000 > +now || slot.processStatus !== 'processing' || slot.attempts !== attempt)
    fail(409, 'Expected ended session in current processing attempt');
  return { slot, guildId, channelId };
}

const clean = value => String(value ?? '').replace(/[\p{C}\r\n\t]+/gu, ' ').replace(/@/g, '@\u200b')
  .replace(/[\\`*_~|<>\[\]#]/g, '\\$&').trim().slice(0, 320);
const announcement = slot => `Session ${slot.number}${slot.content?.title ? ` — ${clean(slot.content.title)}` : ''} (${slot.date}) — Player notes`;

async function discord(config, path, body) {
  if (!config.botToken) throw new Error('Bot unavailable');
  const response = await fetch(`https://discord.com/api/v10${path}`, {
    method: body ? 'POST' : 'GET', body, headers: { Authorization: `Bot ${config.botToken}` },
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Discord request failed');
  return response.json();
}

async function verifyAttachment(channelId, attachment, doc) {
  if (!discordId(attachment.id) || attachment.size !== doc.size) return false;
  const url = new URL(attachment.url);
  if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.host) || url.username || url.password || url.hash ||
      decodeURIComponent(url.pathname) !== `/attachments/${channelId}/${attachment.id}/${doc.filename}`) return false;
  const response = await fetch(url.href, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) return false;
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > doc.size) return false;
    hash.update(chunk);
  }
  return size === doc.size && hash.digest('hex') === doc.sha256;
}

async function verify(config, intent, content, docs) {
  const message = await discord(config, `/channels/${intent.channelId}/messages/${intent.messageId}`);
  if (message.id !== intent.messageId || message.channel_id !== intent.channelId ||
      (message.guild_id !== undefined && message.guild_id !== intent.guildId) || message.content !== content ||
      !Array.isArray(message.attachments) || message.attachments.length !== docs.length) return false;
  for (const doc of docs) {
    const attachment = message.attachments.find(a => a.filename === doc.filename);
    if (!attachment || !await verifyAttachment(intent.channelId, attachment, doc)) return false;
  }
  return true;
}

// A crashed sender leaves a durable intent, never a new send opportunity. After bounded HTTP work expires it is uncertain.
async function existing(tx, slotId, now) {
  const row = await tx.notesPublication.findUnique({ where: { slotId } });
  if (row?.status === 'sending' && +now - +row.startedAt > 120_000) {
    await tx.notesPublication.updateMany({ where: { slotId, status: 'sending' }, data: { status: 'uncertain' } });
    return tx.notesPublication.findUnique({ where: { slotId } });
  }
  return row;
}

export function notesRoutes(router, db, config) {
  const path = '/campaigns/:id/sessions/:slot/notes';
  const authorize = scoped(db, 'notes:write');
  const inCampaign = (req, work) => campaignTx(db, parse(uuid, req.params.id), () => true,
    (tx, c, now) => work(tx, c, parse(uuid, req.params.slot), now));
  router.get(path, authorize, async (req, res) => {
    const attempt = attemptNumber(req.query.attempt);
    const row = await inCampaign(req, async (tx, c, slotId, now) => {
      await eligible(tx, c, slotId, attempt, now);
      return existing(tx, slotId, now);
    });
    if (!row) fail(404, 'Notes receipt not found');
    res.json(receipt(row));
  });
  router.post(path, authorize, express.raw({ type: 'multipart/form-data', limit: cap + 64 * 1024, inflate: false }), async (req, res) => {
    const { attempt, docs, attachments } = await documents(req);
    const claim = await inCampaign(req, async (tx, c, slotId, now) => {
      const { guildId, channelId } = await eligible(tx, c, slotId, attempt, now);
      const previous = await existing(tx, slotId, now);
      if (previous) {
        if (!same(previous.attachments, attachments)) fail(409, 'Notes documents differ from publication intent');
        return { row: previous };
      }
      try {
        const channel = await discord(config, `/channels/${channelId}`);
        if (channel.id !== channelId || channel.guild_id !== guildId || ![0, 5].includes(channel.type)) throw new Error('Wrong notes channel');
      } catch { fail(502, 'Could not verify notes channel'); }
      return { row: await tx.notesPublication.create({ data: { slotId, guildId, channelId, attachments } }), send: true };
    });
    if (!claim.send) return res.json(receipt(claim.row));
    let row = claim.row;
    let status = 'uncertain';
    try {
      // Recheck eligibility under the campaign lock, then commit the message ID before any readback.
      const sent = await inCampaign(req, async (tx, c, slotId, now) => {
        const { slot, guildId, channelId } = await eligible(tx, c, slotId, attempt, now);
        if (guildId !== row.guildId || channelId !== row.channelId || (await existing(tx, slotId, now)).status !== 'sending')
          throw new Error('Notes routing or intent changed');
        const content = announcement(slot);
        const form = new FormData();
        form.set('payload_json', JSON.stringify({ content, allowed_mentions: { parse: [], replied_user: false }, flags: 4,
          attachments: docs.map(({ filename }, id) => ({ id, filename })) }));
        docs.forEach(({ file, filename }, i) => form.append(`files[${i}]`, file, filename));
        const message = await discord(config, `/channels/${channelId}/messages`, form);
        if (!discordId(message.id)) throw new Error('Missing message ID');
        return { content, row: await tx.notesPublication.update({ where: { slotId }, data: { messageId: message.id } }) };
      });
      row = sent.row;
      if (await verify(config, row, sent.content, docs)) status = 'verified';
    } catch { /* Fail closed, including ambiguous POST or readback. Never retry the send. */ }
    row = await db.notesPublication.update({ where: { slotId: row.slotId }, data: { status } });
    res.json(receipt(row));
  });
}
