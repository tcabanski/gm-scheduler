import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import { attendance } from './attendance.js';

const minute = 60_000;
const hour = 60 * minute;
const lease = minute; // typical single-message job HTTP budget; digest pages use deterministic nonces
const api = 'https://discord.com/api/v10';
const id = (value) => typeof value === 'string' && /^[0-9]{17,20}$/.test(value);
const configured = (config) => Boolean(config.botToken && config.publicKey);
const at = (value) => `<t:${Math.floor(+value / 1000)}:F>`;
const text = (value, max = 160) => String(value ?? '').slice(0, max).replace(/[\r\n\t]+/g, ' ')
  .replace(/[@]/g, '@\u200b').replace(/[\\`*_~|<>\[\]]/g, '\\$&').slice(0, max);
const routeOf = (c) => ({ guildId: c.settings?.guildId || '', channelId: c.settings?.schedulingChannelId || '' });
const sameRoute = (a, b) => a.guildId === b.guildId && a.channelId === b.channelId;
const button = (label, custom_id) => ({ type: 2, style: 2, label, custom_id });
const manage = (slot) => button('Manage Attendance', `manage:${slot.id}`);
const message = (content, buttons = []) => ({ content, flags: 4, allowed_mentions: { parse: [], replied_user: false },
  components: buttons.length ? [{ type: 1, components: buttons }] : [] });

// ponytail: one compact Discord message per route; large rosters show a remainder, with full details in scheduler.
function lines(heading, rows) {
  let result = heading;
  for (const [i, row] of rows.entries()) {
    if (result.length + row.length + 1 > 1930) return `${result}\n… ${rows.length - i} more`;
    result += `\n${row}`;
  }
  return result;
}

class DiscordError extends Error {
  constructor(status, delay = 0, global = false) {
    super(`Discord ${status}`);
    this.status = status;
    this.delay = delay;
    this.global = global;
  }
}

async function discord(config, path, method = 'GET', body) {
  const response = await fetch(api + path, {
    method, headers: { Authorization: `Bot ${config.botToken}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    if (response.status === 429) {
      const data = await response.json().catch(() => ({}));
      const seconds = Number(data.retry_after ?? response.headers.get('retry-after'));
      throw new DiscordError(429, Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : minute, data.global === true);
    }
    throw new DiscordError(response.status);
  }
  return response.json();
}

async function send(config, channel, key, body) {
  const nonce = createHash('sha256').update(key).digest('base64url').slice(0, 24);
  const result = await discord(config, `/channels/${channel}/messages`, 'POST', { ...body, nonce, enforce_nonce: true });
  if (!id(result.id)) throw new Error('Missing Discord message ID');
  return result.id;
}

async function dmChannel(config, accountId) {
  if (!id(accountId)) throw new DiscordError(400);
  const channel = await discord(config, '/users/@me/channels', 'POST', { recipient_id: accountId });
  if (!id(channel.id) || channel.type !== 1 || channel.recipients?.length !== 1 || channel.recipients[0].id !== accountId)
    throw new DiscordError(400);
  return channel.id;
}

export async function testDM(config, accountId) {
  if (!configured(config) || !id(accountId)) return false;
  try {
    await send(config, await dmChannel(config, accountId), `test:${accountId}:${Date.now()}`,
      message('GM Scheduler notifications are enabled.', [button('Disable DMs', 'dm:off')]));
    return true;
  } catch { return false; }
}

// Local Monday cutoffs use calendar weeks, not fixed 168-hour differences across DST.
export function digestWindow(now, { timezone, hour: localHour }) {
  const local = Temporal.Instant.from(now.toISOString()).toZonedDateTimeISO(timezone);
  let monday = local.toPlainDate().subtract({ days: local.dayOfWeek - 1 });
  const cutoff = (date) => new Date(date.toZonedDateTime({ timeZone: timezone, plainTime: { hour: localHour } }).epochMilliseconds);
  if (cutoff(monday) > now) monday = monday.subtract({ weeks: 1 });
  return [cutoff(monday), cutoff(monday.add({ weeks: 1 }))];
}

const job = (key, kind, due, payload) => ({ key, kind, due, payload });
const reminderOffsets = [[24 * hour, 2 * hour], [hour, 15 * minute]];
const includeCampaign = { cast: { where: { retired: false, isGm: true }, select: { discordName: true } } };
const includeSlot = { content: true, campaign: { include: includeCampaign } };

async function enqueue(db, now) {
  const guilds = await db.discordGuild.findMany();
  const globals = new Map(guilds.map((g) => [g.guildId, g]));
  const jobs = [];
  for (const guild of guilds) {
    if (!id(guild.guildId) || !id(guild.channelId)) continue;
    const [from, to] = digestWindow(now, guild);
    const week = Temporal.Instant.from(from.toISOString()).toZonedDateTimeISO(guild.timezone).toPlainDate().toString();
    if (+now - +from <= 2 * hour) jobs.push(job(`digest:${guild.guildId}:${week}`, 'digest', from,
      { guildId: guild.guildId, channelId: guild.channelId, timezone: guild.timezone, hour: guild.hour, from: +from, to: +to }));
  }
  const slots = await db.slot.findMany({ where: { cancelled: false, startsAt: { gt: now, lte: new Date(+now + 24 * hour) }, campaign: { status: 'active' } }, include: { campaign: true } });
  for (const slot of slots) {
    if (slot.skipped) continue;
    const c = slot.campaign;
    const route = routeOf(c);
    for (const [offset, catchup] of reminderOffsets) {
      const due = new Date(+slot.startsAt - offset);
      if (due > now || +now - +due > catchup) continue;
      for (const scope of ['campaign', 'global']) {
        const target = scope === 'campaign' ? route : globals.get(route.guildId);
        if (!id(target?.guildId) || !id(target?.channelId)) continue;
        jobs.push(job(`reminder:${slot.id}:${+slot.startsAt}:${offset}:${scope}`, 'reminder', due,
          { slotId: slot.id, campaignId: c.id, scope, guildId: target.guildId, channelId: target.channelId,
            startsAt: +slot.startsAt, offset, campaignChannelId: route.channelId }));
      }
    }
  }
  if (jobs.length) await db.discordJob.createMany({ data: jobs, skipDuplicates: true });
}

async function currentSlot(db, p) {
  const slot = await db.slot.findUnique({ where: { id: p.slotId }, include: includeSlot });
  return slot && !slot.cancelled && slot.campaignId === p.campaignId && slot.campaign.status === 'active' ? slot : null;
}

// A campaign channel must be dedicated. Never mix attendance with global or another campaign's posts.
async function validRoute(db, p, c) {
  if (!id(p.guildId) || !id(p.channelId)) return false;
  const global = await db.discordGuild.findUnique({ where: { guildId: p.guildId } });
  const campaigns = await db.campaign.findMany({ select: { id: true, settings: true } });
  const sharing = campaigns.filter((other) => routeOf(other).channelId === p.channelId);
  if (p.scope === 'campaign') return c && sameRoute(p, routeOf(c)) && global?.channelId !== p.channelId &&
    sharing.length === 1 && sharing[0].id === c.id && !(await db.discordGuild.findFirst({ where: { channelId: p.channelId } }));
  return global && sameRoute(p, global) && (!c || (routeOf(c).guildId === p.guildId && routeOf(c).channelId === p.campaignChannelId)) && sharing.length === 0 &&
    !(await db.discordGuild.findFirst({ where: { channelId: p.channelId, guildId: { not: p.guildId } } }));
}

async function verified(config, p) {
  const channel = await discord(config, `/channels/${p.channelId}`);
  return channel.id === p.channelId && channel.guild_id === p.guildId && [0, 5].includes(channel.type);
}

function session(slot, compact = false) {
  const c = slot.campaign;
  const number = slot.skipped ? 'Skipped' : `#${slot.number ?? '?'}`;
  const title = !slot.skipped && slot.content?.title ? ` — ${text(slot.content.title)}` : '';
  const gm = `GM ${text(c.cast[0]?.discordName || 'Unassigned', 100)}`;
  return `${text(c.name, 120)} · ${number}${title}${compact ? ' · ' : '\n'}${gm} · ${at(slot.startsAt)} – ${at(new Date(+slot.startsAt + slot.duration * minute))}`;
}

function attendanceLines(state, reasons = 'public') {
  return state.out.map((row) => `• ${text(row.name, 100)}${row.reason && (reasons === 'all' || (reasons === 'public' && !row.private)) ? ` — ${text(row.reason, 300)}${reasons === 'all' && row.private ? ' (private)' : ''}` : ''}`);
}
const count = (state, slot) => `Attendance: ${state.count} of ${state.total} ${slot.skipped ? 'available' : 'expected'}`;

async function reminderBody(db, slot, p) {
  const teaser = !slot.skipped && slot.content?.teaser || '';
  const heading = `${p.offset === hour ? '1-hour reminder' : '24-hour reminder'}\n${session(slot)}\n${text(slot.campaign.system, 100)} · ${slot.duration} min · <t:${Math.floor(+slot.startsAt / 1000)}:R>`;
  const state = p.scope === 'campaign' ? await attendance(db, slot.campaign, slot) : null;
  const body = message(state ? lines(`${heading}\n${count(state, slot)}`, attendanceLines(state)) : heading, state ? [manage(slot)] : []);
  const safeTeaser = text(teaser, Infinity);
  body.embeds = [];
  if (safeTeaser && body.content.length + safeTeaser.length + 1 <= 2000) body.content += `\n${safeTeaser}`;
  // Discord embeds fit the full 4000-character teaser within a single tracked message.
  else if (teaser) { body.flags = 0; body.embeds = [{ description: teaser }]; }
  return body;
}

async function digest(db, config, j, now) {
  const p = { ...j.payload, scope: 'global' };
  const guild = await db.discordGuild.findUnique({ where: { guildId: p.guildId } });
  if (!guild || guild.timezone !== p.timezone || guild.hour !== p.hour || +now - p.from > 2 * hour || !await validRoute(db, p) || !await verified(config, p)) return;
  const slots = await db.slot.findMany({ where: { startsAt: { gte: new Date(p.from), lt: new Date(p.to) }, cancelled: false, skipped: false, campaign: { status: 'active' } }, include: includeSlot, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }] });
  const rows = slots.filter((s) => routeOf(s.campaign).guildId === p.guildId).map((s) => `• ${session(s, true)}`);
  if (!await validRoute(db, p)) return;
  const heading = `Weekly schedule · ${at(p.from)} to ${at(p.to)}`;
  const pages = [heading + (rows.length ? '' : '\nNo sessions scheduled.')];
  for (const row of rows) {
    if (pages.at(-1).length + row.length + 1 > 2000) pages.push(`${heading} (continued ${pages.length + 1})`);
    pages[pages.length - 1] += `\n${row}`;
  }
  let first;
  for (const [index, page] of pages.entries()) {
    if (index && !await validRoute(db, p)) return first;
    const result = await send(config, p.channelId, index ? `${j.key}:page:${index + 1}` : j.key, message(page));
    first ??= result;
  }
  return first;
}

async function reminder(db, config, j, now) {
  const p = j.payload;
  const catchup = reminderOffsets.find(([offset]) => offset === p.offset)?.[1];
  if (!catchup || +now >= p.startsAt || +now - (p.startsAt - p.offset) > catchup) return;
  const eligible = async () => {
    const slot = await currentSlot(db, p);
    return slot && !slot.skipped && +slot.startsAt === p.startsAt && await validRoute(db, p, slot.campaign) ? slot : null;
  };
  if (!await eligible() || !await verified(config, p)) return;
  const slot = await eligible();
  if (slot) return send(config, p.channelId, j.key, await reminderBody(db, slot, p));
}

const decision = (p) => ['skip', 'restore'].includes(p.action);
const fresh = (p, slot) => !decision(p) || slot.skipped === (p.action === 'skip');
const castFor = (db, p) => db.castMember.findFirst({ where: { id: p.castId, campaignId: p.campaignId, retired: false, isGm: false } });
const optedIn = (pref, p) => pref?.enabled && !pref.failed && pref.enabledAt && +pref.enabledAt <= p.eventAt;

// Source events, including unclaimed ones, delimit absence spans independently of polling order.
async function currentOut(db, p, through = Infinity) {
  const events = await db.discordJob.findMany({ where: { kind: 'attendance', payload: { path: ['slotId'], equals: p.slotId } } });
  const transitions = events.filter(({ payload: e }) => e.castId === p.castId && ['out', 'in'].includes(e.action))
    .map(e => ({ ...e, eventAt: e.payload.eventAt ?? +e.due })).filter(e => e.eventAt <= through).sort((a, b) => b.eventAt - a.eventAt);
  const latest = transitions[0];
  if (latest?.payload.action === 'out' && transitions[1]?.eventAt !== latest.eventAt &&
      latest.payload.gmId === p.gmId && sameRoute(latest.payload, p)) return latest;
}

const changeLabel = (p, cast) => `${decision(p) ? p.action === 'skip' ? 'Session skipped' : 'Session restored' : `${text(cast.discordName, 100)} is ${p.action === 'out' ? 'out' : 'back in'}`} · Event ${at(p.eventAt)}`;

async function compactUpdate(db, slot, p, sourceKey, redact = false) {
  const cast = await castFor(db, p);
  if (!cast) return;
  const state = await attendance(db, slot.campaign, slot);
  const row = state.out.find(entry => entry.castId === p.castId);
  const current = !redact && p.action === 'out' && row?.reason && !row.private && (await currentOut(db, p))?.key === sourceKey;
  return message(lines(`${changeLabel(p, cast)}${current && row?.reason && !row.private ? ` — ${text(row.reason, 300)}` : ''}\n${session(slot)}\nCurrent ${count(state, slot)}`, attendanceLines(state, 'none')));
}

async function fanout(db, j, now) {
  const p = j.payload;
  const slot = await currentSlot(db, p);
  if (!slot || slot.campaign.gmId !== p.gmId || !sameRoute(p, routeOf(slot.campaign)) ||
    (p.action !== 'edit' && (+now - p.eventAt > 2 * hour || (!decision(p) && +slot.startsAt <= +now)))) return;
  const jobs = [];
  const { firstAttemptAt: _firstAttemptAt, ambiguous: _ambiguous, ...event } = p;
  const add = (suffix, kind, payload) => jobs.push(job(`${j.key}:${suffix}`, kind, now, { ...event, startsAt: +slot.startsAt, ...payload }));
  if (p.action !== 'edit') add('campaign', 'announcement', { scope: 'campaign' });
  if (decision(p)) {
    const global = await db.discordGuild.findUnique({ where: { guildId: p.guildId } });
    if (global) add('global', 'announcement', { scope: 'global', channelId: global.channelId, campaignChannelId: p.channelId });
  }
  if (p.action !== 'edit') add('dm', 'gm-dm', {});
  else {
    const out = await currentOut(db, p, p.eventAt);
    const row = await db.absence.findUnique({ where: { slotId_castId: { slotId: p.slotId, castId: p.castId } } });
    if (out && (!row || row.private || (await currentOut(db, p))?.key !== out.key))
      add('redact', 'redact', { scope: 'campaign', sourceKey: out.key, outAt: out.eventAt });
  }
  const reminders = await db.discordJob.findMany({ where: { kind: 'reminder', payload: { path: ['slotId'], equals: p.slotId } } });
  for (const previous of reminders) {
    const target = previous.payload;
    if (target.startsAt === +slot.startsAt && target.guildId === p.guildId && target.campaignChannelId === p.channelId && (target.scope === 'campaign' || decision(p)))
      add(`refresh:${previous.id}`, 'refresh', { ...target, reminderId: previous.id });
  }
  if (jobs.length) await db.discordJob.createMany({ data: jobs, skipDuplicates: true });
}

async function eventSlot(db, p, now, editPatch = false) {
  const slot = await currentSlot(db, p);
  // Only edits to tracked messages bypass event expiry; sends keep their existing limits.
  if (!slot || +slot.startsAt !== p.startsAt || slot.campaign.gmId !== p.gmId ||
    (!(editPatch && p.action === 'edit') && (+now - p.eventAt > 2 * hour || (!decision(p) && +slot.startsAt <= +now)))) return null;
  return slot;
}

async function announcement(db, config, j, now) {
  const p = j.payload;
  const initial = await eventSlot(db, p, now);
  if (!initial || !await validRoute(db, p, initial.campaign) || !await verified(config, p)) return;
  const slot = await eventSlot(db, p, now);
  if (!slot || !await validRoute(db, p, slot.campaign)) return;
  if (p.scope === 'global') {
    if (!decision(p) || !fresh(p, slot)) return;
    return send(config, p.channelId, j.key, message(`${p.action === 'skip' ? 'Session skipped' : 'Session restored'}\n${session(slot)}`));
  }
  if (!fresh(p, slot)) return;
  if (!decision(p)) {
    if (!['out', 'in'].includes(p.action)) return;
    const body = await compactUpdate(db, slot, p, j.key.slice(0, -':campaign'.length));
    if (body) return send(config, p.channelId, j.key, body);
    return;
  }
  const state = await attendance(db, slot.campaign, slot);
  return send(config, p.channelId, j.key, message(lines(`${changeLabel(p)}\n${session(slot)}\n${count(state, slot)}`, attendanceLines(state, 'none')), [manage(slot)]));
}

async function gmDM(db, config, j, now) {
  const p = j.payload;
  const slot = await eventSlot(db, p, now);
  if (!slot || !sameRoute(p, routeOf(slot.campaign))) return;
  const preference = () => db.discordPreference.findUnique({ where: { accountId: p.gmId } });
  if (p.action === 'edit' || !fresh(p, slot) || !optedIn(await preference(), p)) return;
  try {
    const channel = await dmChannel(config, p.gmId);
    const latest = await eventSlot(db, p, now);
    if (!latest || !sameRoute(p, routeOf(latest.campaign)) || !optedIn(await preference(), p) || !fresh(p, latest)) return;
    const cast = decision(p) ? null : await castFor(db, p);
    if (!decision(p) && !cast) return;
    const state = await attendance(db, latest.campaign, latest);
    const buttons = [button(latest.skipped ? 'Restore' : 'Skip', `${latest.skipped ? 'restore' : 'skip'}:${latest.id}`), button('Disable DMs', 'dm:off')];
    if (decision(p)) buttons.unshift(manage(latest));
    const url = `${config.origin}/campaigns/${encodeURIComponent(latest.campaignId)}?around=${encodeURIComponent(latest.id)}`;
    if (/^https?:\/\//.test(url) && url.length <= 512) buttons.push({ type: 2, style: 5, label: 'Open scheduler', url });
    return await send(config, channel, j.key, message(lines(`${changeLabel(p, cast)}\n${session(latest)}\nCurrent ${count(state, latest)}`, attendanceLines(state, 'all')), buttons));
  } catch (err) {
    if (err.status !== 403) throw err;
    await db.discordPreference.updateMany({ where: { accountId: p.gmId, enabled: true }, data: { failed: true } });
    throw err;
  }
}

async function refresh(db, config, j, now) {
  const p = j.payload;
  const slot = await eventSlot(db, p, now, true);
  if (!slot || !await validRoute(db, p, slot.campaign)) return;
  const previous = await db.discordJob.findUnique({ where: { id: p.reminderId } });
  if (!previous || previous.kind !== 'reminder' || !sameRoute(previous.payload, p) ||
      ['slotId', 'campaignId', 'scope', 'startsAt', 'offset', 'campaignChannelId'].some(key => previous.payload[key] !== p[key])) return;
  if (!previous.sentAt) throw new DiscordError(503); // initial send may be in flight
  if (!id(previous.messageId) || !await verified(config, p)) return;
  const latest = await eventSlot(db, p, now, true);
  if (!latest || !await validRoute(db, p, latest.campaign)) return;
  await discord(config, `/channels/${p.channelId}/messages/${previous.messageId}`, 'PATCH', await reminderBody(db, latest, p));
  return previous.messageId;
}

async function redact(db, config, j, now) {
  const p = j.payload;
  const slot = await eventSlot(db, p, now, true);
  if (!slot || !await validRoute(db, p, slot.campaign)) return;
  const previous = await db.discordJob.findUnique({ where: { key: `${p.sourceKey}:campaign` } });
  if (!previous) throw new DiscordError(503); // source fanout may not have run yet
  const target = previous.payload;
  if (previous.kind !== 'announcement' || target.action !== 'out' || target.scope !== 'campaign' ||
      !sameRoute(target, p) || target.eventAt !== p.outAt ||
      ['slotId', 'campaignId', 'castId', 'gmId', 'startsAt'].some(key => target[key] !== p[key])) return;
  if (!previous.sentAt) throw new DiscordError(503);
  if (!id(previous.messageId) || !await verified(config, p)) return;
  const latest = await eventSlot(db, p, now, true);
  if (!latest || !await validRoute(db, p, latest.campaign)) return;
  const body = await compactUpdate(db, latest, target, p.sourceKey, true);
  if (!body) return;
  await discord(config, `/channels/${p.channelId}/messages/${previous.messageId}`, 'PATCH', body);
  return previous.messageId;
}

const handlers = { digest, reminder, attendance: (db, _config, j, now) => fanout(db, j, now), announcement, 'gm-dm': gmDM, refresh, redact };

// Claims are compare-and-swap updates; due doubles as the lease expiration. No HTTP in transactions.
export async function deliver(db, config, now = new Date()) {
  if (!configured(config)) return;
  await enqueue(db, now);
  const limited = await db.discordJob.findMany({ where: { sentAt: null, error: { in: ['Discord global rate limit', 'Discord 429'] }, due: { gt: now } } });
  if (limited.some((j) => j.error === 'Discord global rate limit')) return;
  const pending = await db.discordJob.findMany({ where: { sentAt: null, due: { lte: now } }, orderBy: [{ due: 'asc' }, { id: 'asc' }], take: 100 });
  const started = Date.now();
  const clock = () => new Date(+now + Date.now() - started);
  const rateRoute = (j) => j.kind === 'gm-dm' ? 'dm' : j.payload.channelId;
  const throttled = new Set(limited.map(rateRoute));
  for (const j of pending) {
    const route = rateRoute(j);
    if (j.kind !== 'attendance' && throttled.has(route)) continue;
    const claimedDue = new Date(+clock() + lease);
    const payload = { ...j.payload, firstAttemptAt: j.payload.firstAttemptAt ?? +clock(),
      ...(j.kind === 'attendance' && j.payload.eventAt === undefined ? { eventAt: +j.due } : {}) };
    const owner = { id: j.id, sentAt: null, due: claimedDue, attempts: j.attempts + 1 };
    const claimed = await db.discordJob.updateMany({ where: { id: j.id, sentAt: null, due: j.due, attempts: j.attempts },
      data: { due: claimedDue, attempts: { increment: 1 }, payload } });
    if (!claimed.count) continue;
    try {
      const handler = Object.hasOwn(handlers, j.kind) && handlers[j.kind];
      // Discord nonce deduplication lasts only a few minutes. Fail closed rather than risk a duplicate after an ambiguous send.
      const ambiguous = j.payload.ambiguous === true || j.error === 'Delivery failed' || /^Discord 5\d\d$/.test(j.error || '') || (j.attempts > 0 && !j.error);
      const expiredNonce = ['digest', 'reminder', 'announcement', 'gm-dm'].includes(j.kind) && ambiguous && +clock() - payload.firstAttemptAt > 2 * minute;
      const messageId = !expiredNonce && handler && await handler(db, config, { ...j, payload }, clock());
      await db.discordJob.updateMany({ where: owner, data: { sentAt: clock(), error: messageId || j.kind === 'attendance' ? null : 'No current safe delivery', messageId: messageId || null } });
    } catch (err) {
      const permanent = err instanceof DiscordError && err.status >= 400 && err.status < 500 && err.status !== 429;
      const error = err.global ? 'Discord global rate limit' : err instanceof DiscordError ? err.message : 'Delivery failed';
      const data = permanent || j.attempts >= 7 ? { sentAt: clock(), error } : {
        due: new Date(+clock() + Math.max(err.delay || 0, Math.min(hour, 30_000 * 2 ** j.attempts))), error,
        payload: { ...payload, ambiguous: payload.ambiguous === true || err.status >= 500 || !(err instanceof DiscordError) || (j.attempts > 0 && !j.error) },
      };
      if (err.status === 429) throttled.add(route);
      await db.discordJob.updateMany({ where: owner, data });
      if (err.global) return;
    }
  }
}

export function startDelivery(db, config) {
  if (!configured(config)) return () => {};
  let running;
  const poll = () => {
    if (!running) running = deliver(db, config).catch(() => console.error('Discord delivery failed')).finally(() => { running = null; });
  };
  poll();
  const timer = setInterval(poll, 30_000);
  return async () => { clearInterval(timer); await running; };
}
