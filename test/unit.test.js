import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recurrenceSummary } from '../server/campaigns.js';
import {
  assertSkippable,
  automationPatch,
  horizon,
  localInstant,
  numbering,
  occurrences,
} from '../server/schedule.js';
import { date, instant, rule as schema, settings, zone } from '../server/input.js';

test('Foundry posting requires a world ID; recording IDs remain trimmed strings', () => {
  assert.equal(settings.safeParse({ foundryPosting: true, foundryWorld: ' ' }).success, false);
  assert.equal(settings.parse({ foundryPosting: true, foundryWorld: ' world ' }).foundryWorld, 'world');
  assert.equal(settings.parse({ foundryWorld: ' world ' }).foundryWorld, 'world');
  assert.equal(settings.parse({ recordingChannelId: ' 123456789012345699 ' }).recordingChannelId, '123456789012345699');
  assert.equal(settings.parse({ recordingChannelId: ' ' }).recordingChannelId, '');
  assert.equal(settings.safeParse({ recordingChannelId: '1234567890123456x' }).success, false);
});

const rule = {
  firstDate: '2026-03-01',
  localTime: '19:30',
  timezone: 'America/Chicago',
  honorsDst: true,
  duration: 180,
  pattern: 'weekly',
};
const times = (r) => [...occurrences(r, '2026-03-16')].map((s) => s.startsAt.toISOString());
test('US wall-clock DST vs fixed instant cadence', () => {
  assert.deepEqual(times(rule), [
    '2026-03-02T01:30:00.000Z',
    '2026-03-09T00:30:00.000Z',
    '2026-03-16T00:30:00.000Z',
  ]);
  assert.deepEqual(times({ ...rule, honorsDst: false }), [
    '2026-03-02T01:30:00.000Z',
    '2026-03-09T01:30:00.000Z',
    '2026-03-16T01:30:00.000Z',
  ]);
  assert.equal(localInstant('2026-03-08', '02:30', rule.timezone).toISOString(), '2026-03-08T08:30:00.000Z');
  assert.equal(localInstant('2026-11-01', '01:30', rule.timezone).toISOString(), '2026-11-01T06:30:00.000Z');
  assert.equal(horizon(new Date('2028-02-29T23:00:00Z'), 'Asia/Tokyo'), '2029-03-01');
});
test('monthly ordinal and last weekday, biweekly and manual anchors', () => {
  const dates = (pattern, ordinal) =>
    [...occurrences({ ...rule, firstDate: '2026-01-30', pattern, ordinal }, '2026-04-30')].map((s) => s.date);
  assert.deepEqual(dates('monthly', -1), ['2026-01-30', '2026-02-27', '2026-03-27', '2026-04-24']);
  assert.deepEqual(dates('monthly', 5), ['2026-01-30']);
  assert.deepEqual(dates('biweekly').slice(0, 3), ['2026-01-30', '2026-02-13', '2026-02-27']);
  assert.deepEqual(dates('manual'), ['2026-01-30']);
});
test('dashboard recurrence uses the nominal occurrence in the viewer timezone', () => {
  const weekly = { ...rule, firstDate: '2026-01-05', effective: '2026-01-05', pattern: 'weekly', localTime: '18:00', honorsDst: true };
  const summer = new Date('2026-07-01T00:00Z');
  const winter = new Date('2026-01-01T00:00Z');
  assert.equal(recurrenceSummary([weekly], '2026-01-05', winter, 'UTC'), 'Tuesday · Weekly');
  assert.equal(recurrenceSummary([weekly], '2026-07-06', summer, 'UTC'), 'Monday · Weekly');
  assert.equal(recurrenceSummary([weekly], '2026-01-05', winter, 'America/Chicago'), 'Monday · Weekly');
  const biweekly = { ...weekly, honorsDst: false, pattern: 'biweekly' };
  assert.equal(recurrenceSummary([biweekly], '2026-07-06', summer, 'UTC'), 'Tuesday · Every 2 weeks');
  const distant = { ...biweekly, effective: '2026-12-01', firstDate: '2026-12-07' };
  assert.equal(recurrenceSummary([distant, weekly], undefined, summer, 'UTC'), 'Monday · Weekly');
  assert.equal(recurrenceSummary([distant], undefined, summer, 'UTC'), 'Tuesday · Every 2 weeks');
  assert.equal(recurrenceSummary([], undefined, summer, 'UTC'), 'No fixed schedule');

  const monthly = { ...weekly, firstDate: '2026-01-12', ordinal: 2, pattern: 'monthly' };
  assert.equal(recurrenceSummary([monthly], '2026-01-12', winter, 'UTC'), 'Monthly');
  assert.equal(recurrenceSummary([monthly], '2026-07-13', summer, 'UTC'), 'Monthly'); // winter crosses midnight
  assert.equal(recurrenceSummary([monthly], '2026-07-13', summer, 'America/Chicago'), 'Second Monday · Monthly');
  assert.equal(recurrenceSummary([{ ...monthly, ordinal: -1 }], '2026-07-27', summer, 'America/Chicago'), 'Last Monday · Monthly');
});

const slot = (day, number, extra = {}) => ({
  id: String(day),
  date: `2026-01-0${day}`,
  startsAt: new Date(`2026-01-0${day}T00:00:00Z`),
  number,
  processStatus: 'pending',
  attempts: 0,
  ...extra,
});
const now = new Date('2026-01-02T12:00:00Z');
test('skip or undo latest/future slides numbers but preserves older history', () => {
  const rows = [slot(1, 0), slot(2, 1), slot(3, 2), slot(4, 3)];
  assert.throws(() => assertSkippable(rows, rows[0], now), /most recent/);
  assert.doesNotThrow(() => assertSkippable(rows, rows[1], now));
  assert.doesNotThrow(() => assertSkippable(rows, rows[2], now));
  rows[1].skipped = true;
  const plan = numbering(rows, 0, now, '2');
  assert.deepEqual([...plan.values()], [0, null, 1, 2]);
  rows.forEach((row) => {
    row.number = plan.get(row.id);
  });
  rows[1].skipped = false;
  assert.deepEqual([...numbering(rows, 0, now, '2').values()], [0, 1, 2, 3]);
  rows[1].processStatus = 'processing';
  assert.throws(() => assertSkippable(rows, rows[1], now));
  assert.throws(() => numbering([slot(1, null), slot(2, 0, { attempts: 1 })], 0, now), /history/);
});
test('extra Session 0 is separate from the regular starting number', () => {
  const zero = slot(3, null, { sessionZero: true, extra: true });
  const regular = slot(4, 1);
  assert.deepEqual([...numbering([zero, regular], 1, now).values()], [0, 1]);
  assert.deepEqual([...numbering([{ ...zero, skipped: true }, regular], 1, now).values()], [null, 1]);
  assert.throws(() => numbering([regular, { ...zero, startsAt: slot(5, null).startsAt }], 1, now), /precede/);
  assert.throws(() => numbering([zero, { ...regular, startsAt: zero.startsAt }], 1, now), /same start/);
});
test('field switches and manual overrides are independent', () => {
  const config = {
    updateNextTitle: true,
    updateNextTeaser: true,
    titlePrefix: 'Act I:',
    fixedTeaser: 'Bring dice.',
  };
  const input = { title: 'Crossroads'.padEnd(160, '!'), teaser: 'TBA' };
  assert.deepEqual(automationPatch(config, { titleManual: true }, input), { teaser: 'Bring dice.' });
  assert.deepEqual(automationPatch(config, { teaserManual: true }, input), { title: input.title });
  assert.deepEqual(
    automationPatch({ ...config, updateNextTitle: false, updateNextTeaser: false }, {}, input),
    {},
  );
});
test('reject malformed dates, zones, instants and recurrence options', () => {
  assert.equal(date.safeParse('2026-02-30').success, false);
  assert.equal(zone.safeParse('+05:00').success, false);
  assert.equal(instant.safeParse('2026-01-01T19:45-06:00').success, false);
  assert.equal(instant.parse('2026-01-02T01:45:00.000Z').toISOString(), '2026-01-02T01:45:00.000Z');
  assert.equal(schema.safeParse({ ...rule, effective: rule.firstDate, pattern: 'monthly' }).success, false);
});
