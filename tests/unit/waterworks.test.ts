import { existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { check, eq } from './harness';
import { nodeFolder } from './nodeFolder';
import { listFiles, loadProjectFolder, writeProjectFolder, writeTypeFiles } from '@root/src/engine/projectFolder.ts';
import { Script, ScriptAsset, ScriptLibrary } from '@root/src/engine/scripting.ts';
import { type GameObject, type Scene } from '@root/src/engine/scene.ts';
import { initPhysics } from '@root/src/engine/physics.ts';
import { Time } from '@root/src/engine/time.ts';
import { input } from '@root/src/engine/input.ts';
import { vec3, type Vec3 } from '@root/src/engine/math.ts';
import { buildWaterworksProject } from '@root/src/demos/waterworks/index.ts';

// The Waterworks example project, and the copy npm run generate:waterworks writes to examples/Waterworks/ (a git
// repository of its own, ignored by the engine's). Plays every obstacle: each is a physics feature at work.

const root = process.env.PROJECT_ROOT!;
await initPhysics();

const built = buildWaterworksProject();
eq('scenes, in build order', built.buildScenes().map((s) => s.name), ['Waterworks']);
eq('no assets: it is all primitives', built.referencedAssets().length, 0);

// ---- as a project folder: it opens like any project, and its scripts type-check against the script types
const types = spawnSync(process.execPath, [`${root}/scripts/messier-types.mjs`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
eq('messier.d.ts builds', types.status, 0);
const freshDir = `${root}/tests/.out/waterworks-folder`;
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

const loadWarnings: string[] = [];
const yard = await resources.instantiate(project.scenes[0], scripts, loadWarnings);
eq('the scene loads without warnings', loadWarnings, []);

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
const run = (seconds: number) => {
  for (let t = 0; t < seconds; t += 1 / 60) frame(yard);
};
const errors = () => scripts.scripts.flatMap((a) => a.diagnostics.map((d) => `${a.name}:${d.line}: ${d.message}`));
const find = (name: string) => yard.findByName(name)!;
const behaviour = <T>(typeName: string, obj?: GameObject) =>
  (obj ? obj.behaviours : yard.query(Script)).find((s) => s.typeName === typeName) as unknown as T;

interface PlayerApi {
  cogs: number;
  won: boolean;
  respawns: number;
  restart(): void;
}

Time.reset();
input.reset();
yard.setRunning(true);
run(0.5);
const hero = find('Hero');
const player = behaviour<PlayerApi>('Player');
const pos = () => hero.transform.position;
const fmt = (p: Readonly<Vec3>) => p.map((v) => v.toFixed(2)).join(',');
const at = (p: Vec3) => {
  hero.transform.position = vec3.clone(p);
  run(0.3);
};
const hold = (codes: string[], seconds: number) => {
  for (const c of codes) input.keyDown(c);
  run(seconds);
  for (const c of codes) input.keyUp(c);
  frame(yard);
};

// The yard: walking, steps, a jump, and the first cog up the stairs.
{
  check('the player lands on the yard', Math.abs(pos()[1]) < 0.05, fmt(pos()));
  const z = pos()[2];
  hold(['KeyW'], 0.5);
  check('W walks forward (−Z)', pos()[2] < z - 1.5, fmt(pos()));
  at([-2, 0, 0]);
  hold(['KeyA'], 1.15);
  check('the stairs lead up to the lookout, and the cog there', pos()[1] > 0.7 && player.cogs === 1, `${fmt(pos())} cogs=${player.cogs}`);
  at([0, 0, 2]);
  hold(['Space'], 0.15);
  let top = 0;
  for (let i = 0; i < 40; i++) {
    run(1 / 60);
    top = Math.max(top, pos()[1]);
  }
  check('Space jumps', top > 0.6, `${top}`);
}

// The crate onto the plate opens the gate; the fence keeps the crate on this side.
{
  const plate = behaviour<{ pressed: boolean }>('PressurePlate');
  const left = find('Left Door'), right = find('Right Door');
  const doorFar = (d: GameObject, side: number) => vec3.transformPoint(d.computeWorldMatrix(), [-side * 0.5, 0, 0]);
  check('the gate starts shut', !plate.pressed && Math.abs(doorFar(left, -1)[2] + 10) < 0.1 && Math.abs(doorFar(right, 1)[2] + 10) < 0.1,
    `${fmt(doorFar(left, -1))} ${fmt(doorFar(right, 1))}`);
  at([3, 0, 0.2]);
  hold(['KeyW'], 2.5);
  const crate = find('Crate');
  check('the player pushes the crate onto the plate', plate.pressed && crate.transform.position[2] < -5.6, `crate at ${fmt(crate.transform.position)}`);
  check('…where the laser fence stops it', crate.transform.position[2] > -8, fmt(crate.transform.position));
  run(2);
  check('the plate swings both doors open, away from the yard', doorFar(left, -1)[2] < -11.5 && doorFar(right, 1)[2] < -11.5,
    `${fmt(doorFar(left, -1))} ${fmt(doorFar(right, 1))}`);
  at([0, 0, -7]);
  hold(['KeyW'], 1.5);
  check('the player walks through the fence and the gate', pos()[2] < -11, fmt(pos()));
  hold(['KeyW'], 0.4);
  eq('and takes the cog behind it', player.cogs, 2);

  // Off the plate, the gate shuts.
  crate.transform.position = [-4, 0.6, -3];
  run(3);
  check('with the plate clear, the doors swing shut again', !plate.pressed && doorFar(left, -1)[2] > -10.3, fmt(doorFar(left, -1)));
}

// The canal: the raft floats and the current carries it (and the player on it) across; falling in sends you back.
{
  const raft = find('Raft');
  const raftY = raft.transform.position[1];
  check('the raft floats at the surface', raftY > -0.7 && raftY < -0.2, `${raftY}`);
  const barrels = find('Barrels').children;
  check('so do the barrels', barrels.every((b) => b.transform.position[1] > -1), barrels.map((b) => b.transform.position[1].toFixed(2)).join());
  at([0, 0, -16.5]);
  hold(['KeyW'], 0.6);
  run(0.5);
  check('the player steps down onto the raft', Math.abs(pos()[2] - raft.transform.position[2]) < 1.4 && pos()[1] > -0.6, `${fmt(pos())} raft ${fmt(raft.transform.position)}`);
  let farthest = 0;
  for (let i = 0; i < 14 * 6; i++) {
    run(1 / 6);
    farthest = Math.min(farthest, pos()[2]);
  }
  check('the current carries the raft, and the player riding it, across', farthest < -26 && pos()[1] > -0.7, `${fmt(pos())} raft ${fmt(raft.transform.position)}`);
  hold(['KeyW', 'Space'], 0.8);
  hold(['KeyW'], 0.5);
  check('a jump onto the far bank', pos()[2] < -30 && pos()[1] > -0.05, fmt(pos()));
  run(7);
  check('the raft drifts home when nobody rides it', raft.transform.position[2] > -21, fmt(raft.transform.position));

  const respawns = player.respawns;
  at([4, 0, -24]);
  run(2);
  check('falling in the canal sends the player back to the last checkpoint', player.respawns === respawns + 1 && pos()[2] > -34 && pos()[1] > -0.1, fmt(pos()));
}

// The bridge: hinged planks hold the player up, hammers knock them.
{
  // First across with the hammers passing through the player (out of their layer mask), then into one.
  const hammers = yard.query(Script).filter((s) => s.typeName === 'Hammer').map((s) => s.gameObject.rigidBody!);
  const mask = hammers[0].collidesWith;
  for (const h of hammers) h.collidesWith = mask & ~(1 << 1);
  run(0.5);
  const plank = find('Plank 5');
  const restY = plank.transform.position[1];
  check('the bridge hangs in a curve', restY < -0.3 && restY > -1, `${restY}`);
  at([0, 0, -35]);
  hold(['KeyW'], 3.5);
  check('the player crosses the bridge', pos()[2] < -47.5 && pos()[1] > -0.1, fmt(pos()));

  // A hammer swinging into the player.
  for (const h of hammers) h.collidesWith = mask;
  const knocks = () => behaviour<{ respawns: number }>('Player').respawns;
  const before = knocks();
  at([0, 0, -39.4]);
  let pushed = 0;
  for (let i = 0; i < 4 * 60 && knocks() === before; i++) {
    run(1 / 60);
    pushed = Math.max(pushed, Math.abs(pos()[0]));
  }
  check('a hammer knocks the player off the bridge (back to the checkpoint)', pushed > 1 && knocks() > before, `pushed ${pushed.toFixed(2)}, ${fmt(pos())}`);
}

// The gallery: cannonballs stop at the thin gong (CCD); the cogs raise the exit; the finish wins.
{
  const cannon = behaviour<{ shots: number }>('Cannon');
  const gong = behaviour<{ hits: number }>('Gong');
  at([0, 0, -49]);
  run(5);
  check('the cannon fires', cannon.shots >= 2, `${cannon.shots}`);
  check('its balls ring the gong', gong.hits >= 1, `${gong.hits}`);
  const balls = find('Cannonballs').children;
  check('and none passes through it', balls.every((b) => b.transform.position[0] > -7.8), balls.map((b) => b.transform.position[0].toFixed(1)).join());

  const door = find('Exit Door');
  const shut = door.transform.position[1];
  at([0, 0, -58]);
  hold(['KeyW'], 1);
  check('the exit is shut while cogs are missing', pos()[2] > -59.6, fmt(pos()));
  at(vec3.add(find('Cog 3').transform.position, [0, -1, 0]));
  eq('three cogs', player.cogs, 3);
  run(3);
  check('…start the pump: the exit door slides up', door.transform.position[1] > shut + 2.5, `${door.transform.position[1]}`);
  at([0, 0, -58]);
  hold(['KeyW'], 1.5);
  check('through it, the player wins', player.won, fmt(pos()));
  player.restart();
  run(1);
  check('R restarts: back at the start with no cogs', player.cogs === 0 && pos()[2] > 3, fmt(pos()));
  eq('no script errors', errors(), []);
}
yard.setRunning(false);

// ---- examples/Waterworks (its own git repository, when it's there) is what the builder makes now
if (!existsSync(`${root}/examples/Waterworks`)) {
  console.log('SKIP examples/Waterworks is not there (run `npm run generate:waterworks` to write it)');
} else {
  const saved = nodeFolder(`${root}/examples/Waterworks`);
  const files = await listFiles(fresh);
  const projectFiles = (await listFiles(saved)).filter((f) => f !== 'README.md' && f !== 'LICENSE');
  eq('examples/Waterworks has the same files (else run `npm run generate:waterworks` in the repo root)', projectFiles, files);
  const stale: string[] = [];
  for (const f of files) {
    const a = await fresh.read(f);
    const b = await saved.read(f).catch(() => new Uint8Array());
    if (Buffer.compare(a, b) !== 0) stale.push(f);
  }
  eq('examples/Waterworks is current (else run `npm run generate:waterworks` in the repo root)', stale, []);
}
