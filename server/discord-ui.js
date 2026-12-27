import { z } from 'zod';
import { adminOnly, audit, campaignTx, fail } from './campaigns.js';
import { change } from './attendance.js';
import { rateLimit } from './auth.js';
import { testDM } from './delivery.js';
import { parse, snowflake, text, uuid, zone } from './input.js';

const preferenceSchema = z.strictObject({ enabled: z.boolean() });
const guildSchema = z.strictObject({ guildId: snowflake, channelId: snowflake, timezone: zone, hour: z.number().int().min(0).max(23) });
const changeSchema = z.strictObject({ out: z.boolean(), reason: text(180).optional(), private: z.boolean().optional(), edit: z.boolean().optional(), castId: uuid.optional() });
const castWhere = { retired: false, isGm: false };
const canManage = (req, c) => !req.playerOnly && (req.admin || c.gmId === req.actor);
const ownCast = (req, cast) => cast.find((p) => p.discordId === req.actor);
const future = (now) => ({ cancelled: false, startsAt: { gt: now } });
const playerFields = { id: true, discordId: true, discordName: true };
const configured = (config) => Boolean(config.botToken && config.publicKey);
const preferenceView = (config, row) => ({
  enabled: row?.enabled ?? false, failed: row?.failed ?? false,
  configured: configured(config),
});

export function discordUiRoutes(router, db, config) {
  const limitTestDM = rateLimit(1);
  router.get('/notifications', async (req, res) => {
    if (req.playerOnly) fail(403, 'GM access required');
    const row = await db.discordPreference.findUnique({ where: { accountId: req.actor } });
    res.json(preferenceView(config, row));
  });
  router.post('/notifications', async (req, res) => {
    if (req.playerOnly) fail(403, 'GM access required');
    const { enabled } = parse(preferenceSchema, req.body);
    // ponytail: per-process account limit, share limiter before running replicas.
    // Keep the limit independent of preferences so opt-out cannot reset it.
    if (enabled && configured(config)) limitTestDM({ ip: req.actor }, res, () => {});
    const enabledAt = enabled ? new Date() : null;
    const failed = enabled && (!configured(config) || !(await testDM(config, req.actor)));
    const data = { enabled, failed, enabledAt };
    const save = (tx) => tx.discordPreference.upsert({
      where: { accountId: req.actor }, create: { accountId: req.actor, ...data }, update: data,
    });
    const row = req.session.actingAs
      ? await db.$transaction(async (tx) => {
        const row = await save(tx);
        await tx.actingEvent.create({
          data: { actor: req.session.accountId, actingAs: req.session.actingAs, action: 'preference.updated' },
        });
        return row;
      })
      : await save(db);
    res.json(preferenceView(config, row));
  });

  router.get('/admin/discord', adminOnly, async (req, res) => {
    res.json(await db.discordGuild.findMany({ orderBy: { guildId: 'asc' } }));
  });
  router.put('/admin/discord', adminOnly, async (req, res) => {
    const data = parse(guildSchema, req.body);
    const row = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('gm-scheduler:active-settings'), 0)`;
      const conflict = await tx.campaign.findFirst({ where: { settings: { path: ['schedulingChannelId'], equals: data.channelId } }, select: { id: true } });
      if (conflict) fail(409, 'Discord global channel cannot be a campaign scheduling channel');
      if (await tx.discordGuild.findFirst({ where: { channelId: data.channelId, guildId: { not: data.guildId } } }))
        fail(409, 'Discord global channel already used by another guild');
      return tx.discordGuild.upsert({ where: { guildId: data.guildId }, create: data, update: data });
    }, { isolationLevel: 'ReadCommitted' });
    res.json(row);
  });

  router.get('/attendance', async (req, res) => {
    const where = { status: 'active', ...(req.admin ? {} : { OR: [
      ...(!req.playerOnly ? [{ gmId: req.actor }] : []),
      { cast: { some: { ...castWhere, discordId: req.actor } } },
    ] }) };
    const campaigns = await db.campaign.findMany({ where, select: { id: true } });
    const rows = [];
    // Read under the same campaign lock used for roster/slot edits, so private
    // reasons cannot escape via a stale assignment from the initial list.
    for (const { id } of campaigns) {
      const result = await campaignTx(db, id, () => true, async (tx, c, now) => {
        if (c.status !== 'active') return [];
        const cast = await tx.castMember.findMany({ where: { campaignId: id, ...castWhere }, select: playerFields, orderBy: { discordName: 'asc' } });
        const gm = canManage(req, c), own = ownCast(req, cast);
        if (!gm && !own) return [];
        const slots = await tx.slot.findMany({ where: { campaignId: id, ...future(now) }, include: { content: true }, orderBy: { startsAt: 'asc' } });
        const players = cast.map(({ id: castId, discordName: name }) => ({ castId, name }));
        const names = new Map(players.map(p => [p.castId, p.name]));
        const absences = await tx.absence.findMany({ where: { slotId: { in: slots.map(s => s.id) }, castId: { in: cast.map(p => p.id) } }, orderBy: { castId: 'asc' } });
        const bySlot = Map.groupBy(absences, a => a.slotId);
        const list = [];
        for (const slot of slots) {
          const out = bySlot.get(slot.id) ?? [];
          list.push({ campaignId: id, campaignName: c.name, slotId: slot.id, startsAt: slot.startsAt,
            skipped: slot.skipped, number: slot.number, title: slot.content?.title ?? '', count: players.length - out.length, total: players.length, gm,
            castId: own?.id ?? null, players,
            out: out.map(({ castId, reason, private: hidden }) => ({ castId, name: names.get(castId),
              reason: hidden && !gm && castId !== own?.id ? '' : reason,
              private: hidden && (gm || castId === own?.id),
            })),
          });
        }
        return list;
      });
      rows.push(...result);
    }
    res.json(rows.sort((a, b) => a.startsAt - b.startsAt || a.slotId.localeCompare(b.slotId)));
  });

  router.put('/attendance/:slotId', async (req, res) => {
    const id = parse(uuid, req.params.slotId);
    const data = parse(changeSchema, req.body);
    const target = await db.slot.findUnique({ where: { id }, select: { campaignId: true } });
    if (!target) fail(404, 'Session not found');
    const changed = await campaignTx(db, target.campaignId, () => true, async (tx, c, now) => {
      const gm = canManage(req, c);
      const cast = await tx.castMember.findMany({ where: { campaignId: c.id, ...castWhere }, select: playerFields, orderBy: { discordName: 'asc' } });
      const own = ownCast(req, cast);
      if (!gm && !own) fail(404, 'Session not found');
      if (data.castId !== undefined && !gm) fail(403, 'Only the assigned GM or scheduler admin may select a player');
      const slot = await tx.slot.findFirst({ where: { id, campaignId: c.id, ...future(now) } });
      if (!slot || c.status !== 'active') fail(404, 'Session not found');
      // If a player-mode account also happens to GM this campaign, constrain
      // change's GM override to the linked player's own cast ID.
      const changed = await change(tx, c, slot, req.actor, !gm && c.gmId === req.actor ? { ...data, castId: own.id } : data, req.admin);
      if (changed && req.session.actingAs)
        await audit(tx, c, req.session.accountId, 'attendance.updated', { slotId: slot.id }, req.session.actingAs);
      return changed;
    });
    res.json({ changed });
  });
}
