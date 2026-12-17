import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertSkippable, automationPatch, locked, numbering } from '../../server/schedule.js';
import { guardNetwork } from './no-network.js';

guardNetwork();

const now = new Date('2026-06-03T12:00:00Z');
const slot = (id, startsAt, extra = {}) => ({
  id, startsAt: new Date(startsAt), date: startsAt.slice(0, 10), number: null,
  processStatus: 'pending', attempts: 0, ...extra,
});

for (const [reason, fields, isLocked] of [
  ['untouched', {}, false],
  ['processing', { processStatus: 'processing' }, true],
  ['failed', { processStatus: 'failed' }, true],
  ['previously attempted', { attempts: 1 }, true],
  ['queued for retry', { retryRequestedAt: now }, true],
  ['cancelled', { cancelled: true }, false],
]) {
  test(`${reason} future slot: lock and skip eligibility`, () => {
    const future = slot('future', '2026-06-04T12:00:00Z', fields);
    assert.equal(locked(future), isLocked);
    const changeSkip = () => assertSkippable([future], future, now);
    if (isLocked || fields.cancelled) assert.throws(changeSkip, { status: 409 });
    else assert.doesNotThrow(changeSkip);
  });
}

test('skip eligibility uses start instants and ignores cancelled history', () => {
  const older = slot('older', '2026-06-03T09:00:00Z');
  const latest = slot('latest', '2026-06-03T11:00:00Z', { skipped: true });
  const cancelled = slot('cancelled', now.toISOString(), { cancelled: true });
  const rows = [cancelled, older, latest];
  assert.throws(() => assertSkippable(rows, older, now), { status: 409 });
  assert.doesNotThrow(() => assertSkippable(rows, latest, now)); // Undo the latest skip.
  const startedNow = { ...cancelled, cancelled: false };
  const atBoundary = [older, latest, startedNow];
  assert.throws(() => assertSkippable(atBoundary, latest, now), { status: 409 });
  assert.doesNotThrow(() => assertSkippable(atBoundary, startedNow, now));
});

test('numbering preserves started and locked numbers and ignores skipped or cancelled slots', () => {
  const history = slot('history', now.toISOString(), { number: 8 });
  const skipped = slot('skipped', '2026-06-04T12:00:00Z', { skipped: true, number: 9 });
  const next = slot('next', '2026-06-05T12:00:00Z');
  const fixed = slot('fixed', '2026-06-06T12:00:00Z', { attempts: 1, number: 12 });
  const cancelled = { ...fixed, id: 'cancelled', cancelled: true };
  const last = slot('last', '2026-06-07T12:00:00Z');
  const plan = numbering([last, cancelled, fixed, skipped, next, history], 1, now);
  assert.deepEqual(Object.fromEntries(plan), { history: 8, skipped: null, next: 9, fixed: 12, cancelled: null, last: 13 });
});

test('mutable started-slot override does not unfreeze a processed slot', () => {
  const history = slot('history', now.toISOString(), { number: 8 });
  assert.equal(numbering([history], 1, now, history.id).get(history.id), 1);
  const processed = { ...history, processStatus: 'failed', attempts: 1 };
  assert.equal(numbering([processed], 1, now, processed.id).get(processed.id), 8);
});

for (const [number, message] of [[null, /no session number/], [8, /alter numbered history/]]) {
  test(`reject renumbering a locked slot with ${number === null ? 'no number' : 'a conflicting number'}`, () => {
    const history = slot('history', now.toISOString(), { number: 8 });
    const future = slot('future', '2026-06-04T12:00:00Z', { retryRequestedAt: now, number });
    assert.throws(() => numbering([history, future], 1, now), { status: 409, message });
  });
}

for (const [name, settings, current, submitted, expected] of [
  ['manual fields win over automated values', { fixedTeaser: 'Fixed' }, { titleManual: true, teaserManual: true },
    { title: 'Draft', teaser: 'Draft' }, {}],
  ['an omitted teaser is not overwritten by the fixed teaser', { fixedTeaser: 'Fixed' }, {},
    { title: 'Draft' }, { title: 'Draft' }],
  ['an empty submitted teaser can clear the field', { fixedTeaser: '' }, {}, { teaser: '' }, { teaser: '' }],
  ['fixed teaser replaces a submitted teaser', { fixedTeaser: 'Fixed' }, {}, { teaser: '' }, { teaser: 'Fixed' }],
]) {
  test(`automation override: ${name}`, () => {
    assert.deepEqual(automationPatch({ updateNextTitle: true, updateNextTeaser: true, ...settings }, current, submitted), expected);
  });
}
