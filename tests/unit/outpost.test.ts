import { existsSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { check, eq } from './harness';
import { nodeFolder } from './nodeFolder';
import { listFiles, loadProjectFolder, writeProjectFolder, writeTypeFiles } from '@root/src/engine/projectFolder.ts';
import { Script, ScriptAsset, ScriptLibrary } from '@root/src/engine/scripting.ts';
import type { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Shape2D, Text2D } from '@root/src/engine/shapes2d.ts';
import { initPhysics } from '@root/src/engine/physics.ts';
import { Time } from '@root/src/engine/time.ts';
import { input } from '@root/src/engine/input.ts';
import { quat, vec3, type Vec3 } from '@root/src/engine/math.ts';
import { buildOutpostProject } from '@root/src/demos/outpost/index.ts';

// The Outpost example project (a first-person shooter made of prefabs from an imported model kit), and the copy
// npm run generate:outpost writes to examples/Outpost/ (a git repository of its own, ignored by the engine's). Plays
// it with the mouse: looking, shooting drones down, barrels, pickups, the three waves, winning and losing.

const root = process.env.PROJECT_ROOT!;
await initPhysics();
// The scripts use Math.random() (drone timing, strafing and aim, rifle spread); seed it so every run plays the same.
let seed = 1;
Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
// Node can't decode images; the loaders only need a texture to exist (as in scripts/example-project.mjs).
Object.assign(globalThis, { createImageBitmap: async () => ({ width: 1, height: 1, close() {} }) });
const readModelFile = async (uri: string) => {
  const bytes = readFileSync(`${root}/public/models/${decodeURIComponent(uri)}`);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

const PREFABS = ['Ammo Box', 'Barrel', 'Bolt', 'Crate', 'Drone', 'Drone Pad', 'Explosion', 'Heavy Drone', 'Impact', 'Medkit', 'Player', 'Wall'];
const built = await buildOutpostProject(readModelFile);
eq('scenes, in build order', built.buildScenes().map((s) => s.name), ['Outpost']);
eq('assets: the imported kit and the prefabs', built.assets.map((a) => a.path).sort(), ['models/outpost.glb', ...PREFABS.map((p) => `prefabs/${p}.prefab`)].sort());
eq('every prefab ships with a build', built.usedAssetIds(built.buildScenes()).size, PREFABS.length + 1);
const heavy = built.prefabData(built.findPrefab('Heavy Drone')!.id)!;
check('Heavy Drone is a variant of Drone', (heavy.root as { prefab?: string }).prefab === built.findPrefab('Drone')!.id);

// ---- as a project folder: it opens like any project, and its scripts type-check against the script types
const types = spawnSync(process.execPath, [`${root}/scripts/messier-types.mjs`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
eq('messier.d.ts builds', types.status, 0);
const freshDir = `${root}/tests/.out/outpost-folder`;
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

async function load(): Promise<Scene> {
  const warnings: string[] = [];
  const scene = await resources.instantiate(project.scenes[0], scripts, warnings);
  eq('the scene loads without warnings', warnings, []);
  return scene;
}
let yard = await load();

// ---- the scene is prefab instances
const linked = (name: string) => yard.findByName(name)!.children.map((c) => project.getAsset(c.prefab ?? '')?.name ?? 'none');
check('walls, crates, barrels and pads are prefab instances', ['Walls', 'Cover', 'Crates', 'Barrels', 'Drone Pads', 'Drones'].every((g) => {
  const names = linked(g);
  return names.length > 0 && names.every((n) => n !== 'none');
}));
eq('pickups', linked('Pickups'), ['Medkit', 'Medkit', 'Medkit', 'Ammo Box', 'Ammo Box', 'Ammo Box']);
eq('the player is one', project.getAsset(yard.findByName('Player')!.prefab ?? '')?.name, 'Player');
check('instances use the kit\'s meshes', yard.findByName('Walls')!.children[0].mesh?.ref?.asset === 'outpost-kit');

// ---- playing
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
}
const run = (seconds: number, each?: () => void) => {
  for (let t = 0; t < seconds; t += 1 / 60) {
    each?.();
    frame(yard);
  }
};
const errors = () => scripts.scripts.flatMap((a) => a.diagnostics.map((d) => `${a.name}:${d.line}: ${d.message}`));
const behaviour = <T>(typeName: string) => yard.query(Script).find((s) => s.typeName === typeName) as unknown as T;
const text = (name: string) => yard.findByName(name)!.getComponent(Text2D)!.text;
const drones = () => yard.getGroup('drones');

interface PlayerApi { health: number; dead: boolean; damage(n: number, from: Vec3): void; heal(n: number): boolean }
interface RifleApi { ammo: number; shots: number; hits: number }
interface GameApi { state: string; wave: number; kills: number }
interface DamageApi { damage(n: number, from: Vec3): void }

function start(): void {
  Time.reset();
  input.reset();
  yard.setRunning(true);
  run(0.5);
}
start();
const player = () => yard.findByName('Player')!;
const head = () => player().find('Head')!;
const api = () => behaviour<PlayerApi>('Player');
const game = () => behaviour<GameApi>('Outpost');

check('it asks for the mouse', input.wantsPointerLock);
eq('three drones to start with', drones().length, 3);
eq('the first wave is announced', text('Title'), 'WAVE 1');
run(3);
check('the drones rise off their pads', drones().every((d) => d.transform.position[1] > 3), drones().map((d) => d.transform.position[1].toFixed(2)).join());

// Looking around with the mouse: right turns right, up looks up.
{
  const yaw = () => quat.toEulerDeg(player().transform.rotation)[1];
  const pitch = () => quat.toEulerDeg(head().transform.rotation)[0];
  const [y0, p0] = [yaw(), pitch()];
  input.mouseMove(0, 0, 200, -100);
  frame(yard);
  check('mouse right turns right', yaw() < y0 - 20, `${y0} → ${yaw()}`);
  check('mouse up looks up', pitch() > p0 + 10, `${p0} → ${pitch()}`);
  input.mouseMove(0, 0, -200, 100);
  frame(yard);
}

// Walking: W goes where the player faces (−Z at the start).
{
  const z0 = player().transform.position[2];
  input.keyDown('KeyW');
  run(0.8);
  input.keyUp('KeyW');
  frame(yard);
  check('W walks forward', player().transform.position[2] < z0 - 2.5, `${z0} → ${player().transform.position[2]}`);
}

/** Turns the view toward a point by moving the mouse, as a player would. */
function aimAt(target: Readonly<Vec3>): void {
  const eye = head().worldPosition();
  const d = vec3.sub(target, eye);
  const wantYaw = (Math.atan2(-d[0], -d[2]) * 180) / Math.PI;
  const wantPitch = (Math.atan2(d[1], Math.hypot(d[0], d[2])) * 180) / Math.PI;
  const yaw = quat.toEulerDeg(player().transform.rotation)[1];
  const pitch = quat.toEulerDeg(head().transform.rotation)[0];
  const turn = ((wantYaw - yaw + 540) % 360) - 180;
  const sensitivity = 0.12;
  input.mouseMove(0, 0, -turn / sensitivity, -(wantPitch - pitch) / sensitivity);
}

// ---- shooting: hold the left button on a drone until it goes down
{
  const rifle = behaviour<RifleApi>('Rifle');
  const target = drones()[0];
  // Up close and in the open, so the walls don't get in the way.
  const pos = target.transform.position;
  player().transform.position = [pos[0] * 0.6, 0, pos[2] * 0.6 + 5];
  run(0.2);
  let sawImpact = false, sawExplosion = false, sawBolt = false;
  const effects = new Set<GameObject>();
  input.mouseButtons(1);
  run(6, () => {
    api().heal(100); // the drones shoot back; this checks the rifle, not the dodging
    if (target.scene) aimAt(target.worldPosition());
    yard.traverse((o) => void ((o.name === 'Impact' || o.name === 'Explosion') && effects.add(o)));
    sawImpact ||= !!yard.findByName('Impact');
    sawExplosion ||= !!yard.findByName('Explosion');
    sawBolt ||= !!yard.findByName('Bolt');
    if (rifle.ammo === 0 && !input.isDown('KeyR')) input.keyDown('KeyR');
    else if (input.isDown('KeyR')) input.keyUp('KeyR');
  });
  input.mouseButtons(0);
  frame(yard);
  check('the rifle fires while the button is held', rifle.shots > 20, String(rifle.shots));
  check('and hits', rifle.hits > 0, `${rifle.hits} of ${rifle.shots}`);
  check('a drone goes down', !target.scene && game().kills >= 1, `kills ${game().kills}`);
  check('impacts and an explosion, instantiated from prefabs', sawImpact && sawExplosion);
  check('the drones fire bolts back', sawBolt);
  run(1, () => api().heal(100));
  // The drones' bolts keep making impacts meanwhile; every effect seen while shooting is gone.
  const left = [...effects].filter((o) => o.scene).length;
  check('effects clean up after themselves', effects.size > 0 && left === 0, `${left} of ${effects.size} left`);
}

// ---- a barrel goes off: gone, and it shoves the crates near it
{
  const barrel = yard.findByName('Barrels')!.children[0];
  const where = barrel.worldPosition();
  const near = yard.findByName('Crates')!.children.filter((c) => vec3.distance(c.worldPosition(), where) < 4);
  const before = near.map((c) => vec3.clone(c.worldPosition()));
  (barrel.behaviours[0] as unknown as DamageApi).damage(100, [0, 0, 0]);
  run(0.6, () => api().heal(100));
  check('the barrel explodes', !barrel.scene);
  check('and shoves the crates around it', near.length > 0 && near.some((c, i) => vec3.distance(c.worldPosition(), before[i]) > 0.3), String(near.length));
}

// ---- a medkit heals, and stays put when there's nothing to heal
{
  const medkit = yard.findByName('Pickups')!.children[0];
  api().heal(100);
  player().transform.position = vec3.add(medkit.worldPosition(), [0, 0, 3]);
  run(0.3);
  player().transform.position = vec3.add(medkit.worldPosition(), [0, 0, 0]);
  run(0.3);
  check('a medkit stays while health is full', !!medkit.scene);
  player().transform.position = vec3.add(medkit.worldPosition(), [0, 0, 3]);
  run(0.3);
  api().damage(50, [0, 0, 0]);
  const hurt = api().health;
  player().transform.position = vec3.add(medkit.worldPosition(), [0, 0, 0]);
  run(0.3);
  check('a medkit heals when needed', !medkit.scene && api().health > hurt, `${hurt} → ${api().health}`);
}

// ---- the waves: clearing one brings the next from the pads; Heavy Drones are the variant
const clearWave = () => {
  for (const d of [...drones()]) (d.behaviours.find((b) => (b as Script).typeName === 'Drone') as unknown as DamageApi).damage(1000, [0, 0, 0]);
  run(0.2, () => api().heal(100));
};
clearWave();
eq('a cleared wave is a break', game().state, 'break');
eq('and says so', text('Title'), 'WAVE 1 CLEARED');
run(4.5, () => api().heal(100));
eq('wave 2 comes', [game().wave, drones().length], [2, 4]);
const heavyOne = drones().find((d) => d.name === 'Heavy Drone');
check('with a Heavy Drone, linked to its variant prefab', !!heavyOne && project.getAsset(heavyOne.prefab ?? '')?.name === 'Heavy Drone' && heavyOne.transform.scale[0] > 1.3);
check('off the pads', drones().every((d) => yard.findByName('Drone Pads')!.children.some((p) => Math.hypot(p.transform.position[0] - d.transform.position[0], p.transform.position[2] - d.transform.position[2]) < 1)));
eq('the HUD counts them', text('Wave'), 'Wave 2 / 3    Drones 4');
clearWave();
run(4.5, () => api().heal(100));
eq('wave 3 comes', [game().wave, drones().length], [3, 6]);
clearWave();

// ---- victory
eq('clearing the last wave wins', game().state, 'won');
eq('victory title', text('Title'), 'OUTPOST SECURED');
const victory = text('Subtitle');
check('victory sums it up', /^All 3 waves cleared in \d+:\d\d\nDrones destroyed 13 {4}Accuracy \d+%\n\nR: play again$/.test(victory), JSON.stringify(victory));
check('and gives the mouse back', !input.wantsPointerLock);
eq('the HUD shows the yard is clear', text('Wave'), 'Wave 3 / 3    Drones 0');
check('the crosshair is off the end screen', !yard.findByName('Crosshair')!.activeSelf);
{
  const z = player().transform.position[2];
  input.keyDown('KeyW');
  run(0.5);
  input.keyUp('KeyW');
  check('the player stops when it is over', player().transform.position[2] === z);
}
check('no script errors', errors().length === 0, errors().join('; '));

// ---- defeat, in a fresh copy
yard.setRunning(false);
yard = await load();
start();
api().damage(1000, [0, 0, 0]);
run(0.2);
eq('running out of health loses', game().state, 'lost');
eq('defeat title', text('Title'), 'YOU WERE SHOT DOWN');
const defeat = text('Subtitle');
check('defeat says how far it got', /^Fell in wave 1 of 3\nDrones destroyed 0 {4}Accuracy 0%\n\nR: try again$/.test(defeat), JSON.stringify(defeat));
check('the view dims for the end screens', yard.findByName('Backdrop')!.getComponent(Shape2D)!.fillColor[3] > 0.3);
check('no script errors after losing', errors().length === 0, errors().join('; '));
yard.setRunning(false);

// ---- examples/Outpost (its own git repository, when it's there) is what the builders make now
if (!existsSync(`${root}/examples/Outpost`)) {
  console.log('SKIP examples/Outpost is not there (run `npm run generate:outpost` to write it)');
} else {
  const saved = nodeFolder(`${root}/examples/Outpost`);
  const files = (await listFiles(fresh)).filter((f) => !f.startsWith('.messier/'));
  const projectFiles = (await listFiles(saved)).filter((f) => f !== 'README.md' && f !== 'LICENSE' && !f.startsWith('.messier/'));
  eq('examples/Outpost has the same files (else run `npm run generate:outpost` in the repo root)', projectFiles, files);
  const stale: string[] = [];
  for (const f of files) {
    const a = await fresh.read(f);
    const b = await saved.read(f).catch(() => new Uint8Array());
    if (Buffer.compare(a, b) !== 0) stale.push(f);
  }
  eq('examples/Outpost is current (else run `npm run generate:outpost` in the repo root)', stale, []);
}
