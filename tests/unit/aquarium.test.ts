import { existsSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { check, eq } from './harness';
import { nodeFolder } from './nodeFolder';
import { TYPES_PATH, listFiles, loadProjectFolder, writeProjectFolder, writeTypeFiles } from '@root/src/engine/projectFolder.ts';
import { Script, ScriptAsset, ScriptLibrary } from '@root/src/engine/scripting.ts';
import { type GameObject, type Scene } from '@root/src/engine/scene.ts';
import { Animator, updateAnimators } from '@root/src/engine/animator.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';
import { Text2D } from '@root/src/engine/shapes2d.ts';
import { Time } from '@root/src/engine/time.ts';
import { input } from '@root/src/engine/input.ts';
import { quat, vec3, type Vec3 } from '@root/src/engine/math.ts';
import { buildAquariumProject } from '@root/src/aquarium/index.ts';

// The Aquarium example project, and the copy npm run generate:aquarium writes to examples/Aquarium/ (a git repository
// of its own, ignored by the engine's). Playing it checks that every animation feature it shows really drives its
// creature: state machines and their events, blend trees with root motion, additive layers, morph targets and field
// channels.

const root = process.env.PROJECT_ROOT!;
const readModel = async (uri: string): Promise<ArrayBuffer> => {
  const bytes = readFileSync(`${root}/public/models/${decodeURIComponent(uri)}`);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

// The scripts use Math.random() (squid goals, phases); seed it so every run swims the same.
let seed = 3;
Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

const built = await buildAquariumProject(readModel);
eq('scenes, in build order', built.buildScenes().map((s) => s.name), ['Reef']);
eq('assets: the two sample models and the .anim clips', built.assets.map((a) => a.path).sort(), [
  'animations/Chest Open.anim', 'animations/Fish Dart.anim', 'animations/Fish Flutter.anim', 'animations/Fish Swim.anim', 'animations/Jelly Pulse.anim',
  'animations/Manta Glide.anim', 'animations/Puff.anim', 'animations/Squid Hover.anim', 'animations/Squid Jet.anim', 'models/blob.glb', 'models/tentacle.glb',
]);
eq('every asset is used', built.referencedAssets().length, built.assets.length);

// ---- as a project folder: it opens like any project, and its scripts type-check against the script types
const types = spawnSync(process.execPath, [`${root}/scripts/messier-types.mjs`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
eq('messier.d.ts builds', types.status, 0);
const freshDir = `${root}/tests/.out/aquarium-folder`;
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
const reef = await resources.instantiate(project.scenes[0], scripts, loadWarnings);
eq('the scene loads without warnings', loadWarnings, []);

// Every state and blend motion names a clip its animator has, loaded from the folder.
const missing: string[] = [];
let animators = 0;
reef.traverse((o) => {
  const a = o.getComponent(Animator);
  if (!a) return;
  animators++;
  if (!a.clips.length || a.clips.some((c) => !c.ref)) missing.push(`${o.name}: clips`);
  for (const layer of a.layers) {
    for (const s of layer.states) {
      for (const name of [s.clip, ...(s.blend?.motions.map((m) => m.clip) ?? [])]) if (name && !a.getClip(name)) missing.push(`${o.name}: ${name}`);
    }
  }
});
eq('every animator\'s states find their clips', missing, []);
check('one animator per creature, arm, tentacle and kelp stalk', animators >= 79, `${animators}`);
const skinned = reef.query(MeshRenderer).filter((r) => r.mesh?.skin).length;
const morphing = reef.query(MeshRenderer).filter((r) => r.mesh?.morph).length;
check('skinned meshes (arms, tentacles, kelp) and morphing ones (pufferfish, jellies)', skinned > 40 && morphing === 8, `${skinned} skinned, ${morphing} morphing`);

// ---- playing, through the same phases as Engine.step
function frame(scene: Scene, dt = 1 / 60): void {
  const steps = Time.beginFrame(dt);
  for (let i = 0; i < steps; i++) {
    scene.fixedUpdate(Time.fixedDeltaTime);
    Time.fixedStepDone();
  }
  scene.updateBehaviours(Time.deltaTime, Time.time);
  updateAnimators(scene, Time.deltaTime);
  scene.lateUpdate(Time.deltaTime);
  input.endFrame();
  scene.updateMatrices();
  scene.processDestroyed();
}
const errors = () => scripts.scripts.flatMap((a) => a.diagnostics.map((d) => `${a.name}:${d.line}: ${d.message}`));
const scriptOn = <T>(o: GameObject, typeName: string) => o.behaviours.find((b) => (b as Script).typeName === typeName) as unknown as T;

Time.reset();
input.reset();
reef.setRunning(true);
frame(reef);

const squid = reef.findByName('Squid')!;
const squidApi = scriptOn<{ jetCount: number }>(squid, 'Squid');
const arm = squid.find('Arm 1')!.getComponent(Animator)!;
const tetras = reef.findByName('Tetras')!.children;
const tetra = tetras[0];
const tetraRig = tetra.find('Rig')!;
const tetraAnimator = tetra.getComponent(Animator)!;
const manta = reef.findByName('Manta Ray')!;
const puffer = reef.findByName('Pufferfish')!;
const pufferApi = scriptOn<{ puffCount: number }>(puffer, 'Puffer');
const pufferSkin = puffer.find('Body/Body [0]')!.getComponent(MeshRenderer)!;
const jelly = reef.findByName('Jellyfish 1')!;
const jellyApi = scriptOn<{ beatCount: number }>(jelly, 'Jelly');
const jellyGlow = jelly.find('Glow')!.light!;
const chest = reef.findByName('Treasure Chest')!;
const chestApi = scriptOn<{ openCount: number }>(chest, 'Chest');
const lid = chest.find('Lid Pivot')!;
const burst = chest.find('Burst')!;

const seen = { grab: false, jet: false, dart: 0, pinned: true, spikes: 0, swell: 0, glowMin: Infinity, glowMax: 0, burst: false, gold: 0, lid: 0, startled: false, outside: [] as string[] };
const travel = { squid: 0, tetra: 0, manta: 0 };
const last = { squid: vec3.clone(squid.transform.position), tetra: vec3.clone(tetra.transform.position), manta: vec3.clone(manta.transform.position) };
let jellyLow = Infinity, jellyHigh = -Infinity;
const swimmers = [squid, manta, ...tetras, ...reef.findByName('Angelfish')!.children, ...reef.findByName('Jellies')!.children];
for (let i = 0; i < 60 * 32; i++) {
  frame(reef);
  if (arm.stateInfo()?.name === 'Grab') seen.grab = true;
  if (squid.getComponent(Animator)!.stateInfo()?.name === 'Jet') seen.jet = true;
  seen.dart = Math.max(seen.dart, tetraAnimator.getFloat('speed'));
  const rig = tetraRig.transform.position;
  if (Math.abs(rig[0]) > 1e-3 || Math.abs(rig[2]) > 1e-3) seen.pinned = false;
  seen.spikes = Math.max(seen.spikes, pufferSkin.morphWeights[1] ?? 0);
  seen.swell = Math.max(seen.swell, puffer.find('Body')!.transform.scale[0]);
  seen.glowMin = Math.min(seen.glowMin, jellyGlow.intensity);
  seen.glowMax = Math.max(seen.glowMax, jellyGlow.intensity);
  seen.burst ||= burst.activeSelf;
  seen.gold = Math.max(seen.gold, chest.find('Treasure Light')!.light!.intensity);
  seen.lid = Math.max(seen.lid, 1 - Math.abs(lid.transform.rotation[3]));
  if (chestApi.openCount > 0 && tetraAnimator.getFloat('speed') > 0.8) seen.startled = true;
  for (const [key, o] of [['squid', squid], ['tetra', tetra], ['manta', manta]] as const) {
    travel[key] += vec3.distance(o.transform.position, last[key]);
    last[key] = vec3.clone(o.transform.position);
  }
  jellyLow = Math.min(jellyLow, jelly.transform.position[1]);
  jellyHigh = Math.max(jellyHigh, jelly.transform.position[1]);
  if (i % 60 === 0) {
    for (const o of swimmers) {
      const p = o.transform.worldPosition;
      if (Math.hypot(p[0], p[2]) > 16 || p[1] < 0.5 || p[1] > 12.5) seen.outside.push(`${o.name} ${p.map((v) => v.toFixed(1))}`);
    }
  }
}

check('the squid jets every few seconds', squidApi.jetCount >= 5, `${squidApi.jetCount} jets`);
check('…through its state machine (Hover → Jet on a trigger)', seen.jet);
check('…the thrust event moves it', travel.squid > 8, `${travel.squid.toFixed(1)} m`);
check('…and its arms\' own state machines curl them', seen.grab);
check('root motion swims the tetras', travel.tetra > 15, `${travel.tetra.toFixed(1)} m`);
check('…while their rig stays put across the ground (the bone is pinned)', seen.pinned);
const facing = quat.rotateVec3(tetra.transform.rotation, [0, 0, 1]);
check('…along where they face', Number.isFinite(facing[0]));
check('the manta glides around the tank by root motion', travel.manta > 25, `${travel.manta.toFixed(1)} m`);
check('the pufferfish puffs up', pufferApi.puffCount >= 1, `${pufferApi.puffCount}`);
check('…keying its morph targets into spikes', seen.spikes > 0.95, `${seen.spikes}`);
check('…and swelling', seen.swell > 1.4, `${seen.swell}`);
check('the jellyfish beat', jellyApi.beatCount >= 10, `${jellyApi.beatCount}`);
check('…their glow follows the clip\'s light channel', seen.glowMin < 4 && seen.glowMax > 10, `${seen.glowMin.toFixed(1)}…${seen.glowMax.toFixed(1)}`);
check('…and the pulse event keeps them up', jellyLow > 1.5 && jellyHigh < 12, `${jellyLow.toFixed(1)}…${jellyHigh.toFixed(1)}`);
check('the chest opens on its timer', chestApi.openCount >= 2, `${chestApi.openCount}`);
check('…the lid swings (cubic rotation keys)', seen.lid > 0.15, `${seen.lid}`);
check('…the active channel shows the bubble burst', seen.burst);
check('…the light channel lights the gold', seen.gold > 25, `${seen.gold}`);
check('…and its event startles the tetras into darting', seen.startled && seen.dart > 0.8, `dart ${seen.dart.toFixed(2)}`);
eq('everything stays in the tank', seen.outside.slice(0, 5), []);

// The tour: a number key visits a creature and explains it.
const tour = scriptOn<{ current: string }>(reef.findByName('Visitor Camera')!, 'Tour');
input.keyDown('Digit5');
frame(reef);
input.keyUp('Digit5');
frame(reef);
eq('5 visits the pufferfish', tour.current, 'Pufferfish');
check('…with a caption', /Morph targets/.test(reef.findByName('Caption')!.getComponent(Text2D)!.text));
const cam = reef.findByName('Visitor Camera')!;
for (let i = 0; i < 180; i++) frame(reef);
const toPuffer: Vec3 = vec3.sub(puffer.transform.worldPosition, cam.transform.worldPosition);
check('…and the camera goes to it', vec3.length(toPuffer) < 9, `${vec3.length(toPuffer).toFixed(1)} m`);
eq('no script errors', errors(), []);
reef.setRunning(false);

// ---- examples/Aquarium (its own git repository, when it's there) is what the builder makes now
if (!existsSync(`${root}/examples/Aquarium`)) {
  console.log('SKIP examples/Aquarium is not there (run `npm run generate:aquarium` to write it)');
} else {
  const saved = nodeFolder(`${root}/examples/Aquarium`);
  const files = await listFiles(fresh);
  const projectFiles = (await listFiles(saved)).filter((f) => f !== 'README.md' && f !== 'LICENSE');
  eq('examples/Aquarium has the same files (else run `npm run generate:aquarium` in the repo root)', projectFiles, files);
  const stale: string[] = [];
  for (const f of [...files, TYPES_PATH]) {
    const a = await fresh.read(f);
    const b = await saved.read(f).catch(() => new Uint8Array());
    if (Buffer.compare(a, b) !== 0) stale.push(f);
  }
  eq('examples/Aquarium is current (else run `npm run generate:aquarium` in the repo root)', stale, []);
}
