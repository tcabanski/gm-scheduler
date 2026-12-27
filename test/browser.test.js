import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeApp } from '../server/app.js';
import pkg from '../package.json' with { type: 'json' };
import { openPage } from './support/browser.js';

const gmId = '123456789012345678';
const adminId = '123456789012345679';
const csrf = 'fixture-csrf';
const browserZone = 'Pacific/Pago_Pago';
const campaignId = '00000000-0000-4000-8000-000000000001';
const campaignPath = `/campaigns/${campaignId}`;
const slotId = '00000000-0000-4000-8000-000000000002';
const slotPath = `${campaignPath}/slots/${slotId}`;
const apiPrefix = '/api/ui';

function account({ admin = false, id = admin ? adminId : gmId, timezone = 'Pacific/Niue' } = {}) {
  const handle = id === adminId ? 'fixture-admin' : 'fixture-gm';
  return { id, handle, timezone, csrf, admin, ...(admin && { adminHandle: handle, botLookup: false }) };
}

function campaign() {
  return {
    id: campaignId,
    name: 'Fixture Vale',
    shortName: 'FV',
    system: 'Test system',
    description: 'Synthetic campaign.',
    status: 'active',
    startNumber: 0,
    cast: [{
      id: '00000000-0000-4000-8000-000000000003',
      isGm: true,
      retired: false,
      discordId: gmId,
      discordName: 'fixture-gm',
      realName: 'Fixture GM',
      characterName: 'GM',
      companions: [],
    }],
    latest: null,
    next: [{
      id: slotId,
      number: 0,
      date: '2090-01-02',
      startsAt: '2090-01-02T10:00:00.000Z',
      duration: 90,
      skipped: false,
      extra: false,
      sessionZero: false,
      canEditSlot: true,
      canSkip: true,
      content: { title: 'The Crossing', teaser: 'Roll initiative.' },
    }],
  };
}

function adminCampaign() {
  const c = campaign();
  return {
    ...c,
    gmId,
    canChangeStartNumber: false,
    settings: { mode: 'off', updateNextTitle: false, titlePrefix: 'Act I:', foundryWorld: 'bloodlords' },
    rules: [{
      id: '00000000-0000-4000-8000-000000000004', effective: '2090-01-02', firstDate: '2090-01-02',
      localTime: '19:00', timezone: 'Asia/Tokyo', pattern: 'biweekly', honorsDst: false, duration: 90,
    }],
  };
}

const reply = (json, status = 200) => ({ json, status });
const error = (status, message) => reply({ error: message }, status);

async function fixture(t, { me = account(), routes = {}, locale = 'fr-FR', viewport = { width: 390, height: 844 } } = {}) {
  const staticDir = process.env.TEST_DIST || 'dist';
  const index = join(staticDir, 'index.html');
  assert.ok(existsSync(index), `Missing ${index}; provide a built UI via TEST_DIST or dist`);
  const config = { admins: new Map(), clientId: 'fixture-client', secret: 'fixture-signing-key' };
  const server = makeApp({}, config, { staticDir }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  config.origin = base;
  const page = await openPage(t, { viewport, locale, timezoneId: browserZone, serviceWorkers: 'block' });
  const handlers = { 'GET /me': me ? reply(me) : error(401, 'Sign in with Discord'), 'GET /notifications': reply({ enabled: false, failed: false, configured: false }), ...routes };
  let oauthRedirect;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith(`${apiPrefix}/`)) {
      const key = `${request.method()} ${url.pathname.slice(apiPrefix.length)}`;
      const handler = handlers[key];
      return route.fulfill((typeof handler === 'function' ? await handler(request, url) : handler)
        ?? error(404, `Unexpected fixture request: ${key}`));
    }
    const authPath = url.pathname.toLowerCase();
    if (/^\/auth\/login\/?$/.test(authPath)) {
      if (!url.searchParams.has('tz') && request.isNavigationRequest()) return route.continue();
      // Inspect the loopback server's redirect without following it to Discord.
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() !== 302) return route.fulfill({ response });
      oauthRedirect = response.headers().location;
      return route.fulfill({ status: 202, body: 'Discord OAuth fixture' });
    }
    if (authPath.startsWith('/auth/')) return route.abort();
    return route.continue();
  });
  return { page, base, oauthRedirect: () => oauthRedirect };
}

const field = (scope, name) => scope.getByLabel(name, { exact: true });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const visible = (locator) => locator.waitFor({ state: 'visible' });
const marker = (input) => input.locator('..').locator('.required-marker');
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const section = (scope, name) => scope.getByText(name, { exact: true });

function measureLabel(scope, name) {
  return field(scope, name).evaluate((input) => {
    const caption = input.closest('label').firstElementChild;
    const star = caption.querySelector('.required-marker');
    const range = document.createRange();
    range.selectNodeContents(caption.firstElementChild);
    const textLines = [...range.getClientRects()];
    range.selectNodeContents(star);
    const starLine = range.getBoundingClientRect();
    const { top, left } = input.getBoundingClientRect();
    return {
      lines: textLines.length,
      starAttached: star.textContent === '\u00a0*' && starLine.width > 0 && Math.abs(starLine.bottom - textLines.at(-1).bottom) < 2,
      top,
      left,
    };
  });
}

async function checkLabelLayout(page, ...names) {
  const viewport = page.viewportSize();
  for (const width of [320, 375, 552, 815, 1280]) {
    await page.setViewportSize({ ...viewport, width });
    for (const name of names) {
      const { lines, starAttached } = await measureLabel(page, name);
      assert.deepEqual({ lines, starAttached }, { lines: 1, starAttached: true }, `${name} at ${width}px`);
    }
    assert.ok(await noOverflow(page), `Overflow at ${width}px`);
  }
  await page.setViewportSize(viewport);
}

async function submit(page, method, path, click) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `${apiPrefix}${path}`
      && response.request().method() === method),
    click(),
  ]);
  const request = response.request();
  assert.equal(request.headers()['x-csrf-token'], csrf);
  return { status: response.status(), data: request.postDataJSON() };
}

async function createForm(t, routes = {}) {
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: { 'GET /campaigns': reply([]), ...routes } });
  await page.goto(base);
  await section(page, 'Create a campaign').click();
  return page;
}

async function editSlot(page) {
  const slot = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'The Crossing' }) });
  const form = slot.locator('details').filter({ has: section(page, 'Edit time or duration') });
  await form.locator('summary').click();
  return form;
}

function assertNoLegacySettings(settings) {
  assert.ok(!Object.hasOwn(settings, 'driveFolder') && !Object.hasOwn(settings, 'foundryServer'));
}

const calendarWeek = {
  today: '2026-12-31', monday: '2026-12-28', minDate: '2024-10-15', maxDate: '2027-12-31',
};

async function openCalendar(t, handler, timezone = 'UTC', locale, viewport = { width: 1280, height: 900 }) {
  const { page, base } = await fixture(t, {
    me: account({ admin: true, timezone }), locale, viewport,
    routes: { 'GET /admin/calendar': handler },
  });
  await page.goto(`${base}/admin/calendar`);
  return page;
}

test('calendar separates campaign state from skipped games and stacks overlapping sessions', async t => {
  const item = {
    campaignId, gm: 'fixture-gm', startsAt: '2026-12-30T18:00:00Z', duration: 210, number: 1,
    title: '', teaser: '', skipped: false, extra: false, status: 'active',
  };
  const rows = [
    { name: 'First game', title: 'Beyond the horizon '.repeat(10), teaser: 'Long teaser\n'.repeat(150) },
    { name: 'Second game', campaignId: `${campaignId.slice(0, -1)}2`, startsAt: '2026-12-30T18:15:00Z', extra: true },
    { name: 'Old game', status: 'ended' },
    { name: 'Sleeping game', status: 'paused' },
    { name: 'New game', status: 'setup' },
    { name: 'Missed game', skipped: true, number: null },
  ].map((row, i) => ({ ...item, ...row, id: String(i) }));
  const page = await openCalendar(t, reply({ ...calendarWeek, rows }));
  const game = name => page.getByRole('button').filter({ hasText: name });
  await game('First game').waitFor();
  await game('Old game').waitFor();
  assert.equal(await button(page, 'Timeline').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('.calendar-summary').innerText(), /3 entries · 3 hidden/);
  for (const [filter, name] of [[/paused/i, 'Sleeping game'], [/setup/i, 'New game'], [/skipped/i, 'Missed game']]) {
    assert.equal(await game(name).count(), 0);
    const check = page.getByRole('checkbox', { name: filter });
    await check.check();
    await game(name).waitFor();
    await check.uncheck();
    assert.equal(await game(name).count(), 0);
  }
  for (const mode of ['Agenda', 'Timeline']) {
    await button(page, mode).click();
    for (const width of [320, 390, 551, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await noOverflow(page), `Calendar ${mode} overflow at ${width}`);
      const a = await game('First game').boundingBox(), b = await game('Second game').boundingBox();
      assert.ok(a.height >= 44 && b.height >= 44);
      assert.ok(a.y + a.height <= b.y || b.y + b.height <= a.y);
    }
  }
  const band = game('First game').locator('.calendar-duration');
  const other = game('Second game').locator('.calendar-duration');
  assert.notEqual(await band.evaluate(el => getComputedStyle(el).backgroundColor), await other.evaluate(el => getComputedStyle(el).backgroundColor));
  assert.ok((await band.boundingBox()).x < (await other.boundingBox()).x);
  const axis = await page.locator('.calendar-ruler > div').boundingBox();
  const track = await game('First game').locator('.calendar-track').boundingBox();
  assert.ok(Math.abs(axis.x - track.x) < 2 && Math.abs(axis.width - track.width) < 2);
  await game('First game').click();
  const dialog = page.getByRole('dialog');
  assert.ok((await dialog.textContent()).includes(rows[0].title.trim()));
  assert.equal(await dialog.getByRole('link', { name: 'View in campaign' }).getAttribute('href'),
    `${campaignPath}?around=${rows[0].id}&date=${calendarWeek.today}`);
  assert.equal(await dialog.evaluate(el => el.scrollTop), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'calendar-session');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await game('First game').evaluate(el => el === document.activeElement));
});

test('calendar phone filters distinguish hidden games from an empty week', async t => {
  const page = await openCalendar(t, reply({ ...calendarWeek, rows: [{
    id: 'hidden', campaignId, name: 'Hidden game', gm: 'fixture-gm', status: 'paused',
    startsAt: '2026-12-30T18:00:00Z', duration: 60, number: 1, skipped: true,
  }] }), 'UTC', 'en-US', { width: 390, height: 844 });
  await page.getByText('All entries are hidden. Turn on the filters to see them.').waitFor();
  const game = page.getByRole('button', { name: /Hidden game/ });
  const days = page.locator('.calendar-day');
  assert.equal(await button(page, 'Agenda').getAttribute('aria-pressed'), 'true');
  assert.equal(await days.count(), 0);
  const paused = page.getByRole('checkbox', { name: 'Paused campaigns' });
  const skipped = page.getByRole('checkbox', { name: 'Skipped sessions' });
  assert.equal(await paused.isVisible(), false);
  await button(page, 'Filters (0)').click();
  await paused.check();
  assert.equal(await game.count(), 0);
  await skipped.check();
  await game.waitFor();
  assert.match(await page.locator('.calendar-summary').innerText(), /1 entry · 0 hidden/);
  assert.equal(await days.count(), 1);
  assert.ok(await days.filter({ has: game }).isVisible());
  assert.deepEqual(await game.locator('.badge').allTextContents(), ['paused', 'skipped']);
  await button(page, 'Timeline').click();
  assert.equal(await days.count(), 7);
  assert.equal(await page.locator('.calendar-empty').count(), 6);
  assert.ok(await game.isVisible());
  await button(page, 'Agenda').click();
  assert.equal(await days.count(), 1);
  await button(page, 'Filters (2)').click();
  assert.equal(await skipped.isVisible(), false);
  await button(page, 'Filters (2)').click();
  await button(page, 'Clear filters').click();
  assert.equal(await game.count(), 0);
  assert.match(await page.locator('.calendar-summary').innerText(), /0 entries · 1 hidden/);
  assert.equal(await days.count(), 0);
  assert.ok(await noOverflow(page));
  await button(page, 'Timeline').click();
  assert.equal(await days.count(), 7);
  assert.equal(await page.locator('.calendar-empty').count(), 7);
});

async function assertCalendarRange(card, expected) {
  for (const value of [await card.locator('small').innerText(), await card.getAttribute('title'), await card.getAttribute('aria-label')]) {
    assert.match(value, expected);
  }
}

test('calendar splits overnight games and preserves both offsets during fall-back', async t => {
  const common = { campaignId, status: 'active', gm: 'fixture-gm', number: 1, title: '', teaser: '' };
  const page = await openCalendar(t, reply({
    ...calendarWeek, monday: '2026-10-26', today: '2026-11-01',
    rows: [
      { ...common, id: 'overnight', name: 'Midnight', startsAt: '2026-10-28T04:30:00Z', duration: 90 },
      { ...common, id: 'repeat', name: 'Clock tower', startsAt: '2026-11-01T06:30:00Z', duration: 60 },
    ],
  }), 'America/Chicago', 'en-US');
  const night = page.getByRole('button').filter({ hasText: 'Midnight' });
  await night.first().waitFor();
  assert.equal(await night.count(), 2);
  assert.match(await night.first().innerText(), /continues/);
  assert.match(await night.last().innerText(), /continued/);
  assert.equal(await page.locator('#calendar-2026-11-01').getByText('Clock change').count(), 1);
  const fold = page.getByRole('button').filter({ hasText: 'Clock tower' });
  await assertCalendarRange(fold, /1:30.*[−-]5.*1:30.*[−-]6/);
  await fold.click();
  const details = page.getByRole('dialog');
  assert.match(await details.innerText(), /When · America\/Chicago/);
  assert.match(await details.innerText(), /1:30.*CDT.*1:30.*CST/);
  await button(details, 'Close').click();
  await details.waitFor({ state: 'hidden' });
});

test('calendar adds offsets only to displayed intervals crossing spring-forward', async t => {
  const common = { campaignId, status: 'active', gm: 'fixture-gm', number: 1, title: '', teaser: '' };
  const page = await openCalendar(t, reply({
    ...calendarWeek, monday: '2027-03-08', today: '2027-03-14',
    rows: [
      { ...common, id: 'spring', name: 'Spring game', startsAt: '2027-03-14T05:30:00Z', duration: 180 },
      { ...common, id: 'morning', name: 'Morning game', startsAt: '2027-03-14T12:00:00Z', duration: 60 },
      { ...common, id: 'noon', name: 'Noon game', startsAt: '2027-03-14T17:00:00Z', duration: 60 },
    ],
  }), 'America/Chicago');
  const game = name => page.getByRole('button').filter({ hasText: name });
  const spring = game('Spring game');
  await spring.last().waitFor();
  assert.equal(await spring.count(), 2);
  await assertCalendarRange(spring.first(), /23:30–0?0:00 · continues$/);
  await assertCalendarRange(spring.last(), /0?0:00.*[−-]6.*0?3:30.*[−-]5/);
  await assertCalendarRange(game('Morning game'), /0?7:00–0?8:00(?:$| · )/);
  await assertCalendarRange(game('Noon game'), /12:00–13:00(?:$| · )/);
  assert.equal(await page.locator('#calendar-2027-03-14').getByText('Clock change').count(), 1);
});

test('calendar navigation crosses years and stops at retained history and the last generated week', async t => {
  const page = await openCalendar(t, (_req, url) => {
    const anchor = url.searchParams.get('date') || calendarWeek.today;
    const day = new Date(`${anchor}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
    return reply({ ...calendarWeek, monday: day.toISOString().slice(0, 10), rows: [] });
  });
  const displayed = date => page.locator(`time[datetime="${date}"]`).waitFor();
  await displayed('2026-12-28');
  await page.getByText('No games scheduled this week.', { exact: true }).waitFor();
  const historyLength = await page.evaluate(() => history.length);
  await button(page, 'Next week').click();
  await displayed('2027-01-04');
  await button(page, 'Previous week').click();
  await displayed('2026-12-28');
  const year = page.getByRole('combobox', { name: 'Year' });
  const month = page.getByRole('combobox', { name: 'Month' });
  await page.setViewportSize({ width: 320, height: 840 });
  assert.equal(await month.isVisible(), false);
  await button(page, 'Jump to').click();
  assert.ok(await month.isVisible());
  assert.equal(await month.evaluate(el => getComputedStyle(el).fontSize), '16px');
  assert.ok(await noOverflow(page));
  await year.selectOption('2024');
  await displayed('2024-12-01');
  await month.selectOption('10');
  await displayed(calendarWeek.minDate);
  assert.ok(await button(page, 'Previous week').isDisabled());
  assert.ok(await month.locator('option[value="9"]').isDisabled());
  await year.selectOption('2027');
  await displayed('2027-10-01');
  await month.selectOption('12');
  await displayed('2027-12-01');
  for (const day of ['06', '13', '20', '27']) {
    await button(page, 'Next week').click();
    await displayed(`2027-12-${day}`);
  }
  assert.ok(await button(page, 'Next week').isDisabled());
  await button(page, 'This week').click();
  await displayed(calendarWeek.today);
  assert.equal(await page.evaluate(() => history.length), historyLength);
  const path = page.url().split('?')[0];
  for (const [query, visible, normalized] of [
    ['2027-02-30', calendarWeek.today, null],
    ['2020-01-01', calendarWeek.minDate, calendarWeek.minDate],
    ['2030-01-01', calendarWeek.maxDate, calendarWeek.maxDate],
  ]) {
    await page.goto(`${path}?date=${query}`);
    await button(page, 'Timeline').click();
    await displayed(visible);
    assert.equal(new URL(page.url()).searchParams.get('date'), normalized);
  }
});

test('schedule interleaves skipped dates and browses playable offsets without duplicates', async t => {
  const c = campaign();
  const row = (id, startsAt) => ({ ...c.next[0], id, startsAt, skipped: true, number: null, canSkip: false, content: null });
  const near = row('near', '2090-01-01T10:00:00Z');
  const far = row('far', '2090-02-01T10:00:00Z');
  const farther = row('farther', '2090-03-01T10:00:00Z');
  const latest = row('latest', '2020-03-03T10:00:00Z');
  const older = row('older', '2020-03-01T10:00:00Z');
  const newer = row('newer', '2020-03-02T10:00:00Z');
  c.latest = latest;
  c.upcoming = [near, ...c.next];
  const { page, base } = await fixture(t, { routes: {
    [`GET ${campaignPath}`]: reply(c),
    [`GET ${campaignPath}/slots`]: (_request, url) => {
      const query = Object.fromEntries(url.searchParams);
      if (query.type === 'skipped') {
        assert.deepEqual(query, { type: 'skipped', offset: '0', limit: '12' });
        return reply({ rows: [near, far, farther, latest, newer, older], more: false });
      }
      assert.deepEqual(query, { type: 'upcoming', limit: '12', inline: 'true', offset: query.offset });
      if (query.offset === '4') return reply({ rows: [near, far], more: true });
      assert.equal(query.offset, '16');
      return reply({ rows: [farther], more: false });
    },
  } });
  await page.goto(`${base}${campaignPath}`);
  const cards = page.locator('article.session');
  const dates = () => cards.locator('time').evaluateAll(times => times.map(time => time.dateTime));
  const at = row => cards.filter({ has: page.locator(`time[datetime="${row.startsAt}"]`) });
  await section(at(near), 'Skipped').waitFor();
  assert.deepEqual(await dates(), [...c.next, near, latest].map(row => row.startsAt));
  assert.equal(await at(near).getByRole('heading').count(), 0);
  assert.equal(await button(at(near), 'Restore session').count(), 0);
  await button(page, 'Browse further').click();
  await section(at(far), 'Skipped').waitFor();
  assert.equal(await at(near).count(), 1);
  await button(page, 'Next page').click();
  await section(at(farther), 'Skipped').waitFor();
  await button(page, 'Previous').click();
  await section(at(far), 'Skipped').waitFor();
  await button(page, 'Skipped slots').click();
  await section(at(newer), 'Skipped').waitFor();
  assert.deepEqual(await dates(), [...c.next, near, latest, far, farther, newer, older].map(row => row.startsAt));
});

test('focused Session 0 restoration supports Escape and retry, then retains the selected date', async t => {
  const campaignData = campaign();
  const target = { ...campaignData.next[0], startsAt: '2027-01-05T04:00:00Z' };
  let previews = 0;
  let releasePreview;
  const delayedPreview = new Promise(resolve => { releasePreview = resolve; });
  const content = target.content;
  Object.assign(target, { skipped: true, number: null, content: null });
  const { page, base } = await fixture(t, { me: account({ admin: true, timezone: 'America/New_York' }), locale: 'en-US', routes: {
    [`GET ${campaignPath}`]: () => reply({ ...campaignData, focus: { rows: [target], earlier: null, later: null } }),
    [`GET ${slotPath}/restore-preview`]: async () => {
      const attempt = ++previews;
      if (attempt === 1) await delayedPreview;
      if (attempt === 2) return error(503, 'Preview temporarily unavailable');
      return reply({ number: 0, title: content.title, hasTeaser: false, from: null,
        startsAt: target.startsAt, shifted: 0, revision: 'fixture-revision' });
    },
    [`PUT ${slotPath}/skip`]: request => {
      assert.deepEqual(request.postDataJSON(), { skipped: false, revision: 'fixture-revision' });
      Object.assign(target, { skipped: false, number: 0, content });
      return reply({ ok: true });
    },
  } });
  const focused = `${base}${campaignPath}?around=${slotId}&date=2027-01-04`;
  await page.goto(focused);
  const selected = page.getByRole('article').filter({ hasText: 'Selected from calendar' });
  const restore = button(selected, 'Restore session');
  const dialog = page.getByRole('dialog', { name: 'Restore session' });
  const pending = page.waitForRequest(`${base}${apiPrefix}${slotPath}/restore-preview`);
  await restore.click();
  await pending;
  await dialog.getByRole('status').filter({ hasText: 'Loading restore preview' }).waitFor();
  assert.ok(await button(dialog, 'Restore session').isDisabled());
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  releasePreview();
  await restore.click();
  await dialog.getByRole('alert').filter({ hasText: 'Preview temporarily unavailable' }).waitFor();
  await button(dialog, 'Refresh preview').click();
  await section(dialog, 'Session 0: The Crossing').waitFor();
  assert.match(await dialog.innerText(), /January 4, 2027.*11:00\s*PM.*America\/New_York/);
  assert.doesNotMatch(await dialog.innerText(), /currently scheduled|teaser|earlier/i);
  await button(dialog, 'Restore session').click();
  await selected.getByRole('heading', { name: 'The Crossing' }).waitFor();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(page.url(), focused);
  await page.waitForFunction(() => document.activeElement?.classList.contains('session-selected'));
});

test('calendar opens a focused schedule, keeps its week and reloads the focus after edits', async t => {
  const c = campaign();
  const target = Object.assign(c.next[0], { startsAt: '2027-01-05T04:00:00Z' });
  const earlier = { ...target, id: '00000000-0000-4000-8000-000000000006', startsAt: '2026-11-03T04:00:00Z',
    number: null, skipped: true, canEditSlot: false, canSkip: false, content: null };
  const origin = '2027-01-04';
  const { page, base } = await fixture(t, { me: account({ admin: true, timezone: 'America/New_York' }), locale: 'en-US', routes: {
    'GET /admin/calendar': (_request, url) => {
      const requested = url.searchParams.get('date');
      assert.ok(requested === null || requested === origin);
      return reply(requested ? { ...calendarWeek, monday: origin,
        rows: [{ ...target, campaignId, name: c.name, status: c.status, title: target.content.title }] }
        : { ...calendarWeek, rows: [] });
    },
    [`GET ${campaignPath}`]: (_request, url) => {
      const around = url.searchParams.get('around');
      if (around === null) return reply(c);
      const rows = [earlier, target];
      const focus = around === target.id ? { rows, earlier: earlier.id, later: null }
        : around === earlier.id ? { rows, earlier: null, later: target.id } : null;
      return reply({ ...c, focus });
    },
    [`PATCH ${slotPath}`]: request => {
      Object.assign(target, request.postDataJSON());
      return reply({ ok: true });
    },
  } });
  const calendar = `${base}/admin/calendar`;
  const context = `date=${origin}&show=setup&view=timeline`;
  const focused = (id) => `${base}${campaignPath}?around=${id}&${context}`;
  const selected = page.getByRole('article').filter({ hasText: 'Selected from calendar' });
  const calendarSlot = page.getByRole('button').filter({ hasText: c.name }).first();
  const calendarLink = page.getByRole('link', { name: 'Calendar', exact: true });
  const open = async () => {
    await calendarSlot.click();
    await page.getByRole('dialog').getByRole('link', { name: 'View in campaign' }).click();
    await page.waitForURL(focused(slotId));
    await selected.waitFor();
  };
  await page.goto(calendar);
  assert.equal(await button(page, 'Agenda').getAttribute('aria-pressed'), 'true');
  await button(page, 'Filters (0)').click();
  await page.getByRole('checkbox', { name: 'Setup campaigns' }).check();
  await button(page, 'Filters (1)').click();
  await button(page, 'Timeline').click();
  await button(page, 'Next week').click();
  await open();
  await page.getByRole('heading', { name: 'Sessions around January 4, 2027' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.classList.contains('session-selected'));
  assert.ok(await page.getByText('Add an extra session date', { exact: true }).isVisible());
  assert.deepEqual(await page.getByRole('article').getByRole('heading').allTextContents(), ['The Crossing']);
  const skipped = page.locator('article.skipped');
  await section(skipped, 'Skipped').waitFor();
  assert.equal(await button(skipped, 'Restore session').count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Upcoming sessions' }).count(), 0);
  assert.equal(await button(page, 'Browse further').count(), 0);
  assert.ok(await button(page, 'Later sessions').isDisabled());
  await page.goBack();
  await page.waitForURL(url => url.pathname === '/admin/calendar' && url.searchParams.get('date') === origin && url.searchParams.get('show') === 'setup' && url.searchParams.get('view') === 'timeline');
  assert.equal(await button(page, 'Timeline').getAttribute('aria-pressed'), 'true');
  await button(page, 'Filters (1)').click();
  assert.ok(await page.getByRole('checkbox', { name: 'Setup campaigns' }).isChecked());
  await open();
  await calendarLink.click();
  await page.waitForURL(url => url.pathname === '/admin/calendar' && url.searchParams.get('date') === origin && url.searchParams.get('show') === 'setup' && url.searchParams.get('view') === 'timeline');
  assert.equal(await button(page, 'Timeline').getAttribute('aria-pressed'), 'true');
  await button(page, 'Filters (1)').click();
  assert.ok(await page.getByRole('checkbox', { name: 'Setup campaigns' }).isChecked());
  await open();
  await button(page, 'Earlier sessions').click();
  await page.waitForURL(focused(earlier.id));
  await section(selected, 'Skipped').waitFor();
  assert.ok(await button(page, 'Earlier sessions').isDisabled());
  await button(page, 'Later sessions').click();
  await page.waitForURL(focused(slotId));
  const form = await editSlot(page);
  await field(form, 'Duration (minutes)').fill('105');
  await submit(page, 'PATCH', slotPath, () => button(form, 'Save').click());
  await selected.locator('time').filter({ hasText: '105 min' }).waitFor();
  assert.ok(await noOverflow(page));

  await button(page, 'Return to current schedule').click();
  await page.getByRole('heading', { name: 'Upcoming sessions' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has('around'), false);
  assert.equal(await calendarLink.getAttribute('href'), `/admin/calendar?${context}`);
  await page.goto(focused('stale'));
  await page.getByRole('status').filter({ hasText: 'The selected session is no longer available.' }).waitFor();
  await page.getByRole('heading', { name: 'Upcoming sessions' }).waitFor();
});

test('dashboard saves the account timezone and uses it on campaign pages', async (t) => {
  const me = account();
  const { id, name, shortName, system, description, status, next: [slot] } = campaign();
  const summary = { id, name, shortName, system, description, status, gm: 'fixture-gm' };
  const { page, base } = await fixture(t, { me, routes: {
    'PATCH /me': (request) => {
      me.timezone = request.postDataJSON().timezone;
      return reply({ id: me.id, handle: me.handle, timezone: me.timezone });
    },
    'GET /campaigns': () => {
      const weekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: me.timezone }).format(new Date(slot.startsAt));
      return reply([
        { ...summary, next: slot, recurrence: `${weekday} · Every 2 weeks` },
        { ...summary, id: '00000000-0000-4000-8000-000000000005', name: 'Manual campaign', next: null, recurrence: 'No fixed schedule' },
      ]);
    },
    [`GET ${campaignPath}`]: reply(campaign()),
  } });
  await page.goto(base);
  await page.getByRole('heading', { name: 'Your campaigns' }).waitFor();
  for (const name of ['Create a campaign', 'Calendar', 'Processing', 'API keys', 'Discord settings'])
    assert.equal(await page.getByText(name, { exact: true }).count(), 0, name);
  const buildLabel = page.locator('header.top .build-label');
  const label = await buildLabel.innerText();
  const series = pkg.version.split('.').slice(0, 2).join('.');
  assert.match(label, new RegExp(`^v${RegExp.escape(series)}\\.(0|[1-9]\\d*)$`));
  const card = page.getByRole('article').filter({ has: page.getByRole('link', { name: 'Fixture Vale' }) });
  assert.match(await card.innerText(), /GM fixture-gm\s+Regular schedule\s+Sunday · Every 2 weeks\s+Next session/);
  await page.locator('.profile summary').click();
  await page.getByText('GM · assigned campaigns', { exact: true }).waitFor();
  assert.equal(await button(page, 'Act as GM…').count(), 0);
  assert.equal(await button(page, 'Return to Superadmin').count(), 0);
  await field(page, 'Your IANA timezone').fill('Asia/Tokyo');
  assert.deepEqual(await submit(page, 'PATCH', '/me', () => button(page, 'Save timezone').click()), {
    status: 200, data: { timezone: 'Asia/Tokyo' },
  });
  await card.getByText('Monday · Every 2 weeks', { exact: true }).waitFor();
  await page.locator('.profile summary').click();
  assert.match(await card.locator('time').innerText(), /lundi.*19:00/);
  assert.match(await page.getByRole('article').filter({ has: page.getByRole('link', { name: 'Manual campaign' }) }).innerText(), /No fixed schedule\s+Next session\s+Nothing scheduled/);
  assert.ok(await noOverflow(page));
  await card.getByRole('link', { name: 'Fixture Vale' }).click();
  await page.getByRole('heading', { name: 'The Crossing' }).waitFor();
  assert.match(await page.locator('time').innerText(), /lundi.*19:00/);
  assert.equal(await buildLabel.innerText(), label);
  assert.equal(await button(page, 'Configure').count(), 0);
  assert.equal(await button(page, 'Audit').count(), 0);
});

test('acting GM mode hides admin controls and rejects direct admin navigation', async (t) => {
  const c = campaign();
  c.cast[0] = { ...c.cast[0], discordId: adminId, discordName: 'fixture-admin' };
  const me = { ...account({ id: adminId }), actingAs: true, actingScope: 'fixture-scope' };
  const { page, base } = await fixture(t, { me, routes: { [`GET ${campaignPath}`]: reply(c) } });
  await page.goto(`${base}${campaignPath}`);
  await page.getByRole('heading', { name: c.name, exact: true }).waitFor();
  assert.equal(await button(page, 'Configure').count(), 0);
  assert.equal(await button(page, 'Audit').count(), 0);
  for (const name of ['Processing', 'API keys', 'Calendar', 'Discord settings'])
    assert.equal(await page.getByRole('link', { name, exact: true }).count(), 0, name);
  assert.equal(await button(page, 'Act as GM…').count(), 0);
  await visible(button(page, 'Return to Superadmin'));
  await page.goto(`${base}/admin/processing`);
  await page.getByRole('alert').filter({ hasText: 'Superadmin access required.' }).waitFor();
});

test('GM edits a session in local time and saves UTC with the new duration', async (t) => {
  const c = campaign();
  const { page, base } = await fixture(t, { me: account({ timezone: 'Asia/Tokyo' }), routes: {
    [`GET ${campaignPath}`]: () => reply(c),
    [`PATCH ${slotPath}`]: (request) => {
      Object.assign(c.next[0], request.postDataJSON());
      return reply({ ok: true });
    },
  } });
  await page.goto(`${base}${campaignPath}`);
  const form = await editSlot(page);
  await section(form, 'Timezone: Asia/Tokyo').waitFor();
  const time = field(form, 'Time');
  assert.equal(await marker(time).isVisible(), true);
  assert.equal(await time.inputValue(), '19:00');
  await time.fill('20:15');
  await field(form, 'Duration (minutes)').fill('105');
  assert.deepEqual(await submit(page, 'PATCH', slotPath, () => button(form, 'Save').click()), {
    status: 200, data: { startsAt: '2090-01-02T11:15:00.000Z', duration: 105 },
  });
  await page.locator('time').filter({ hasText: /20:15.*105 min/ }).waitFor();
  assert.ok(await noOverflow(page));
});

test('desktop cast displays the GM and marks only required fields', async (t) => {
  const { page, base } = await fixture(t, { viewport: { width: 1280, height: 800 }, routes: {
    [`GET ${campaignPath}`]: reply(campaign()),
  } });
  await page.goto(`${base}${campaignPath}`);
  await button(page, 'Cast').click();
  await page.getByRole('heading', { name: 'Cast & companions' }).waitFor();
  assert.equal(await section(page, '@fixture-gm · GM').count(), 1);
  const edit = section(page, 'Edit GM details');
  await edit.click();
  const gmForm = page.locator('details').filter({ has: edit });
  assert.equal(await marker(field(gmForm, 'Real name')).isVisible(), true);
  assert.equal(await marker(field(gmForm, 'Character name')).isVisible(), false);
  const add = section(page, 'Add a player');
  await add.click();
  const playerForm = page.locator('details.panel').filter({ has: add });
  assert.equal(await marker(field(playerForm, 'Real name')).isVisible(), false);
});

test('extra session labels fit side by side with a long timezone on a narrow viewport', async (t) => {
  const timezone = 'America/Argentina/ComodRivadavia';
  const { page, base } = await fixture(t, { viewport: { width: 560, height: 800 }, me: account({ timezone }), routes: {
    [`GET ${campaignPath}`]: reply(campaign()),
  } });
  await page.goto(`${base}${campaignPath}`);
  const extraSession = page.locator('details.panel').filter({ hasText: 'Add an extra session date' });
  await extraSession.locator('summary').click();
  await section(extraSession, `Timezone: ${timezone}`).waitFor();
  const extraDate = await measureLabel(extraSession, 'Date and time');
  const extraDuration = await measureLabel(extraSession, 'Duration (minutes)');
  assert.ok(extraDate.lines === 1 && extraDate.starAttached);
  assert.ok(extraDate.left < extraDuration.left && Math.abs(extraDate.top - extraDuration.top) < 1);
  assert.ok(await noOverflow(page));
});

test('campaign creation form shows conditional required markers and fits mobile through desktop', async (t) => {
  const page = await createForm(t);
  const prefix = field(page, 'Title prefix');
  assert.equal(await marker(prefix).isVisible(), false);
  const repeats = field(page, 'Repeats');
  const ordinal = field(page, 'Weekday in month');
  assert.equal(await marker(repeats).isVisible(), true);
  assert.equal(await marker(ordinal).isVisible(), false);
  await repeats.selectOption('monthly');
  assert.equal(await marker(ordinal).isVisible(), true);
  await repeats.selectOption('weekly');

  await section(page, 'RPG processing').click();
  const mode = field(page, 'Processing mode');
  const folder = field(page, 'Obsidian campaign folder');
  assert.equal(await marker(mode).isVisible(), false);
  assert.equal(await marker(folder).isVisible(), false);
  await mode.selectOption('full');
  assert.equal(await marker(folder).isVisible(), true);
  await mode.selectOption('off');
  assert.equal(await marker(folder).isVisible(), false);
  assert.equal(await prefix.inputValue(), '');
  const info = page.locator('details').filter({ has: section(page, 'Campaign information') });
  assert.equal(await field(info, 'Title prefix').count(), 1);
  assert.equal(await field(page, 'Starting time').inputValue(), '18:00');
  await checkLabelLayout(page, 'Campaign name', 'GM Discord handle', 'Starting session number', 'First session date', 'Campaign timezone');
  assert.match(await page.locator('#rule-dates-help').innerText(), /first session sets the weekday/i);
});

test('campaign recurrence enables DST only for valid dates and zones with clock changes', async (t) => {
  const page = await createForm(t);
  const date = field(page, 'First session date');
  const zone = field(page, 'Campaign timezone');
  const dst = page.getByRole('checkbox', { name: 'DST', exact: true });
  await date.fill('2026-01-02');
  assert.equal(await zone.inputValue(), 'America/Chicago');
  assert.equal(await dst.isEnabled(), true);
  assert.equal(await dst.isChecked(), true);
  await zone.fill('Europe/London');
  assert.equal(await dst.isEnabled(), true);
  assert.equal(await dst.isChecked(), true);
  await dst.uncheck();
  await zone.fill('Europe/');
  assert.equal(await dst.isDisabled(), true);
  await zone.fill('Asia/Ho_Chi_Minh');
  assert.equal(await dst.isDisabled(), true);
  assert.equal(await dst.isChecked(), false);
  await page.getByText(/has no clock changes in the 12 months/).waitFor();
  await zone.fill('America/Chicago');
  assert.equal(await dst.isEnabled(), true);
  assert.equal(await dst.isChecked(), false);
  await dst.check();
  await date.fill('');
  assert.equal(await dst.isDisabled(), true);
  await date.fill('2026-01-02');
  assert.equal(await dst.isChecked(), true);
  await zone.fill('UTC');
  assert.equal(await dst.isDisabled(), true);
  assert.equal(await dst.isChecked(), false);
});

test('admin creates a campaign with validated Foundry and Discord settings', async (t) => {
  let created;
  const firstDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const page = await createForm(t, {
    'POST /campaigns': (request) => {
      const { rule, gmName, ...data } = request.postDataJSON();
      const c = adminCampaign();
      const [slot] = c.next;
      created = {
        ...c, ...data, canChangeStartNumber: true,
        rules: [{ ...c.rules[0], ...rule }],
        next: [{ ...slot, date: rule.firstDate, startsAt: `${rule.firstDate}T${rule.localTime}:00.000Z`, duration: rule.duration, content: null }],
        cast: [{ ...c.cast[0], discordName: gmName, realName: gmName }],
      };
      return reply({ id: campaignId }, 201);
    },
    [`GET ${campaignPath}`]: () => created ? reply(created) : error(404, 'Campaign not found'),
  });
  await field(page, 'First session date').fill(firstDate);
  await field(page, 'Campaign timezone').fill('UTC');
  await field(page, 'Campaign name').fill('New Vale');
  await field(page, 'Short name').fill('NV');
  await field(page, 'Game system').fill('Test system');
  await field(page, 'GM Discord ID').fill(gmId);
  await field(page, 'GM Discord handle').fill('fixture-gm');
  await section(page, 'Foundry').click();
  const world = field(page, 'Foundry world ID');
  const posting = field(page, 'Foundry posting');
  assert.equal(await world.isEnabled(), true);
  assert.equal(await marker(world).isVisible(), false);
  await posting.check();
  assert.equal(await marker(world).isVisible(), true);
  assert.equal(await world.evaluate((input) => input.validity.valueMissing), true);
  await world.fill(' ');
  assert.equal(await world.evaluate((input) => input.validity.patternMismatch), true);
  await posting.uncheck();
  assert.equal(await marker(world).isVisible(), false);
  await world.fill('bloodlords');
  await posting.check();
  await section(page, 'Discord').click();
  const recording = field(page, 'Recording channel ID');
  await recording.fill(' 123456789012345699 ');
  assert.equal(await recording.inputValue(), '123456789012345699');
  const { status, data } = await submit(page, 'POST', '/campaigns', () => button(page, 'Create campaign').click());
  assert.equal(status, 201);
  assert.equal(data.rule.honorsDst, false);
  assert.equal(data.settings.titlePrefix, '');
  assert.equal(data.settings.foundryWorld, 'bloodlords');
  assert.equal(data.settings.foundryPosting, true);
  assert.equal(data.settings.recordingChannelId, '123456789012345699');
  assertNoLegacySettings(data.settings);
  await page.waitForURL(`**${campaignPath}`);
  await page.getByRole('heading', { name: 'New Vale', exact: true }).waitFor();
});

test('admin audit shows the creation event, actor, and localized timestamp', async (t) => {
  const me = account({ admin: true });
  const at = '2026-01-04T18:00:00.000Z';
  const { page, base } = await fixture(t, { me, routes: {
    [`GET ${campaignPath}`]: reply(adminCampaign()),
    [`GET ${campaignPath}/audit`]: reply({ rows: [{
      id: '00000000-0000-4000-8000-000000000006', campaignId, action: 'campaign.created', actor: adminId, at,
      detail: { name: 'Fixture Vale', gmName: 'fixture-gm' },
    }], more: false }),
  } });
  await page.goto(`${base}${campaignPath}`);
  await button(page, 'Audit').click();
  await section(page, 'Campaign created').waitFor();
  await section(page, `Actor: ${adminId}`).waitFor();
  const time = page.locator('time');
  assert.equal(await time.getAttribute('datetime'), at);
  const formatted = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short', timeZone: me.timezone }).format(new Date(at));
  assert.equal(await time.innerText(), formatted);
  assert.doesNotMatch(await time.innerText(), /lundi/);
});

test('admin edits campaign settings without changing the locked starting number or recurrence', async (t) => {
  const c = adminCampaign();
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    [`GET ${campaignPath}`]: () => reply(c),
    [`PATCH ${campaignPath}`]: (request) => {
      c.settings = request.postDataJSON().settings;
      return reply({ ok: true });
    },
  } });
  await page.goto(`${base}${campaignPath}`);
  await button(page, 'Configure').click();
  await section(page, 'Scheduling').click();
  const startNumber = field(page, 'Starting session number');
  assert.equal(await startNumber.isDisabled(), true);
  assert.equal(await marker(startNumber).isVisible(), false);
  const changeRecurrence = field(page, 'Change recurrence');
  await changeRecurrence.check();
  await checkLabelLayout(page, 'Change starts', 'First session date', 'Starting time', 'Campaign timezone', 'Duration (minutes)', 'Repeats');
  assert.equal(await field(page, 'First session date').getAttribute('aria-describedby'), 'rule-dates-help');
  assert.match(await page.locator('#rule-dates-help').innerText(), /old schedule stops applying.*same date unless you want a break/);
  await changeRecurrence.uncheck();
  const prefix = field(page, 'Title prefix');
  assert.equal(await prefix.inputValue(), 'Act I:');
  await prefix.fill('Act II:');
  await section(page, 'Foundry').click();
  const world = field(page, 'Foundry world ID');
  assert.equal(await world.inputValue(), 'bloodlords');
  await world.fill('');
  assert.equal(await world.evaluate((input) => input.validity.valid), true);
  await world.fill('bloodlords');
  const { status, data } = await submit(page, 'PATCH', campaignPath, () => button(page, 'Save campaign').click());
  assert.equal(status, 200);
  const { titlePrefix, mode, updateNextTitle, foundryPosting, foundryWorld } = data.settings;
  assert.deepEqual([titlePrefix, mode, updateNextTitle, foundryPosting, foundryWorld], ['Act II:', 'off', false, false, 'bloodlords']);
  assertNoLegacySettings(data.settings);
  assert.ok(!Object.hasOwn(data, 'startNumber') && !Object.hasOwn(data, 'rule'));
  await section(page, 'Saved.').waitFor();
});

test('admin dashboard filters campaigns and profile stays within narrow viewports', async (t) => {
  const me = { ...account({ admin: true }), handle: 'a'.repeat(100) };
  const c = campaign();
  const row = { ...c, gm: me.handle, next: c.next[0], recurrence: 'Every week' };
  const { page, base } = await fixture(t, { me, routes: {
    'GET /campaigns': reply([row, { ...row, id: 'paused-id', name: 'Paused fixture', status: 'paused', next: null }]),
  } });
  await page.goto(base);
  const configure = page.getByRole('link', { name: 'Configure Fixture Vale' });
  assert.equal(await configure.getAttribute('href'), `${campaignPath}?tab=configure`);
  assert.equal(await page.getByRole('link', { name: 'Campaigns' }).getAttribute('aria-current'), 'page');
  await field(page, 'Status').selectOption('paused');
  assert.equal(await configure.count(), 0);
  await page.getByRole('link', { name: 'Paused fixture', exact: true }).waitFor();
  await field(page, 'Status').selectOption('ended');
  await section(page, 'No campaigns match this status.').waitFor();
  await field(page, 'Status').selectOption('all');
  await page.locator('.profile summary').click();
  const panel = page.locator('.profile-panel');
  for (const width of [320, 390, 551, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const box = await panel.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `Profile at ${width}px`);
    assert.ok(await noOverflow(page), `Dashboard at ${width}px`);
    assert.equal(await field(page, 'Your IANA timezone').evaluate(el => getComputedStyle(el).fontSize), '16px');
  }
});

test('campaign status actions confirm separately and never save unrelated drafts', async (t) => {
  const c = adminCampaign();
  c.status = 'setup';
  const writes = [];
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    [`GET ${campaignPath}`]: () => reply(c),
    [`PATCH ${campaignPath}`]: request => {
      const data = request.postDataJSON();
      writes.push(data);
      if (writes.length === 1) return error(409, 'Foundry world already used');
      c.status = data.status;
      return reply({ ok: true });
    },
  } });
  await page.goto(`${base}${campaignPath}`);
  await button(page, 'Configure').click();
  const name = field(page, 'Campaign name');
  await name.fill(''); // Even an invalid unrelated draft must not be submitted or cleared.
  const confirmAction = async (label, accept) => {
    page.once('dialog', dialog => accept ? dialog.accept() : dialog.dismiss());
    await button(page, label).click();
  };
  await confirmAction('Activate campaign', true);
  await section(page, 'Foundry world already used').waitFor();
  assert.equal(await name.inputValue(), '');
  await confirmAction('Activate campaign', true);
  await section(page, 'Published. Readers can see the schedule.').waitFor();
  await confirmAction('Pause campaign', false);
  assert.equal(writes.length, 2);
  await confirmAction('Pause campaign', true);
  await button(page, 'Resume campaign').waitFor();
  await confirmAction('Resume campaign', true);
  await button(page, 'Pause campaign').waitFor();
  await confirmAction('Archive campaign…', false);
  assert.equal(writes.length, 4);
  assert.equal(await name.inputValue(), '');
  await confirmAction('Archive campaign…', true);
  await section(page, 'Closed permanently. Past sessions are retained.').waitFor();
  assert.deepEqual(writes.map(data => data.status), ['active', 'active', 'paused', 'active', 'ended']);
  for (const data of writes) {
    assert.equal(data.name, c.name);
    assert.equal(data.gmName, c.cast[0].discordName);
    assert.ok(!Object.hasOwn(data, 'settings') && !Object.hasOwn(data, 'rule'));
  }
  assert.equal(await name.inputValue(), '');
  assert.equal(await button(page, 'Archive campaign…').count(), 0);
});

test('dashboard shows a server load error instead of an empty campaign list', async (t) => {
  const message = 'Unexpected server error';
  let reads = 0;
  const { page, base } = await fixture(t, { routes: { 'GET /campaigns': () => ++reads === 1 ? error(500, message) : reply([]) } });
  await page.goto(base);
  const alert = page.getByRole('alert');
  await alert.waitFor();
  assert.equal(await alert.innerText(), message);
  assert.equal(await section(page, 'No campaigns assigned to this Discord ID.').count(), 0);
  await button(page, 'Try again').click();
  await section(page, 'No campaigns assigned to this Discord ID.').waitFor();
});

test('rejected slot edit keeps the draft and leaves the displayed session unchanged', async (t) => {
  const message = 'Only unprocessed future times or durations can change';
  const { page, base } = await fixture(t, { routes: {
    [`GET ${campaignPath}`]: reply(campaign()),
    [`PATCH ${slotPath}`]: error(409, message),
  } });
  await page.goto(`${base}${campaignPath}`);
  const form = await editSlot(page);
  const duration = field(form, 'Duration (minutes)');
  await duration.fill('105');
  assert.deepEqual(await submit(page, 'PATCH', slotPath, () => button(form, 'Save').click()), {
    status: 409, data: { duration: 105 },
  });
  const alert = form.getByRole('alert');
  await alert.waitFor();
  assert.equal(await alert.innerText(), message);
  assert.equal(await duration.inputValue(), '105');
  assert.match(await page.locator('time').innerText(), /90 min/);
  assert.equal(await button(form, 'Save').isEnabled(), true);
});

test('session drafts survive partial saves, tabs and reload and guard sibling skips', async t => {
  const c = campaign();
  const sibling = { ...c.next[0], id: 'sibling', number: 1, startsAt: '2090-01-09T10:00:00Z', content: { title: 'Another game', teaser: '' } };
  c.next.push(sibling);
  let skips = 0;
  const { page, base } = await fixture(t, { routes: {
    [`GET ${campaignPath}`]: () => reply(c),
    [`PATCH ${slotPath}`]: request => { Object.assign(c.next[0], request.postDataJSON()); return reply({ ok: true }); },
    [`PATCH ${campaignPath}/content/0`]: request => { Object.assign(c.next[0].content, request.postDataJSON()); return reply({ ok: true }); },
    [`PUT ${campaignPath}/slots/sibling/skip`]: request => {
      assert.deepEqual(request.postDataJSON(), { skipped: true });
      skips++;
      Object.assign(sibling, { skipped: true, number: null, content: null });
      return reply({ ok: true });
    },
  } });
  await page.goto(`${base}${campaignPath}?tab=configure`);
  const first = page.locator('article.session-featured');
  const other = page.locator('article.session').filter({ hasText: 'Another game' });
  await section(first, 'Edit title or teaser').click();
  await field(first, 'Teaser').fill('Unfinished player teaser');
  await section(other, 'Edit title or teaser').click();
  await field(other, 'Title').fill('Sibling draft');
  const timing = await editSlot(page);
  await field(timing, 'Duration (minutes)').fill('105');
  assert.deepEqual(await submit(page, 'PATCH', slotPath, () => button(timing, 'Save').click()), { status: 200, data: { duration: 105 } });
  await first.locator('time').filter({ hasText: '105 min' }).waitFor();
  await button(page, 'Cast').click();
  await button(page, 'Schedule').click();
  await page.reload();
  await section(first, 'Edit title or teaser').click();
  assert.equal(await field(first, 'Teaser').inputValue(), 'Unfinished player teaser');
  await button(other, 'Skip session').click();
  const dialog = page.getByRole('dialog', { name: 'Skip session?' });
  assert.match(await dialog.innerText(), /Session 1.*Titles and teasers follow/s);
  await button(dialog, 'Skip session').click();
  await dialog.getByRole('alert').filter({ hasText: 'Save or discard all session drafts' }).waitFor();
  assert.equal(skips, 0);
  await button(dialog, 'Cancel').click();
  await section(other, 'Edit title or teaser').click();
  assert.equal(await field(other, 'Title').inputValue(), 'Sibling draft');
  await button(other, 'Discard draft').click();
  assert.equal(await field(other, 'Title').inputValue(), 'Another game');
  const text = first.locator('details').filter({ hasText: 'Edit title or teaser' });
  assert.deepEqual(await submit(page, 'PATCH', `${campaignPath}/content/0`, () => button(text, 'Save').click()), { status: 200, data: { teaser: 'Unfinished player teaser' } });
  await first.locator('p.prose').filter({ hasText: 'Unfinished player teaser' }).waitFor();
  assert.equal(await page.locator('.campaign-drafts').count(), 0);
  await button(other, 'Skip session').click();
  await button(dialog, 'Cancel').click();
  assert.equal(skips, 0);
  await button(other, 'Skip session').click();
  await button(dialog, 'Skip session').click();
  await page.locator('#session-sibling.skipped').waitFor();
  assert.equal(skips, 1);
});

test('successful session write with failed refresh remains read-only until GET retry', async t => {
  const c = campaign();
  let reads = 0, writes = 0;
  const { page, base } = await fixture(t, { routes: {
    [`GET ${campaignPath}`]: () => ++reads === 2 ? error(503, 'Read unavailable') : reply(c),
    [`PATCH ${slotPath}`]: request => { writes++; Object.assign(c.next[0], request.postDataJSON()); return reply({ ok: true }); },
  } });
  await page.goto(`${base}${campaignPath}`);
  const form = await editSlot(page);
  await button(form, 'Save').click();
  assert.equal(await page.getByText('Saved.', { exact: true }).count(), 0);
  await field(form, 'Duration (minutes)').fill('105');
  await submit(page, 'PATCH', slotPath, () => button(form, 'Save').click());
  await page.getByRole('alert').filter({ hasText: 'The change was saved' }).waitFor();
  await section(page, 'Changes saved.').waitFor();
  assert.equal(await page.locator('[inert] article.session').count(), 1);
  await button(page, 'Cast').click();
  await section(page, 'Changes saved.').waitFor();
  await button(page, 'Schedule').click();
  await button(page, 'Retry refresh').click();
  await page.locator('time').filter({ hasText: '105 min' }).waitFor();
  assert.deepEqual([reads, writes], [3, 1]);
  await page.waitForFunction(() => document.activeElement?.classList.contains('session'));
  assert.equal(await page.locator('.campaign-drafts').count(), 0);
  const reopened = await editSlot(page);
  for (const width of [320, 390, 551, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await noOverflow(page), `campaign overflow at ${width}px`);
    assert.ok(await field(reopened, 'Duration (minutes)').evaluate(el => el.getBoundingClientRect().height >= 44 && parseFloat(getComputedStyle(el).fontSize) >= 16));
  }
});

test('admin configure shortcut and empty cast and audit states', async t => {
  const c = adminCampaign();
  c.cast = [];
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    [`GET ${campaignPath}`]: reply(c),
    [`GET ${campaignPath}/audit`]: reply({ rows: [], more: false }),
  } });
  await page.goto(`${base}${campaignPath}?tab=configure`);
  assert.equal(await button(page, 'Configure').getAttribute('aria-pressed'), 'true');
  await button(page, 'Cast').click();
  await section(page, 'No cast members yet.').waitFor();
  await button(page, 'Audit').click();
  await section(page, 'No audit events on this page.').waitFor();
});

test('admin can request a processing retry and sees it queued after refresh', async (t) => {
  const row = {
    id: slotId, campaignId, campaignName: 'Fixture Vale', number: 0, processStatus: 'failed', attempts: 1,
    startsAt: '2026-01-02T10:00:00.000Z', processUpdatedAt: '2026-01-02T13:00:00.000Z',
    lastError: 'Recording unavailable', retryRequestedAt: null, retryClaimedAt: null,
    progressStage: 'review', progressState: 'attention',
  };
  const path = `/admin/processing/${slotId}/retry`;
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    'GET /campaigns': reply([]),
    'GET /admin/processing': (_request, url) => reply({
      rows: url.searchParams.get('status') === row.processStatus ? [{ ...row, canRetry: row.processStatus === 'failed' && !row.retryRequestedAt }] : [], more: false,
    }),
    [`POST ${path}`]: () => {
      row.retryRequestedAt = '2026-01-03T10:00:00.000Z';
      return reply(row);
    },
  } });
  await page.goto(base);
  await page.getByRole('link', { name: 'Processing', exact: true }).click();
  await section(page, 'Recording unavailable').waitFor();
  await section(page, 'Last reported progress').waitFor();
  await section(page, 'review · attention').waitFor();
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await noOverflow(page), `Overflow at ${width}px`);
    assert.ok((await button(page, 'Request retry').boundingBox()).height >= 44);
  }
  assert.deepEqual(await submit(page, 'POST', path, () => button(page, 'Request retry').click()), { status: 200, data: null });
  const requested = page.locator('dl > div').filter({ has: section(page, 'Retry requested') });
  await requested.locator('dd').filter({ hasText: /\d/ }).waitFor();
  assert.equal(await button(page, 'Request retry').count(), 0);
  row.processStatus = 'processing';
  row.attempts = 2;
  row.progressStage = row.progressState = null;
  await field(page, 'Status').selectOption('processing');
  await section(page, 'Not reported').waitFor();
  row.progressStage = 'writing';
  row.progressState = 'running';
  await button(page, 'Refresh').click();
  await section(page, 'writing · running').waitFor();
});

test('admin can issue a key with only notes:write explicitly selected', async t => {
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    'GET /admin/keys': reply([]),
    'POST /admin/keys': reply({ key: 'fixture-key' }, 201),
  } });
  await page.goto(`${base}/admin/keys`);
  const scope = page.getByRole('checkbox', { name: 'notes:write', exact: true });
  await scope.waitFor();
  assert.equal(await page.locator('input[name="scope"]:checked').count(), 0);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await noOverflow(page), `Overflow at ${width}px`);
    assert.ok((await scope.locator('..').boundingBox()).height >= 44);
  }
  await field(page, 'Label').fill('Fixture notes worker');
  await scope.check();
  assert.deepEqual(await submit(page, 'POST', '/admin/keys', () => button(page, 'Issue key').click()), {
    status: 201, data: { label: 'Fixture notes worker', scopes: ['notes:write'] },
  });
  await section(page, 'Copy your new key now').waitFor();
});

test('anonymous landing links to Discord login with the browser timezone', async (t) => {
  const { page, base } = await fixture(t, { me: null });
  await page.goto(base);
  await page.getByRole('heading', { name: 'GM Scheduler', exact: true }).waitFor();
  const signIn = page.getByRole('link', { name: 'Sign in with Discord' });
  assert.equal(await signIn.getAttribute('href'), '/auth/login?tz=Pacific%2FPago_Pago');
  assert.equal(await page.locator('main a[href^="/auth/login"]').count(), 1);
});

async function checkLogin(t, legacyGm) {
  const { page, base, oauthRedirect } = await fixture(t, { me: null });
  const loginURL = `${base}/auth/login`;
  if (legacyGm) await page.context().addCookies([{ name: 'gm_session', value: 'x'.repeat(43), url: base }]);
  const response = await page.goto(legacyGm ? `${loginURL}?mode=gm&unused=1` : loginURL, { waitUntil: 'commit' });
  assert.equal(response.status(), 200);
  await page.waitForURL(`${loginURL}?tz=Pacific%2FPago_Pago`);
  assert.match(oauthRedirect(), /^https:\/\/discord\.com\/oauth2\/authorize\?/);
}

test('direct login adds the browser timezone before starting Discord OAuth', (t) => checkLogin(t, false));
test('legacy GM login mode is dropped and unrelated query parameters are removed', (t) => checkLogin(t, true));

test('normal Discord login opens the schedule for an automatically limited player', async t => {
  let signedIn = false;
  const { page, base, oauthRedirect } = await fixture(t, { me: null, routes: {
    'GET /me': () => signedIn ? reply({ ...account(), playerOnly: true }) : error(401, 'Sign in with Discord'),
    'GET /attendance': reply([]),
  } });
  await page.goto(base);
  await page.getByRole('link', { name: 'Sign in with Discord' }).click();
  await page.waitForURL(`${base}/auth/login?tz=Pacific%2FPago_Pago`);
  assert.match(oauthRedirect(), /^https:\/\/discord\.com\/oauth2\/authorize\?/);
  signedIn = true; // Simulate the normal OAuth callback's player account projection.
  await page.goto(base);
  await page.getByRole('heading', { name: 'Your schedule' }).waitFor();
  await page.getByText('No upcoming sessions for your assigned campaigns.').waitFor();
  assert.equal(await page.getByRole('link', { name: 'Campaigns', exact: true }).count(), 0);
});

test('player login forwards browser timezone and preserves limited mode', async t => {
  const { page, base, oauthRedirect } = await fixture(t, { me: null });
  await page.goto(`${base}/auth/login?mode=player&unused=1`, { waitUntil: 'commit' });
  await page.waitForURL(`${base}/auth/login?tz=Pacific%2FPago_Pago&mode=player`);
  assert.match(oauthRedirect(), /^https:\/\/discord\.com\/oauth2\/authorize\?/);
});

test('channel suggestions require a valid guild and are cleared when the guild changes', async t => {
  const guild = '123456789012345678';
  const { page, base } = await fixture(t, {
    me: { ...account({ admin: true }), botLookup: true },
    routes: {
      'GET /campaigns': reply([]),
      [`GET /admin/discord-channels/${guild}`]: reply([{ id: gmId, name: 'Game night', type: 2 }]),
    },
  });
  await page.goto(base);
  await section(page, 'Create a campaign').click();
  await section(page, 'Discord').click();
  const load = button(page, 'Load channel suggestions');
  const input = field(page, 'Discord server ID');
  assert.ok(await load.isDisabled());
  await input.fill(guild);
  await load.click();
  const suggestion = page.locator('#discord-channels option');
  assert.equal(await suggestion.textContent(), 'Game night');
  assert.equal(await suggestion.getAttribute('value'), gmId);
  await input.fill(adminId);
  await suggestion.waitFor({ state: 'detached' });
});

function attendanceRow(overrides = {}) {
  return { campaignId, campaignName: 'Fixture Vale', slotId, startsAt: '2099-12-30T18:00:00Z', skipped: false,
    number: 2, title: 'A long adventure', count: 1, total: 2, gm: false, castId: 'player-1',
    players: [{ castId: 'player-1', name: 'River' }, { castId: 'player-2', name: 'Ash' }],
    out: [{ castId: 'player-2', name: 'Ash', reason: '', private: false }], ...overrides };
}

async function checkLedgerLayout(page) {
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await noOverflow(page), `Ledger overflows ${width}px`);
    const targets = await page.locator('main button:visible, main .button:visible, main summary:visible, main select:visible, main textarea:visible, main input:not([type=checkbox]):visible, main .check:visible').evaluateAll(elements => elements.map(el => {
      const { width, height } = el.getBoundingClientRect();
      return { text: el.textContent, width, height };
    }));
    for (const target of targets) assert.ok(target.height >= 44 && target.width >= 44, `Small control at ${width}px: ${target.text}`);
  }
}

test('limited player sees own schedule, preserves optional absence draft on error, edits privacy and marks back in', async t => {
  const row = attendanceRow({ title: 'A long adventure '.repeat(12), out: [{ castId: 'player-2', name: 'Ash', reason: 'Not for other players', private: true }] });
  const skipped = attendanceRow({ slotId: 'skip-1', skipped: true, number: null, title: '', startsAt: '2099-12-31T18:00:00Z' });
  let reject = true;
  const { page, base } = await fixture(t, { me: { ...account(), playerOnly: true }, routes: {
    'GET /attendance': () => reply([skipped, row]),
    [`PUT /attendance/${slotId}`]: request => {
      const data = request.postDataJSON();
      assert.equal('castId' in data, false);
      if (reject) return error(409, 'Attendance changed. Try again.');
      row.out = row.out.filter(item => item.castId !== row.castId);
      if (data.out) row.out.push({ castId: row.castId, name: 'River', reason: data.reason, private: data.private });
      row.count = row.total - row.out.length;
      return reply({ changed: true });
    },
  } });
  await page.goto(base);
  await page.getByRole('heading', { name: 'Your schedule' }).waitFor();
  for (const name of ['Campaigns', 'Calendar', 'Discord settings', 'API keys', 'Processing']) assert.equal(await page.getByRole('link', { name, exact: true }).count(), 0);
  assert.equal(await button(page, 'Act as GM…').count(), 0);
  assert.equal(await button(page, 'Return to Superadmin').count(), 0);
  const card = page.locator('.attendance-row').first();
  await card.getByText('1/2 expected').waitFor();
  assert.equal(await card.getByText('Manage player attendance').count(), 0);
  assert.equal(await card.getByText('Not for other players').count(), 0);
  assert.equal(await card.getByText('Private reason (player, GM and scheduler admins)', { exact: false }).filter({ visible: true }).count(), 0);
  assert.equal(await page.getByText('Skipped session', { exact: true }).count(), 1);
  await page.getByText('1/2 available', { exact: true }).waitFor();
  await card.getByText('Mark out', { exact: true }).click();
  assert.equal(await field(card, 'Reason (optional)').getAttribute('maxlength'), '180');
  await field(card, 'Reason (optional)').fill('Family commitment');
  const privacy = field(card, 'Only share with GM and scheduler admins');
  assert.equal(await privacy.isChecked(), false);
  await checkLedgerLayout(page);
  let result = await submit(page, 'PUT', `/attendance/${slotId}`, () => button(card, 'Confirm out').click());
  assert.deepEqual(result, { status: 409, data: { out: true, reason: 'Family commitment', private: false } });
  await card.getByRole('alert').filter({ hasText: 'Attendance changed.' }).waitFor();
  assert.equal(await field(card, 'Reason (optional)').inputValue(), 'Family commitment');
  reject = false;
  await button(card, 'Confirm out').click();
  await card.getByText('0/2 expected').waitFor();
  const markIn = await button(card, 'Mark in').boundingBox();
  const edit = card.getByText('Edit absence', { exact: true });
  assert.ok(markIn.y + markIn.height <= (await edit.boundingBox()).y);
  await edit.click();
  await field(card, 'Only share with GM and scheduler admins').check();
  result = await submit(page, 'PUT', `/attendance/${slotId}`, () => button(card, 'Save absence').click());
  assert.deepEqual(result.data, { out: true, reason: 'Family commitment', private: true, edit: true });
  await card.getByText('River', { exact: true }).waitFor();
  await card.getByText('Private reason (player, GM and scheduler admins)', { exact: false }).first().waitFor();
  result = await submit(page, 'PUT', `/attendance/${slotId}`, () => button(card, 'Mark in').click());
  assert.deepEqual(result.data, { out: false });
  await card.getByText('1/2 expected').waitFor();
  assert.equal(await page.getByText('Skipped session', { exact: true }).count(), 1);
  await page.goto(`${base}${campaignPath}?tab=configure`);
  await page.getByRole('alert').filter({ hasText: 'Player access is limited' }).waitFor();
  await page.goto(`${base}/admin/discord`);
  await page.getByRole('alert').filter({ hasText: 'Player access is limited' }).waitFor();
});

test('GM attendance shows private reasons, manages cast, links skip and restore, and includes player assignments', async t => {
  const row = attendanceRow({ gm: true, castId: null, out: [{ castId: 'player-2', name: 'Ash', reason: 'Private family matter', private: true }] });
  const rows = [row, attendanceRow({ slotId: 'skip-1', gm: true, skipped: true, startsAt: '2099-12-31T18:00:00Z' }), attendanceRow({ slotId: 'other-1', campaignId: 'other', campaignName: 'Other table', startsAt: '2100-01-01T18:00:00Z' })];
  let failRead = false;
  const { page, base } = await fixture(t, { routes: {
    'GET /attendance': () => failRead ? error(503, 'Offline') : reply(rows),
    [`PUT /attendance/${slotId}`]: request => {
      const data = request.postDataJSON();
      row.out = row.out.filter(item => item.castId !== data.castId);
      if (data.out) row.out.push({ castId: data.castId, name: 'Ash', reason: data.reason, private: data.private });
      row.count = 2 - row.out.length;
      failRead = !data.out;
      return reply({ changed: true });
    },
  } });
  await page.goto(`${base}/attendance`);
  const card = page.locator('.attendance-row').first();
  await card.getByText('Private family matter').waitFor();
  assert.equal(await card.getByRole('link', { name: 'Open session to skip or edit' }).getAttribute('href'), `${campaignPath}?around=${slotId}`);
  assert.equal(await page.getByRole('link', { name: 'Open session to restore' }).getAttribute('href'), `${campaignPath}?around=skip-1`);
  const other = page.locator('.attendance-row').filter({ hasText: 'Other table' });
  assert.equal(await other.getByRole('link').count(), 0);
  await field(card, 'Manage player attendance').selectOption('player-2');
  assert.equal(await card.getByText('Edit absence', { exact: true }).count(), 0);
  const result = await submit(page, 'PUT', `/attendance/${slotId}`, () => button(card, 'Mark in').click());
  assert.deepEqual(result.data, { out: false, castId: 'player-2' });
  await card.getByRole('alert').filter({ hasText: 'Attendance was saved' }).waitFor();
  assert.ok(await field(card, 'Manage player attendance').isDisabled());
  failRead = false;
  await button(card, 'Retry refresh').click();
  await card.getByText('2/2 expected').waitFor();
  assert.equal(await card.getByText('Private family matter').count(), 0);
  await card.getByText('Mark out', { exact: true }).click();
  assert.equal(await field(card, 'Only share with GM and scheduler admins').count(), 0);
  assert.equal(await field(card, 'Reason (optional)').getAttribute('maxlength'), '180');
  await field(card, 'Reason (optional)').fill('GM note');
  assert.deepEqual((await submit(page, 'PUT', `/attendance/${slotId}`, () => button(card, 'Confirm out').click())).data,
    { out: true, reason: 'GM note', private: true, castId: 'player-2' });
  await card.getByText('GM note', { exact: true }).waitFor();
  assert.equal(await card.getByText('Edit absence', { exact: true }).count(), 0);
  await page.goto(`${base}/attendance?campaign=${campaignId}`);
  await page.getByRole('link', { name: 'Show all assigned campaigns' }).waitFor();
  assert.equal(await other.count(), 0);
});

test('unrestricted scheduler admin manages attendance without cast membership', async t => {
  const c = campaign();
  const row = attendanceRow({ gm: true, castId: null, out: [{ castId: 'player-2', name: 'Ash', reason: 'Private note', private: true }] });
  const other = attendanceRow({ gm: true, castId: null, slotId: 'other-1', campaignId: 'other', campaignName: 'Other table' });
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    [`GET ${campaignPath}`]: () => reply(c),
    'GET /attendance': () => reply([row, other]),
    [`PUT /attendance/${slotId}`]: request => {
      const data = request.postDataJSON();
      row.out.push({ castId: data.castId, name: 'River', reason: data.reason, private: data.private });
      row.count = 0;
      return reply({ changed: true });
    },
  } });
  await page.goto(`${base}${campaignPath}`);
  await page.getByRole('link', { name: 'Manage attendance' }).click();
  const card = page.locator('.attendance-row');
  await card.getByText('Private note', { exact: true }).waitFor();
  assert.equal(await card.getByText('Superadmin', { exact: true }).count(), 1);
  assert.equal(await card.count(), 1);
  await card.getByText('Mark out', { exact: true }).click();
  await field(card, 'Manage player attendance').selectOption('player-1');
  assert.equal(await field(card, 'Only share with GM and scheduler admins').count(), 0);
  await field(card, 'Reason (optional)').fill('Admin note');
  await checkLedgerLayout(page);
  assert.deepEqual((await submit(page, 'PUT', `/attendance/${slotId}`, () => button(card, 'Confirm out').click())).data,
    { out: true, reason: 'Admin note', private: true, castId: 'player-1' });
  await card.getByText('Admin note', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Show all active campaigns' }).click();
  await page.getByRole('heading', { name: 'Other table' }).waitFor();
  assert.equal(await page.locator('.attendance-row').count(), 2);
  c.status = 'paused';
  await page.goto(`${base}${campaignPath}`);
  await page.getByRole('heading', { name: c.name, exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Manage attendance' }).count(), 0);
});

test('scheduler admin acting as GM has no attendance without an assignment', async t => {
  const me = { ...account({ id: adminId }), actingAs: true, actingScope: 'fixture-scope' };
  const { page, base } = await fixture(t, { me, routes: {
    'GET /attendance': reply([]),
    'GET /campaigns': reply([]),
  } });
  await page.goto(`${base}/attendance`);
  await page.getByText('No upcoming sessions for your assigned campaigns.').waitFor();
  assert.equal(await page.getByText('Manage attendance for all active campaigns.').count(), 0);
  assert.equal(await page.locator('.attendance-row').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Calendar', exact: true }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'API keys', exact: true }).count(), 0);
  await visible(button(page, 'Return to Superadmin'));
});

test('attendance loading failure retries to empty state', async t => {
  let offline = true;
  const { page, base } = await fixture(t, { me: { ...account(), playerOnly: true }, routes: {
    'GET /attendance': () => offline ? error(503, 'Schedule unavailable') : reply([]),
  } });
  await page.goto(base);
  await page.getByRole('alert').filter({ hasText: 'Schedule unavailable' }).waitFor();
  offline = false;
  await button(page, 'Try again').click();
  await page.getByText('No upcoming sessions for your assigned campaigns.').waitFor();
});

test('profile DM consent and failed delivery retry are independent of schedule', async t => {
  let preference = { enabled: false, failed: false, configured: true };
  let fail = true;
  const { page, base } = await fixture(t, { routes: {
    'GET /campaigns': reply([]), 'GET /notifications': () => reply(preference),
    'POST /notifications': request => {
      const { enabled } = request.postDataJSON();
      preference = { enabled, failed: enabled && fail, configured: true };
      return reply(preference);
    },
  } });
  await page.goto(base);
  await page.locator('.profile summary').click();
  const dm = page.locator('.notification-settings');
  await dm.getByText('Off', { exact: true }).waitFor();
  assert.deepEqual((await submit(page, 'POST', '/notifications', () => button(dm, 'Enable & send test DM').click())).data, { enabled: true });
  await dm.getByRole('alert').filter({ hasText: 'could not deliver' }).waitFor();
  await dm.getByText('Delivery failed', { exact: true }).waitFor();
  assert.equal(await dm.getByText('On', { exact: true }).count(), 0);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 640 });
    await button(dm, 'Retry test DM').scrollIntoViewIfNeeded();
    assert.ok(await button(dm, 'Retry test DM').evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && box.height >= 44;
    }));
    assert.ok(await noOverflow(page));
  }
  await page.getByRole('heading', { name: 'Your campaigns' }).waitFor();
  fail = false;
  await button(dm, 'Retry test DM').click();
  await dm.getByRole('alert').waitFor({ state: 'detached' });
  await dm.getByText('On', { exact: true }).waitFor();
  assert.deepEqual((await submit(page, 'POST', '/notifications', () => button(dm, 'Disable DMs').click())).data, { enabled: false });
  await dm.getByText('Off', { exact: true }).waitFor();
});

test('admin Discord guild settings default Monday local hour, retain inputs on failure, and upsert', async t => {
  let reject = true;
  const { page, base } = await fixture(t, { me: account({ admin: true }), routes: {
    'GET /admin/discord': reply([]),
    'GET /campaigns': reply([{ id: campaignId, name: 'Fixture Vale' }]),
    'PUT /admin/discord': request => reject ? error(400, 'Invalid channel') : reply(request.postDataJSON()),
  } });
  await page.goto(`${base}/admin/discord`);
  await page.getByText('No Discord guilds configured yet.').waitFor();
  await page.getByText(/24-hour and 1-hour session reminders go to both/).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Configure Fixture Vale' }).getAttribute('href'), `${campaignPath}?tab=configure`);
  const add = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Add a guild' }) });
  assert.equal(await field(add, 'Guild timezone').inputValue(), 'America/Chicago');
  assert.equal(await field(add, 'Monday hour (0–23)').inputValue(), '15');
  await field(add, 'Discord guild ID').fill(gmId);
  await field(add, 'Weekly announcement channel ID').fill(adminId);
  const result = await submit(page, 'PUT', '/admin/discord', () => button(add, 'Add guild').click());
  assert.deepEqual(result, { status: 400, data: { guildId: gmId, channelId: adminId, timezone: 'America/Chicago', hour: 15 } });
  await add.getByRole('alert').filter({ hasText: 'Invalid channel' }).waitFor();
  assert.equal(await field(add, 'Discord guild ID').inputValue(), gmId);
  reject = false;
  await button(add, 'Add guild').click();
  const saved = page.locator('section').filter({ has: page.getByRole('heading', { name: `Guild ${gmId}` }) });
  await saved.waitFor();
  await field(saved, 'Monday hour (0–23)').fill('9');
  assert.equal((await submit(page, 'PUT', '/admin/discord', () => button(saved, 'Save guild settings').click())).data.hour, 9);
  await saved.getByRole('status').filter({ hasText: 'Saved.' }).waitFor();
  await checkLedgerLayout(page);
});

test('entry role choice handles loading, disabled controls, error retry, empty state, and superadmin continue', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reads = 0;
  let continued = 0;
  const longAdmin = 'a'.repeat(120);
  const me = { ...account({ admin: true }), handle: longAdmin, adminHandle: longAdmin, chooseRole: true };
  const { page, base } = await fixture(t, { me, routes: {
    'GET /act-as': async () => {
      reads++;
      if (reads === 1) {
        await gate;
        return error(503, 'GM assignments unavailable');
      }
      return reply([]);
    },
    'POST /act-as/continue': () => {
      continued++;
      return { status: 204 };
    },
    'GET /campaigns': reply([]),
  } });
  await page.goto(base);
  await page.getByRole('heading', { name: 'Choose your role', exact: true }).waitFor();
  await page.getByText(`Signed in as ${longAdmin}`, { exact: true }).waitFor();
  await page.getByRole('status').filter({ hasText: 'Loading GM assignments…' }).waitFor();
  await page.locator('.role-warning').filter({ hasText: /live/i }).waitFor();
  const select = field(page, 'Choose a GM');
  assert.ok(await select.isDisabled());
  assert.ok(await button(page, 'Continue as GM').isDisabled());
  assert.ok(await button(page, 'Continue as Superadmin').isEnabled());
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await noOverflow(page), `Overflow at ${width}px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  release();
  await page.getByRole('alert').filter({ hasText: 'GM assignments unavailable' }).waitFor();
  assert.ok(await select.isDisabled());
  assert.ok(await button(page, 'Continue as GM').isDisabled());
  await button(page, 'Try again').click();
  await page.getByRole('status').filter({ hasText: 'No assigned GMs.' }).waitFor();
  assert.equal(reads, 2);
  assert.ok(await select.isDisabled());
  assert.ok(await button(page, 'Continue as GM').isDisabled());
  const result = await submit(page, 'POST', '/act-as/continue', () => button(page, 'Continue as Superadmin').click());
  assert.equal(result.status, 204);
  assert.equal(continued, 1);
  await page.getByRole('heading', { name: 'Your campaigns', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Choose your role' }).count(), 0);
  await visible(page.getByRole('link', { name: 'Calendar', exact: true }));
  await page.locator('.profile summary').click();
  await visible(button(page, 'Act as GM…'));
});

test('profile role dialog cancels, live-switches to a long-handle GM, and keeps sticky return on phones', async t => {
  const longHandle = `gm-${'x'.repeat(96)}`;
  let acting = false;
  let stopCount = 0;
  const admin = account({ admin: true });
  const actingMe = {
    id: gmId, handle: longHandle, timezone: 'Pacific/Niue', csrf, admin: false,
    playerOnly: false, actingAs: true, actingScope: 'fixture-scope',
  };
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
    name: `Fixture campaign ${index + 1}`,
    shortName: 'FC',
    system: 'Test system',
    status: 'active',
    gm: longHandle,
    recurrence: 'Every week',
    next: { startsAt: '2090-01-02T10:00:00.000Z', number: 1, content: { title: 'The Crossing' } },
  }));
  const { page, base } = await fixture(t, {
    me: admin,
    routes: {
      'GET /me': () => reply(acting ? actingMe : admin),
      'GET /campaigns': reply(rows),
      'GET /act-as': reply([{ id: gmId, handle: longHandle, count: 1 }]),
      'POST /act-as': () => {
        acting = true;
        return { status: 204 };
      },
      'POST /act-as/stop': () => {
        stopCount++;
        acting = false;
        return { status: 204 };
      },
    },
  });
  await page.goto(base);
  await page.getByRole('heading', { name: 'Your campaigns', exact: true }).waitFor();
  await page.locator('.profile summary').click();
  await button(page, 'Act as GM…').click();
  const dialog = page.getByRole('dialog', { name: 'Act as GM' });
  await visible(dialog);
  await dialog.locator('option').filter({ hasText: longHandle }).waitFor({ state: 'attached' });
  await dialog.locator('.role-warning').filter({ hasText: /live/i }).waitFor();
  await button(dialog, 'Cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await dialog.count(), 0);

  await button(page, 'Act as GM…').click();
  const liveDialog = page.getByRole('dialog', { name: 'Act as GM' });
  await visible(liveDialog);
  await field(liveDialog, 'Choose a GM').selectOption(gmId);
  const switched = await submit(page, 'POST', '/act-as', () => button(liveDialog, 'Continue as GM').click());
  assert.deepEqual(switched, { status: 204, data: { gmId } });
  const banner = page.locator('.acting-banner');
  await visible(banner);
  await banner.locator('p').filter({ hasText: `Acting as GM: ${longHandle}` }).waitFor();
  await banner.locator('p').filter({ hasText: /live/i }).waitFor();
  assert.equal(await page.getByText('Act as GM…', { exact: true }).count(), 0);
  assert.equal(new URL(page.url()).pathname, '/');

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForFunction(() => scrollY > 0);
    const box = await banner.boundingBox();
    assert.ok(box && box.y >= -1 && box.y <= 1, `Banner is sticky at ${width}px: ${box?.y}`);
    assert.ok(await button(page, 'Return to Superadmin').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && rect.height >= 44;
    }), `Return button fits at ${width}px`);
    assert.ok(await noOverflow(page), `Overflow at ${width}px`);
    await page.evaluate(() => scrollTo(0, 0));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const stopped = await submit(page, 'POST', '/act-as/stop', () => button(page, 'Return to Superadmin').click());
  assert.equal(stopped.status, 204);
  assert.equal(stopCount, 1);
  await banner.waitFor({ state: 'detached' });
  await page.getByRole('heading', { name: 'Your campaigns', exact: true }).waitFor();
  await visible(page.getByRole('link', { name: 'Calendar', exact: true }));
  await page.locator('.profile summary').click();
  await visible(button(page, 'Act as GM…'));
  assert.equal(new URL(page.url()).pathname, '/');
});
