// Bundles tests/live/peer.ts (one app instance for the process tests) into one file Node can run.
// The Svelte runtime is bundled in its browser build: the server build runs no onMount and no reactive updates.
import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';
import { compile, preprocess } from 'svelte/compiler';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

const svelte = {
  name: 'svelte',
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const source = await readFile(path, 'utf8');
      const { code } = await preprocess(source, vitePreprocess(), { filename: path });
      const compiled = compile(code, { filename: path, generate: 'dom', css: 'injected' });
      return { contents: compiled.js.code, loader: 'js' };
    });
  },
};

export async function buildPeer(outfile) {
  await esbuild.build({
    entryPoints: ['tests/live/peer.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    // Loaded by Node itself at run time.
    external: ['jsdom', 'fake-indexeddb', 'ws'],
    conditions: ['svelte', 'browser'],
    mainFields: ['svelte', 'browser', 'module', 'main'],
    plugins: [svelte],
    define: { 'import.meta.env.DEV': 'false' },
  });
}
