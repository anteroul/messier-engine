// Runs a project's benchmark scene in headless Chromium on this machine's GPU and prints the result: a JSON object and
// a row for the example's BENCHMARK.md. The scene's Benchmark script (Lanternfall's) does the measuring; this page
// adds what scripts can't see: the renderer's counters while it runs, the GPU and the browser.
//
//   nix develop .#tests -c sh -c 'cd tests && npm run bench -- [folder] [--scene Benchmark] [--size 1920x1080] [--json out.json]'
//
// The folder defaults to examples/Lanternfall. The game is built the way `messier build` builds it and opened from
// file://, so this measures what players get. Chromium's frame rate limit and vsync are off, so frame times aren't
// capped at the display's refresh rate. Like the other GPU tests it needs a Vulkan-capable GPU.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer-core';

const root = resolve(import.meta.dirname, '../..');
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : fallback;
};
const sceneName = flag('--scene', 'Benchmark');
const [width, height] = flag('--size', '1920x1080').split('x').map(Number);
const jsonOut = flag('--json', null);
const folder = resolve(root, args[0] ?? 'examples/Lanternfall');

const outDir = resolve(root, 'tests/.out/benchmark');
mkdirSync(outDir, { recursive: true });
const html = resolve(outDir, 'game.html');
const built = spawnSync(process.execPath, [resolve(root, 'scripts/messier.mjs'), 'build', folder, '--out', html], { cwd: root, encoding: 'utf8' });
if (built.status !== 0) {
  console.error(built.stdout, built.stderr);
  process.exit(1);
}

const chromium = process.env.MESSIER_CHROMIUM ?? process.env.CHROMIUM;
if (!chromium) {
  console.error('No Chromium found. Set MESSIER_CHROMIUM or use `nix develop .#tests`.');
  process.exit(1);
}
const browser = await puppeteer.launch({
  executablePath: chromium,
  headless: 'new',
  args: ['--no-sandbox', '--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=vulkan', '--ignore-gpu-blocklist',
    '--disable-gpu-vsync', '--disable-frame-rate-limit', `--window-size=${width},${height}`],
  defaultViewport: { width, height, deviceScaleFactor: 1 },
});
let exitCode = 0;
try {
  const page = await browser.newPage();
  const problems = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(`file://${html}`);
  await page.waitForFunction(() => window.engine && window.sceneManager && !window.sceneManager.isLoading, { timeout: 60000 });

  // The renderer's counters, averaged over the time the benchmark measures: each frame's weighs as long as it lasted, so
  // the average describes the flight, not whichever views happened to render fastest.
  await page.evaluate((scene) => {
    const totals = {};
    let time = 0;
    let last = 0;
    window.engine.onAfterRender((stats) => {
      const now = performance.now();
      const dt = last ? now - last : 0;
      last = now;
      if (globalThis.messierBenchmark?.state !== 'running') return;
      time += dt;
      for (const [k, v] of Object.entries(stats)) totals[k] = (totals[k] ?? 0) + v * dt;
    });
    window.benchmarkStats = () => Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Math.round((v / Math.max(1e-9, time)) * 10) / 10]));
    void window.sceneManager.loadScene(scene);
  }, sceneName);
  await page.waitForFunction(() => ['done', 'failed'].includes(globalThis.messierBenchmark?.state), { timeout: 10 * 60000, polling: 1000 });

  const report = await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const info = adapter?.info ?? {};
    return {
      state: globalThis.messierBenchmark.state,
      result: globalThis.messierBenchmark.result,
      stats: window.benchmarkStats(),
      gpu: [info.vendor, info.architecture, info.description].filter(Boolean).join(' / ') || 'unknown',
      canvas: [window.engine.renderer?.canvas?.width, window.engine.renderer?.canvas?.height],
    };
  });
  report.browser = await browser.version();
  report.size = `${width}x${height}`;
  report.problems = problems;
  await page.screenshot({ path: resolve(outDir, 'end.png') });

  if (report.state !== 'done') {
    console.error('The benchmark did not finish:', JSON.stringify(report, null, 2));
    exitCode = 1;
  } else {
    const r = report.result, s = report.stats;
    const describe = spawnSync('git', ['describe', '--tags', '--always', '--dirty'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    const row = [
      new Date().toISOString().slice(0, 10), describe, report.gpu, report.browser, report.size,
      r.avgFps.toFixed(1), r.low1Fps.toFixed(1), r.worstMs.toFixed(1), r.cpuMs.toFixed(2), r.gpuMs < 0 ? '–' : r.gpuMs.toFixed(2),
      s.drawCalls, s.instances, s.culled, s.lights, s.lightsDropped, s.shadowCasters, Math.round(s.triangles / 1000) + 'k',
    ];
    console.log(JSON.stringify(report, null, 2));
    console.log('\n| ' + row.join(' | ') + ' |');
    if (problems.length) console.log(`\n${problems.length} console problem(s):\n${problems.join('\n')}`);
  }
  if (jsonOut) writeFileSync(resolve(jsonOut), JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
process.exit(exitCode);
