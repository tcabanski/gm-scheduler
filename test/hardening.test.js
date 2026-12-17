import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slotView } from '../server/campaigns.js';
import { cast, settings } from '../server/input.js';
import { guardNetwork } from './unit/no-network.js';

guardNetwork();

test('Obsidian folder accepts an empty or single directory name', () => {
  for (const folder of ['', 'Session Notes', '.archive']) {
    assert.equal(settings.parse({ obsidianFolder: folder }).obsidianFolder, folder);
  }
});

test('Obsidian folder rejects traversal, paths and NUL', () => {
  for (const folder of ['.', '..', '.. ', '/notes', 'nested/notes', 'nested\\notes', 'C:notes', 'notes\0']) {
    assert.equal(settings.safeParse({ obsidianFolder: folder }).success, false, JSON.stringify(folder));
  }
});

test('cast character name cannot be whitespace only', () => {
  assert.equal(cast.safeParse({ discordName: 'Player', characterName: ' ' }).success, false);
});

test('cast character name is trimmed', () => {
  assert.equal(cast.parse({ discordName: 'Player', characterName: ' Hero ' }).characterName, 'Hero');
});

test('public slot view omits internal processing details', () => {
  const processing = { processStatus: 'failed', reason: 'internal', lastError: 'internal', attempts: 1,
    processUpdatedAt: new Date('2026-01-01T00:00:00Z'), retryRequestedAt: new Date('2026-01-02T00:00:00Z'), retryClaimedAt: null };
  const view = slotView({ id: 'slot', ...processing });
  assert.equal(view.id, 'slot');
  for (const key of Object.keys(processing)) assert.ok(!(key in view), key);
});
