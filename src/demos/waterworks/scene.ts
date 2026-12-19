import {
  AudioClip,
  AudioSource,
  CameraComponent,
  CharacterController,
  GameObject,
  Joint,
  Light,
  Material,
  RigidBody,
  SFX_PRESETS,
  WaterVolume,
  createCube,
  createCylinder,
  createSphere,
  createTorus,
  fitCollider,
  quat,
  vec3,
  type Scene,
  type Vec3,
} from '../../engine';
import { addScripts, group, hudText, lightObject, meshObject, soundObject } from '../arcade/shared';
import { WATERWORKS_SCRIPTS } from './scripts';

// "Waterworks": an old waterworks yard, laid out along −Z, where every obstacle is a physics feature. The player (a
// character controller) climbs stairs and a ramp, pushes a crate onto a pressure plate (a trigger) to swing open a
// hinged double gate (motors), walks through a laser fence that stops crates (collision layers), rides a raft across a
// canal (a water volume's buoyancy and current; a ray cast to ride it), crosses a rope bridge of hinged planks under
// swinging hammers (collision events knock the player), dodges cannonballs that ring a thin gong without passing
// through it (continuous collision detection), and leaves through a door on a slider joint once three cogs are found.
//
// Zones, by z: the yard (8 … −18), the canal (−18 … −30), the far bank (−30 … −37), the chasm with the bridge
// (−37 … −47) and the gallery with the exit (−47 … −64). Ground tops are at y = 0.

/** Collision layers: the player, the hammers, the bridge planks and the laser fence. */
const PLAYER_LAYER = 1;
const HAMMER_LAYER = 2;
const PLANK_LAYER = 3;
const FENCE_LAYER = 4;
const ALL = 0xffff;

const CANAL: [number, number] = [-18, -30];
const CHASM: [number, number] = [-37, -47];
const WATER_TOP = -0.5;

export function buildWaterworks(scene: Scene): void {
  const script = addScripts(scene, WATERWORKS_SCRIPTS);

  Object.assign(scene.sky, { mode: 'gradient', lighting: 0.8 });
  scene.shadowDistance = 45;
  scene.shadowCascades = 3;
  scene.post.bloom = 0.2;

  const cube = createCube(1);
  const concrete = new Material('Concrete', { baseColor: [0.5, 0.5, 0.47, 1], roughness: 0.9 });
  const darkConcrete = new Material('Dark Concrete', { baseColor: [0.28, 0.29, 0.3, 1], roughness: 0.85 });
  const rust = new Material('Rusty Iron', { baseColor: [0.42, 0.22, 0.12, 1], metallic: 0.6, roughness: 0.65 });
  const iron = new Material('Iron', { baseColor: [0.12, 0.12, 0.13, 1], metallic: 1, roughness: 0.45 });
  const wood = new Material('Wood', { baseColor: [0.45, 0.29, 0.15, 1], roughness: 0.8 });
  const brass = new Material('Brass', { baseColor: [1, 0.72, 0.3, 1], metallic: 1, roughness: 0.3, emissive: [1, 0.6, 0.2], emissiveStrength: 0.25 });
  const laser = new Material('Laser', { baseColor: [0.2, 1, 0.9, 0.7], unlit: true, blend: 'additive' });

  /** A static box (a rigid body fitted to its mesh). */
  const solid = (parent: GameObject, name: string, material: Material, center: Vec3, size: Vec3): GameObject => {
    const o = parent.add(meshObject(name, cube, material, center, size));
    o.rigidBody = new RigidBody('static');
    fitCollider(o.rigidBody, o.mesh);
    return o;
  };
  /** An invisible trigger box. */
  const trigger = (parent: GameObject, name: string, center: Vec3, size: Vec3): GameObject => {
    const o = parent.add(group(name, [], center));
    o.rigidBody = new RigidBody('static', { isTrigger: true, halfExtents: vec3.scale(size, 0.5) });
    return o;
  };

  // ---- the ground: blocks deep enough to be the canal's and the chasm's walls
  const ground = group('Ground');
  const block = (name: string, z0: number, z1: number) => solid(ground, name, concrete, [0, -2.25, (z0 + z1) / 2], [16, 4.5, z0 - z1]);
  block('Yard', 8, CANAL[0]);
  block('Far Bank', CANAL[1], CHASM[0]);
  block('Gallery Floor', CHASM[1], -64);
  solid(ground, 'Canal Bed', darkConcrete, [0, -4.75, (CANAL[0] + CANAL[1]) / 2], [16, 0.5, CANAL[0] - CANAL[1]]);
  // From the canal bed's bottom to a rim over the yard.
  for (const side of [-1, 1]) solid(ground, 'Canal Wall', darkConcrete, [side * 8.25, -2.2, (CANAL[0] + CANAL[1]) / 2], [0.5, 5.6, CANAL[0] - CANAL[1]]);
  scene.add(ground);

  // ---- the yard: stairs up to the first cog, a ramp up to a ledge of crates
  const yard = group('Yard Features');
  for (let i = 0; i < 3; i++) {
    const top = 0.25 * (i + 1);
    solid(yard, `Step ${i + 1}`, darkConcrete, [-3.5 - i, top / 2, 0], [1, top, 2.4]);
  }
  solid(yard, 'Lookout', darkConcrete, [-7, 0.375, 0], [2, 0.75, 2.4]);
  const rampAngle = 20;
  const ramp = solid(yard, 'Ramp', wood, [3.4, 0.5, 4.6], [3.6, 0.2, 2]);
  ramp.transform.setEulerDeg(0, 0, rampAngle);
  solid(yard, 'Ledge', darkConcrete, [6.6, 0.6, 4.6], [2.8, 1.2, 3]);
  const pile: Vec3[] = [[6.2, 1.5, 4], [6.9, 1.5, 4.8], [6.55, 2.1, 4.4]];
  pile.forEach((p, i) => {
    const box = yard.add(meshObject(`Small Crate ${i + 1}`, cube, wood, p, [0.6, 0.6, 0.6]));
    box.rigidBody = new RigidBody('dynamic', { mass: 1, friction: 0.7 });
    fitCollider(box.rigidBody, box.mesh);
  });
  scene.add(yard);

  // ---- the crate, the pressure plate, the laser fence and the gate
  const crate = meshObject('Crate', cube, wood, [3, 0.6, -2], [1.2, 1.2, 1.2]);
  crate.rigidBody = new RigidBody('dynamic', { mass: 8, friction: 0.6 });
  fitCollider(crate.rigidBody, crate.mesh);
  crate.attachComponent(script('Crate'));
  crate.attachComponent(new AudioSource({ clip: AudioClip.synth(SFX_PRESETS.thump, 'thump'), volume: 0.7 }));
  scene.add(crate);

  const plate = group('Pressure Plate', [], [3, 0, -6]);
  plate.rigidBody = new RigidBody('static', { isTrigger: true, center: [0, 0.4, 0], halfExtents: [1, 0.4, 1] });
  plate.add(meshObject('Plate Base', cube, iron, [0, 0.04, 0], [2.2, 0.08, 2.2]));
  plate.add(meshObject('Plate Top', cube, new Material('Plate Light', { baseColor: [0.1, 0.5, 0.2, 1], emissive: [0.2, 1, 0.35], emissiveStrength: 0.3 }), [0, 0.12, 0], [1.8, 0.08, 1.8]));
  plate.attachComponent(script('PressurePlate'));
  scene.add(plate);

  // Crates (layer 0) can't pass the fence; the player (layer 1) walks through it.
  const fence = group('Laser Fence', [], [0, 0, -8]);
  fence.rigidBody = new RigidBody('static', { center: [0, 0.8, 0], halfExtents: [8, 0.8, 0.08], layer: FENCE_LAYER, collidesWith: ALL & ~(1 << PLAYER_LAYER) });
  for (const y of [0.35, 0.8, 1.25]) {
    const beam = meshObject('Beam', cube, laser, [0, y, 0], [16, 0.05, 0.05]);
    beam.castShadows = false;
    fence.add(beam);
  }
  for (const x of [-8, 8]) fence.add(meshObject('Emitter', cube, iron, [x, 0.8, 0], [0.25, 1.6, 0.25]));
  scene.add(fence);

  const walls = group('Gate Wall');
  for (const side of [-1, 1]) solid(walls, 'Wall', concrete, [side * 5.075, 1.5, -10], [5.85, 3, 0.6]);
  for (const side of [-1, 1]) solid(walls, 'Pillar', darkConcrete, [side * 2.4, 1.7, -10], [0.6, 3.4, 0.9]);
  scene.add(walls);
  // Two doors on vertical hinges at the pillars, opening away from the yard; the plate drives their motors.
  const gate = group('Gate');
  for (const side of [-1, 1]) {
    const door = gate.add(meshObject(side < 0 ? 'Left Door' : 'Right Door', cube, rust, [side * 1.05, 1.35, -10], [1.95, 2.6, 0.2]));
    door.rigidBody = new RigidBody('dynamic', { mass: 10, friction: 0.3 });
    fitCollider(door.rigidBody, door.mesh);
    // Anchors are in the door's local space, which its scale stretches: the outer edge is at x = ±0.5.
    door.attachComponent(new Joint('hinge', { anchor: [side * 0.5, 0, 0], axis: [0, -side, 0], useLimits: true, limitMin: 0, limitMax: 100, motorSpeed: -90, motorForce: 3000 }));
  }
  scene.add(gate);

  // ---- the canal: water that carries the raft (and the barrels) across
  // A little inside the walls, the banks and the bed, so its faces don't z-fight with theirs.
  const inset = 0.02;
  const water = meshObject('Canal Water', cube, new Material('Water', { baseColor: [0.12, 0.32, 0.42, 0.6], metallic: 0.1, roughness: 0.05, blend: 'alpha' }),
    [0, (WATER_TOP - 4.5 + inset) / 2, (CANAL[0] + CANAL[1]) / 2], [16 - 2 * inset, WATER_TOP + 4.5 - inset, CANAL[0] - CANAL[1] - 2 * inset]);
  water.castShadows = false;
  // Dense enough that the raft holds the player up (the character controller presses on what it stands on).
  water.attachComponent(new WaterVolume({ density: 5, flow: [0, 0, -0.9] }));
  scene.add(water);
  const raft = group('Raft', [], [0, WATER_TOP + 0.05, CANAL[0] - 1.6]);
  raft.rigidBody = new RigidBody('dynamic', { halfExtents: [1.5, 0.2, 1.3], mass: 3, friction: 0.9, angularDamping: 3 });
  for (let i = 0; i < 5; i++) {
    // Cylinders stand along Y: laid along X.
    const log = raft.add(meshObject('Log', createCylinder(0.26, 3, 12), wood, [0, 0, -1.04 + i * 0.52]));
    log.transform.setEulerDeg(0, 0, 90);
  }
  // Moored at the bank by a stiff spring to where it starts; the Raft script lets go when the player boards.
  raft.attachComponent(new Joint('spring', { distance: 0, stiffness: 300, damping: 40 }));
  raft.attachComponent(script('Raft'));
  scene.add(raft);
  const barrels = group('Barrels');
  ([[-5, -21], [5, -23.5], [-4.5, -26.5]] as const).forEach(([x, z], i) => {
    const barrel = barrels.add(meshObject(`Barrel ${i + 1}`, createCylinder(0.4, 0.9, 16), rust, [x, WATER_TOP + 0.2, z]));
    barrel.rigidBody = new RigidBody('dynamic', { shape: 'convex', mass: 0.4 });
    fitCollider(barrel.rigidBody, barrel.mesh);
  });
  scene.add(barrels);

  // ---- the rope bridge: hinged planks hanging in a curve over the chasm, each jointed to the next
  const bridge = group('Bridge');
  // Each plank is shorter than its stretch by `gap`, with the hinges in the gaps: as the bridge bends, the planks'
  // corners swing toward each other (and the end ones toward the banks), and the gaps keep them from cutting in.
  const planks = 10, sag = 0.6, gap = 0.12, span = CHASM[0] - CHASM[1];
  const sagAt = (z: number) => -sag * (1 - ((z - (CHASM[0] + CHASM[1]) / 2) / (span / 2)) ** 2);
  const ends: Vec3[] = Array.from({ length: planks + 1 }, (_, i) => {
    const z = CHASM[0] - (span * i) / planks;
    return [0, sagAt(z), z];
  });
  const posts: GameObject[] = [];
  // The bridge's anchors: posts hidden in the banks under its ends, their tops at the edges (the rope posts beside them
  // are only for looks). They have no mesh, whose faces would z-fight with the banks'.
  for (const [name, z] of [['Near Post', CHASM[0] + 0.15], ['Far Post', CHASM[1] - 0.15]] as const) {
    const post = bridge.add(group(name, [], [0, -0.6, z]));
    post.rigidBody = new RigidBody('static', { halfExtents: [0.15, 0.6, 0.15] });
    posts.push(post);
  }
  for (let i = 0; i < planks; i++) {
    const a = ends[i], b = ends[i + 1];
    const mid = vec3.lerp(a, b, 0.5);
    const stretch = vec3.distance(a, b), len = stretch - gap;
    // The plank's top runs along the line between the ends: its center sits half a thickness below.
    const plank = bridge.add(meshObject(`Plank ${i + 1}`, cube, wood, vec3.add(mid, [0, -0.075, 0]), [1.8, 0.15, len]));
    plank.transform.rotation = quat.fromEulerDeg((Math.atan2(b[1] - a[1], a[2] - b[2]) * 180) / Math.PI, 0, 0);
    plank.rigidBody = new RigidBody('dynamic', { mass: 2, friction: 0.9, layer: PLANK_LAYER, angularDamping: 0.6, linearDamping: 0.2 });
    fitCollider(plank.rigidBody, plank.mesh);
    // Jointed to the next plank (the last one to the far post) in the gap past its far end, in its own (scaled) space.
    const next = i + 1 < planks ? `../Plank ${i + 2}` : '../Far Post';
    plank.attachComponent(new Joint('hinge', { target: next, anchor: [0, 0.5, (-0.5 * stretch) / len], axis: [1, 0, 0] }));
  }
  // The near post holds the first plank at the bank's edge.
  posts[0].attachComponent(new Joint('hinge', { target: '../Plank 1', anchor: [0, 0.6, -0.15], axis: [1, 0, 0] }));
  for (const side of [-1, 1]) for (const z of [CHASM[0] + 0.3, CHASM[1] - 0.3]) bridge.add(meshObject('Rope Post', createCylinder(0.07, 1.3, 8), wood, [side * 1, 0.65, z]));
  scene.add(bridge);

  // Hammers on hinges over the bridge, swung by their motors. They pass through the planks (layers) but hit the player.
  const hammers = group('Hammers');
  ([[-40, 0], [-44, 0.5]] as const).forEach(([z, phase], i) => {
    const hammer = hammers.add(group(`Hammer ${i + 1}`, [], [0, 5.2, z]));
    // The head swings low, just over the deck where it sags under the player (it passes through the planks).
    hammer.add(meshObject('Shaft', createCylinder(0.07, 4.4, 8), iron, [0, -2.2, 0]));
    hammer.add(meshObject('Head', cube, rust, [0, -4.6, 0], [0.9, 0.9, 1.3]));
    hammer.rigidBody = new RigidBody('dynamic', { center: [0, -4.6, 0], halfExtents: [0.45, 0.45, 0.65], mass: 30, layer: HAMMER_LAYER, collidesWith: ALL & ~(1 << PLANK_LAYER) });
    hammer.attachComponent(new Joint('hinge', { axis: [0, 0, 1], motorForce: 4000 }));
    hammer.attachComponent(script('Hammer', { phase }));
  });
  for (const z of [-40, -44]) {
    // Clear of the heads' swing (a little over 3.5 m each way).
    for (const side of [-1, 1]) solid(hammers, 'Frame Leg', iron, [side * 4.8, 2.4, z], [0.2, 7.4, 0.2]);
    hammers.add(meshObject('Frame Beam', cube, iron, [0, 5.3, z], [9.8, 0.2, 0.2]));
  }
  scene.add(hammers);

  // ---- the gallery: the cannon, the gong, the last cog and the exit on a slider
  // The carriage stands on the stand and the barrel rests in it; the Cannon script fires from the barrel's mouth.
  const cannon = group('Cannon', [], [7.2, 0.9, -55]);
  cannon.add(meshObject('Carriage', cube, wood, [0, -0.3, 0], [1.4, 0.6, 1]));
  const barrel = cannon.add(meshObject('Barrel', createCylinder(0.3, 1.6, 16), iron, [-0.4, 0.25, 0]));
  barrel.transform.setEulerDeg(0, 0, 90);
  cannon.rigidBody = new RigidBody('static', { center: [0, -0.3, 0], halfExtents: [0.7, 0.3, 0.5] });
  cannon.attachComponent(script('Cannon'));
  cannon.attachComponent(new AudioSource({ clip: AudioClip.synth({ ...SFX_PRESETS.explosion, volume: 0.5 }, 'explosion') }));
  scene.add(cannon);
  scene.add(meshObject('Cannon Stand', cube, darkConcrete, [7.2, 0.15, -55], [1.8, 0.3, 1.4]));
  const balls = group('Cannonballs');
  for (let i = 0; i < 4; i++) {
    const ball = balls.add(meshObject(`Cannonball ${i + 1}`, createSphere(0.18, 16, 10), iron, [7.2, 1.2, -55]));
    ball.rigidBody = new RigidBody('dynamic', { shape: 'sphere', radius: 0.18, mass: 2, ccd: true, restitution: 0.3 });
    ball.attachComponent(script('Cannonball'));
    ball.setActive(false);
  }
  scene.add(balls);
  const gong = meshObject('Gong', createCylinder(1.2, 0.05, 32), brass, [-7.6, 1.3, -55]);
  gong.transform.setEulerDeg(0, 0, 90);
  gong.rigidBody = new RigidBody('static', { shape: 'convex' });
  gong.attachComponent(script('Gong'));
  gong.attachComponent(new AudioSource({ clip: AudioClip.synth({ ...SFX_PRESETS.select, frequency: 220, decay: 1.2, volume: 0.5 }, 'gong') }));
  scene.add(gong);
  for (const side of [-1, 1]) scene.add(meshObject('Gong Post', createCylinder(0.08, 2.7, 8), iron, [-7.6, 1.35, -55 + side * 1.3]));

  const exitWall = group('Exit Wall');
  for (const side of [-1, 1]) solid(exitWall, 'Wall', concrete, [side * 4.9, 2, -60], [6.2, 4, 0.6]);
  scene.add(exitWall);
  const exit = meshObject('Exit Door', cube, rust, [0, 1.52, -60], [3, 3, 0.3]);
  exit.rigidBody = new RigidBody('dynamic', { mass: 20, friction: 0.2 });
  fitCollider(exit.rigidBody, exit.mesh);
  // Raised by its motor once the cogs are in (the Player script gives it force); its own weight shuts it.
  exit.attachComponent(new Joint('slider', { axis: [0, 1, 0], useLimits: true, limitMin: 0, limitMax: 3.2, motorSpeed: 1.5, motorForce: 0 }));
  scene.add(exit);

  // ---- cogs, checkpoints, hazards, the finish
  const cogs = group('Cogs');
  ([[-7, 1.4, 0], [0, 1.6, -14], [0, 1.1, -55]] as const).forEach((p, i) => {
    const cog = trigger(cogs, `Cog ${i + 1}`, [...p], [1.2, 1.2, 1.2]);
    const mesh = cog.add(meshObject('Cog Mesh', createTorus(0.32, 0.12, 12, 24), brass, [0, 0, 0]));
    mesh.transform.setEulerDeg(0, 0, 90);
  });
  scene.add(meshObject('Cog Pedestal', cube, darkConcrete, [0, 0.5, -14], [1, 1, 1]));
  scene.add(cogs);
  const checkpoints = group('Checkpoints');
  trigger(checkpoints, 'Canal Checkpoint', [0, 1, -16], [16, 2, 1.5]);
  trigger(checkpoints, 'Bank Checkpoint', [0, 1, -33], [16, 2, 1.5]);
  trigger(checkpoints, 'Gallery Checkpoint', [0, 1, -49], [16, 2, 1.5]);
  scene.add(checkpoints);
  const hazards = group('Hazards');
  trigger(hazards, 'Canal Floor', [0, -4.1, (CANAL[0] + CANAL[1]) / 2], [16, 0.6, CANAL[0] - CANAL[1]]);
  trigger(hazards, 'Chasm Floor', [0, -7, (CHASM[0] + CHASM[1]) / 2], [40, 1, span]);
  scene.add(hazards);
  trigger(scene.root, 'Finish', [0, 1, -62], [3, 2, 2]);

  // ---- the player
  const hero = group('Hero', [], [0, 0, 5]);
  hero.attachComponent(new CharacterController({ center: [0, 0.9, 0], radius: 0.35, height: 1.8, mass: 40, layer: PLAYER_LAYER }));
  hero.attachComponent(script('Player'));
  const suit = new Material('Overalls', { baseColor: [0.15, 0.3, 0.7, 1], roughness: 0.7 });
  const body = hero.add(group('Body'));
  body.add(meshObject('Torso', createCylinder(0.32, 1.1, 16), suit, [0, 0.7, 0]));
  body.add(meshObject('Head', createSphere(0.24, 16, 10), new Material('Skin', { baseColor: [0.85, 0.65, 0.5, 1], roughness: 0.6 }), [0, 1.5, 0]));
  body.add(meshObject('Helmet', createSphere(0.27, 16, 8), new Material('Helmet', { baseColor: [1, 0.75, 0.1, 1], roughness: 0.4 }), [0, 1.6, 0], [1, 0.6, 1]));
  body.add(meshObject('Visor', cube, iron, [0, 1.5, -0.2], [0.3, 0.1, 0.1]));
  scene.add(hero);

  // ---- HUD, sounds, camera, light
  scene.add(hudText('Status', 'top-left', 22, -16, { text: 'Cogs 0 / 3', fontSize: 26, bold: true, color: [1, 0.8, 0.4, 1], align: 'left', verticalAlign: 'top' }));
  scene.add(hudText('Message', 'top', 0, -80, { text: '', fontSize: 26, bold: true, color: [1, 1, 1, 1], align: 'center', outlineWidth: 4, outlineColor: [0.05, 0.1, 0.15, 0.9] }));
  scene.add(hudText('Controls', 'bottom', 0, 12, { text: 'WASD / arrows: walk   Space: jump   R: restart', fontSize: 14, color: [1, 1, 1, 0.85], verticalAlign: 'bottom' }));
  scene.add(group('Sounds', [
    soundObject('Cog', 'coin'),
    soundObject('Jump', 'jump'),
    soundObject('Splash', 'hit'),
    soundObject('Knock', 'thump'),
    soundObject('Pump', 'powerup'),
    soundObject('Win', 'select'),
  ]));

  const camera = new GameObject('Camera');
  camera.camera = new CameraComponent({ fovDeg: 55, far: 300 });
  camera.transform.position = [0, 7, 14];
  camera.transform.lookAt([0, 1, 3]);
  camera.attachComponent(script('Follow'));
  scene.add(camera);

  const sun = new Light('directional', [1, 0.95, 0.85], 3);
  sun.castShadows = true;
  const sunObj = lightObject('Sun', sun, [10, 20, 10]);
  sunObj.transform.rotation = quat.lookRotation(vec3.normalize([-0.4, -1, -0.5]));
  scene.add(sunObj);
}
