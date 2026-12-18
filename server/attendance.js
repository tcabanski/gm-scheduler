import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError, parse, snowflake, text, uuid } from './input.js';

const options = z.strictObject({
  out: z.boolean(),
  reason: text(180).optional(),
  private: z.boolean().optional(),
  edit: z.boolean().optional(),
  castId: uuid.optional(),
});
const activePlayers = (tx, c) => tx.castMember.findMany({
  where: { campaignId: c.id, isGm: false, retired: false },
  select: { id: true, discordId: true, discordName: true },
  orderBy: { id: 'asc' },
});

// Internal state, not a public response. Callers must redact private reasons for non-GMs.
export async function attendance(tx, c, slot) {
  if (slot.campaignId !== c.id) throw new HttpError(404, 'Session not found');
  const players = await activePlayers(tx, c);
  const absences = await tx.absence.findMany({ where: { slotId: slot.id } });
  const byCast = new Map(absences.map(row => [row.castId, row]));
  const out = players.flatMap(player => {
    const row = byCast.get(player.id);
    return row ? [{ castId: player.id, name: player.discordName, reason: row.reason, private: row.private }] : [];
  });
  return { count: players.length - out.length, total: players.length, out };
}

export function queueAttendance(tx, c, slot, actor, action, castId = '') {
  return tx.discordJob.create({ data: {
    key: randomUUID(), kind: 'attendance', due: new Date(), payload: {
      campaignId: c.id, slotId: slot.id, castId, action, actor, gmId: c.gmId,
      guildId: c.settings?.guildId || '', channelId: c.settings?.schedulingChannelId || '',
    },
  } });
}

// Both callers must obtain c and slot under campaignTx's campaign row lock.
export async function change(tx, c, slot, actor, input, admin = false) {
  const data = parse(options, input);
  if (!snowflake.safeParse(actor).success) throw new HttpError(403, 'Discord user required');
  if (slot.campaignId !== c.id) throw new HttpError(404, 'Session not found');
  if (c.status !== 'active' || slot.cancelled || slot.startsAt <= new Date())
    throw new HttpError(409, 'Attendance is only available for future active sessions');
  const gm = c.gmId === actor || (admin && Boolean(data.castId));
  if (gm !== Boolean(data.castId)) throw new HttpError(403, 'Only the assigned GM or scheduler admin can select a player');
  const players = await activePlayers(tx, c);
  const matching = players.filter(p => gm ? p.id === data.castId : p.discordId === actor);
  if (matching.length !== 1) throw new HttpError(403, 'Active player required');
  const castId = matching[0].id;
  const where = { slotId_castId: { slotId: slot.id, castId } };
  const existing = await tx.absence.findUnique({ where });
  let action;
  if (!data.out) {
    if (!existing) return false;
    await tx.absence.delete({ where });
    action = 'in';
  } else {
    if (Boolean(existing) !== Boolean(data.edit)) return false;
    const reason = data.reason ?? existing?.reason ?? '';
    // Never publish an existing private reason from a privacy flag alone.
    const isPrivate = gm || (data.reason === undefined && existing?.private === true) || (data.private ?? existing?.private ?? false);
    if (existing) {
      if (reason === existing.reason && isPrivate === existing.private) return false;
      await tx.absence.update({ where, data: { reason, private: isPrivate } });
      action = 'edit';
    } else {
      await tx.absence.create({ data: { slotId: slot.id, castId, reason, private: isPrivate } });
      action = 'out';
    }
  }
  await queueAttendance(tx, c, slot, actor, action, castId);
  return true;
}
