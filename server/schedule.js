import { Temporal as T } from '@js-temporal/polyfill';
import { HttpError } from './input.js';

export function localInstant(date, time, zone) {
  return new Date(T.PlainDateTime.from(`${date}T${time}`).toZonedDateTime(zone).epochMilliseconds);
}
export function localDate(instant, zone) {
  return T.Instant.from(instant.toISOString()).toZonedDateTimeISO(zone).toPlainDate().toString();
}
export function horizon(now, zone, months = 12) {
  return T.PlainDate.from(localDate(now, zone)).add({ months }).toString();
}
export function* occurrences(rule, through, from = rule.firstDate) {
  if (rule.firstDate > through || from > through) return;
  const first = T.PlainDate.from(rule.firstDate);
  const start = T.PlainDate.from(from);
  const anchor = localInstant(rule.firstDate, rule.localTime, rule.timezone);
  const make = (day) => ({
    date: day.toString(),
    timezone: rule.timezone,
    duration: rule.duration,
    startsAt: rule.honorsDst
      ? localInstant(day, rule.localTime, rule.timezone)
      : new Date(+anchor + first.until(day).days * 86400000),
  });
  if (rule.firstDate >= from) yield make(first);
  if (rule.pattern === 'manual') return;
  if (rule.pattern !== 'monthly') {
    const step = rule.pattern === 'weekly' ? 7 : 14;
    const steps = Math.max(1, Math.ceil(first.until(start).days / step));
    for (let day = first.add({ days: steps * step }); day.toString() <= through; day = day.add({ days: step }))
      yield make(day);
    return;
  }
  const nextMonth = first.with({ day: 1 }).add({ months: 1 });
  for (
    let month = from >= nextMonth.toString() ? start.with({ day: 1 }) : nextMonth;
    month.toString() <= through;
    month = month.add({ months: 1 })
  ) {
    const last = month.with({ day: month.daysInMonth });
    const day =
      rule.ordinal === -1
        ? last.subtract({ days: (last.dayOfWeek - first.dayOfWeek + 7) % 7 })
        : month.add({ days: ((first.dayOfWeek - month.dayOfWeek + 7) % 7) + 7 * (rule.ordinal - 1) });
    const date = day.toString();
    if (day.month === month.month && date >= from && date <= through) yield make(day);
  }
}
export const visible = (slot) => !slot.cancelled;
export const locked = (slot) =>
  slot.processStatus !== 'pending' || slot.attempts > 0 || Boolean(slot.retryRequestedAt);
export function latestStarted(slots, now) {
  return slots
    .filter((s) => visible(s) && s.startsAt <= now)
    .sort((a, b) => b.startsAt - a.startsAt || b.date.localeCompare(a.date))[0];
}
export function assertSkippable(slots, slot, now) {
  if (!visible(slot) || locked(slot) || (slot.startsAt <= now && latestStarted(slots, now)?.id !== slot.id))
    throw new HttpError(
      409,
      'Only unprocessed future slots or the most recent started slot can change skip status',
    );
}
export function numbering(slots, start, now, mutableStartedId) {
  const ordered = slots
    .filter(visible)
    .sort((a, b) => a.startsAt - b.startsAt || a.date.localeCompare(b.date));
  if (ordered.some((s, i) => i && +s.startsAt === +ordered[i - 1].startsAt))
    throw new HttpError(409, 'Two slots cannot have the same start instant');
  const numbers = new Map(slots.map((s) => [s.id, null]));
  let next = start;
  const zero = ordered.find((s) => s.sessionZero);
  if (zero && ordered.some((s) => !s.sessionZero && s.startsAt <= zero.startsAt))
    throw new HttpError(409, 'Extra Session 0 must precede all numbered sessions');
  for (const slot of ordered) {
    if (slot.sessionZero) {
      if (!slot.skipped) numbers.set(slot.id, 0);
      continue;
    }
    if (slot.skipped) continue;
    const frozen =
      locked(slot) || (slot.startsAt <= now && slot.id !== mutableStartedId && slot.number !== null);
    if (frozen && slot.number === null) throw new HttpError(409, 'Processed slot has no session number');
    if (frozen && slot.number < next) throw new HttpError(409, 'Change would alter numbered history');
    const number = frozen ? slot.number : next;
    numbers.set(slot.id, number);
    next = number + 1;
  }
  return numbers;
}

export async function renumber(tx, campaign, now, mutableStartedId) {
  const slots = await tx.slot.findMany({ where: { campaignId: campaign.id } });
  const plan = numbering(slots, campaign.startNumber, now, mutableStartedId);
  const changes = slots.filter((s) => s.number !== plan.get(s.id));
  if (!changes.length) return;
  await tx.slot.updateMany({ where: { id: { in: changes.map((s) => s.id) } }, data: { number: null } });
  const rows = changes.filter((s) => plan.get(s.id) !== null);
  if (rows.length)
    await tx.content.createMany({
      data: rows.map((s) => ({ campaignId: campaign.id, number: plan.get(s.id) })),
      skipDuplicates: true,
    });
  for (const slot of rows)
    await tx.slot.update({ where: { id: slot.id }, data: { number: plan.get(slot.id) } });
}

export async function reconcile(tx, campaign, now, { revise = false } = {}) {
  const rules = await tx.rule.findMany({ where: { campaignId: campaign.id }, orderBy: { effective: 'asc' } });
  const slots = await tx.slot.findMany({ where: { campaignId: campaign.id } });
  const byDate = new Map(slots.map((s) => [s.date, s]));
  const desired = new Map();
  for (const [i, rule] of rules.entries()) {
    const end = [horizon(now, rule.timezone), '2099-12-31'].sort()[0];
    for (const entry of occurrences(rule, end)) {
      if (rules[i + 1] && entry.date >= rules[i + 1].effective) break;
      desired.set(entry.date, entry);
    }
  }
  for (const [date, entry] of desired) {
    const slot = byDate.get(date);
    if (!slot) {
      if (revise && entry.startsAt <= now)
        throw new HttpError(409, 'Recurrence would insert a slot into started history');
      await tx.slot.create({ data: { ...entry, campaignId: campaign.id } });
    } else if ((revise || slot.cancelled) && !slot.extra && !locked(slot) && slot.startsAt > now) {
      const startsAt = slot.timeOverride ?? entry.startsAt;
      if (startsAt <= now) throw new HttpError(409, 'Recurrence would move a slot into started history');
      const duration = slot.durationOverride ?? entry.duration;
      if (
        slot.cancelled ||
        +startsAt !== +slot.startsAt ||
        duration !== slot.duration ||
        slot.timezone !== entry.timezone
      )
        await tx.slot.update({
          where: { id: slot.id },
          data: { startsAt, duration, timezone: entry.timezone, cancelled: false },
        });
    }
  }
  if (revise) {
    const removed = slots.filter(
      (s) => !desired.has(s.date) && !s.extra && !s.cancelled && s.startsAt > now && !locked(s),
    );
    if (removed.length)
      await tx.slot.updateMany({
        where: { id: { in: removed.map((s) => s.id) } },
        data: { cancelled: true },
      });
  }
  await renumber(tx, campaign, now);
}

export function automationPatch(settings, current, submitted) {
  const result = {};
  if (settings.updateNextTitle && !current.titleManual && submitted.title !== undefined)
    result.title = submitted.title;
  if (settings.updateNextTeaser && !current.teaserManual && submitted.teaser !== undefined)
    result.teaser = settings.fixedTeaser || submitted.teaser;
  return result;
}
