import assert from 'node:assert/strict';
import { slotView } from '../server/campaigns.js';
import { cast, settings } from '../server/input.js';

for (const folder of ['', 'Session Notes', '.archive']) {
  assert.equal(settings.parse({ obsidianFolder: folder }).obsidianFolder, folder);
}
for (const folder of ['.', '..', '.. ', '/notes', 'nested/notes', 'nested\\notes', 'C:notes', 'notes\0']) {
  assert.equal(settings.safeParse({ obsidianFolder: folder }).success, false);
}
assert.equal(cast.safeParse({ discordName: 'Player', characterName: ' ' }).success, false);
assert.equal(cast.parse({ discordName: 'Player', characterName: ' Hero ' }).characterName, 'Hero');

const processing = { processStatus: 'failed', reason: 'internal', lastError: 'internal', attempts: 1,
  processUpdatedAt: new Date(), retryRequestedAt: new Date(), retryClaimedAt: null };
const view = slotView({ id: 'slot', ...processing });
assert.equal(view.id, 'slot');
for (const key of Object.keys(processing)) assert.ok(!(key in view));
