import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import pkg from './package.json' with { type: 'json' };

const path = process.env.GM_SCHEDULER_BUILD_COUNTER ?? fileURLToPath(new URL('./.build-counter', import.meta.url));
const series = pkg.version.split('.').slice(0, 2).join('.');

function readBuild() {
  try {
    const saved = readFileSync(path, 'utf8').trim();
    const build = Number(saved);
    if (!/^(0|[1-9]\d*)$/.test(saved) || !Number.isSafeInteger(build)) {
      throw new Error(`Invalid build counter: ${path}`);
    }
    return build;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function nextBuild() {
  // ponytail: fail fast on concurrent native builds; add lock recovery if interrupted builds are frequent.
  mkdirSync(`${path}.lock`);
  try {
    const build = (readBuild() ?? -1) + 1;
    if (!Number.isSafeInteger(build)) throw new Error(`Exhausted build counter: ${path}`);
    writeFileSync(`${path}.tmp`, `${build}\n`);
    renameSync(`${path}.tmp`, path);
    return build;
  } finally {
    rmdirSync(`${path}.lock`);
  }
}

export default defineConfig(({ command }) => ({
  define: {
    __BUILD_VERSION__: JSON.stringify(`v${series}.${command === 'build' ? nextBuild() : (readBuild() ?? 0)}`),
  },
  oxc: { jsx: { runtime: 'automatic' } },
  server: { proxy: Object.fromEntries(['/api', '/auth'].map(path => [path, 'http://127.0.0.1:3000'])) },
}));
