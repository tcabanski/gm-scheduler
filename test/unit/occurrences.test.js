import assert from 'node:assert/strict';
import { test } from 'node:test';
import { horizon, localDate, localInstant, occurrences } from '../../server/schedule.js';
import { guardNetwork } from './no-network.js';

guardNetwork();

const rule = { firstDate: '2026-01-01', localTime: '09:00', timezone: 'UTC', honorsDst: true, duration: 90, pattern: 'weekly' };

for (const { name, timezone, dates, wallClock, fixed } of [
  {
    name: 'Berlin spring transition', timezone: 'Europe/Berlin', dates: ['2026-03-22', '2026-03-29'],
    wallClock: ['2026-03-22T08:00:00.000Z', '2026-03-29T07:00:00.000Z'],
    fixed: ['2026-03-22T08:00:00.000Z', '2026-03-29T08:00:00.000Z'],
  },
  {
    name: 'Lord Howe autumn half-hour rollback', timezone: 'Australia/Lord_Howe', dates: ['2026-03-29', '2026-04-05'],
    wallClock: ['2026-03-28T22:00:00.000Z', '2026-04-04T22:30:00.000Z'],
    fixed: ['2026-03-28T22:00:00.000Z', '2026-04-04T22:00:00.000Z'],
  },
  {
    name: 'Lord Howe spring half-hour advance', timezone: 'Australia/Lord_Howe', dates: ['2026-09-27', '2026-10-04'],
    wallClock: ['2026-09-26T22:30:00.000Z', '2026-10-03T22:00:00.000Z'],
    fixed: ['2026-09-26T22:30:00.000Z', '2026-10-03T22:30:00.000Z'],
  },
]) {
  for (const [mode, honorsDst, expected] of [['wall-clock', true, wallClock], ['fixed', false, fixed]]) {
    test(`${name}: ${mode} cadence retains local dates`, () => {
      const entries = [...occurrences({ ...rule, firstDate: dates[0], timezone, honorsDst }, dates[1])];
      assert.deepEqual(entries.map((s) => [s.date, s.startsAt.toISOString(), s.timezone, s.duration]), [
        [dates[0], expected[0], timezone, 90],
        [dates[1], expected[1], timezone, 90],
      ]);
    });
  }
}

for (const [name, timezone, date, time, utc, roundTripDate] of [
  ['Lord Howe gap moves forward 30 minutes', 'Australia/Lord_Howe', '2026-10-04', '02:15', '2026-10-03T15:45:00.000Z', '2026-10-04'],
  ['Lord Howe fold chooses the earlier instant', 'Australia/Lord_Howe', '2026-04-05', '01:45', '2026-04-04T14:45:00.000Z', '2026-04-05'],
  ['New Year east of the date line', 'Pacific/Kiritimati', '2027-01-01', '00:00', '2026-12-31T10:00:00.000Z', '2027-01-01'],
  ['New Year UTC still falls in December in Honolulu', 'Pacific/Honolulu', '2026-12-31', '23:59', '2027-01-01T09:59:00.000Z', '2026-12-31'],
  ['Apia skipped an entire local date', 'Pacific/Apia', '2011-12-30', '12:00', '2011-12-30T22:00:00.000Z', '2011-12-31'],
]) {
  test(name, () => {
    assert.equal(localInstant(date, time, timezone).toISOString(), utc);
    assert.equal(localDate(new Date(utc), timezone), roundTripDate);
  });
}

test('rolling horizon uses the local date and clamps at a shorter month', () => {
  const now = new Date('2028-03-01T05:00:00Z');
  assert.equal(horizon(now, 'Pacific/Honolulu', 12), '2029-02-28');
  assert.equal(horizon(now, 'Pacific/Kiritimati', 12), '2029-03-01');
});

for (const [name, options, from, through, expected] of [
  ['fifth Friday skips short months', { pattern: 'monthly', ordinal: 5, firstDate: '2026-01-30' },
    '2026-07-31', '2026-10-30', ['2026-07-31', '2026-10-30']],
  ['last Monday across year and leap-month boundaries', { pattern: 'monthly', ordinal: -1, firstDate: '2027-11-29' },
    '2027-12-28', '2028-02-28', ['2028-01-31', '2028-02-28']],
  ['biweekly window does not reset the cadence', { pattern: 'biweekly', firstDate: '2026-12-21' },
    '2027-01-05', '2027-02-01', ['2027-01-18', '2027-02-01']],
  ['weekly exact bounds include a single occurrence', {}, '2026-02-05', '2026-02-05', ['2026-02-05']],
  ['manual window excludes the only occurrence', { pattern: 'manual' }, '2026-01-02', '2026-02-01', []],
]) {
  test(`bounded occurrence parity: ${name}`, () => {
    const schedule = { ...rule, ...options };
    const bounded = [...occurrences(schedule, through, from)];
    assert.deepEqual(bounded.map((s) => s.date), expected);
    assert.deepEqual(bounded, [...occurrences(schedule, through)].filter((s) => s.date >= from));
  });
}

test('a bounded fixed-cadence monthly rule keeps the winter offset in summer', () => {
  const schedule = { ...rule, firstDate: '2026-01-12', timezone: 'Europe/Berlin',
    pattern: 'monthly', ordinal: 2, honorsDst: false };
  const from = '2026-04-01';
  const through = '2026-05-11';
  const bounded = [...occurrences(schedule, through, from)];
  assert.deepEqual(bounded.map((s) => s.startsAt.toISOString()), [
    '2026-04-13T08:00:00.000Z', '2026-05-11T08:00:00.000Z',
  ]);
  assert.deepEqual(bounded, [...occurrences(schedule, through)].filter((s) => s.date >= from));
});

test('a rolling local horizon includes its last recurrence but not the next one', () => {
  const schedule = { ...rule, firstDate: '2026-01-04', timezone: 'Pacific/Kiritimati' };
  const from = '2027-01-03';
  const through = horizon(new Date('2026-01-09T12:00:00Z'), schedule.timezone);
  const bounded = [...occurrences(schedule, through, from)];
  assert.deepEqual(bounded.map((s) => [s.date, s.startsAt.toISOString()]), [
    ['2027-01-03', '2027-01-02T19:00:00.000Z'],
    ['2027-01-10', '2027-01-09T19:00:00.000Z'],
  ]);
  assert.deepEqual(bounded, [...occurrences(schedule, '2027-01-17')]
    .filter((s) => s.date >= from && s.date <= through));
});

test('a reversed occurrence window is empty', () => {
  assert.deepEqual([...occurrences(rule, '2026-02-01', '2026-02-02')], []);
});
