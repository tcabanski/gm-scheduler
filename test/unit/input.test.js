import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cast, date, duration, instant, parse, rule, settings, startNumber, time } from '../../server/input.js';
import { guardNetwork } from './no-network.js';

guardNetwork();

const weekly = {
  effective: '2028-02-01', firstDate: '2028-02-29', localTime: '23:59', timezone: 'Asia/Kathmandu',
  honorsDst: false, duration: 60, pattern: 'weekly',
};

for (const [name, schema, value, message] of [
  ['non-leap February 29', date, '2027-02-29', /^request:/],
  ['date beyond supported century', date, '2100-01-01', /^request:/],
  ['midnight written as 24:00', time, '24:00', /^request:/],
  ['UTC timestamp with unsupported fractional precision', instant, '2028-02-29T00:00:00.12Z', /^request:/],
  ['numeric duration supplied as a string', duration, '60', /^request:/],
  ['duration over a day', duration, 1441, /^request:/],
  ['fractional session number', startNumber, 1.5, /^request:/],
  ['unknown rule field', rule, { ...weekly, extra: true }, /extra/],
  ['anchor before the effective date', rule, { ...weekly, effective: '2028-03-01' }, /effective date/],
  ['ordinal on a weekly rule', rule, { ...weekly, ordinal: 2 }, /ordinal/],
  ['monthly ordinal out of range', rule, { ...weekly, pattern: 'monthly', ordinal: 6 }, /ordinal:/],
  ['full automation without a campaign folder', settings, { mode: 'full' }, /^obsidianFolder:/],
  ['numeric Discord ID', settings, { guildId: 10 ** 16 }, /^guildId:/],
  ['unknown companion type', cast, {
    discordName: 'Player', characterName: 'Hero', companions: [{ type: 'Sidekick', name: 'Companion' }],
  }, /^companions\.0\.type:/],
]) {
  test(`request schema rejects ${name}`, () => {
    assert.throws(() => parse(schema, value), { status: 400, message });
  });
}

test('leap-day anchor and last weekday ordinal are valid together', () => {
  const monthly = { ...weekly, pattern: 'monthly', ordinal: -1 };
  assert.deepEqual(parse(rule, monthly), monthly);
});
