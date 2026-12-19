import { existsSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { check, eq } from './harness';
import { nodeFolder } from './nodeFolder';
import { listFiles, loadProjectFolder, writeProjectFolder, writeTypeFiles } from '@root/src/engine/projectFolder.ts';
import { Script, ScriptAsset, ScriptLibrary } from '@root/src/engine/scripting.ts';
import type { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Light } from '@root/src/engine/light.ts';
import { Text2D } from '@root/src/engine/shapes2d.ts';
import { Time } from '@root/src/engine/time.ts';
import { input } from '@root/src/engine/input.ts';
import { profiler } from '@root/src/engine/profiler.ts';
import { sceneManager, type SceneSource } from '@root/src/engine/sceneManager.ts';
import type { Engine } from '@root/src/engine/engine.ts';
import { vec3 } from '@root/src/engine/math.ts';
import { Foliage, FOLIAGE_INSTANCE_FLOATS } from '@root/src/engine/foliage.ts';
import { SHRINE_Z, WATER_LEVEL, groundHeight, riverZ } from '@root/src/demos/lanternfall/valley.ts';
import { Terrain } from '@root/src/engine/terrain.ts';
import { texelDirection } from '@root/src/demos/lanternfall/sky.ts';
import { initPhysics } from '@root/src/engine/physics.ts';
import { buildLanternfallProject } from '@root/src/demos/lanternfall/index.ts';

// The Lanternfall example project (the greybox: a night valley sized past today's renderer limits, and the benchmark
// Phase 5 is measured with), and the copy npm run generate:lanternfall writes to examples/Lanternfall/ (a git
// repository of its own, ignored by the engine's). Performance itself is measured in a browser
// (tests/benchmark/run.mjs); this checks the content and that the benchmark flight runs and reports.

const root = process.env.PROJECT_ROOT!;
Object.assign(globalThis, { createImageBitmap: async () => ({ width: 1, height: 1, close() {} }) });
const readModelFile = async (uri: string) => {
  const bytes = readFileSync(`${root}/public/models/${decodeURIComponent(uri)}`);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

// The valley's ground is a terrain with a collider: Rapier must be loaded before its scene steps.
await initPhysics();
const built = await buildLanternfallProject(readModelFile);
eq('scenes, in build order', built.buildScenes().map((s) => s.name), ['Valley', 'Benchmark']);
eq('assets: the kit, the prefabs, the sky and the terrain', built.assets.map((a) => a.path).sort(), ['models/lanternfall.glb', 'prefabs/Lantern.prefab', 'prefabs/Stone Lantern.prefab', 'sky/Night.hdr', 'terrain/Valley.terrain']);

// ---- as a project folder: it opens like any project, and its scripts type-check against the script types
const types = spawnSync(process.execPath, [`${root}/scripts/messier-types.mjs`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
eq('messier.d.ts builds', types.status, 0);
const freshDir = `${root}/tests/.out/lanternfall-folder`;
rmSync(freshDir, { recursive: true, force: true });
const fresh = nodeFolder(freshDir);
await writeProjectFolder(fresh, built);
await writeTypeFiles(fresh, types.stdout);
const { project, resources, warnings: folderWarnings } = await loadProjectFolder(fresh);
eq('the folder opens without warnings', folderWarnings, []);
const scripts = new ScriptLibrary();
for (const { name, source } of project.scripts) {
  const asset = scripts.add(new ScriptAsset(name, source));
  check(`${name} compiles`, asset.compile(), JSON.stringify(asset.diagnostics));
}
const tsc = spawnSync(process.execPath, [`${root}/node_modules/typescript/bin/tsc`, '-p', freshDir], { cwd: root, encoding: 'utf8' });
eq('the scripts type-check against the script types', tsc.stdout.trim(), '');
const errors = () => scripts.scripts.flatMap((a) => a.diagnostics.map((d) => `${a.name}:${d.line}: ${d.message}`));

const load = async (name: string): Promise<Scene> => {
  const warnings: string[] = [];
  const scene = await resources.instantiate(project.scenes.find((s) => s.name === name)!, scripts, warnings);
  eq(`${name} loads without warnings`, warnings, []);
  return scene;
};

// ---- the valley: past today's limits, on purpose
const valley = await load('Valley');
const lanterns = valley.findByName('Lanterns')!;
const lights = valley.query(Light).filter((l) => l.type === 'point');
check('about 600 lanterns, each a point light: far past the 128 a frame draws today', lights.length >= 600 && lights.length <= 700, `${lights.length}`);
check('…along the river, on the terraces and at the shrine', lanterns.children.every((c) => c.children.length > 50), lanterns.children.map((c) => `${c.name} ${c.children.length}`).join(', '));
check('every lantern light casts shadows', lights.every((l) => l.castShadows));
const grass = valley.findByName('Ground')!.getComponent(Foliage)!;
const tufts = grass.instances();
check('tens of thousands of grass tufts, scattered by a Foliage over the ground (not objects)', tufts.count > 20000 && tufts.count < 80000 && !tufts.capped && grass.look()?.mesh.name === 'Grass Tuft', `${tufts.count}`);
let tuftsOff = 0, tuftsWet = 0;
for (let i = 0; i < tufts.count; i++) {
  const o = i * FOLIAGE_INSTANCE_FLOATS, [x, y, z] = [tufts.data[o], tufts.data[o + 1], tufts.data[o + 2]];
  if (Math.abs(y - groundHeight(x, z)) > 1e-2) tuftsOff++;
  if (y < WATER_LEVEL + 0.4) tuftsWet++;
}
eq('…standing on the ground mesh, none in the river', [tuftsOff, tuftsWet], [0, 0]);
const offGround = [...lanterns.children.flatMap((c) => c.children)].filter((o) => {
  const [x, y, z] = o.transform.position;
  return Math.abs(y - groundHeight(x, z)) > 1e-3;
});
eq('lanterns stand on the ground mesh', offGround.length, 0);
const terrain = valley.findByName('Ground')!.getComponent(Terrain)!;
check('the ground is a terrain from its asset, with the valley\'s four layers and a collider', terrain.data?.resolution === 256 && terrain.data.ref && 'asset' in terrain.data.ref &&
  terrain.layers.map((l) => l.name).join() === 'Grass,Terraces,Rock,Shrine Stone' && valley.findByName('Ground')!.rigidBody?.shape === 'terrain');
const weightOf = (x: number, z: number, layer: number) => {
  const d = terrain.data!, n = d.resolution, cell = terrain.size / n;
  const i = Math.round((x + terrain.size / 2) / cell), j = Math.round((z + terrain.size / 2) / cell);
  return d.splat![(j * (n + 1) + i) * 4 + layer];
};
check('its layers are painted by rule: grass by the river, mud on the terraces, stone at the shrine', weightOf(0, riverZ(0) - 30, 0) > 200 && weightOf(-200, riverZ(-200) - 200, 1) > 200 && weightOf(0, SHRINE_Z + 40, 3) > 200,
  JSON.stringify([weightOf(0, riverZ(0) - 30, 0), weightOf(-200, riverZ(-200) - 200, 1), weightOf(0, SHRINE_Z + 40, 3)]));
const moon = valley.query(Light).filter((l) => l.type === 'directional');
check('the moon is the shadow-casting directional light', moon.length === 1 && moon[0].castShadows);
{
  // The night sky: an HDR panorama asset whose moon (far brighter than white) is where the moon light comes from.
  const sky = valley.sky;
  const hdr = sky.texture?.hdr;
  const moonDir = vec3.scale(moon[0].gameObject.transform.forward, -1);
  let brightest = 0, at = -1;
  if (hdr) for (let i = 0; i < hdr.width * hdr.height; i++) if (hdr.data[i * 4] > brightest) brightest = hdr.data[(at = i) * 4];
  const d = hdr ? texelDirection(at % hdr.width, Math.floor(at / hdr.width)) : [0, 0, 0];
  check('the sky is an .hdr panorama, with its moon far brighter than white where the moon light comes from',
    sky.mode === 'image' && !!hdr && sky.texture?.ref && 'asset' in sky.texture.ref && brightest > 10 && vec3.dot(d as [number, number, number], moonDir) > 0.999,
    JSON.stringify({ mode: sky.mode, brightest, d, moonDir }));
}

// ---- the free camera flies where it looks
function frame(scene: Scene, dt = 1 / 60): void {
  const steps = Time.beginFrame(dt);
  for (let i = 0; i < steps; i++) {
    scene.fixedUpdate(Time.fixedDeltaTime);
    Time.fixedStepDone();
  }
  scene.updateBehaviours(Time.deltaTime, Time.time);
  scene.lateUpdate(Time.deltaTime);
  input.endFrame();
  scene.updateMatrices();
  scene.processDestroyed();
  profiler.endFrame(dt * 1000);
}
Time.reset();
input.reset();
valley.setRunning(true);
frame(valley);
const camera = valley.findByName('Camera')!;
const start = vec3.clone(camera.transform.position);
input.keyDown('KeyW');
for (let i = 0; i < 60; i++) frame(valley);
input.keyUp('KeyW');
const moved = vec3.sub(camera.transform.position, start);
const m = camera.transform.worldMatrix;
check('W flies the camera along its view', vec3.length(moved) > 20 && vec3.dot(vec3.normalize(moved), [-m[8], -m[9], -m[10]]) > 0.99, `${moved.map((v) => v.toFixed(1))}`);
valley.setRunning(false);

// ---- the benchmark: loads the valley into itself, settles, flies its path, reports
const bench = await load('Benchmark');
const source: SceneSource = { names: ['Valley', 'Benchmark'], load: (i) => load(source.names[i]) };
const engine = { scene: bench, setActiveScene() {} };
bench.setRunning(true);
sceneManager.attach(engine as unknown as Engine, source, 1);
const flight = bench.findByName('Flight')!;
const script = flight.behaviours.find((b) => (b as Script).typeName === 'Benchmark') as unknown as { setParam(name: string, value: number): void };
script.setParam('duration', 4);
script.setParam('settle', 0.5);
type Status = { state: string; result?: Record<string, number> };
const status = () => (globalThis as { messierBenchmark?: Status }).messierBenchmark;
frame(bench);
for (let i = 0; i < 100 && !bench.findByName('Lanterns'); i++) await new Promise((r) => setTimeout(r, 10));
check('the Benchmark loads the Valley into itself', !!bench.findByName('Lanterns') && bench.query(Light).length === lights.length + 1, `${bench.query(Light).length}`);
await new Promise((r) => setTimeout(r, 0));
frame(bench);
eq('…hides the free camera\'s hint, and settles', [bench.findByName('Controls')!.activeSelf, status()?.state], [false, 'settling']);
check('its camera outranks the Valley\'s', flight.camera!.priority > bench.findByName('Camera')!.camera!.priority);
const path: number[][] = [];
for (let i = 0; i < 60 * 5 && status()?.state !== 'done'; i++) {
  frame(bench);
  if (status()?.state === 'running') path.push([...flight.transform.position]);
}
eq('the flight finishes', status()?.state, 'done');
const travelled = path.slice(1).reduce((d, p, i) => d + vec3.distance(p as never, path[i] as never), 0);
check('…flying through the valley', travelled > 1000, `${travelled.toFixed(0)} m`);
const low = path.map(([x, y, z], i) => [i, +(y - groundHeight(x, z)).toFixed(1)]).filter(([, h]) => h < 1);
check('…above the ground all the way', low.length === 0, JSON.stringify(low.slice(0, 10)) + ' of ' + path.length);
const result = status()!.result!;
check('…and reports frame times', result.frames >= 230 && result.frames <= 250 && Math.abs(result.avgMs - 1000 / 60) < 0.5 && result.low1Fps > 0, JSON.stringify(result));
check('…with the profiler\'s sections', 'sections' in result && Object.keys(result.sections).includes('scripts'), JSON.stringify(result.sections));
check('…and shows them', bench.findByName('Benchmark Status')!.getComponent(Text2D)!.text.startsWith('Average 60.0 fps'), bench.findByName('Benchmark Status')!.getComponent(Text2D)!.text);
check('the profiler is off again', !profiler.enabled);
eq('no script errors', errors(), []);
bench.setRunning(false);
sceneManager.detach();

// ---- examples/Lanternfall (its own git repository, when it's there) is what the builder makes now
if (!existsSync(`${root}/examples/Lanternfall`)) {
  console.log('SKIP examples/Lanternfall is not there (run `npm run generate:lanternfall` to write it)');
} else {
  const saved = nodeFolder(`${root}/examples/Lanternfall`);
  const files = await listFiles(fresh);
  const projectFiles = (await listFiles(saved)).filter((f) => !['README.md', 'LICENSE', 'BENCHMARK.md', 'FRICTION.md'].includes(f));
  eq('examples/Lanternfall has the same files (else run `npm run generate:lanternfall` in the repo root)', projectFiles, files);
  const stale: string[] = [];
  for (const f of files) {
    const a = await fresh.read(f);
    const b = await saved.read(f).catch(() => new Uint8Array());
    if (Buffer.compare(a, b) !== 0) stale.push(f);
  }
  eq('examples/Lanternfall is current (else run `npm run generate:lanternfall` in the repo root)', stale, []);
}
