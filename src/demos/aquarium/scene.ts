import {
  Animator,
  CameraComponent,
  GameObject,
  Light,
  Material,
  createCube,
  createCylinder,
  createPlane,
  createSphere,
  createTorus,
  quat,
  vec3,
  type AnimationClip,
  type AnimatorLayer,
  type Quat,
  type Scene,
  type Vec3,
} from '../../engine';
import { addScripts, group, hudText, lightObject, meshObject, seeded } from '../arcade/shared';
import { AQUARIUM_SCRIPTS } from './scripts';

// "Reef": a round patch of seabed under twelve meters of water, and the creatures that show off Messier's animation.
// What drives each one:
// - the squids: skinned glTF tentacles (tentacle.glb) with state machines of their own, under a body whose Hover / Jet
//   state machine fires a `thrust` event;
// - the neon tetras and the angelfish: one rig and one set of .anim clips (a Swim / Dart blend tree with root motion,
//   and an additive layer for the fins), on two different bodies;
// - the manta ray: cubic wing beats and root motion;
// - the pufferfish: morph targets (blob.glb) keyed into spikes by a state machine's Puff state;
// - the jellyfish: morph targets, a light's intensity animated as a field, and a `pulse` event;
// - the treasure chest: a timeline clip with cubic keys, an `active` channel, a light channel, labels and an event;
// - the kelp: the tentacle again, swaying at different speeds and phases.
// The scripts steer and decide when; the clips do the moving. The tank is centered on the origin, 13 m across.

/** The models and clips the scene is built from: index.ts loads them and makes the .anim assets. */
export interface AquariumParts {
  /** tentacle.glb's hierarchy (Body, Armature/Bone0…Bone3) with an Animator holding Sway, Curl and Pulse. */
  tentacle: GameObject;
  /** blob.glb's hierarchy (Body/Body [0] and Body/Body [1], morph targets Squash and Spikes), Wobble and Pop. */
  blob: GameObject;
  clips: Record<string, AnimationClip>;
}

const sphere = createSphere(0.5, 32, 16);
const cube = createCube(1);

const mat = (name: string, color: Vec3, init: ConstructorParameters<typeof Material>[1] = {}) =>
  new Material(name, { baseColor: [...color, 1], roughness: 0.6, ...init });

const yawQ = (deg: number) => quat.fromEulerDeg(0, deg, 0);

export function buildReef(scene: Scene, parts: AquariumParts): void {
  const script = addScripts(scene, AQUARIUM_SCRIPTS);
  const random = seeded(11);
  const clip = (name: string) => {
    const c = parts.clips[name];
    if (!c) throw new Error(`Aquarium: no clip ${name}`);
    return c;
  };

  // Under water: light from the surface above fading to deep blue below, and a cool sun straight down through it.
  Object.assign(scene.sky, {
    mode: 'gradient',
    top: [0.035, 0.22, 0.32],
    horizon: [0.01, 0.07, 0.15],
    ground: [0.003, 0.02, 0.04],
    sunSize: 4,
    sunGlow: 1.2,
    lighting: 0.45,
  });
  scene.background = [0.01, 0.06, 0.11];
  scene.ambientIntensity = 0.15;
  scene.exposure = 1;
  scene.shadowDistance = 45;
  scene.shadowCascades = 3;
  scene.post.bloom = 0.45;

  const sun = new Light('directional', [0.55, 0.85, 1], 1.2);
  sun.castShadows = true;
  const sunObj = lightObject('Sun', sun, [0, 20, 0]);
  sunObj.transform.rotation = quat.lookRotation(vec3.normalize([0.22, -1, 0.12]));
  scene.add(sunObj);

  buildSeabed(scene, random);
  buildWater(scene, random);
  buildKelp(scene, parts, random, script);
  for (const vent of [[-8, -6], [7, 7], [-3, 9]] as const) scene.add(bubbleColumn(`Bubble Vent`, [vent[0], 0, vent[1]], 8, 11, 1, script));

  // ---- the squids: a big one and a little one
  const squids = group('Squids');
  squids.add(squid('Squid', parts, mat('Squid Skin', [0.85, 0.3, 0.26], { roughness: 0.35, emissive: [0.4, 0.08, 0.05], emissiveStrength: 0.15 }), [4, 5, 3], 1, clip, script));
  squids.add(squid('Little Squid', parts, mat('Pale Squid Skin', [0.9, 0.62, 0.55], { roughness: 0.35 }), [-6, 7, -4], 0.7, clip, script));
  scene.add(squids);

  // ---- the fish: one rig, one set of clips, two bodies
  const fishClips = [clip('Fish Swim'), clip('Fish Dart'), clip('Fish Flutter')];
  const tetras = group('Tetras');
  for (let i = 0; i < 18; i++) {
    const a = random() * Math.PI * 2, r = random() * 1.5;
    const t = tetra(`Tetra ${i + 1}`, fishClips, [6 + Math.cos(a) * r, 3.5 + random() * 1.5, Math.sin(a) * r], random() * 360);
    t.attachComponent(script('Fish', { wanderRadius: 6, height: 4, wanderPhase: 0, wanderSpeed: 0.13 }));
    tetras.add(t);
  }
  scene.add(tetras);
  const angels = group('Angelfish');
  for (let i = 0; i < 4; i++) {
    const a = angelfish(`Angelfish ${i + 1}`, fishClips, [-2 + random() * 2, 6 + random(), 3.5 + random() * 2], random() * 360);
    a.attachComponent(script('Fish', { wanderRadius: 4, height: 6.5, wanderPhase: 1.9, wanderSpeed: 0.07, turnRate: 0.9, calm: 0.05, alarmDistance: 2.5 }));
    angels.add(a);
  }
  scene.add(angels);

  scene.add(manta(clip('Manta Glide'), script));
  scene.add(puffer(parts, clip('Puff'), script));

  const jellies = group('Jellies');
  const jellyColors: Vec3[] = [[1, 0.45, 0.8], [0.45, 0.7, 1], [0.75, 0.5, 1]];
  [[-4, 6, 6], [-8, 4.5, 1], [-1.5, 8, -7]].forEach((p, i) => {
    jellies.add(jelly(`Jellyfish ${i + 1}`, parts, clip('Jelly Pulse'), p as Vec3, jellyColors[i], 0.9 + i * 0.12, script));
  });
  scene.add(jellies);

  scene.add(chest(clip('Chest Open'), script));

  // ---- the visitor: a camera on a tour, and what it's looking at
  const camera = new GameObject('Visitor Camera');
  camera.camera = new CameraComponent({ fovDeg: 55, far: 200 });
  camera.transform.position = [0, 9, 24];
  camera.transform.lookAt([0, 4, 0]);
  camera.attachComponent(script('Tour'));
  scene.add(camera);

  scene.add(hudText('Title', 'top-left', 22, -16, { text: 'Aquarium', fontSize: 30, bold: true, color: [0.75, 0.95, 1, 1], align: 'left', verticalAlign: 'top' }));
  scene.add(hudText('Stop Title', 'top-left', 24, -56, { text: '', fontSize: 19, bold: true, color: [1, 0.85, 0.5, 1], align: 'left', verticalAlign: 'top' }));
  scene.add(hudText('Caption', 'bottom', 0, 40, { text: '', fontSize: 15, color: [0.9, 0.97, 1, 0.95], maxWidth: 760, verticalAlign: 'bottom', outlineWidth: 3, outlineColor: [0, 0.05, 0.1, 0.85] }));
  scene.add(hudText('Controls', 'bottom', 0, 12, { text: '1–7: visit a creature   0: the reef   A / D: orbit   W / S: zoom   T: pause the tour', fontSize: 13, color: [0.8, 0.9, 1, 0.7], verticalAlign: 'bottom' }));
}

// ---------------------------------------------------------------------------
// The tank

function buildSeabed(scene: Scene, random: () => number): void {
  const sand = mat('Sand', [0.42, 0.4, 0.32], { roughness: 1 });
  // Far wider than the tank, so it meets the deep blue at the horizon instead of ending.
  const floor = meshObject('Seabed', createPlane(400), sand, [0, 0, 0]);
  floor.castShadows = false;
  scene.add(floor);
  const dunes = group('Dunes');
  for (let i = 0; i < 9; i++) {
    const a = random() * Math.PI * 2, r = 4 + random() * 14;
    const d = meshObject(`Dune ${i + 1}`, sphere, sand, [Math.cos(a) * r, -0.15, Math.sin(a) * r], [3 + random() * 4, 0.6 + random() * 0.4, 2.5 + random() * 3]);
    d.castShadows = false;
    dunes.add(d);
  }
  scene.add(dunes);

  const rock = mat('Rock', [0.32, 0.31, 0.33], { roughness: 0.9 });
  const mossy = mat('Mossy Rock', [0.2, 0.3, 0.22], { roughness: 0.95 });
  const rocks = group('Rocks');
  const boulder = (name: string, p: Vec3, s: Vec3, material = rock) => {
    const b = meshObject(name, sphere, material, p, s);
    b.transform.rotation = quat.fromEulerDeg(random() * 20 - 10, random() * 360, random() * 20 - 10);
    rocks.add(b);
  };
  // The pufferfish's rock, a ridge behind the chest, and boulders around the edge.
  boulder('Puffer Rock', [-6.5, 0.4, 5.8], [2.6, 1.6, 2.2], mossy);
  boulder('Ridge 1', [6, 0.6, -8], [5, 2.2, 2.6]);
  boulder('Ridge 2', [8.8, 0.4, -6.4], [3, 1.6, 2.4], mossy);
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2 + random() * 0.4, r = 13 + random() * 3;
    const s = 1.5 + random() * 2.5;
    boulder(`Boulder ${i + 1}`, [Math.cos(a) * r, s * 0.25, Math.sin(a) * r], [s, s * (0.5 + random() * 0.4), s * (0.8 + random() * 0.4)], i % 3 ? rock : mossy);
  }
  scene.add(rocks);

  // Coral: tube clusters, rings, brain domes and fans, in reef colors with a touch of their own glow.
  const coralMats = [
    mat('Pink Coral', [0.95, 0.32, 0.45], { roughness: 0.7, emissive: [0.9, 0.2, 0.35], emissiveStrength: 0.08 }),
    mat('Orange Coral', [1, 0.48, 0.15], { roughness: 0.7, emissive: [1, 0.4, 0.1], emissiveStrength: 0.08 }),
    mat('Violet Coral', [0.5, 0.25, 0.8], { roughness: 0.7, emissive: [0.45, 0.2, 0.8], emissiveStrength: 0.1 }),
    mat('Teal Coral', [0.15, 0.7, 0.62], { roughness: 0.7, emissive: [0.1, 0.6, 0.5], emissiveStrength: 0.08 }),
  ];
  const tube = createCylinder(0.5, 1, 16);
  const ring = createTorus(0.5, 0.12, 12, 32);
  const coral = group('Coral');
  const spots: Vec3[] = [[-2, 0, -3], [2.5, 0, 6], [-9, 0, -1], [9, 0, 2], [0, 0, -10], [-5, 0, 10], [10.5, 0, -2], [-10, 0, 7]];
  spots.forEach((at, i) => {
    const patch = group(`Coral Patch ${i + 1}`, [], at);
    const m = coralMats[i % coralMats.length];
    for (let k = 0; k < 5; k++) {
      const h = 0.4 + random() * 1.2, r = 0.08 + random() * 0.08;
      const t = meshObject(`Tube ${k + 1}`, tube, m, [random() * 1.2 - 0.6, h / 2, random() * 1.2 - 0.6], [r * 2, h, r * 2]);
      t.transform.rotation = quat.fromEulerDeg(random() * 24 - 12, 0, random() * 24 - 12);
      patch.add(t);
    }
    const dome = meshObject('Brain Coral', sphere, coralMats[(i + 1) % coralMats.length], [random() - 0.5, 0.15, random() - 0.5], [0.9, 0.6, 0.9]);
    patch.add(dome);
    const fan = meshObject('Fan', sphere, coralMats[(i + 2) % coralMats.length], [random() - 0.5, 0.7, random() - 0.5], [1.2, 1.3, 0.05]);
    fan.transform.rotation = yawQ(random() * 180);
    patch.add(fan);
    if (i % 2 === 0) {
      const halo = meshObject('Ring Coral', ring, coralMats[(i + 3) % coralMats.length], [0.8, 0.12, 0.4], [0.9, 0.9, 0.9]);
      patch.add(halo);
    }
    coral.add(patch);
  });
  scene.add(coral);
}

function buildWater(scene: Scene, random: () => number): void {
  // The surface seen from below, and shafts of light coming down through it.
  const surface = meshObject('Surface', createPlane(400), new Material('Surface', {
    baseColor: [0.4, 0.8, 0.9, 0.3], emissive: [0.3, 0.7, 0.8], emissiveStrength: 0.35, unlit: true, doubleSided: true, blend: 'alpha',
  }), [0, 13, 0]);
  surface.transform.rotation = quat.fromEulerDeg(180, 0, 0);
  surface.castShadows = false;
  scene.add(surface);

  const beam = new Material('Light Shaft', { baseColor: [0.35, 0.65, 0.7, 0.04], emissive: [0.3, 0.6, 0.65], emissiveStrength: 0.06, unlit: true, doubleSided: true, blend: 'additive' });
  const tube = createCylinder(0.5, 1, 24);
  const shafts = group('Light Shafts');
  for (let i = 0; i < 5; i++) {
    const a = random() * Math.PI * 2, r = 3 + random() * 9;
    const w = 1 + random() * 1.8;
    const s = meshObject(`Shaft ${i + 1}`, tube, beam, [Math.cos(a) * r, 6.5, Math.sin(a) * r], [w, 13, w]);
    // Leaning along the sun's direction.
    s.transform.rotation = quat.fromEulerDeg(-6, 0, 12);
    s.castShadows = false;
    shafts.add(s);
  }
  scene.add(shafts);
}

// Mirror-like, so they show the darker water around them against the pale sand.
const bubbleMat = new Material('Bubble', { baseColor: [0.85, 0.95, 1, 0.75], metallic: 1, roughness: 0.08, emissive: [0.5, 0.8, 0.9], emissiveStrength: 0.15, blend: 'alpha' });

/** A column of bubbles the Bubbles script keeps rising. */
function bubbleColumn(name: string, at: Vec3, count: number, height: number, speed: number, script: ReturnType<typeof addScripts>, size = 1): GameObject {
  const column = group(name, [], at);
  for (let i = 0; i < count; i++) {
    const s = (0.06 + ((i * 37) % 7) * 0.012) * size;
    const b = meshObject(`Bubble ${i + 1}`, sphere, bubbleMat, [0, (i / count) * height, 0], [s, s, s]);
    b.castShadows = false;
    column.add(b);
  }
  column.attachComponent(script('Bubbles', { height, speed }));
  return column;
}

function buildKelp(scene: Scene, parts: AquariumParts, random: () => number, script: ReturnType<typeof addScripts>): void {
  const greens = [mat('Kelp', [0.16, 0.42, 0.12], { roughness: 0.6 }), mat('Olive Kelp', [0.32, 0.4, 0.1], { roughness: 0.6 })];
  const forest = group('Kelp');
  const clumps: [number, number][] = [[-10, -6], [-11, 3], [10, 7], [3, -11], [-6, -10]];
  let n = 0;
  for (const [cx, cz] of clumps) {
    for (let k = 0; k < 3; k++) {
      const stalk = parts.tentacle.clone();
      stalk.name = `Kelp ${++n}`;
      stalk.transform.position = [cx + random() * 2 - 1, -0.1, cz + random() * 2 - 1];
      const h = 2.2 + random() * 1.6;
      stalk.transform.scale = [0.8, h, 0.8];
      stalk.transform.rotation = yawQ(random() * 360);
      stalk.find('Body')!.material = greens[n % 2];
      const animator = stalk.getComponent(Animator)!;
      animator.clip = 'Sway';
      animator.speed = 0.3 + random() * 0.25;
      stalk.attachComponent(script('RandomPhase'));
      forest.add(stalk);
    }
  }
  scene.add(forest);
}

// ---------------------------------------------------------------------------
// The creatures. Each faces local +Z.

type ClipOf = (name: string) => AnimationClip;
type ScriptOf = ReturnType<typeof addScripts>;

function squid(name: string, parts: AquariumParts, skin: Material, at: Vec3, size: number, clip: ClipOf, script: ScriptOf): GameObject {
  const s = new GameObject(name);
  s.transform.position = at;
  s.transform.scale = [size, size, size];
  s.transform.rotation = yawQ(-120);
  const eye = mat('Squid Eye', [0.02, 0.02, 0.03], { roughness: 0.1, metallic: 0.3 });
  // The mantle points forward (squids jet mantle first); the head and arms trail.
  s.add(meshObject('Mantle', sphere, skin, [0, 0, 0.45], [0.42, 0.42, 1.3]));
  s.add(meshObject('Head', sphere, skin, [0, 0, -0.32], [0.46, 0.42, 0.5]));
  for (const side of [-1, 1]) s.add(meshObject(side < 0 ? 'Eye L' : 'Eye R', sphere, eye, [side * 0.2, 0.06, -0.36], [0.14, 0.14, 0.14]));
  // Diamond fins at the mantle's tip, hinged at its sides.
  for (const side of [-1, 1]) {
    const pivot = s.add(group(side < 0 ? 'Fin L' : 'Fin R', [], [side * 0.12, 0, 0.92]));
    pivot.add(meshObject('Fin', sphere, skin, [side * 0.24, 0, 0], [0.55, 0.04, 0.42]));
  }

  // Eight arms in a ring behind the head (two of them the long feeding tentacles), each a tentacle.glb with a state
  // machine: Drift sways it, a jet trigger crossfades it into Curl and back.
  const back = quat.fromEulerDeg(-90, 0, 0); // the tentacle grows along +Y; turn it to trail along -Z
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2, cx = Math.cos(a), cy = Math.sin(a);
    const arm = parts.tentacle.clone();
    const long = i === 1 || i === 5;
    arm.name = long ? `Tentacle ${i === 1 ? 'L' : 'R'}` : `Arm ${i + 1}`;
    arm.transform.position = [cx * 0.15, cy * 0.15, -0.62];
    arm.transform.rotation = quat.multiply(quat.fromAxisAngle([cy, -cx, 0], 0.22), back) as Quat;
    arm.transform.scale = long ? [0.45, 1.1, 0.45] : [0.55, 0.7, 0.55];
    arm.find('Body')!.material = skin;
    const animator = arm.getComponent(Animator)!;
    animator.parameters = [{ name: 'jet', type: 'trigger' }];
    animator.layers = [{
      name: 'Base',
      states: [{ name: 'Drift', clip: 'Sway', speed: 0.8 + (i % 3) * 0.15 }, { name: 'Grab', clip: 'Curl', speed: 1.8, loop: false }],
      transitions: [
        { from: 'Drift', to: 'Grab', duration: 0.12, conditions: [{ parameter: 'jet', mode: 'if' }] },
        { from: 'Grab', to: 'Drift', exitTime: 0.9, duration: 0.6 },
      ],
    }];
    arm.attachComponent(script('RandomPhase'));
    s.add(arm);
  }

  s.attachComponent(new Animator({
    clips: [clip('Squid Hover'), clip('Squid Jet')],
    parameters: [{ name: 'jet', type: 'trigger' }],
    layers: [{
      name: 'Base',
      states: [{ name: 'Hover', clip: 'Squid Hover' }, { name: 'Jet', clip: 'Squid Jet', loop: false }],
      transitions: [
        { from: 'Hover', to: 'Jet', duration: 0.15, conditions: [{ parameter: 'jet', mode: 'if' }] },
        { from: 'Jet', to: 'Hover', exitTime: 1, duration: 0.3 },
      ],
    }],
  }));
  s.attachComponent(script('Squid', { jetInterval: size < 1 ? 2.8 : 3.8 }));
  return s;
}

/** The layers every bony fish uses: a Swim / Dart blend tree that moves it (root motion), fins added on top. */
function fishAnimator(clips: AnimationClip[], speed: number): Animator {
  const layers: AnimatorLayer[] = [
    { name: 'Base', states: [{ name: 'Move', blend: { parameter: 'speed', motions: [{ clip: 'Fish Swim', threshold: 0 }, { clip: 'Fish Dart', threshold: 1 }] } }] },
    { name: 'Fins', blending: 'additive', mask: ['Rig/Fin L', 'Rig/Fin R'], states: [{ name: 'Flutter', clip: 'Fish Flutter' }] },
  ];
  return new Animator({ clips, speed, rootMotion: true, rootBone: 'Rig', parameters: [{ name: 'speed', type: 'float', default: 0.15 }], layers });
}

const finMat = new Material('Fin', { baseColor: [0.85, 0.9, 1, 0.45], roughness: 0.3, doubleSided: true, blend: 'alpha' });
const fishEye = mat('Fish Eye', [0.01, 0.01, 0.01], { roughness: 0.05, metallic: 0.4 });

/** The rig's moving parts: Rig/Tail, Rig/Fin L and Rig/Fin R, with meshes under their pivots. */
function fishRig(name: string, at: Vec3, yawDeg: number, tail: { at: Vec3; fin: Vec3 }, fins: { at: Vec3; fin: Vec3 }): GameObject {
  const fish = new GameObject(name);
  fish.transform.position = at;
  fish.transform.rotation = yawQ(yawDeg);
  const rig = fish.add(new GameObject('Rig'));
  const t = rig.add(group('Tail', [], tail.at));
  t.add(meshObject('Tail Fin', sphere, finMat, [0, 0, -tail.fin[2] / 2], tail.fin));
  for (const side of [-1, 1]) {
    const pivot = rig.add(group(side < 0 ? 'Fin L' : 'Fin R', [], [side * fins.at[0], fins.at[1], fins.at[2]]));
    const f = pivot.add(meshObject('Fin', sphere, finMat, [side * fins.fin[0] / 2, 0, -fins.fin[2] / 3], fins.fin));
    f.castShadows = false;
  }
  return fish;
}

function tetra(name: string, clips: AnimationClip[], at: Vec3, yawDeg: number): GameObject {
  const fish = fishRig(name, at, yawDeg, { at: [0, 0, -0.19], fin: [0.01, 0.12, 0.14] }, { at: [0.07, -0.03, 0.06], fin: [0.08, 0.01, 0.05] });
  const rig = fish.find('Rig')!;
  rig.add(meshObject('Body', sphere, tetraSilver, [0, 0, 0], [0.09, 0.12, 0.4]));
  rig.add(meshObject('Neon Stripe', sphere, tetraNeon, [0, 0.022, 0.02], [0.096, 0.022, 0.3]));
  rig.add(meshObject('Red Flank', sphere, tetraRed, [0, -0.025, -0.07], [0.094, 0.06, 0.2]));
  rig.add(meshObject('Dorsal Fin', sphere, finMat, [0, 0.07, -0.04], [0.01, 0.07, 0.08]));
  for (const side of [-1, 1]) rig.add(meshObject(side < 0 ? 'Eye L' : 'Eye R', sphere, fishEye, [side * 0.035, 0.02, 0.13], [0.035, 0.035, 0.035]));
  fish.attachComponent(fishAnimator(clips, 1.4));
  return fish;
}

const tetraSilver = mat('Tetra Silver', [0.72, 0.76, 0.82], { metallic: 0.5, roughness: 0.3 });
const tetraNeon = new Material('Neon Stripe', { baseColor: [0.05, 0.4, 0.6, 1], emissive: [0.15, 0.75, 1], emissiveStrength: 2.2, roughness: 0.2 });
const tetraRed = mat('Tetra Red', [0.85, 0.08, 0.06], { roughness: 0.4, emissive: [0.6, 0.02, 0.02], emissiveStrength: 0.2 });
const angelBody = mat('Angelfish Silver', [0.92, 0.86, 0.62], { metallic: 0.35, roughness: 0.35 });
const angelStripe = mat('Angelfish Stripe', [0.05, 0.05, 0.06], { roughness: 0.5 });

function angelfish(name: string, clips: AnimationClip[], at: Vec3, yawDeg: number): GameObject {
  const fish = fishRig(name, at, yawDeg, { at: [0, 0, -0.24], fin: [0.012, 0.3, 0.2] }, { at: [0.05, -0.05, 0.08], fin: [0.12, 0.012, 0.07] });
  const rig = fish.find('Rig')!;
  rig.add(meshObject('Body', sphere, angelBody, [0, 0, 0], [0.08, 0.46, 0.5]));
  [-0.1, 0.04, 0.16].forEach((z, i) => rig.add(meshObject(`Stripe ${i + 1}`, sphere, angelStripe, [0, 0, z], [0.084, 0.44 - Math.abs(z), 0.035])));
  // The long trailing fins above and below.
  for (const side of [1, -1]) {
    const f = rig.add(meshObject(side > 0 ? 'Dorsal Fin' : 'Anal Fin', sphere, finMat, [0, side * 0.33, -0.12], [0.012, 0.5, 0.2]));
    f.transform.rotation = quat.fromEulerDeg(side * -32, 0, 0);
  }
  for (const side of [-1, 1]) rig.add(meshObject(side < 0 ? 'Eye L' : 'Eye R', sphere, fishEye, [side * 0.035, 0.06, 0.17], [0.05, 0.05, 0.05]));
  fish.attachComponent(fishAnimator(clips, 0.6));
  return fish;
}

function manta(glide: AnimationClip, script: ScriptOf): GameObject {
  const m = new GameObject('Manta Ray');
  m.transform.position = [9, 7, 0];
  const back = mat('Manta Back', [0.08, 0.1, 0.14], { roughness: 0.55 });
  const belly = mat('Manta Belly', [0.85, 0.87, 0.88], { roughness: 0.6 });
  const rig = m.add(new GameObject('Rig'));
  rig.add(meshObject('Body', sphere, back, [0, 0.02, 0], [1, 0.2, 1.15]));
  rig.add(meshObject('Belly', sphere, belly, [0, -0.02, 0], [0.95, 0.16, 1.05]));
  for (const side of [-1, 1]) {
    const wing = rig.add(group(side < 0 ? 'Wing L' : 'Wing R', [], [side * 0.42, 0, 0]));
    const w = wing.add(meshObject('Wing', sphere, back, [side * 0.8, 0, -0.08], [1.7, 0.07, 0.9]));
    w.transform.rotation = yawQ(side * -14);
    rig.add(meshObject(side < 0 ? 'Horn L' : 'Horn R', sphere, back, [side * 0.3, 0, 0.58], [0.1, 0.06, 0.3]));
  }
  const tail = rig.add(group('Tail', [], [0, 0, -0.5]));
  const whip = tail.add(meshObject('Whip', createCylinder(0.5, 1, 8), back, [0, 0, -0.8], [0.04, 1.6, 0.04]));
  whip.transform.rotation = quat.fromEulerDeg(90, 0, 0);
  m.attachComponent(new Animator({ clips: [glide], clip: 'Manta Glide', rootMotion: true, rootBone: 'Rig' }));
  m.attachComponent(script('Manta'));
  return m;
}

function puffer(parts: AquariumParts, puff: AnimationClip, script: ScriptOf): GameObject {
  const p = parts.blob.clone();
  p.name = 'Pufferfish';
  p.transform.position = [-6, 1.9, 4];
  p.transform.scale = [0.75, 0.75, 0.75];
  const body = p.find('Body')!;
  // A little glow of its own keeps it yellow under the blue light.
  body.find('Body [0]')!.material = mat('Puffer Skin', [1, 0.72, 0.18], { roughness: 0.5, emissive: [1, 0.6, 0.1], emissiveStrength: 0.25 });
  body.find('Body [1]')!.material = mat('Puffer Band', [0.55, 0.36, 0.14], { roughness: 0.6 });
  const white = mat('Puffer Eye White', [0.95, 0.95, 0.9], { roughness: 0.3 });
  for (const side of [-1, 1]) {
    body.add(meshObject(side < 0 ? 'Eye L' : 'Eye R', sphere, white, [side * 0.24, 0.16, 0.36], [0.16, 0.16, 0.16]));
    body.add(meshObject(side < 0 ? 'Pupil L' : 'Pupil R', sphere, fishEye, [side * 0.27, 0.17, 0.42], [0.08, 0.08, 0.08]));
    body.add(meshObject(side < 0 ? 'Fin L' : 'Fin R', sphere, finMat, [side * 0.48, -0.02, 0.05], [0.18, 0.02, 0.12]));
  }
  body.add(meshObject('Mouth', sphere, mat('Puffer Lips', [0.7, 0.4, 0.25]), [0, -0.06, 0.49], [0.11, 0.07, 0.06]));
  body.add(meshObject('Tail Fin', sphere, finMat, [0, 0, -0.56], [0.02, 0.32, 0.24]));

  // Calm plays the blob's own Wobble clip; Puff is the project's .anim, keyed over the same morph targets.
  const animator = p.getComponent(Animator)!;
  animator.clips = [...animator.clips, puff];
  animator.parameters = [{ name: 'puff', type: 'trigger' }];
  animator.layers = [{
    name: 'Base',
    states: [{ name: 'Calm', clip: 'Wobble', speed: 0.5 }, { name: 'Puff', clip: 'Puff', loop: false }],
    transitions: [
      { from: 'Calm', to: 'Puff', duration: 0.15, conditions: [{ parameter: 'puff', mode: 'if' }] },
      { from: 'Puff', to: 'Calm', exitTime: 1, duration: 0.6 },
    ],
  }];
  p.attachComponent(script('Puffer'));
  return p;
}

function jelly(name: string, parts: AquariumParts, pulse: AnimationClip, at: Vec3, color: Vec3, speed: number, script: ScriptOf): GameObject {
  const j = parts.blob.clone();
  j.name = name;
  j.transform.position = at;
  const body = j.find('Body')!;
  body.transform.scale = [1.1, 0.65, 1.1];
  const bell = new Material(`${name} Bell`, { baseColor: [...color, 0.4], emissive: color, emissiveStrength: 0.5, roughness: 0.2, doubleSided: true, blend: 'alpha' });
  const rim = new Material(`${name} Rim`, { baseColor: [...color, 0.6], emissive: color, emissiveStrength: 1.2, roughness: 0.2, doubleSided: true, blend: 'alpha' });
  body.find('Body [0]')!.material = bell;
  body.find('Body [1]')!.material = rim;
  for (const o of [body.find('Body [0]')!, body.find('Body [1]')!]) o.castShadows = false;
  j.add(lightObject('Glow', new Light('point', color, 3), [0, 0.45, 0], 5));

  // Trailing tentacles: the tentacle again, upside down, swaying slowly.
  const strand = new Material(`${name} Tentacle`, { baseColor: [...color, 0.45], emissive: color, emissiveStrength: 0.6, doubleSided: true, blend: 'alpha' });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const t = parts.tentacle.clone();
    t.name = `Tentacle ${i + 1}`;
    t.transform.position = [Math.cos(a) * 0.28, 0.3, Math.sin(a) * 0.28];
    t.transform.rotation = quat.fromEulerDeg(180, 0, 0);
    t.transform.scale = [0.12, 0.9 + (i % 3) * 0.3, 0.12];
    const b = t.find('Body')!;
    b.material = strand;
    b.castShadows = false;
    const animator = t.getComponent(Animator)!;
    animator.clip = 'Sway';
    animator.speed = 0.35 + (i % 2) * 0.1;
    t.attachComponent(script('RandomPhase'));
    j.add(t);
  }

  // The blob's own clips are replaced by the project's Pulse.
  const animator = j.getComponent(Animator)!;
  animator.clips = [pulse];
  animator.clip = 'Jelly Pulse';
  animator.speed = speed;
  j.attachComponent(script('Jelly'));
  return j;
}

function chest(open: AnimationClip, script: ScriptOf): GameObject {
  const c = new GameObject('Treasure Chest');
  c.transform.position = [4, 0, -5];
  c.transform.rotation = yawQ(-25);
  const wood = mat('Chest Wood', [0.36, 0.2, 0.09], { roughness: 0.8 });
  const gold = new Material('Gold', { baseColor: [1, 0.72, 0.25, 1], metallic: 1, roughness: 0.25, emissive: [1, 0.6, 0.15], emissiveStrength: 0.2 });
  c.add(meshObject('Base', cube, wood, [0, 0.3, 0], [1.2, 0.6, 0.8]));
  for (const x of [-0.45, 0.45]) c.add(meshObject('Band', cube, gold, [x, 0.3, 0], [0.08, 0.62, 0.82]));
  // The lid hinges at the back of the top.
  const hinge = c.add(group('Lid Pivot', [], [0, 0.6, -0.4]));
  hinge.add(meshObject('Lid', cube, wood, [0, 0.12, 0.41], [1.22, 0.24, 0.82]));
  hinge.add(meshObject('Lock', cube, gold, [0, 0.06, 0.83], [0.16, 0.2, 0.06]));
  const treasure = c.add(group('Treasure'));
  [[-0.3, 0.55, 0.1], [0, 0.6, -0.1], [0.28, 0.56, 0.05], [0.12, 0.62, 0.2], [-0.12, 0.58, -0.2]].forEach((p, i) =>
    treasure.add(meshObject(`Coin Pile ${i + 1}`, sphere, gold, p as Vec3, [0.32, 0.12, 0.32])));
  const light = new Light('point', [1, 0.7, 0.3], 0);
  c.add(lightObject('Treasure Light', light, [0, 1.1, 0.2], 6));
  // Shown by the clip's `active` channel while the lid is up.
  const burst = bubbleColumn('Burst', [0, 0.6, 0], 14, 3, 1.3, script, 2.2);
  burst.setActive(false);
  c.add(burst);
  c.attachComponent(new Animator({ clips: [open], clip: 'Chest Open', loop: false, playOnStart: false }));
  c.attachComponent(script('Chest'));
  return c;
}
