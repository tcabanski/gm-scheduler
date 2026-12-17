import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright';

export async function openPage(t, options = {}) {
  const executablePath = process.env.CHROMIUM_PATH ??
    ['/usr/bin/chromium', '/usr/local/sbin/chromium', chromium.executablePath()].find(existsSync);
  assert.ok(executablePath && existsSync(executablePath), 'Install Chromium with npx playwright install chromium or set CHROMIUM_PATH');
  const browser = await chromium.launch({ executablePath });
  const errors = [];
  const dir = process.env.TEST_WEB_COVERAGE;
  const save = data => {
    if (data) writeFileSync(join(dir, `${randomUUID()}.json`), JSON.stringify(data));
  };
  let page;
  t.after(async () => {
    try {
      if (dir && page && !page.isClosed()) {
        const snapshots = await page.evaluate(() => [
          ...JSON.parse(sessionStorage.getItem('testCoverage') || '[]'), window.__coverage__,
        ]);
        snapshots.forEach(save);
      }
    } finally { await browser.close(); }
    assert.deepEqual(errors, []);
  });
  page = await browser.newPage({ ...options, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => errors.push(error.message));
  await page.context().route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
    ? route.continue() : route.abort());
  if (dir) {
    // Persist synchronously: the page can disappear before an async Playwright binding resolves.
    await page.addInitScript(() => addEventListener('pagehide', () => {
      if (!window.__coverage__) return;
      const hits = JSON.parse(sessionStorage.getItem('testCoverage') || '[]');
      hits.push(window.__coverage__);
      sessionStorage.setItem('testCoverage', JSON.stringify(hits));
    }));
  }
  return page;
}
