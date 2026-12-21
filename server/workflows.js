import { z } from 'zod';
import { Temporal as T } from '@js-temporal/polyfill';
import * as v from './input.js';
import { digest, token } from './auth.js';
import { adminOnly, audit, campaignTx, fail, slotOrder, slotView } from './campaigns.js';
import { automationPatch, horizon, localDate, reconcile } from './schedule.js';

const keyInput = z.strictObject({
  label: v.name(100),
  scopes: z
    .array(z.enum(v.scopes))
    .min(1)
    .max(v.scopes.length)
    .refine((a) => new Set(a).size === a.length, 'Duplicate scopes'),
});
const keyView = { id: true, label: true, scopes: true, createdAt: true, revokedAt: true };
const processingView = (s) => ({
  id: s.id,
  campaignId: s.campaignId,
  startsAt: s.startsAt,
  number: s.number,
  processStatus: s.processStatus,
  reason: s.reason,
  lastError: s.lastError,
  attempts: s.attempts,
  processUpdatedAt: s.processUpdatedAt,
  retryRequestedAt: s.retryRequestedAt,
  retryClaimedAt: s.retryClaimedAt,
});
const slotById = async (tx, c, id) => {
  const slot = await tx.slot.findFirst({ where: { id, campaignId: c.id, cancelled: false, skipped: false } });
  if (!slot) fail(404, 'Session not found');
  return slot;
};
const issue = async (tx, data) => {
  const key = `gms_${token()}`;
  const record = await tx.apiKey.create({ data: { ...data, hash: digest(key) }, select: keyView });
  return { ...record, key };
};
const pendingRetry = (row) => row.retryRequestedAt && !row.retryClaimedAt;
const canProcess = (campaign, slot, now) => {
  if (campaign.status !== 'active' || campaign.settings.mode === 'off')
    fail(409, 'Processing disabled for campaign');
  if (slot.startsAt > now || slot.number === null) fail(409, 'Session has not started');
};
async function begin(tx, c, s, actor, now, retry) {
  canProcess(c, s, now);
  const row = await tx.slot.update({
    where: { id: s.id },
    data: {
      processStatus: 'processing',
      attempts: { increment: 1 },
      processUpdatedAt: now,
      progressSequence: null,
      progressStage: null,
      progressState: null,
      ...(retry ? { retryClaimedAt: now } : {}),
    },
  });
  await audit(tx, c, actor, retry ? 'processing.claimed' : 'processing.started', {
    id: s.id,
    attempt: row.attempts,
  });
  return processingView(row);
}
export function adminRoutes(router, db, config) {
  router.use('/admin', adminOnly);
  router.get('/admin/calendar', async (req, res) => {
    const zone = req.session.account.timezone;
    const now = new Date();
    const today = localDate(now, zone);
    const maxDate = horizon(now, zone);
    const anchor = v.parse(z.iso.date().optional(), req.query.date) ?? today;
    if (anchor > maxDate) fail(400, 'Calendar date out of bounds');

    // Archiving stops expansion but leaves previously generated future dates in storage.
    const archived = await db.campaign.findMany({
      where: { status: 'ended' },
      select: {
        id: true,
        audit: {
          where: { action: 'campaign.updated', detail: { path: ['status'], equals: 'ended' } },
          orderBy: { at: 'asc' }, take: 1, select: { at: true },
        },
      },
    });
    const where = {
      cancelled: false,
      OR: [
        { campaign: { status: { not: 'ended' } } },
        ...archived.map(({ id, audit }) => ({ campaignId: id, startsAt: { lte: audit[0]?.at ?? now } })),
      ],
    };
    const first = await db.slot.findFirst({ where, orderBy: slotOrder, select: { startsAt: true } });
    const earliest = first ? localDate(first.startsAt, zone) : today;
    const minDate = earliest < today ? earliest : today;
    if (anchor < minDate) fail(400, 'Calendar date out of bounds');

    const day = T.PlainDate.from(anchor);
    const monday = day.subtract({ days: day.dayOfWeek - 1 });
    const startOfDay = (date) => date.toZonedDateTime(zone).epochMilliseconds;
    const start = startOfDay(monday);
    const horizonEnd = startOfDay(T.PlainDate.from(maxDate).add({ days: 1 }));
    const end = Math.min(startOfDay(monday.add({ days: 7 })), horizonEnd);
    const minute = 60_000;
    // Include overnight sessions from the preceding 24 hours (maximum slot duration).
    const slots = await db.slot.findMany({
      where: { ...where, startsAt: { gt: new Date(start - 1440 * minute), lt: new Date(end) } },
      orderBy: [...slotOrder, { id: 'asc' }],
      select: {
        id: true, campaignId: true, startsAt: true, duration: true, number: true, skipped: true, extra: true,
        content: { select: { title: true, teaser: true } },
        campaign: { select: {
          name: true, status: true, gmId: true,
          cast: { where: { isGm: true, retired: false }, take: 1, select: { discordName: true } },
        } },
      },
    });
    const rows = slots
      .filter((s) => +s.startsAt + s.duration * minute > start)
      .map(({ campaign, content, ...slot }) => ({
        ...slot,
        name: campaign.name,
        status: campaign.status,
        gm: campaign.cast[0]?.discordName ?? campaign.gmId,
        title: content?.title ?? '',
        teaser: content?.teaser ?? '',
      }));
    res.json({ today, minDate, maxDate, monday: monday.toString(), rows });
  });
  router.get('/admin/discord-channels/:guild', async (req, res) => {
    const guild = v.parse(v.snowflake, req.params.guild);
    if (!config.botToken) fail(404, 'Bot lookup is not configured; enter channel IDs manually');
    try {
      const response = await fetch(`https://discord.com/api/v10/guilds/${guild}/channels`, {
        headers: { Authorization: `Bot ${config.botToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('Lookup failed');
      const rows = await response.json();
      res.json(
        rows
          .filter(
            (row) =>
              [0, 2, 5, 13, 15, 16].includes(row.type) &&
              v.snowflake.safeParse(row.id).success &&
              typeof row.name === 'string',
          )
          .map(({ id, name, type }) => ({ id, name, type }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    } catch {
      fail(502, 'Could not load guild channels; check bot access or enter IDs manually');
    }
  });
  router.get('/admin/keys', async (req, res) =>
    res.json(await db.apiKey.findMany({ select: keyView, orderBy: { createdAt: 'desc' } })),
  );
  router.post('/admin/keys', async (req, res) =>
    res.status(201).json(await issue(db, v.parse(keyInput, req.body))),
  );
  router.post('/admin/keys/:id/rotate', async (req, res) => {
    const id = v.parse(v.uuid, req.params.id);
    res.status(201).json(
      await db.$transaction(async (tx) => {
        const old = await tx.apiKey.findUnique({ where: { id }, select: keyView });
        if (
          !old ||
          old.revokedAt ||
          !(await tx.apiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } }))
            .count
        )
          fail(404, 'Active key not found');
        return issue(tx, { label: old.label, scopes: old.scopes });
      }),
    );
  });
  router.delete('/admin/keys/:id', async (req, res) => {
    const id = v.parse(v.uuid, req.params.id);
    if (
      !(await db.apiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } })).count
    )
      fail(404, 'Active key not found');
    res.sendStatus(204);
  });
  router.get('/admin/processing', async (req, res) => {
    const status = v.parse(
      z.enum(['failed', 'processing', 'succeeded', 'pending']).default('failed'),
      req.query.status,
    );
    const offset = v.parse(z.coerce.number().int().min(0).max(100000).default(0), req.query.offset);
    const rows = await db.slot.findMany({
      where: { processStatus: status, cancelled: false, skipped: false, startsAt: { lte: new Date() } },
      orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: 51,
      include: { campaign: { select: { name: true, status: true, settings: true } } },
    });
    res.json({
      rows: rows
        .slice(0, 50)
        .map((row) => ({
          ...processingView(row),
          progressStage: row.progressStage,
          progressState: row.progressState,
          campaignName: row.campaign.name,
          canRetry:
            status === 'failed' &&
            row.campaign.status === 'active' &&
            row.campaign.settings.mode !== 'off' &&
            !pendingRetry(row),
        })),
      more: rows.length > 50,
    });
  });
  router.post('/admin/processing/:id/retry', async (req, res) => {
    const id = v.parse(v.uuid, req.params.id);
    const ref = await db.slot.findUnique({ where: { id }, select: { campaignId: true } });
    if (!ref) fail(404, 'Session not found');
    res.json(
      await campaignTx(
        db,
        ref.campaignId,
        () => true,
        async (tx, c, now) => {
          const slot = await slotById(tx, c, id);
          canProcess(c, slot, now);
          if (slot.processStatus !== 'failed' || pendingRetry(slot))
            fail(409, 'Only a failed session with no outstanding request can retry');
          const row = await tx.slot.update({
            where: { id },
            data: { retryRequestedAt: now, retryClaimedAt: null },
          });
          await audit(tx, c, req.actor, 'processing.retry', { id });
          return processingView(row);
        },
      ),
    );
  });
}

export const scoped = (db, scope) => async (req, res, next) => {
  const raw = /^Bearer (gms_[\w-]{43})$/.exec(req.get('authorization') || '')?.[1];
  const key = raw && (await db.apiKey.findUnique({ where: { hash: digest(raw) } }));
  if (!key || key.revokedAt) fail(401, 'Valid API bearer key required');
  if (!key.scopes.includes(scope)) fail(403, `Missing ${scope} scope`);
  req.actor = `key:${key.id}`;
  next();
};

export function workflowRoutes(router, db) {
  const route = (method, path, scope, handler, authorize = () => true) =>
    router[method](`/campaigns/:id${path}`, scoped(db, scope), async (req, res) => {
      res.json(
        await campaignTx(db, v.parse(v.uuid, req.params.id), authorize, (tx, c, now) =>
          handler(req, tx, c, now),
        ),
      );
    });
  const active = (c) => c.status === 'active';
  const routing = ({ guildId, schedulingChannelId }) => ({ guildId, schedulingChannelId });
  const publicCampaign = (c) => ({
    id: c.id,
    name: c.name,
    titlePrefix: c.settings.titlePrefix ?? '',
    shortName: c.shortName,
    system: c.system,
    status: c.status,
    routing: routing(c.settings),
  });
  router.get('/schedule', scoped(db, 'schedule:read'), async (req, res) =>
    res.json(
      (await db.campaign.findMany({ where: { status: 'active' }, orderBy: { name: 'asc' } })).map(
        publicCampaign,
      ),
    ),
  );
  route(
    'get',
    '/schedule',
    'schedule:read',
    async (req, tx, c, now) => {
      await reconcile(tx, c, now);
      const rows = await tx.slot.findMany({
        where: { campaignId: c.id, startsAt: { gt: now }, skipped: false, cancelled: false },
        orderBy: slotOrder,
        include: { content: true },
      });
      return {
        ...publicCampaign(c),
        sessions: rows.map((s) => ({
          id: s.id,
          number: s.number,
          startsAt: s.startsAt,
          duration: s.duration,
          title: s.content.title,
          teaser: s.content.teaser,
        })),
      };
    },
    active,
  );
  router.get('/campaigns', scoped(db, 'workflow:read'), async (req, res) => {
    res.json(
      await db.campaign.findMany({
        orderBy: { name: 'asc' },
        select: { id: true, name: true, status: true },
      }),
    );
  });
  route('get', '/workflow', 'workflow:read', async (req, tx, c) => {
    if (!v.obsidianFolder.safeParse(c.settings.obsidianFolder).success)
      fail(409, 'Invalid Obsidian folder in campaign settings');
    return {
      ...publicCampaign(c),
      settings: v.settingsView(c.settings),
      description: c.description,
      startNumber: c.startNumber,
      rules: await tx.rule.findMany({ where: { campaignId: c.id }, orderBy: { effective: 'desc' } }),
      cast: await tx.castMember.findMany({
        where: { campaignId: c.id },
        orderBy: [{ retired: 'asc' }, { isGm: 'desc' }, { discordName: 'asc' }],
      }),
    };
  });
  route('get', '/sessions', 'workflow:read', async (req, tx, c, now) => {
    const offset = v.parse(z.coerce.number().int().min(0).max(100000).default(0), req.query.offset);
    if (c.status !== 'ended') await reconcile(tx, c, now);
    const rows = await tx.slot.findMany({
      where: { campaignId: c.id, cancelled: false },
      orderBy: [{ startsAt: 'desc' }, { date: 'desc' }],
      skip: offset,
      take: 101,
      include: { content: true },
    });
    return {
      rows: rows.slice(0, 100).map((s) => ({
        ...slotView(s),
        processing: {
          status: s.processStatus,
          attempts: s.attempts,
          processUpdatedAt: s.processUpdatedAt,
          reason: s.reason,
          lastError: s.lastError,
          retryRequestedAt: s.retryRequestedAt,
          retryClaimedAt: s.retryClaimedAt,
        },
      })),
      more: rows.length > 100,
    };
  });
  route('post', '/sessions/:slot/processing/start', 'processing:write', async (req, tx, c, now) => {
    const s = await slotById(tx, c, v.parse(v.uuid, req.params.slot));
    if (s.processStatus !== 'pending' || s.attempts)
      fail(409, 'Session already attempted; failures require an admin retry');
    return begin(tx, c, s, req.actor, now, false);
  });
  route('put', '/sessions/:slot/processing/progress', 'processing:write', async (req, tx, c, now) => {
    const update = v.parse(v.processingProgress, req.body);
    const s = await slotById(tx, c, v.parse(v.uuid, req.params.slot));
    if (s.processStatus !== 'processing' || s.attempts !== update.attempt)
      fail(409, 'No matching in-progress attempt');
    if (s.progressSequence !== null && update.sequence <= s.progressSequence)
      fail(409, 'Progress sequence must increase');
    await tx.slot.update({
      where: { id: s.id },
      data: {
        progressSequence: update.sequence,
        progressStage: update.stage,
        progressState: update.state,
        processUpdatedAt: now,
      },
    });
    return update;
  });
  route('put', '/sessions/:slot/processing/result', 'processing:write', async (req, tx, c, now) => {
    const s = await slotById(tx, c, v.parse(v.uuid, req.params.slot));
    const { attempt, status, reason, lastError } = v.parse(
      z
        .strictObject({
          attempt: z.number().int().positive(),
          status: z.enum(['succeeded', 'failed']),
          reason: v.text(1000).default(''),
          lastError: v.text(4000).default(''),
        })
        .refine(
          (p) => (p.status === 'failed' ? Boolean(p.reason || p.lastError) : !p.lastError),
          'Failures require an error or reason; success cannot include an error',
        ),
      req.body,
    );
    if (s.processStatus !== 'processing' || s.attempts !== attempt)
      fail(409, 'No matching in-progress attempt');
    const result = await tx.slot.update({
      where: { id: s.id },
      data: {
        processStatus: status,
        reason: reason || null,
        lastError: lastError || null,
        processUpdatedAt: now,
      },
    });
    await audit(tx, c, req.actor, 'processing.result', { id: s.id, attempt, status });
    return processingView(result);
  });
  router.post('/processing/retries/claim', scoped(db, 'processing:write'), async (req, res) => {
    const stale = new Date();
    const candidates = await db.slot.findMany({
      where: {
        processStatus: 'failed',
        retryRequestedAt: { not: null },
        retryClaimedAt: null,
        campaign: {
          status: 'active',
          OR: ['full', 'recording-cleanup-only'].map((mode) => ({
            settings: { path: ['mode'], equals: mode },
          })),
        },
        startsAt: { lte: stale },
        cancelled: false,
        skipped: false,
      },
      orderBy: [{ retryRequestedAt: 'asc' }, { id: 'asc' }],
      take: 20,
    });
    for (const candidate of candidates) {
      const row = await campaignTx(
        db,
        candidate.campaignId,
        () => true,
        async (tx, c, now) => {
          const s = await slotById(tx, c, candidate.id);
          if (!active(c) || c.settings.mode === 'off' || s.processStatus !== 'failed' || !pendingRetry(s))
            return null;
          return begin(tx, c, s, req.actor, now, true);
        },
      );
      if (row) return res.json(row);
    }
    res.sendStatus(204);
  });
  route(
    'patch',
    '/next-content',
    'content:write',
    async (req, tx, c, now) => {
      const { slotId, number, title, teaser } = v.parse(
        z
          .strictObject({
            slotId: v.uuid,
            number: z.number().int().nonnegative(),
            title: v.text(160).optional(),
            teaser: v.text(4000).optional(),
          })
          .refine((p) => p.title !== undefined || p.teaser !== undefined, 'Supply title or teaser'),
        req.body,
      );
      await reconcile(tx, c, now);
      const row = await tx.slot.findFirst({
        where: { campaignId: c.id, startsAt: { gt: now }, cancelled: false, skipped: false },
        orderBy: slotOrder,
        include: { content: true },
      });
      if (!row || row.id !== slotId || row.number !== number)
        fail(409, 'Next session changed; reload schedule');
      const data = automationPatch(c.settings, row.content, { title, teaser });
      if (Object.keys(data).length) {
        await tx.content.update({
          where: { campaignId_number: { campaignId: c.id, number: row.number } },
          data,
        });
        await audit(tx, c, req.actor, 'content.automated', { number: row.number, fields: Object.keys(data) });
      }
      return { number: row.number, updated: Object.keys(data) };
    },
    active,
  );
}
