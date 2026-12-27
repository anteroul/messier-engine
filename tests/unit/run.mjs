// Runs the GPU-free unit tests: bundles each tests/unit/*.test.ts with the engine sources and runs it under Node.
// Run via `npm run test:unit`.
import * as esbuild from 'esbuild';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const out = resolve(here, '../.out/unit');
mkdirSync(out, { recursive: true });

// The engine barrel pulls in the renderer, whose WGSL is imported with Vite's `?raw`.
const rawPlugin = {
  name: 'raw',
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => ({ path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')), namespace: 'raw' }));
    build.onLoad({ filter: /.*/, namespace: 'raw' }, (args) => ({ contents: readFileSync(args.path, 'utf8'), loader: 'text' }));
  },
};

const only = process.argv[2];
const files = readdirSync(here).filter((f) => f.endsWith('.test.ts') && (!only || f.includes(only))).sort();
let failed = 0;
/** Files tested at once: each is a process of its own; half the cores, so tests that watch the clock aren't starved. */
const JOBS = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));

async function test(file) {
  const start = performance.now();
  const bundle = resolve(out, file.replace(/\.ts$/, '.mjs'));
  await esbuild.build({
    entryPoints: [resolve(here, file)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: bundle,
    alias: { '@root': root },
    plugins: [rawPlugin],
    logLevel: 'warning',
  });
  // Printed once it's done, so files running side by side don't mix their lines.
  const { status, text } = await new Promise((done) => {
    const child = spawn(process.execPath, [bundle], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PROJECT_ROOT: root } });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (d) => (text += d));
    child.on('close', (status) => done({ status, text }));
  });
  console.log(`\n# ${file} (${((performance.now() - start) / 1000).toFixed(1)} s)\n${text.trimEnd()}`);
  if (status !== 0) failed++;
}

const queue = [...files];
await Promise.all(Array.from({ length: JOBS }, async () => {
  for (let file; (file = queue.shift()); ) await test(file);
}));
console.log(failed ? `\n${failed} unit test file(s) FAILED` : `\nALL ${files.length} unit test files PASSED`);
process.exit(failed ? 1 : 0);
