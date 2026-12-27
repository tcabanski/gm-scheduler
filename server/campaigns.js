import { createHash } from 'node:crypto';
import { z } from 'zod';
import * as v from './input.js';
import { attendance, queueAttendance } from './attendance.js';
import { assertSkippable, horizon, localDate, locked, numbering, occurrences, reconcile, renumber } from './schedule.js';

export const fail = (status, message) => {
  throw new v.HttpError(status, message);
};
export const audit = (tx, campaign, actor, action, detail = {}, actingAs = null) =>
  tx.audit.create({ data: { campaignId: campaign.id, actor, action, detail, actingAs } });
export const adminOnly = (req, res, next) => {
  if (!req.admin) fail(403, 'Superadmin access required');
  next();
};
const access = (req, campaign) => req.admin || campaign.gmId === req.actor;
export function campaignTx(db, id, authorize, work) {
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Campaign" WHERE id = ${id} FOR UPDATE`;
      const campaign = await tx.campaign.findUnique({ where: { id } });
      if (!campaign || !authorize(campaign)) fail(404, 'Campaign not found');
      return work(tx, campaign, new Date());
    },
    { timeout: 20000, isolationLevel: 'ReadCommitted' },
  );
}
export const slotView = ({ id, date, startsAt, duration, skipped, extra, sessionZero, number, content }) => ({
  id,
  date,
  startsAt,
  duration,
  skipped,
  extra,
  sessionZero,
  number,
  content,
});
const weekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' });
export function recurrenceSummary(rules, nextDate, now, timezone) {
  const rule = rules.find((r) => r.effective <= (nextDate ?? localDate(now, r.timezone))) ?? rules.at(-1);
  if (!rule || rule.pattern === 'manual') return 'No fixed schedule';
  // Without a regular slot, use the current rule's nominal cadence near today.
  const from = nextDate ?? localDate(new Date(+now - 86400000), rule.timezone);
  const reference = occurrences(rule, nextDate ?? horizon(now, rule.timezone), from)
    .find((s) => nextDate != null || s.startsAt > now);
  if (!reference) return rule.pattern === 'monthly' ? 'Monthly' : 'No fixed schedule';
  const date = localDate(reference.startsAt, timezone);
  const day = weekday.format(new Date(date));
  if (rule.pattern === 'monthly') {
    // ponytail: check one year of occurrences for seasonal date shifts, not all future zone changes.
    for (const s of occurrences(rule, horizon(new Date(reference.date), 'UTC'), reference.date)) {
      if (localDate(s.startsAt, timezone) !== s.date) return 'Monthly';
    }
    const ordinal = rule.ordinal === -1 ? 'Last' : ['First', 'Second', 'Third', 'Fourth', 'Fifth'][rule.ordinal - 1];
    return `${ordinal} ${day} · Monthly`;
  }
  return `${day} · ${rule.pattern === 'weekly' ? 'Weekly' : 'Every 2 weeks'}`;
}

export const slotOrder = [{ startsAt: 'asc' }, { date: 'asc' }];
const slotInclude = { content: true };
const reverseSlotOrder = [{ startsAt: 'desc' }, { date: 'desc' }];
const campaignSlotView = (c, now, row, latestId) => ({
  ...slotView(row),
  canEditSlot: c.status !== 'ended' && row.startsAt > now && !locked(row),
  canSkip: c.status !== 'ended' && !locked(row) && (row.startsAt > now || row.id === latestId),
});

// Offsets count playable sessions. A skipped date belongs to the page after the preceding playable date.
async function upcomingPage(tx, where, now, offset, limit) {
  const playable = await tx.slot.findMany({
    where: { ...where, skipped: false, startsAt: { gt: now } },
    orderBy: slotOrder,
    skip: Math.max(0, offset - 1),
    take: limit + 1 + (offset ? 1 : 0),
    include: slotInclude,
  });
  const after = offset ? playable.shift()?.startsAt : now;
  if (!after || (offset && !playable.length)) return { rows: [], more: false };
  const more = playable.length > limit;
  if (more) playable.pop();
  // The last page also owns any trailing skipped dates, even if there are no playable dates at all.
  const startsAt = more ? { gt: after, lte: playable.at(-1).startsAt } : { gt: after };
  const skipped = await tx.slot.findMany({ where: { ...where, skipped: true, startsAt }, include: slotInclude });
  return { rows: [...playable, ...skipped].sort((a, b) => a.startsAt - b.startsAt), more };
}

async function skippedPage(tx, where, now, offset, limit) {
  const future = { ...where, skipped: true, startsAt: { gt: now } };
  const rows = await tx.slot.findMany({
    where: future, orderBy: slotOrder, skip: offset, take: limit + 1, include: slotInclude,
  });
  if (rows.length <= limit) {
    const pastOffset = offset && !rows.length ? offset - await tx.slot.count({ where: future }) : 0;
    rows.push(...await tx.slot.findMany({
      where: { ...where, skipped: true, startsAt: { lte: now } },
      orderBy: reverseSlotOrder, skip: pastOffset, take: limit + 1 - rows.length, include: slotInclude,
    }));
  }
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

async function slotFocus(tx, c, now, around, latestId) {
  const target = v.uuid.safeParse(around);
  if (!target.success) return null;

  const where = { campaignId: c.id, cancelled: false };
  if (c.status === 'ended') {
    // Match the calendar cutoff: unused slots stay hidden even after their start passes.
    const archive = await tx.audit.findFirst({
      where: { campaignId: c.id, action: 'campaign.updated', detail: { path: ['status'], equals: 'ended' } },
      orderBy: { at: 'asc' },
      select: { at: true },
    });
    where.startsAt = { lte: archive?.at ?? now };
  }
  const selected = await tx.slot.findFirst({ where: { ...where, id: target.data }, include: slotInclude });
  if (!selected) return null;

  const neighbors = (op, orderBy) => tx.slot.findMany({
    where: {
      ...where,
      OR: [
        { startsAt: { [op]: selected.startsAt } },
        { startsAt: selected.startsAt, date: { [op]: selected.date } },
      ],
    },
    orderBy,
    take: 2,
    include: slotInclude,
  });
  const [before, after] = await Promise.all([neighbors('lt', reverseSlotOrder), neighbors('gt', slotOrder)]);
  return {
    earlier: before[0]?.id ?? null,
    later: after[0]?.id ?? null,
    rows: [...before.reverse(), selected, ...after].map((s) => campaignSlotView(c, now, s, latestId)),
  };
}
const castOrder = [{ retired: 'asc' }, { isGm: 'desc' }, { discordName: 'asc' }];
const createSchema = z.strictObject({
  ...v.metadata,
  status: z.enum(['setup', 'active']).default('setup'),
  startNumber: v.startNumber.default(0),
  rule: v.rule,
  settings: v.settings.prefault({}),
});
const updateSchema = z.strictObject({
  ...v.metadata,
  status: v.status,
  startNumber: v.startNumber.optional(),
  rule: v.rule.optional(),
  settings: v.settings.optional(),
});
const fold = (s) => s?.trim().toLowerCase();
async function checkSettings(tx, settings, status, id, checkFolder = true) {
  const { obsidianFolder, foundryPosting } = settings;
  if (foundryPosting && !settings.foundryWorld?.trim())
    fail(400, 'foundryWorld: Enter a Foundry world ID when posting is enabled');
  const others = id ? { id: { not: id } } : {};
  const conflict = (field, c) => fail(409, `${field} already used by campaign "${c.name}" (${c.id}).`);
  if (checkFolder && obsidianFolder?.trim()) {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('gm-scheduler:obsidian-folder'), hashtext(${obsidianFolder}))`;
    const duplicate = await tx.campaign.findFirst({
      where: { ...others, settings: { path: ['obsidianFolder'], equals: obsidianFolder } },
      select: { id: true, name: true },
    });
    if (duplicate) conflict('Obsidian campaign folder', duplicate);
  }
  // ponytail: one registry lock and scan; index claims if the registry grows. Read again after locking under ReadCommitted.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('gm-scheduler:active-settings'), 0)`;
  if (settings.schedulingChannelId && await tx.discordGuild.findFirst({ where: { channelId: settings.schedulingChannelId } }))
    fail(409, 'Campaign scheduling channel cannot be a Discord global channel');
  if (status !== 'active' || ![settings.foundryWorld, settings.recordingChannelId, settings.schedulingChannelId].some((s) => s?.trim())) return;
  const active = await tx.campaign.findMany({
    where: { ...others, status: 'active' },
    select: { id: true, name: true, settings: true },
  });
  for (const [key, label] of [['foundryWorld', 'Foundry world ID'], ['recordingChannelId', 'Recording channel ID'], ['schedulingChannelId', 'Scheduling channel ID']]) {
    const value = fold(settings[key]);
    const duplicate = value && active.find((c) => fold(c.settings[key]) === value);
    if (duplicate) conflict(label, duplicate);
  }
}

export async function castConflict(tx, campaignId, data, excludeId) {
  const cast = await tx.castMember.findMany({
    where: { campaignId, retired: false, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { discordName: true, characterName: true, discordId: true },
  });
  if (data.discordId && cast.some(row => row.discordId === data.discordId))
    return 'Discord ID already used by an active cast member.';
  for (const [key, label] of [['discordName', 'Discord username'], ['characterName', 'Character name']]) {
    if (data[key] === undefined) continue;
    const match = cast.find((row) => fold(row[key]) === fold(data[key]));
    if (match) return `${label} already used by cast member "${match.discordName}" ("${match.characterName}").`;
  }
}
async function checkCast(tx, campaignId, data, excludeId) {
  const conflict = await castConflict(tx, campaignId, data, excludeId);
  if (conflict) fail(409, conflict);
}
const canChangeStartNumber = async (tx, c, now) =>
  c.status !== 'ended' &&
  !(await tx.slot.count({
    where: {
      campaignId: c.id,
      OR: [
        { sessionZero: true },
        {
          cancelled: false,
          OR: [
            { startsAt: { lte: now } },
            { processStatus: { not: 'pending' } },
            { attempts: { gt: 0 } },
            { retryRequestedAt: { not: null } },
          ],
        },
      ],
    },
  }));
const pageSchema = z.object({
  offset: z.coerce.number().int().min(0).max(100000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(24),
});
const gmData = (discordId, discordName) => ({
  discordId,
  discordName,
  realName: discordName,
  characterName: 'GM',
  companions: [],
  isGm: true,
});
async function checkRule(tx, campaign, rule, now, active) {
  if (active && rule.effective <= localDate(now, rule.timezone))
    fail(409, 'An effective date must be a future local date');
  if (
    rule.firstDate > horizon(now, rule.timezone) ||
    (active && rule.effective > horizon(now, rule.timezone))
  )
    fail(400, 'Rule must start within the rolling twelve-month window');
  // ponytail: bound initial historical imports to keep campaign transactions small.
  if (!active && rule.firstDate < horizon(now, rule.timezone, -12))
    fail(400, 'Initial rule cannot start more than twelve months in the past');
  if (active) {
    const next = await tx.rule.findFirst({
      where: { campaignId: campaign.id, effective: { gt: rule.effective } },
      orderBy: { effective: 'asc' },
    });
    const affected = await tx.slot.findMany({
      where: {
        campaignId: campaign.id,
        date: { gte: rule.effective, lt: next?.effective },
        extra: false,
        cancelled: false,
      },
    });
    if (affected.some((s) => s.startsAt <= now || locked(s)))
      fail(409, 'Rule would touch started or processed history');
  }
}

async function saveRule(tx, c, rule, now, actor) {
  editable(c);
  const initial =
    c.status === 'setup' &&
    !(await tx.slot.count({ where: { campaignId: c.id, startsAt: { lte: now }, cancelled: false } }));
  await checkRule(tx, c, rule, now, !initial);
  if (initial) await tx.rule.deleteMany({ where: { campaignId: c.id } });
  await tx.rule.upsert({
    where: { campaignId_effective: { campaignId: c.id, effective: rule.effective } },
    create: { ...rule, campaignId: c.id },
    update: rule,
  });
  await audit(tx, c, actor, 'rule.saved', rule);
}
const editable = (c) => {
  if (c.status === 'ended') fail(409, 'Campaign is archived');
};

async function restorePreview(tx, c, now, slot, slots) {
  if (!slot.skipped) fail(409, 'Session is not skipped');
  const restored = slots.map((s) => (s.id === slot.id ? { ...s, skipped: false } : s));
  const plan = numbering(restored, c.startNumber, now, slot.id);
  const number = plan.get(slot.id);
  const current = new Map(
    slots.filter((s) => !s.cancelled && s.number !== null).map((s) => [s.number, s.startsAt.toISOString()]),
  );
  const content = await tx.content.findUnique({
    where: { campaignId_number: { campaignId: c.id, number } },
    select: { title: true, teaser: true },
  });
  let shifted = 0;
  const changes = [];
  for (const s of slots) {
    const next = plan.get(s.id);
    if (next === s.number) continue;
    const startsAt = s.startsAt.toISOString();
    changes.push([s.date, startsAt, s.number, next, s.duration]);
    if (next !== number && current.has(next) && current.get(next) !== startsAt) shifted++;
  }
  const preview = {
    number,
    title: content?.title ?? '',
    hasTeaser: Boolean(content?.teaser),
    from: current.get(number) ?? null,
    startsAt: slot.startsAt.toISOString(),
    shifted,
  };
  changes.sort(([a], [b]) => a.localeCompare(b)); // Campaign dates are unique.
  const revision = createHash('sha256')
    .update(JSON.stringify([slot.id, preview, content?.teaser, changes, await attendance(tx, c, slot)]))
    .digest('hex');
  return { ...preview, revision };
}

async function applySkip(tx, c, now, slot, actor, skipped, auditActor = actor, actingAs = null) {
  if (slot.skipped === skipped) return false;
  await tx.slot.update({ where: { id: slot.id }, data: { skipped } });
  await renumber(tx, c, now, slot.id);
  await audit(tx, c, auditActor, skipped ? 'slot.skipped' : 'slot.restored', {
    id: slot.id,
    date: slot.date,
    number: slot.number,
  }, actingAs);
  await queueAttendance(tx, c, slot, actor, skipped ? 'skip' : 'restore');
  return true;
}

// Call inside campaignTx, with a fresh slot from that transaction.
export async function discordDecision(tx, c, slot, actor, action, revision, admins) {
  if (actor !== c.gmId && !admins?.has(actor)) fail(403, 'Only the assigned GM or scheduler admin can change the schedule');
  if (slot.campaignId !== c.id) fail(404, 'Session not found');
  if (action !== 'skip' && action !== 'restore') fail(400, 'Invalid schedule decision');
  const now = new Date();
  if (c.status !== 'active' || slot.cancelled || slot.startsAt <= now)
    fail(409, 'Only future active sessions can change through Discord');
  const slots = await tx.slot.findMany({ where: { campaignId: c.id } });
  assertSkippable(slots, slot, now);
  const skipped = action === 'skip';
  if (slot.skipped === skipped) fail(409, 'Session skip status already changed');
  const state = await attendance(tx, c, slot);
  let fingerprint, summary, movement;
  if (skipped) {
    const plan = numbering(slots.map(s => s.id === slot.id ? { ...s, skipped: true } : s), c.startNumber, now, slot.id);
    const changes = slots.filter(s => plan.get(s.id) !== s.number)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(s => [s.id, s.startsAt.toISOString(), s.number, plan.get(s.id), s.duration]);
    const content = slot.number === null ? null : await tx.content.findUnique({
      where: { campaignId_number: { campaignId: c.id, number: slot.number } },
      select: { title: true, teaser: true },
    });
    fingerprint = [changes, content];
    const destination = slot.number === null ? null : slots.find(s => plan.get(s.id) === slot.number);
    movement = `Session ${slot.number} and its title ${destination ? `move to ${destination.date}` : 'remain unscheduled'}. ${changes.filter(([id]) => id !== slot.id).length} later sessions renumbered.`;
    summary = `Skip session ${slot.number} on ${slot.date}${content?.title ? ` (${content.title})` : ''}? ${state.count}/${state.total} attending. ${movement}`;
  } else {
    const preview = await restorePreview(tx, c, now, slot, slots);
    fingerprint = preview.revision;
    const source = slots.find(s => s.number === preview.number && !s.cancelled);
    movement = `Session ${preview.number} and its title ${source ? `move from ${source.date}` : 'return'} to ${slot.date}. ${preview.shifted} later sessions shifted${preview.shifted ? ': their numbers and titles shift to earlier dates; following dates receive higher numbers' : ''}.`;
    summary = `Restore session ${preview.number} on ${slot.date}${preview.title ? ` (${preview.title})` : ''}? ${state.count}/${state.total} attending. ${movement}`;
  }
  const current = createHash('sha256')
    .update(JSON.stringify([slot.id, action, actor, slot.startsAt.toISOString(), slot.duration, fingerprint, state]))
    .digest('base64url').slice(0, 20);
  if (revision === undefined) return { revision: current, summary, movement };
  if (revision !== current) fail(409, 'The schedule, session details or attendance changed.');
  return applySkip(tx, c, now, slot, actor, skipped);
}

export function campaignRoutes(router, db) {
  const route = (method, path, handler) =>
    router[method](`/campaigns/:id${path}`, async (req, res) => {
      res.json(
        await campaignTx(
          db,
          v.parse(v.uuid, req.params.id),
          (c) => access(req, c),
          (tx, c, now) => handler(req, tx, c, now),
        ),
      );
    });
  const requireAdmin = (req) => {
    if (!req.admin) fail(403, 'Superadmin access required');
  };
  const getSlot = async (req, tx, c, includeCancelled = false) => {
    const slot = await tx.slot.findFirst({
      where: { id: v.parse(v.uuid, req.params.slot), campaignId: c.id, ...(includeCancelled ? {} : { cancelled: false }) },
    });
    if (!slot) fail(404, 'Session not found');
    return slot;
  };
  router.get('/campaigns', async (req, res) => {
    const now = new Date();
    const upcoming = { startsAt: { gt: now }, skipped: false, cancelled: false };
    const campaigns = await db.campaign.findMany({
      where: req.admin ? {} : { gmId: req.actor },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        shortName: true,
        system: true,
        description: true,
        status: true,
        cast: { where: { isGm: true, retired: false }, select: { discordName: true } },
        rules: {
          orderBy: { effective: 'desc' },
          select: {
            effective: true, firstDate: true, timezone: true, localTime: true,
            honorsDst: true, pattern: true, ordinal: true,
          },
        },
        slots: {
          where: upcoming,
          orderBy: slotOrder,
          take: 1,
          include: slotInclude,
        },
      },
    });
    // Only cards led by an extra game need a separate lookup for the regular date.
    const extraIds = campaigns.filter(({ slots }) => slots[0]?.extra).map((c) => c.id);
    const regular = extraIds.length ? await db.campaign.findMany({
      where: { id: { in: extraIds } },
      select: {
        id: true,
        slots: {
          where: { ...upcoming, extra: false },
          orderBy: slotOrder,
          take: 1,
          select: { date: true },
        },
      },
    }) : [];
    const dates = new Map(regular.map((c) => [c.id, c.slots[0]?.date]));
    res.json(
      campaigns.map(({ cast, rules, slots: [next], ...c }) => ({
        ...c,
        gm: cast[0]?.discordName,
        recurrence: recurrenceSummary(rules, next?.extra ? dates.get(c.id) : next?.date, now, req.session.account.timezone),
        next: next && slotView(next),
      })),
    );
  });
  router.post('/campaigns', adminOnly, async (req, res) => {
    const { rule, gmName, settings, ...data } = v.parse(createSchema, req.body);
    const id = await db.$transaction(
      async (tx) => {
        await checkSettings(tx, settings, data.status);
        const handle = (await tx.account.findUnique({ where: { id: data.gmId } }))?.handle ?? gmName;
        const c = await tx.campaign.create({
          data: {
            ...data,
            settings,
            cast: { create: gmData(data.gmId, handle) },
            rules: { create: rule },
          },
        });
        const now = new Date();
        await checkRule(tx, c, rule, now, false);
        await reconcile(tx, c, now);
        await audit(tx, c, req.actor, 'campaign.created', { ...data, gmName: handle, rule });
        return c.id;
      },
      { timeout: 20000, isolationLevel: 'ReadCommitted' },
    );
    res.status(201).json({ id });
  });
  route('get', '', async (req, tx, c, now) => {
    if (c.status !== 'ended') await reconcile(tx, c, now);
    const where = { campaignId: c.id, cancelled: false };
    const latest = await tx.slot.findFirst({
      where: { ...where, startsAt: { lte: now } },
      orderBy: reverseSlotOrder,
      include: slotInclude,
    });
    const { rows } = await upcomingPage(tx, where, now, 0, 4);
    const view = (row) => campaignSlotView(c, now, row, latest?.id);
    const upcoming = rows.map(view);
    const cast = await tx.castMember.findMany({ where: { campaignId: c.id }, orderBy: castOrder });
    const { settings, gmId, ...safe } = c;
    return {
      ...safe,
      cast,
      latest: latest && view(latest),
      next: upcoming.filter((row) => !row.skipped),
      ...(upcoming.some((row) => row.skipped) && { upcoming }),
      ...(req.query.around !== undefined
        ? { focus: await slotFocus(tx, c, now, req.query.around, latest?.id) }
        : {}),
      ...(req.admin
        ? {
            settings: v.settingsView(settings),
            gmId,
            canChangeStartNumber: await canChangeStartNumber(tx, c, now),
            rules: await tx.rule.findMany({ where: { campaignId: c.id }, orderBy: { effective: 'desc' } }),
          }
        : {}),
    };
  });
  route('patch', '', async (req, tx, c, now) => {
    requireAdmin(req);
    const { gmName, settings, rule, ...data } = v.parse(updateSchema, req.body);
    if (c.status !== 'setup' && data.status === 'setup')
      fail(409, 'A launched campaign cannot return to setup');
    if (c.status === 'ended' && data.status !== 'ended') fail(409, 'An archived campaign cannot be reopened');
    if (
      data.startNumber !== undefined &&
      data.startNumber !== c.startNumber &&
      !(await canChangeStartNumber(tx, c, now))
    ) {
      fail(409, 'The starting session number is locked to protect the existing schedule and session history.');
    }
    await checkSettings(tx, settings ?? c.settings, data.status, c.id, settings !== undefined);
    if (rule) await saveRule(tx, c, rule, now, req.actor);
    const handle = (await tx.account.findUnique({ where: { id: data.gmId } }))?.handle ?? gmName;
    const currentGm = await tx.castMember.findFirst({ where: { campaignId: c.id, isGm: true, retired: false } });
    if (data.gmId !== c.gmId) {
      const gm = gmData(data.gmId, handle);
      await checkCast(tx, c.id, gm, currentGm?.id);
      await tx.castMember.updateMany({
        where: { campaignId: c.id, isGm: true, retired: false },
        data: { retired: true },
      });
      await tx.castMember.create({ data: { campaignId: c.id, ...gm } });
    } else if (currentGm && handle !== currentGm.discordName) {
      await checkCast(tx, c.id, { discordName: handle, discordId: c.gmId }, currentGm.id);
      await tx.castMember.update({ where: { id: currentGm.id }, data: { discordName: handle } });
    }
    const updated = await tx.campaign.update({ where: { id: c.id }, data: { ...data, settings } });
    if (rule || updated.status !== 'ended' || updated.startNumber !== c.startNumber)
      await reconcile(tx, updated, now, { revise: Boolean(rule) });
    if (settings) await audit(tx, c, req.actor, 'settings.saved');
    await audit(tx, c, req.actor, 'campaign.updated', { ...data, gmName: handle });
    return { ok: true };
  });
  route('put', '/rule', async (req, tx, c, now) => {
    requireAdmin(req);
    await saveRule(tx, c, v.parse(v.rule, req.body), now, req.actor);
    await reconcile(tx, c, now, { revise: true });
    return { ok: true };
  });
  route('put', '/settings', async (req, tx, c) => {
    requireAdmin(req);
    const settings = v.parse(v.settings, req.body);
    await checkSettings(tx, settings, c.status, c.id);
    await tx.campaign.update({ where: { id: c.id }, data: { settings } });
    await audit(tx, c, req.actor, 'settings.saved');
    return { ok: true };
  });
  route('post', '/cast', async (req, tx, c) => {
    editable(c);
    const data = v.parse(v.cast, req.body);
    await checkCast(tx, c.id, data);
    const row = await tx.castMember.create({
      data: { ...data, realName: data.realName || data.discordName, campaignId: c.id },
    });
    await audit(tx, c, req.session.accountId, 'cast.added', { id: row.id, name: row.discordName }, req.session.actingAs);
    return row;
  });
  route('patch', '/cast/:member', async (req, tx, c, now) => {
    editable(c);
    const member = await tx.castMember.findFirst({
      where: { id: v.parse(v.uuid, req.params.member), campaignId: c.id },
    });
    if (!member) fail(404, 'Cast member not found');
    let data;
    if (member.isGm) {
      if (member.retired) fail(409, 'Retired GM is historical');
      const { realName } = v.parse(
        z.strictObject({ realName: v.name(120), characterName: z.literal(member.characterName).optional() }),
        req.body,
      );
      data = { realName };
    } else {
      data = v.parse(v.cast.extend({ retired: z.boolean() }), req.body);
      data.realName ||= data.discordName;
      if (data.discordId === undefined) data.discordId = member.discordId;
      if (!data.retired) await checkCast(tx, c.id, data, member.id);
      // Do not transfer a previous player's future private reasons to a new identity.
      if (data.discordId !== member.discordId || (data.retired && !member.retired)) {
        const slots = await tx.slot.findMany({
          where: { campaignId: c.id, startsAt: { gt: now } }, select: { id: true },
        });
        await tx.absence.deleteMany({ where: { castId: member.id, slotId: { in: slots.map(s => s.id) } } });
      }
    }
    const row = await tx.castMember.update({ where: { id: member.id }, data });
    await audit(tx, c, req.session.accountId, 'cast.updated', {
      id: row.id,
      name: row.discordName,
      retired: row.retired,
    }, req.session.actingAs);
    return row;
  });
  route('get', '/slots', async (req, tx, c, now) => {
    const { offset, limit } = v.parse(pageSchema, req.query);
    const type = v.parse(z.enum(['upcoming', 'started', 'skipped']).default('upcoming'), req.query.type);
    const inline = v.parse(z.enum(['true', 'false']).optional(), req.query.inline);
    if (c.status !== 'ended') await reconcile(tx, c, now);
    const where = { campaignId: c.id, cancelled: false };
    const latest = await tx.slot.findFirst({
      where: { ...where, startsAt: { lte: now } },
      orderBy: reverseSlotOrder,
      select: { id: true },
    });
    const view = (row) => campaignSlotView(c, now, row, latest?.id);
    if (type === 'skipped' || (type === 'upcoming' && inline === 'true')) {
      const page = type === 'skipped' ? skippedPage : upcomingPage;
      const { rows, more } = await page(tx, where, now, offset, limit);
      return { rows: rows.map(view), more };
    }
    const slots = await tx.slot.findMany({
      where: { ...where, skipped: false, startsAt: type === 'started' ? { lte: now } : { gt: now } },
      orderBy: type === 'upcoming' ? slotOrder : reverseSlotOrder,
      skip: offset,
      take: limit + 1,
      include: slotInclude,
    });
    return { rows: slots.slice(0, limit).map(view), more: slots.length > limit };
  });
  route('post', '/slots', async (req, tx, c, now) => {
    editable(c);
    const { startsAt, duration, sessionZero } = v.parse(
      z.strictObject({ startsAt: v.instant, duration: v.duration, sessionZero: z.boolean().default(false) }),
      req.body,
    );
    if (
      sessionZero &&
      (c.startNumber !== 1 || (await tx.slot.count({ where: { campaignId: c.id, sessionZero: true } })))
    )
      fail(409, 'An extra Session 0 is available once for campaigns starting at Session 1');
    if (startsAt <= now) fail(409, 'Extra slots must be in the future');
    const rules = await tx.rule.findMany({ where: { campaignId: c.id }, orderBy: { effective: 'desc' } });
    const rule = rules.find((r) => localDate(startsAt, r.timezone) >= r.effective) ?? rules.at(-1);
    const date = v.parse(v.date, localDate(startsAt, rule.timezone));
    if (date > horizon(now, rule.timezone)) fail(400, 'Extra date must be within twelve months');
    await reconcile(tx, c, now);
    const existing = await tx.slot.findUnique({ where: { campaignId_date: { campaignId: c.id, date } } });
    if (existing && (!existing.cancelled || existing.startsAt <= now || locked(existing)))
      fail(409, 'That campaign date already has a slot');
    if (await tx.slot.count({ where: { campaignId: c.id, startsAt, cancelled: false } }))
      fail(409, 'That instant already has a slot');
    const data = {
      startsAt,
      duration,
      date,
      timezone: rule.timezone,
      extra: true,
      sessionZero,
      cancelled: false,
      skipped: false,
      timeOverride: startsAt,
      durationOverride: duration,
    };
    const row = existing
      ? await tx.slot.update({ where: { id: existing.id }, data })
      : await tx.slot.create({ data: { ...data, campaignId: c.id } });
    await renumber(tx, c, now);
    await audit(tx, c, req.session.accountId, 'slot.added', {
      id: row.id,
      date,
      startsAt: startsAt.toISOString(),
      duration,
    }, req.session.actingAs);
    return { id: row.id };
  });
  route('patch', '/slots/:slot', async (req, tx, c, now) => {
    editable(c);
    const slot = await getSlot(req, tx, c);
    if (slot.startsAt <= now || locked(slot))
      fail(409, 'Only unprocessed future times or durations can change');
    const patch = v.parse(
      z
        .strictObject({ startsAt: v.instant.optional(), duration: v.duration.optional() })
        .refine((p) => Object.keys(p).length),
      req.body,
    );
    const timezone = req.session.account.timezone;
    if (
      patch.startsAt &&
      (patch.startsAt <= now ||
        localDate(patch.startsAt, timezone) !== localDate(slot.startsAt, timezone) ||
        localDate(patch.startsAt, slot.timezone) !== localDate(slot.startsAt, slot.timezone))
    )
      fail(409, 'The date must remain unchanged in both display and campaign zones');
    await tx.slot.update({
      where: { id: slot.id },
      data: {
        ...patch,
        ...(patch.startsAt ? { timeOverride: patch.startsAt } : {}),
        ...(patch.duration ? { durationOverride: patch.duration } : {}),
      },
    });
    await renumber(tx, c, now);
    await audit(tx, c, req.session.accountId, 'slot.updated', {
      id: slot.id,
      ...(patch.duration ? { previousDuration: slot.duration, duration: patch.duration } : {}),
      ...(patch.startsAt
        ? { previousStartsAt: slot.startsAt.toISOString(), startsAt: patch.startsAt.toISOString() }
        : {}),
    }, req.session.actingAs);
    return { ok: true };
  });
  route('get', '/slots/:slot/restore-preview', async (req, tx, c, now) => {
    editable(c);
    const slot = await getSlot(req, tx, c);
    const slots = await tx.slot.findMany({ where: { campaignId: c.id } });
    assertSkippable(slots, slot, now);
    return restorePreview(tx, c, now, slot, slots);
  });
  route('put', '/slots/:slot/skip', async (req, tx, c, now) => {
    editable(c);
    const { skipped, revision } = v.parse(
      z
        .strictObject({ skipped: z.boolean(), revision: z.string().min(1).max(128).optional() })
        .refine((body) => !body.skipped || body.revision === undefined, 'Revision is only valid for restoration'),
      req.body,
    );
    const slot = await getSlot(req, tx, c, revision !== undefined);
    const slots = await tx.slot.findMany({ where: { campaignId: c.id } });
    assertSkippable(slots, slot, now);
    if (
      revision !== undefined &&
      (!slot.skipped || revision !== (await restorePreview(tx, c, now, slot, slots)).revision)
    ) {
      fail(409, 'The schedule or session details changed.');
    }
    await applySkip(tx, c, now, slot, req.actor, skipped, req.session.accountId, req.session.actingAs);
    return { ok: true };
  });
  route('patch', '/content/:number', async (req, tx, c) => {
    editable(c);
    const number = Number(v.parse(z.string().regex(/^(0|[1-9]\d{0,9})$/), req.params.number));
    if (number > 2147483647) fail(400, 'Session number is out of range');
    const data = v.parse(v.content, req.body);
    const row = await tx.content.findUnique({
      where: { campaignId_number: { campaignId: c.id, number } },
      include: { slot: { select: { processStatus: true } } },
    });
    if (!row) fail(404, 'Content not found');
    if (row.slot?.processStatus === 'processing') fail(409, 'This session’s content is temporarily locked');
    await tx.content.update({
      where: { campaignId_number: { campaignId: c.id, number } },
      data: {
        ...data,
        titleManual: data.title === undefined ? undefined : true,
        teaserManual: data.teaser === undefined ? undefined : true,
      },
    });
    await audit(tx, c, req.session.accountId, 'content.edited', {
      number,
      before: Object.fromEntries(Object.keys(data).map((key) => [key, row[key]])),
      after: data,
    }, req.session.actingAs);
    return { ok: true };
  });
  route('get', '/audit', async (req, tx, c) => {
    requireAdmin(req);
    const { offset, limit } = v.parse(pageSchema, req.query);
    const rows = await tx.audit.findMany({
      where: { campaignId: c.id },
      orderBy: [{ at: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: limit + 1,
    });
    return { rows: rows.slice(0, limit), more: rows.length > limit };
  });
}
