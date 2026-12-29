// Bundles the tests with esbuild (already a dependency of vite) and runs them with node's test runner.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Inside the project, so that packages kept external (ws) are found from the bundles.
const dir = join('tests', '.build');
mkdirSync(dir, { recursive: true });
const entries = ['tests/time.test.ts', 'tests/sim/live.sim.test.ts', 'tests/liveView.test.ts', 'tests/nostr.confirm.test.ts', 'tests/relays.test.ts', 'tests/wakeLock.test.ts', 'tests/devicePosition.test.ts', 'tests/idb.test.ts', 'tests/keyManager.test.ts', 'tests/keyManager.shell.test.ts'];
const outs = [];

for (const entry of entries) {
  const outfile = join(dir, entry.split('/').pop().replace(/\.ts$/, '.mjs'));
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['node:*', 'ws'],
    define: { 'import.meta.dirname': JSON.stringify(new URL('.', import.meta.url).pathname) },
    logLevel: 'error',
  });
  outs.push(outfile);
}

process.exit(spawnSync(process.execPath, ['--test', ...outs], { stdio: 'inherit' }).status ?? 1);
