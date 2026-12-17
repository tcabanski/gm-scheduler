import assert from 'node:assert/strict';
import { createWriteStream, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { finished } from 'node:stream/promises';
import { run } from 'node:test';
import { lcov, spec } from 'node:test/reporters';
import { build } from 'vite';
import { createInstrumenter } from 'istanbul-lib-instrument';
import libCoverage from 'istanbul-lib-coverage';
import report from 'istanbul-lib-report';
import reports from 'istanbul-reports';

const all = process.argv[2] === 'all';
const files = globSync('test/**/*.test.js').sort();
if (all) {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a disposable PostgreSQL database');
  for (const file of ['test/unit.test.js', 'test/integration.test.js', 'test/integration/access.test.js', 'test/browser.test.js', 'test/e2e.test.js'])
    assert.ok(files.includes(file), `Missing required suite: ${file}`);
}
const scratch = mkdtempSync(join(tmpdir(), 'scheduler-check-'));
const web = libCoverage.createCoverageMap({});
const coverage = join(scratch, 'hits');
const dist = join(scratch, 'dist');

async function buildUI() {
  process.env.GM_SCHEDULER_BUILD_COUNTER = join(scratch, 'counter');
  const instrumenter = createInstrumenter({ esModules: true, parserPlugins: ['jsx'], coverageGlobalScope: 'globalThis', coverageGlobalScopeFunc: false });
  const source = new Map();
  if (all) {
    mkdirSync(coverage);
    for (const file of globSync('web/**/*.{js,jsx}')) {
      source.set(file, instrumenter.instrumentSync(readFileSync(file, 'utf8'), file));
      web.addFileCoverage(instrumenter.lastFileCoverage());
    }
  }
  await build({ envDir: false, build: { outDir: dist, emptyOutDir: true, minify: !all }, plugins: [{
    name: 'test-web-coverage', enforce: 'pre',
    transform(_, id) { return source.get(relative(process.cwd(), id)); },
  }] });
}

function check(name, lines, branches, minLines, minBranches) {
  console.log(`${name}: ${lines.toFixed(2)}% lines, ${branches.toFixed(2)}% branches (minimum ${minLines}% / ${minBranches}%)`);
  if (!(lines >= minLines && branches >= minBranches)) {
    console.error(`${name} coverage is below the required minimum`);
    process.exitCode = 1;
  }
}

function checkCoverage(summary) {
  assert.ok(summary, 'No backend coverage collected');
  const schedule = summary.files.find(f => relative(process.cwd(), f.path) === 'server/schedule.js');
  check('Backend', summary.totals.coveredLinePercent, summary.totals.coveredBranchPercent, 90, 85);
  check('Scheduling', schedule.coveredLinePercent, schedule.coveredBranchPercent, 100, 95);
  for (const file of readdirSync(coverage)) web.merge(JSON.parse(readFileSync(join(coverage, file), 'utf8')));
  const context = report.createContext({ dir: 'coverage/web', coverageMap: web });
  for (const name of ['text', 'html', 'lcovonly']) reports.create(name).execute(context);
  const { lines, branches } = web.getCoverageSummary();
  check('Frontend', lines.pct, branches.pct, 80, 75);
}

try {
  await buildUI();
  let result, backend;
  const tests = run({
    files: all ? files : ['test/browser.test.js'], concurrency: 2, forbidOnly: true, timeout: 60000,
    env: { ...process.env, TEST_DIST: dist, TEST_WEB_COVERAGE: all ? coverage : '' },
    coverage: all, coverageIncludeAll: all, coverageIncludeGlobs: ['server/**/*.js'],
  });
  tests.on('test:summary', data => { if (!data.file) result = data; });
  tests.on('test:coverage', data => { backend = data.summary; });
  const output = tests.compose(spec());
  output.pipe(process.stdout, { end: false });
  const reportsDone = [finished(output)];
  if (all) {
    mkdirSync('coverage', { recursive: true });
    reportsDone.push(finished(tests.compose(lcov()).pipe(createWriteStream('coverage/server.lcov'))));
  }
  await Promise.all(reportsDone);
  if (!result?.success || !result.counts.passed || result.counts.skipped || result.counts.todo) {
    console.error('All tests must pass with no skips or TODOs.');
    process.exitCode = 1;
  }
  if (all) checkCoverage(backend);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
