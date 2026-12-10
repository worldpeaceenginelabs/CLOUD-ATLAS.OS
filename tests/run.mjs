// Bundles the tests with esbuild (already a dependency of vite) and runs them with node's test runner.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(mkdtempSync(join(tmpdir(), 'caos-tests-')), 'time.test.mjs');

await build({
  entryPoints: ['tests/time.test.ts'],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:*'],
  define: { 'import.meta.dirname': JSON.stringify(new URL('.', import.meta.url).pathname) },
  logLevel: 'error',
});

process.exit(spawnSync(process.execPath, ['--test', out], { stdio: 'inherit' }).status ?? 1);
