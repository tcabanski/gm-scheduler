import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { makeApp } from '../server/app.js';
import pkg from '../package.json' with { type: 'json' };

const executablePath =
  process.env.CHROMIUM_PATH ??
  ['/usr/bin/chromium', '/usr/local/sbin/chromium', chromium.executablePath()].find(existsSync);
test(
  'mobile and desktop UI, local time edit, and anonymous landing',
  { skip: !executablePath },
  async (t) => {
    assert.ok(existsSync('dist/index.html'), 'Run npm run build first');
    const config = { admins: new Map(), clientId: 'fixture-client', secret: 'fixture-signing-key' };
    const server = makeApp({}, config).listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    config.origin = base;
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      locale: 'fr-FR',
      timezoneId: 'Pacific/Pago_Pago',
    });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    const id = '00000000-0000-4000-8000-000000000001';
    const c = {
      id,
      name: 'Fixture Vale',
      shortName: 'FV',
      gmId: '123456789012345678',
      settings: { mode: 'off', updateNextTitle: false, titlePrefix: 'Act I:', foundryWorld: 'bloodlords' },
      system: 'Test system',
      description: 'Synthetic campaign.',
      status: 'active',
      rules: [{
        id: 'fixture-rule', effective: '2089-12-30', firstDate: '2090-01-02', localTime: '19:00',
        timezone: 'America/Argentina/ComodRivadavia', pattern: 'biweekly', honorsDst: true, duration: 90,
      }],
      startNumber: 0,
      cast: [
        {
          id: 'gm-fixture',
          isGm: true,
          retired: false,
          discordName: 'fixture-gm',
          realName: 'Fixture GM',
          characterName: 'GM',
          companions: [],
        },
      ],
    };
    let row = {
      id: 'fixture-slot',
      number: 0,
      startsAt: '2090-01-02T10:00:00.000Z',
      duration: 90,
      canEditSlot: true,
      canSkip: true,
      content: { title: 'The Crossing', teaser: 'Roll initiative.' },
    };
    let edited = false;
    let admin = false;
    let accountId = c.gmId;
    let timezone = 'Pacific/Niue';
    const { name, shortName, system, description, status } = c;
    const summary = { id, name, shortName, system, description, status, gm: 'fixture-gm' };
    const recurrence = () => `${new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: timezone })
      .format(new Date(row.startsAt))} · Every 2 weeks`;
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      if (!url.pathname.startsWith('/api/ui/')) return route.continue();
      let json;
      if (url.pathname === '/api/ui/me')
        json = {
          id: accountId,
          admin,
          timezone,
          csrf: 'fixture-csrf',
          handle: 'fixture-gm',
        };
      if (url.pathname === '/api/ui/me' && route.request().method() === 'PATCH') {
        ({ timezone } = route.request().postDataJSON());
        json.timezone = timezone;
      }
      if (url.pathname === '/api/ui/campaigns')
        json = route.request().method() === 'POST' ? { id } : [
          { ...summary, next: row, recurrence: recurrence() },
          { ...summary, id: 'manual', name: 'Manual campaign', recurrence: 'No fixed schedule' },
        ];
      if (url.pathname === `/api/ui/campaigns/${id}`) json = { ...c, latest: null, next: [row] };
      if (url.pathname === `/api/ui/campaigns/${id}/audit`)
        json = { rows: [{ id: 'fixture-audit', action: 'campaign.created', actor: accountId, at: row.startsAt, detail: {} }], more: false };
      if (url.pathname === `/api/ui/campaigns/${id}/slots/${row.id}`) {
        assert.equal(route.request().headers()['x-csrf-token'], 'fixture-csrf');
        const data = route.request().postDataJSON();
        assert.deepEqual(data, { startsAt: '2090-01-02T11:15:00.000Z', duration: 105 });
        row = { ...row, ...data };
        edited = true;
        json = { ok: true };
      }
      await route.fulfill({
        status: json ? 200 : 404,
        json: json || { error: 'Unexpected fixture request' },
      });
    });
    await page.goto(base);
    await page
      .getByRole('heading', { name: 'Your campaigns' })
      .waitFor({ timeout: 4000 })
      .catch(async (err) => {
        throw new Error(`${err.message}\n${errors.join('\n')}\n${await page.locator('body').innerText()}`);
      });
    const buildLabel = page.locator('header.top .build-label');
    const label = await buildLabel.innerText();
    const series = pkg.version.split('.').slice(0, 2).join('.');
    assert.match(label, new RegExp(`^v${RegExp.escape(series)}\\.(0|[1-9]\\d*)$`));
    const card = page.getByRole('link', { name: /Fixture Vale/ });
    assert.match(await card.innerText(), /GM fixture-gm\s+Sunday · Every 2 weeks\s+NEXT SESSION/);
    await page.locator('.profile summary').click();
    await page.getByLabel('Your IANA timezone').fill('Asia/Tokyo');
    await page.getByRole('button', { name: 'Save timezone' }).click();
    await card.getByText('Monday · Every 2 weeks', { exact: true }).waitFor();
    await page.locator('.profile summary').click();
    assert.match(await card.locator('time').innerText(), /lundi.*19:00/);
    const manual = page.getByRole('link', { name: /Manual campaign/ });
    assert.match(await manual.innerText(), /No fixed schedule\s+NEXT SESSION\s+Nothing scheduled/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await card.click();
    await page.getByRole('heading', { name: 'The Crossing' }).waitFor();
    assert.match(await page.locator('time').innerText(), /lundi.*19:00/);
    assert.equal(await buildLabel.innerText(), label);
    assert.equal(await page.getByRole('button', { name: 'Configure' }).count(), 0);
    const auditTab = page.getByRole('button', { name: 'Audit', exact: true });
    assert.equal(await auditTab.count(), 0);
    await page.getByText('Edit time or duration', { exact: true }).click();
    await page.getByText('Timezone: Asia/Tokyo', { exact: true }).first().waitFor();
    const time = page.getByLabel('Time', { exact: true });
    const marker = (field) => field.locator('..').locator('.required-marker');
    const measureLabel = (name, scope = page) => scope.getByLabel(name, { exact: true }).evaluate((input) => {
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
        starAttached: star.textContent === '\u00a0*' && starLine.width > 0 &&
          Math.abs(starLine.bottom - textLines.at(-1).bottom) < 2,
        top, left,
      };
    });
    const checkLabelLayout = async (...names) => {
      const viewport = page.viewportSize();
      for (const width of [320, 375, 552, 815, 1280]) {
        await page.setViewportSize({ ...viewport, width });
        for (const name of names) {
          const { lines, starAttached } = await measureLabel(name);
          assert.deepEqual({ lines, starAttached }, { lines: 1, starAttached: true }, `${name} at ${width}px`);
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Overflow at ${width}px`);
      }
      await page.setViewportSize(viewport);
    };
    assert.equal(await marker(time).isVisible(), true);
    assert.equal(await time.inputValue(), '19:00');
    await time.fill('20:15');
    await page.getByLabel('Duration (minutes)', { exact: true }).first().fill('105');
    await page.getByRole('article').getByRole('button', { name: 'Save', exact: true }).last().click();
    await page.getByText(/105 min/).waitFor();
    assert.equal(edited, true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: 'Cast', exact: true }).click();
    await page.getByRole('heading', { name: 'Cast & companions' }).waitFor();
    assert.equal(await page.getByText('@fixture-gm · GM', { exact: true }).count(), 1);
    await page.getByText('Edit GM details', { exact: true }).click();
    const gmForm = page.locator('details').filter({ has: page.getByText('Edit GM details', { exact: true }) });
    assert.equal(await marker(gmForm.getByLabel('Real name', { exact: true })).isVisible(), true);
    assert.equal(await marker(gmForm.getByLabel('Character name', { exact: true })).isVisible(), false);
    await page.getByText('Add a player', { exact: true }).click();
    const playerForm = page.locator('details.panel').filter({ has: page.getByText('Add a player', { exact: true }) });
    assert.equal(await marker(playerForm.getByLabel('Real name', { exact: true })).isVisible(), false);

    admin = true;
    accountId = '123456789012345679';
    await page.goto(base);
    await page.getByText('Create a campaign', { exact: true }).click();
    const prefix = page.getByLabel('Title prefix', { exact: true });
    assert.equal(await marker(prefix).isVisible(), false);
    const repeats = page.getByLabel('Repeats', { exact: true });
    const ordinal = page.getByLabel('Weekday in month', { exact: true });
    assert.equal(await marker(repeats).isVisible(), true);
    assert.equal(await marker(ordinal).isVisible(), false);
    await repeats.selectOption('monthly');
    assert.equal(await marker(ordinal).isVisible(), true);
    await repeats.selectOption('weekly');

    await page.getByText('RPG processing', { exact: true }).click();
    const modeField = page.getByLabel('Processing mode', { exact: true });
    const folder = page.getByLabel('Obsidian campaign folder', { exact: true });
    assert.equal(await marker(modeField).isVisible(), false);
    assert.equal(await marker(folder).isVisible(), false);
    await modeField.selectOption('full');
    assert.equal(await marker(folder).isVisible(), true);
    await modeField.selectOption('off');
    assert.equal(await marker(folder).isVisible(), false);
    assert.equal(await prefix.inputValue(), '');
    assert.equal(await page.locator('details').filter({ has: page.getByText('Campaign information', { exact: true }) }).getByLabel('Title prefix').count(), 1);
    assert.equal(await page.getByLabel('Starting time').inputValue(), '18:00');
    const date = page.getByLabel('First session date');
    await checkLabelLayout('Campaign name', 'GM Discord handle', 'Starting session number', 'First session date', 'Campaign timezone');
    assert.match(await page.locator('#rule-dates-help').innerText(), /first session sets the weekday/i);
    const zone = page.getByLabel('Campaign timezone');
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
    await page.getByLabel('Campaign name', { exact: true }).fill('New Vale');
    await page.getByLabel('Short name', { exact: true }).fill('NV');
    await page.getByLabel('Game system', { exact: true }).fill('Test system');
    await page.getByLabel('GM Discord ID', { exact: true }).fill('123456789012345678');
    await page.getByLabel('GM Discord handle', { exact: true }).fill('fixture-gm');
    await page.getByText('Foundry', { exact: true }).click();
    const world = page.getByLabel('Foundry world ID', { exact: true });
    const posting = page.getByLabel('Foundry posting', { exact: true });
    assert.equal(await world.isEnabled(), true);
    assert.equal(await marker(world).isVisible(), false);
    await posting.check();
    assert.equal(await marker(world).isVisible(), true);
    assert.equal(await world.evaluate((input) => input.validity.valueMissing), true);
    await world.fill('   ');
    assert.equal(await world.evaluate((input) => input.validity.patternMismatch), true);
    await posting.uncheck();
    assert.equal(await marker(world).isVisible(), false);
    await world.fill('bloodlords');
    await posting.check();
    await page.getByText('Discord', { exact: true }).click();
    const recording = page.getByLabel('Recording channel ID', { exact: true });
    await recording.fill(' 123456789012345699 ');
    assert.equal(await recording.inputValue(), '123456789012345699');
    const [create] = await Promise.all([
      page.waitForRequest((request) => request.url() === `${base}/api/ui/campaigns` && request.method() === 'POST'),
      page.getByRole('button', { name: 'Create campaign', exact: true }).click(),
    ]);
    assert.equal(create.postDataJSON().rule.honorsDst, false);
    const createdSettings = create.postDataJSON().settings;
    assert.equal(createdSettings.titlePrefix, '');
    assert.equal(createdSettings.foundryWorld, 'bloodlords');
    assert.equal(createdSettings.foundryPosting, true);
    assert.equal(createdSettings.recordingChannelId, '123456789012345699');
    await page.waitForURL(`**/campaigns/${id}`);
    await auditTab.click();
    await page.getByText('Campaign created', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('time').innerText(), /lundi/);
    await page.getByRole('button', { name: 'Configure', exact: true }).click();
    await page.getByText('Scheduling', { exact: true }).click();
    const startNumber = page.getByLabel('Starting session number', { exact: true });
    assert.equal(await startNumber.isDisabled(), true);
    assert.equal(await marker(startNumber).isVisible(), false);
    const changeRecurrence = page.getByRole('checkbox', { name: 'Change recurrence' });
    await changeRecurrence.check();
    await checkLabelLayout('Change starts', 'First session date', 'Starting time', 'Campaign timezone', 'Duration (minutes)', 'Repeats');
    assert.equal(await date.getAttribute('aria-describedby'), 'rule-dates-help');
    assert.match(await page.locator('#rule-dates-help').innerText(), /old schedule stops applying.*same date unless you want a break/);
    await changeRecurrence.uncheck();
    assert.equal(await prefix.inputValue(), 'Act I:');
    await prefix.fill('Act II:');
    await page.getByText('Foundry', { exact: true }).click();
    assert.equal(await world.inputValue(), 'bloodlords');
    await world.fill('');
    assert.equal(await world.evaluate((input) => input.validity.valid), true);
    await world.fill('bloodlords');
    const [edit] = await Promise.all([
      page.waitForRequest((request) => request.url() === `${base}/api/ui/campaigns/${id}` && request.method() === 'PATCH'),
      page.getByRole('button', { name: 'Save campaign', exact: true }).click(),
    ]);
    const editedSettings = edit.postDataJSON().settings;
    const { titlePrefix, mode, updateNextTitle, foundryPosting, foundryWorld } = editedSettings;
    assert.deepEqual([titlePrefix, mode, updateNextTitle, foundryPosting, foundryWorld], ['Act II:', 'off', false, false, 'bloodlords']);
    for (const settings of [createdSettings, editedSettings]) {
      assert.ok(!Object.hasOwn(settings, 'driveFolder') && !Object.hasOwn(settings, 'foundryServer'));
    }

    // Same account in GM-only mode, viewing its assigned campaign.
    admin = false;
    c.gmId = accountId;
    await page.reload();
    await page.getByRole('heading', { name: c.name, exact: true }).waitFor();
    assert.equal(await auditTab.count(), 0);

    timezone = 'America/Argentina/ComodRivadavia';
    await page.reload();
    const extraSession = page.locator('details.panel').filter({ hasText: 'Add an extra session date' });
    await extraSession.locator('summary').click();
    const desktop = page.viewportSize();
    await page.setViewportSize({ ...desktop, width: 560 });
    await extraSession.getByText(`Timezone: ${timezone}`, { exact: true }).waitFor();
    const extraDate = await measureLabel('Date and time', extraSession);
    const extraDuration = await measureLabel('Duration (minutes)', extraSession);
    assert.ok(extraDate.lines === 1 && extraDate.starAttached);
    assert.ok(extraDate.left < extraDuration.left && Math.abs(extraDate.top - extraDuration.top) < 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize(desktop);

    const loginURL = `${base}/auth/login`;
    await page.route('https://discord.com/**', (route) => route.abort());
    let oauthRedirect;
    await page.route((url) => `${url.origin}${url.pathname}` === loginURL, async (route) => {
      // Let Chromium send its navigation headers; intercept only the OAuth redirect.
      if (!new URL(route.request().url()).searchParams.has('tz')) return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() !== 302) return route.fulfill({ response });
      oauthRedirect = response.headers().location;
      await route.fulfill({ status: 202, body: 'Discord OAuth fixture' });
    });
    for (const gmOnly of [false, true]) {
      oauthRedirect = undefined;
      if (gmOnly) await page.context().addCookies([{ name: 'gm_session', value: 'x'.repeat(43), url: base }]);
      const entry = gmOnly ? `${loginURL}?mode=gm&unused=1` : loginURL;
      const response = await page.goto(entry, { waitUntil: 'commit' });
      assert.equal(response.status(), 200);
      await page.waitForURL(`${loginURL}?tz=Pacific%2FPago_Pago${gmOnly ? '&mode=gm' : ''}`);
      assert.match(oauthRedirect, /^https:\/\/discord\.com\/oauth2\/authorize\?/);
    }
    await page.context().clearCookies();
    await page.unrouteAll();
    await page.goto(base);
    const signIn = page.getByRole('link', { name: 'Sign in with Discord' });
    await signIn.waitFor();
    assert.equal(await signIn.getAttribute('href'), '/auth/login?tz=Pacific%2FPago_Pago');
    assert.deepEqual(errors, []);
  },
);
