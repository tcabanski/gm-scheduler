import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './support/db.js';
import { openPage } from './support/browser.js';

const heading = (root, name) => root.getByRole('heading', { name, exact: true });
const button = (root, name) => root.getByRole('button', { name, exact: true });
const text = (root, name) => root.getByText(name, { exact: true });
const field = (root, name) => root.getByLabel(name, { exact: true });
const article = (page, name) => page.getByRole('article').filter({ has: heading(page, name) });
const visible = (locator) => locator.waitFor({ state: 'visible' });
const hidden = (locator) => locator.waitFor({ state: 'hidden' });

async function signedInPage(t, base, cookie) {
  const page = await openPage(t, { locale: 'en-US', timezoneId: 'Asia/Tokyo' });
  page.setDefaultTimeout(10_000);
  await page.context().addCookies([
    { url: base, name: 'gm_session', value: cookie.split('=', 2)[1], httpOnly: true },
  ]);
  return page;
}

async function confirmClick(page, control) {
  page.once('dialog', (dialog) => dialog.accept());
  await control.click();
}

async function gmCampaign(t) {
  const { base, admin, gm, other, sessions, login, call, ui, d, meta, firstRule, post } =
    await fixture(t, { staticDir: process.env.TEST_DIST || 'dist' });
  await login(admin);
  await login(gm);
  const firstDate = d(-89); // Thirteen past weeks, with the next slot safely after today.
  const { id } = await post(201, {
    ...meta, status: 'active', rule: { ...firstRule, effective: firstDate, firstDate },
  });
  const path = `${ui}/campaigns/${id}`;
  const page = await signedInPage(t, base, sessions[gm].cookie);
  return { page, base, path, call, gm, ui, other, post, meta, firstRule };
}

async function openCampaign(t) {
  const f = await gmCampaign(t);
  await f.page.goto(f.base + f.path.slice(f.ui.length));
  await visible(heading(f.page, f.meta.name));
  return f;
}

test('GM dashboard, campaign and direct links enforce assignment and hide admin actions', async t => {
  const { page, base, path, call, gm, ui, other, post, meta, firstRule } = await gmCampaign(t);
  const privateName = 'Other GM campaign';
  const { id: privateId } = await post(201, { ...meta, name: privateName, gmId: other, rule: firstRule });
  await page.goto(base);
  const campaignLink = page.getByRole('link').filter({ has: heading(page, meta.name) });
  await visible(campaignLink);
  assert.equal(await heading(page, privateName).count(), 0);
  assert.equal(await text(page, 'Create a campaign').count(), 0);
  assert.equal(await page.getByRole('link', { name: `Configure ${meta.name}`, exact: true }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Campaigns', exact: true }).getAttribute('aria-current'), 'page');
  await campaignLink.click();
  await visible(heading(page, meta.name));
  assert.equal(await button(page, 'Configure').count(), 0);
  assert.equal(await button(page, 'Audit').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'API keys', exact: true }).count(), 0);
  await call(`${path}/settings`, 403, { as: gm, method: 'PUT', body: { mode: 'off' } });
  await call(`${ui}/campaigns/${privateId}`, 404, { as: gm });

  assert.equal(await page.getByRole('link', { name: 'Calendar', exact: true }).count(), 0);
  for (const route of ['/admin/keys', '/admin/processing', '/admin/calendar']) {
    await page.goto(`${base}${route}`);
    assert.equal(await page.getByRole('alert').innerText(), 'Superadmin access required.');
  }
});

test('GM pages through past and upcoming sessions and sees empty skip history', async t => {
  const { page } = await openCampaign(t);
  const past = button(page, 'Past sessions');
  const further = button(page, 'Browse further');
  const skipped = button(page, 'Skipped slots');
  const nextPage = button(page, 'Next page');
  const previous = button(page, 'Previous');
  await past.click();
  await visible(text(page, 'Session 1'));
  assert.ok(await previous.isDisabled());
  await nextPage.click();
  await visible(text(page, 'Session 0'));
  assert.ok(await nextPage.isDisabled());
  await previous.click();
  await visible(text(page, 'Session 1'));
  await further.click();
  await visible(text(page, 'Session 17'));
  await nextPage.click();
  await visible(text(page, 'Session 29'));
  assert.equal(await text(page, 'Session 17').count(), 0);
  await skipped.click();
  await visible(text(page, 'No sessions on this page.'));

  await further.click();
  const browsed = page.locator('article.session').filter({ has: text(page, 'Session 18') });
  const startsAt = await browsed.locator('time').getAttribute('datetime');
  const dateCard = page.locator('article.session').filter({ has: page.locator(`time[datetime="${startsAt}"]`) });
  await button(browsed, 'Skip session').click();
  await button(page.getByRole('dialog', { name: 'Skip session?' }), 'Skip session').click();
  await visible(text(dateCard, 'Skipped'));
  assert.equal(await dateCard.count(), 1);
});

test('GM edits title and teaser, skips and restores numbered content across reloads', async t => {
  const { page, call, path, gm } = await openCampaign(t);
  const skipped = button(page, 'Skipped slots');
  await skipped.click();
  await visible(text(page, 'No sessions on this page.'));
  const { next: [slot, following] } = await call(path, 200, { as: gm });
  assert.equal(slot.number, 13);
  const at = (startsAt) => page.locator('article.session').filter({
    has: page.locator(`time[datetime="${startsAt}"]`),
  });
  const target = at(slot.startsAt);
  const moved = at(following.startsAt);
  const title = 'Lanterns beneath the bridge';
  const teaser = 'Meet at the old ferry before sundown.';
  await text(target, 'Edit title or teaser').click();
  await field(target, 'Title').fill(title);
  await field(target, 'Teaser').fill(teaser);
  await button(target.locator('details').filter({ hasText: 'Edit title or teaser' }), 'Save').click();
  await visible(heading(target, title));
  await visible(target.locator('p.prose').filter({ hasText: teaser }));
  await visible(text(target, `Session ${slot.number}`));
  await button(target, 'Skip session').click();
  await button(page.getByRole('dialog', { name: 'Skip session?' }), 'Skip session').click();
  await visible(text(target, 'Skipped'));
  assert.equal(await target.getByRole('heading').count(), 0);
  await visible(heading(moved, title));
  await visible(text(moved, `Session ${slot.number}`));

  await page.reload();
  await visible(heading(moved, title));
  await visible(text(target, 'Skipped'));
  await skipped.click();
  await visible(text(page, 'These dates are already shown above.'));
  assert.equal(await target.count(), 1);
  const dialog = page.getByRole('dialog', { name: 'Restore session' });
  const openRestore = async (sessionTitle) => {
    await button(target, 'Restore session').click();
    await visible(text(dialog, `Session ${slot.number}: ${sessionTitle}`));
  };
  await openRestore(title);
  assert.deepEqual(await dialog.locator('time').evaluateAll(times => times.map(time => time.dateTime)),
    [slot.startsAt, following.startsAt]);
  await visible(text(dialog, 'The teaser moves with it.'));
  await visible(dialog.getByText(/\d+ other numbered sessions? moves? earlier\./));
  await button(dialog, 'Cancel').click();
  await hidden(dialog);
  await visible(text(target, 'Skipped'));

  await openRestore(title);
  const updatedTitle = 'Lanterns at the ferry';
  const updatedTeaser = 'Meet at midnight instead.';
  await call(`${path}/content/${slot.number}`, 200, {
    as: gm, method: 'PATCH', body: { title: updatedTitle, teaser: updatedTeaser },
  });
  await button(dialog, 'Restore session').click();
  await dialog.getByRole('alert').filter({ hasText: /Refresh the preview/i }).waitFor();
  await button(dialog, 'Refresh preview').click();
  await visible(text(dialog, `Session ${slot.number}: ${updatedTitle}`));
  await button(dialog, 'Restore session').click();
  await visible(text(page, 'No sessions on this page.'));
  await page.reload();
  await visible(heading(target, updatedTitle));
  await visible(target.locator('p.prose').filter({ hasText: updatedTeaser }));
  await visible(text(target, `Session ${slot.number}`));
  await visible(text(moved, `Session ${following.number}`));
  assert.equal(await heading(moved, updatedTitle).count(), 0);
});

test('GM adds and edits a companion and retires a player without losing history', async t => {
  const { page } = await openCampaign(t);
  const cast = button(page, 'Cast');
  await cast.click();
  await text(page, 'Add a player').click();
  const add = page.locator('details').filter({ has: text(page, 'Add a player') });
  await field(add, 'Exact Discord username').fill('e2e.rook');
  await field(add, 'Real name').fill('Rook Tester');
  await field(add, 'Character name').fill('Rook');
  await button(add, 'Add companion').click();
  await field(add, 'Companion name').fill('Pip');
  await button(add, 'Add player').click();
  const player = page.getByRole('article').filter({ has: text(page, '@e2e.rook · Rook') });
  await visible(heading(player, 'Rook Tester'));
  await visible(player.getByRole('listitem').filter({ hasText: 'Pip · Familiar' }));
  await text(player, 'Edit player').click();
  await field(player, 'Companion name').fill('Juniper');
  await field(player, 'Companion type').selectOption('Animal Companion');
  await button(player, 'Save cast member').click();
  await visible(player.getByRole('listitem').filter({ hasText: 'Juniper · Animal Companion' }));
  await text(player, 'Edit player').click();
  await field(player, 'Retired (keep history)').check();
  await button(player, 'Save cast member').click();
  await visible(text(player, 'retired'));
  await page.reload();
  await cast.click();
  await visible(text(player, 'retired'));
  await visible(player.getByRole('listitem').filter({ hasText: 'Juniper · Animal Companion' }));
  assert.equal(await text(player, 'Pip').count(), 0);
});

test('admin creates a campaign and saves integration settings through Configure', async (t) => {
  const { base, admin, gm, sessions, login, call, ui, d, meta } =
    await fixture(t, { staticDir: process.env.TEST_DIST || 'dist' });
  await login(admin);
  await login(gm);
  const page = await signedInPage(t, base, sessions[admin].cookie);
  await page.goto(base);
  await text(page, 'Create a campaign').click();
  const form = page.locator('form.campaign-form');
  for (const [label, value] of [
    ['Campaign name', meta.name], ['Short name', meta.shortName], ['Game system', meta.system],
    ['GM Discord ID', gm], ['GM Discord handle', meta.gmName], ['Description', meta.description],
    ['Campaign timezone', 'UTC'], ['First session date', d(-2)],
  ]) await field(form, label).fill(value);
  await field(form, 'Campaign status').selectOption('active');
  await button(form, 'Create campaign').click();
  await visible(heading(page, meta.name));
  const campaignUrl = new URL(page.url());
  assert.match(campaignUrl.pathname, /^\/campaigns\/[0-9a-f-]+$/i);
  await visible(text(page, 'active'));

  const configure = button(page, 'Configure');
  await configure.click();
  await visible(heading(page, 'Campaign settings'));
  const name = 'Fixture campaign revised';
  const folder = 'Synthetic ledger folder';
  await field(form, 'Campaign name').fill(name);
  await field(form, 'Title prefix').fill('Act I:');
  await field(form, 'Obsidian campaign folder').fill(folder);
  await text(form, 'RPG processing').click();
  await field(form, 'Processing mode').selectOption('full');
  await field(form, 'Update next title').check();
  await button(form, 'Save campaign').click();
  await visible(heading(page, name));
  await page.reload();
  await configure.click();
  assert.equal(await field(form, 'Title prefix').inputValue(), 'Act I:');
  assert.equal(await field(form, 'Obsidian campaign folder').inputValue(), folder);
  await text(form, 'RPG processing').click();
  assert.equal(await field(form, 'Processing mode').inputValue(), 'full');
  assert.ok(await field(form, 'Update next title').isChecked());
  await button(page, 'Audit').click();
  await visible(text(page, 'Integration settings saved'));
  await visible(text(page, 'Campaign created'));
  const gmView = await call(`${ui}${campaignUrl.pathname}`, 200, { as: gm });
  assert.equal(gmView.name, name);
  assert.equal(Object.hasOwn(gmView, 'settings'), false);
  await call(`${ui}${campaignUrl.pathname}/audit`, 403, { as: gm });
});

test('admin calendar shows the saved timezone, session titles, details and campaign link', async t => {
  const { base, admin, sessions, login, call, ui, meta, firstRule, d, post } =
    await fixture(t, { staticDir: process.env.TEST_DIST || 'dist' });
  await login(admin);
  const rule = { ...firstRule, firstDate: d(0), effective: d(0), localTime: '18:30', pattern: 'manual' };
  const { id } = await post(201, { ...meta, status: 'active', rule, startNumber: 0 });
  const title = 'The Blood Moon', teaser = 'Bring silver.';
  await call(`${ui}/campaigns/${id}/content/0`, 200, {
    as: admin, method: 'PATCH', body: { title, teaser },
  });
  const page = await signedInPage(t, base, sessions[admin].cookie);
  await page.goto(base);
  const calendar = page.getByRole('link', { name: 'Calendar', exact: true });
  await visible(heading(page, meta.name));
  assert.equal(await calendar.count(), 1);
  await calendar.click();
  const game = page.getByRole('button').filter({ hasText: title });
  await visible(game);
  assert.match(await game.innerText(), /6:30\s*PM/i);
  assert.match(await game.innerText(), /Session 0/);
  await game.click();
  const details = page.getByRole('dialog');
  for (const value of [meta.name, title, teaser, meta.gmName, 'UTC'])
    assert.ok((await details.innerText()).includes(value), value);
  await page.keyboard.press('Escape');
  await hidden(details);
  await page.locator('details.profile summary').click();
  await field(page, 'Your IANA timezone').fill('Europe/Paris');
  await button(page, 'Save timezone').click();
  const parisTime = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: 'Europe/Paris',
  }).format(new Date(`${d(0)}T18:30:00Z`));
  await visible(game.filter({ hasText: parisTime }));
  await page.locator('details.profile summary').click();
  await game.click();
  await details.getByRole('link', { name: 'View in campaign' }).click();
  await visible(text(article(page, title), 'Selected from calendar'));
  await visible(heading(page, meta.name));
  assert.equal(new URL(page.url()).pathname, `/campaigns/${id}`);
});

async function adminCampaign(t) {
  const { base, admin, gm, sessions, login, call, ui, meta, firstRule, post } =
    await fixture(t, { staticDir: process.env.TEST_DIST || 'dist' });
  await login(admin);
  await login(gm);
  const { id } = await post(201, {
    ...meta, status: 'active', rule: firstRule, settings: { mode: 'recording-cleanup-only' },
  });
  const { latest } = await call(`${ui}/campaigns/${id}`, 200, { as: admin });
  const page = await signedInPage(t, base, sessions[admin].cookie);
  await page.goto(base);
  const nav = (name) => page.getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name, exact: true });
  return { page, admin, call, ui, id, latest, meta, nav };
}

test('admin issues, rotates, and revokes a scoped key without disclosing it again', async t => {
  const { page, call, id, nav } = await adminCampaign(t);
  await nav('API keys').click();
  await visible(heading(page, 'API keys'));
  const label = 'Synthetic worker';
  const keyRows = article(page, label);
  const active = () => keyRows.filter({ has: text(page, 'active') });
  const reveal = page.getByRole('status').filter({ has: heading(page, 'Copy your new key now') });
  const readKey = async () => {
    await visible(reveal);
    const key = await reveal.locator('code').innerText();
    assert.ok(/^gms_[\w-]{43}$/.test(key), 'one-time reveal contains a bearer key');
    await button(reveal, 'Dismiss').click();
    await hidden(reveal);
    return key;
  };
  await field(page, 'Label').fill(label);
  await button(page, 'Issue key').click();
  assert.equal(await page.getByRole('alert').innerText(), 'Select at least one scope.');
  await field(page, 'schedule:read').check();
  await field(page, 'processing:write').check();
  await button(page, 'Issue key').click();
  const original = await readKey();
  await visible(text(active(), 'schedule:read · processing:write'));
  const schedule = '/api/v1/schedule';
  assert.equal((await call(schedule, 200, { key: original }))[0].id, id);
  await call(`/api/v1/campaigns/${id}/workflow`, 403, { key: original });
  await confirmClick(page, button(active(), 'Rotate'));
  const key = await readKey();
  assert.ok(key !== original, 'rotation issues a different token');
  await visible(text(keyRows, 'revoked'));
  await call(schedule, 401, { key: original });
  await call(schedule, 200, { key });

  await page.reload();
  await visible(button(active(), 'Revoke'));
  assert.equal(await reveal.count(), 0);
  await confirmClick(page, button(active(), 'Revoke'));
  await hidden(active());
  await page.reload();
  await visible(heading(page, 'API keys'));
  await visible(keyRows.filter({ has: text(page, 'revoked') }).nth(1));
  assert.equal(await keyRows.count(), 2);
  assert.equal(await active().count(), 0);
  assert.equal(await reveal.count(), 0);
  await call(schedule, 401, { key });
});

test('admin requests processing retry, rejects a stale retry and refreshes the queue', async t => {
  const { page, admin, call, ui, id, latest, meta, nav } = await adminCampaign(t);
  const { key } = await call(`${ui}/admin/keys`, 201, { as: admin, method: 'POST',
    body: { label: 'Test worker', scopes: ['processing:write'] } });
  // Stand in for a worker by reporting synthetic results to the real workflow API.
  const processing = `/api/v1/campaigns/${id}/sessions/${latest.id}/processing`;
  const reason = 'Synthetic recording failure';
  const firstError = 'Fixture encoder could not read the input';
  const secondError = 'Fixture encoder failed a second time';
  const failAttempt = (attempt, lastError) => call(`${processing}/result`, 200, {
    key, method: 'PUT', body: { attempt, status: 'failed', reason, lastError },
  });
  const started = await call(`${processing}/start`, 200, { key, method: 'POST' });
  assert.equal(started.attempts, 1);
  await failAttempt(1, firstError);

  await nav('Processing').click();
  await visible(heading(page, 'Processing'));
  const row = article(page, `${meta.name} · Session ${latest.number}`);
  const detail = (name) => text(row, name).locator('..').locator('dd');
  const retry = button(row, 'Request retry');
  const requestRetry = `${ui}/admin/processing/${latest.id}/retry`;
  const claim = '/api/v1/processing/retries/claim';
  await visible(text(row, firstError));
  await visible(text(row, reason));
  assert.equal(await detail('Attempts').innerText(), '1');
  assert.equal(await detail('Retry requested').innerText(), '—');
  await retry.click();
  await visible(detail('Retry requested').filter({ hasText: /\d/ }));
  await page.reload();
  await visible(text(row, firstError));
  assert.notEqual(await detail('Retry requested').innerText(), '—');
  assert.equal(await retry.count(), 0);
  const retried = await call(claim, 200, { key, method: 'POST' });
  assert.deepEqual([retried.id, retried.attempts], [latest.id, 2]);
  await call(claim, 204, { key, method: 'POST' });
  await field(page, 'Status').selectOption('processing');
  await visible(text(row, 'processing'));
  assert.equal(await detail('Attempts').innerText(), '2');
  await failAttempt(2, secondError);
  await field(page, 'Status').selectOption('failed');
  await visible(text(row, secondError));
  await visible(retry);
  // Another admin client requests the retry while the browser still shows the old row.
  await call(requestRetry, 200, { as: admin, method: 'POST' });
  await retry.click();
  assert.equal(await row.getByRole('alert').innerText(), 'Only a failed session with no outstanding request can retry');
  await button(page, 'Refresh').click();
  await hidden(row.getByRole('alert'));
  await visible(text(row, secondError));
  assert.equal(await retry.count(), 0);
});

test('GM adds a one-off session using the account timezone and signs out', async t => {
  const { page, call, path, gm, ui } = await openCampaign(t);
  const { next: [regular] } = await call(path, 200, { as: gm });
  const extraDate = new Date(Date.parse(regular.startsAt) - 86400000).toISOString().slice(0, 10);
  await text(page, 'Add an extra session date').click();
  const form = page.locator('details.panel').filter({ has: text(page, 'Add an extra session date') });
  await field(form, 'Date and time').fill(`${extraDate}T18:30`);
  await field(form, 'Duration (minutes)').fill('150');
  await button(form, 'Add slot').click();
  await visible(page.locator(`time[datetime="${extraDate}T18:30:00.000Z"]`));
  const { next: [extra, moved] } = await call(path, 200, { as: gm });
  assert.deepEqual([extra.extra, extra.number, extra.duration, moved.id], [true, regular.number, 150, regular.id]);
  await page.locator('details.profile summary').click();
  await button(page, 'Sign out').click();
  await visible(page.getByRole('link', { name: 'Sign in with Discord' }));
  await call(`${ui}/me`, 401, { as: gm });
});

test('Calendar opens the chosen occurrence, saves there, and returns to the same week', async t => {
  const { base, admin, sessions, login, ui, call, post, meta, firstRule, d } =
    await fixture(t, { staticDir: process.env.TEST_DIST || 'dist' });
  await login(admin);
  // Midnight UTC makes today's game the latest started; the sixth upcoming game is six weeks out.
  const rule = { ...firstRule, effective: d(-7), firstDate: d(-7), localTime: '00:00' };
  const { id } = await post(201, { ...meta, rule });
  const path = `${ui}/campaigns/${id}`;
  const { rows } = await call(`${path}/slots?type=upcoming&limit=10`, 200, { as: admin });
  const target = rows[5];
  const page = await signedInPage(t, base, sessions[admin].cookie);
  await page.goto(`${base}/admin/calendar`);
  const setup = page.getByRole('checkbox', { name: /setup/i });
  await setup.check();
  const slot = page.locator('button.calendar-slot');
  await visible(slot);
  for (let i = 0; i < 6; i++) {
    await button(page, 'Next week').click();
    await visible(page.locator(`#calendar-${rows[i].date}`));
  }
  const viewed = await page.locator('.calendar-datebar h2').innerText();
  await slot.click();
  await page.getByRole('dialog').getByRole('link', { name: 'View in campaign' }).click();
  await visible(heading(page, meta.name));
  assert.equal(new URL(page.url()).searchParams.get('around'), target.id);
  const cards = page.locator('article.session');
  assert.deepEqual(await cards.locator('time').evaluateAll(nodes => nodes.map(n => n.dateTime)),
    [target, ...rows.slice(3, 8).filter(s => s.id !== target.id)].map(s => s.startsAt));
  const selected = cards.first();
  await visible(text(selected, 'Selected from calendar'));
  await text(selected, 'Edit title or teaser').click();
  await field(selected, 'Title').fill('The copper gate');
  await button(selected.locator('details[open]'), 'Save').click();
  await visible(heading(selected, 'The copper gate'));
  await button(page, 'Earlier sessions').click();
  await page.waitForURL(url => url.searchParams.get('around') === rows[4].id);
  await visible(text(page, 'Selected from calendar'));
  await page.goBack();
  await visible(heading(page, viewed));
  assert.ok(await setup.isChecked());
  await visible(slot.filter({ hasText: 'The copper gate' }));
});
