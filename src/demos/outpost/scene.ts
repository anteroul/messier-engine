import {
  AudioClip,
  AudioSource,
  CameraComponent,
  CharacterController,
  GameObject,
  Light,
  Material,
  RigidBody,
  SFX_PRESETS,
  Shape2D,
  createCube,
  createSphere,
  quat,
  vec3,
  type Scene,
  type Vec3,
  type Vec4,
} from '../../engine';
import { addScripts, group, hudText, lightObject, meshObject, seeded, shapeObject, soundObject, withBody } from '../arcade/shared';
import { OUTPOST_SCRIPTS } from './scripts';

// "Outpost": a first-person shooter in a walled yard at dusk. Three waves of hover drones come off the pads in the
// corners; the player shoots them down with a rifle, takes cover behind walls and crates, sets off barrels and picks
// up medkits and ammo.
//
// Everything that appears more than once is a prefab made from the imported model kit (outpost.glb): the scene holds
// prefab instances (walls, crates, barrels, pickups, pads, the first wave's drones, the player), and the scripts
// instantiate the rest at runtime (later waves, bolts, impacts, explosions). Heavy Drone is a prefab variant of Drone.

/** Makes a prefab asset from an object (its source), under `prefabs/` in the project. */
export type PrefabMaker = (name: string, source: GameObject) => void;

/** The parts of the imported kit, by node name. `part()` returns a copy standing at the origin. */
export interface OutpostKit {
  part(name: string): GameObject;
}

/** Half the yard's size: the walls stand at ±YARD. */
const YARD = 20;
const PLAYER_LAYER = 1;

/**
 * Makes the prefabs from the kit with `makePrefab`. `workshop` is a scratch scene (with the project's prefabs) to
 * build variants in.
 */
export function buildOutpostPrefabs(workshop: Scene, kit: OutpostKit, makePrefab: PrefabMaker): void {
  const script = addScripts(workshop, OUTPOST_SCRIPTS);
  const noShadows = (o: GameObject) => o.traverse((c) => void (c.castShadows = false));
  /** A part of the kit as the visible child of a new root. */
  const wrap = (name: string, partName: string, childName = partName): [GameObject, GameObject] => {
    const root = new GameObject(name);
    const part = kit.part(partName);
    part.name = childName;
    root.add(part);
    return [root, part];
  };

  // ---- level pieces
  makePrefab('Wall', withBody(kit.part('Wall'), 'static'));
  makePrefab('Crate', withBody(kit.part('Crate'), 'dynamic', { mass: 20, friction: 0.7 }));

  const barrel = kit.part('Barrel');
  barrel.rigidBody = new RigidBody('dynamic', { center: [0, 0.55, 0], halfExtents: [0.38, 0.55, 0.38], mass: 30, friction: 0.6 });
  barrel.attachComponent(script('Barrel'));
  makePrefab('Barrel', barrel);

  const pad = kit.part('Drone Pad');
  pad.rigidBody = new RigidBody('static', { center: [0, 0.07, 0], halfExtents: [1.2, 0.07, 1.2] });
  pad.add(lightObject('Pad Light', new Light('point', [1, 0.3, 0.12], 2), [0, 0.6, 0], 5));
  makePrefab('Drone Pad', pad);

  // Pickups: a still trigger with the model on a "Spinner" child.
  for (const [name, part, overrides] of [['Medkit', 'Medkit', { health: 40 }], ['Ammo Box', 'Ammo Box', { ammo: 60 }]] as const) {
    const [root] = wrap(name, part, 'Spinner');
    root.rigidBody = new RigidBody('static', { isTrigger: true, center: [0, 0.5, 0], halfExtents: [0.6, 0.6, 0.6] });
    root.attachComponent(script('Pickup', overrides));
    makePrefab(name, root);
  }

  // ---- the drone, and its tougher variant
  const drone = new GameObject('Drone');
  for (const child of [...kit.part('Drone').children]) drone.add(child);
  drone.rigidBody = new RigidBody('kinematic', { shape: 'sphere', radius: 0.55 });
  drone.attachComponent(script('Drone'));
  drone.add(soundObject('Drone Shot', 'laser', { spatial: true, volume: 0.5, pitch: 0.6, minDistance: 3, maxDistance: 40 }));
  makePrefab('Drone', drone);

  const heavy = workshop.instantiate('Drone')!;
  heavy.name = 'Heavy Drone';
  heavy.transform.scale = [1.4, 1.4, 1.4];
  const brain = heavy.behaviours[0] as unknown as { setParam(name: string, value: number): void };
  for (const [k, v] of Object.entries({ health: 180, speed: 2.6, fireRate: 0.55, boltDamage: 18, distance: 12 })) brain.setParam(k, v);
  heavy.find('Drone Shell')!.material!.baseColor = [0.35, 0.08, 0.06, 1];
  makePrefab('Heavy Drone', heavy);

  // ---- projectiles and effects (primitives: they're only light)
  const sphere = createSphere(0.5, 16, 10);
  const bolt = meshObject('Bolt', sphere, new Material('Bolt', { baseColor: [0, 0, 0, 1], emissive: [1, 0.25, 0.05], emissiveStrength: 6, unlit: true }), [0, 0, 0], [0.12, 0.12, 0.55]);
  bolt.castShadows = false;
  bolt.attachComponent(script('Bolt'));
  makePrefab('Bolt', bolt);

  const impact = meshObject('Impact', sphere, new Material('Spark', { baseColor: [0, 0, 0, 1], emissive: [1, 0.8, 0.4], emissiveStrength: 5, unlit: true }), [0, 0, 0], [0.12, 0.12, 0.12]);
  impact.castShadows = false;
  impact.attachComponent(script('Fx', { life: 0.12, grow: 1 }));
  makePrefab('Impact', impact);

  const fire = new Material('Fireball', { baseColor: [1, 0.45, 0.1, 0.8], emissive: [1, 0.5, 0.15], emissiveStrength: 4, unlit: true, blend: 'additive' });
  const explosion = meshObject('Explosion', sphere, fire, [0, 0, 0], [1.2, 1.2, 1.2]);
  explosion.castShadows = false;
  explosion.light = new Light('point', [1, 0.55, 0.2], 40);
  explosion.light.range = 12;
  // Fx plays it with audio.play(), so the sound outlives the explosion.
  explosion.attachComponent(new AudioSource({ clip: AudioClip.synth(SFX_PRESETS.explosion, 'explosion'), volume: 0.9, minDistance: 4, maxDistance: 60 }));
  explosion.attachComponent(script('Fx', { life: 0.6, grow: 1.6 }));
  makePrefab('Explosion', explosion);

  // ---- the player: a character controller with the camera on its head and the rifle in front of the camera
  const player = new GameObject('Player');
  player.attachComponent(new CharacterController({ center: [0, 0.9, 0], radius: 0.35, height: 1.8, mass: 70, layer: PLAYER_LAYER }));
  player.attachComponent(script('Player'));
  const head = player.add(group('Head', [], [0, 1.6, 0]));
  head.camera = new CameraComponent({ fovDeg: 70, near: 0.03, far: 200 });
  const rifle = head.add(kit.part('Rifle'));
  rifle.transform.position = [0.16, -0.19, -0.52];
  rifle.transform.scale = [0.6, 0.6, 0.6];
  noShadows(rifle);
  rifle.attachComponent(script('Rifle'));
  rifle.find('Rifle Muzzle')!.add(lightObject('Muzzle Flash', new Light('point', [1, 0.7, 0.35], 0), [0, 0, -0.05], 6));
  makePrefab('Player', player);
}

/** Lays out the yard from the prefabs (the scene's `prefabs` must hold them). */
export function buildOutpost(scene: Scene): void {
  const script = addScripts(scene, OUTPOST_SCRIPTS);
  const random = seeded(11);

  // Dusk: an orange horizon under a deep blue sky, a low sun casting long shadows across the yard.
  Object.assign(scene.sky, {
    mode: 'gradient',
    top: [0.05, 0.08, 0.2],
    horizon: [0.8, 0.4, 0.2],
    ground: [0.06, 0.05, 0.05],
    sunSize: 2,
    sunGlow: 0.6,
    lighting: 0.5,
  });
  scene.shadowDistance = 50;
  scene.shadowCascades = 3;
  scene.post.bloom = 0.35;
  const sun = new Light('directional', [1, 0.7, 0.45], 2.4);
  sun.castShadows = true;
  const sunObj = lightObject('Sun', sun, [0, 20, 0]);
  sunObj.transform.rotation = quat.lookRotation(vec3.normalize([0.6, -0.35, -0.7]));
  scene.add(sunObj);

  /** A prefab instance under `parent`, turned `yaw` degrees. */
  const place = (prefab: string, parent: GameObject, position: Vec3, yaw = 0, name?: string): GameObject => {
    const o = scene.instantiate(prefab, parent);
    if (!o) throw new Error(`Outpost: no prefab ${prefab}`);
    o.transform.position = position;
    if (yaw) o.transform.setEulerDeg(0, yaw, 0);
    if (name) o.name = name;
    return o;
  };
  const folder = (name: string) => scene.add(group(name));

  // ---- the yard: a floor, the wall around it and cover inside
  const floor = withBody(meshObject('Floor', createCube(1), new Material('Asphalt', { baseColor: [0.11, 0.11, 0.12, 1], roughness: 0.95 }), [0, -0.5, 0], [2 * YARD + 4, 1, 2 * YARD + 4]), 'static');
  scene.add(floor);
  const walls = folder('Walls');
  for (let i = 0; i < 10; i++) {
    const t = -YARD + 2 + i * 4;
    place('Wall', walls, [t, 0, -YARD]);
    place('Wall', walls, [t, 0, YARD]);
    place('Wall', walls, [-YARD, 0, t], 90);
    place('Wall', walls, [YARD, 0, t], 90);
  }
  const cover = folder('Cover');
  for (const [x, z, yaw] of [[-7, -4, 0], [7, 3, 0], [0, -11, 90], [-12, 7, 90], [12, -8, 90], [0, 6, 0], [-4, -15, 0], [4, 14, 90]]) place('Wall', cover, [x, 0, z], yaw);

  const crates = folder('Crates');
  for (const [x, z, high] of [[-9, -2, 1], [9.5, 5, 0], [-2, 8, 1], [3, -9, 0], [-14, -12, 1], [14, 12, 0], [10, -14, 1], [-11, 13, 0]]) {
    const yaw = Math.round(random() * 30 - 15);
    place('Crate', crates, [x, 0, z], yaw);
    place('Crate', crates, [x + 1.1, 0, z + random() * 0.4], yaw + 10);
    if (high) place('Crate', crates, [x + 0.5, 1, z], yaw - 8);
  }
  const barrels = folder('Barrels');
  for (const [x, z] of [[-6, -2], [8.5, 1.2], [1.6, 7.6], [-1.5, -9.6], [13, -6], [-13, 5], [6, -15.5], [-4, 15]]) place('Barrel', barrels, [x, 0, z]);

  const pickups = folder('Pickups');
  for (const [x, z] of [[-16, 0], [16, 2], [0, -17]]) place('Medkit', pickups, [x, 0, z]);
  for (const [x, z] of [[-2, 2], [15, 16], [-16, -16]]) place('Ammo Box', pickups, [x, 0, z]);

  // ---- the drones: pads in the far corners, the first wave sitting on them
  const pads = folder('Drone Pads');
  const padSpots: Vec3[] = [[-15, 0, -15], [15, 0, -15], [-15, 0, 1], [15, 0, -1]];
  padSpots.forEach((p, i) => place('Drone Pad', pads, p, 0, `Drone Pad ${i + 1}`));
  const drones = folder('Drones');
  for (let i = 0; i < 3; i++) place('Drone', drones, vec3.add(padSpots[i], [0, 0.6, 0]), 0, `Drone ${i + 1}`);

  place('Player', scene.root, [0, 0, 17]);
  const game = scene.add(group('Game'));
  game.attachComponent(script('Outpost'));

  // ---- the HUD (screen space, y up from each anchor)
  const hud = folder('HUD');
  const screenRect = (name: string, x: number, y: number, w: number, h: number, color: Vec4, order = 0) => {
    const o = shapeObject(name, new Shape2D({ space: 'screen', anchor: 'center', width: w, height: h, fillColor: color, order }), [x, y, 0]);
    return hud.add(o);
  };
  screenRect('Damage Flash', 0, 0, 8000, 8000, [0.75, 0.02, 0.02, 0], -2);
  screenRect('Backdrop', 0, 0, 8000, 8000, [0, 0, 0, 0], -1);
  const crosshair = hud.add(group('Crosshair'));
  for (const [x, y, w, h] of [[-11, 0, 10, 2], [11, 0, 10, 2], [0, 11, 2, 10], [0, -11, 2, 10]]) {
    crosshair.add(shapeObject('Tick', new Shape2D({ space: 'screen', anchor: 'center', width: w, height: h, fillColor: [1, 1, 1, 0.85] }), [x, y, 0]));
  }
  hud.add(hudText('Health', 'bottom-left', 28, 24, { text: '+ 100', fontSize: 34, bold: true, color: [0.85, 1, 0.9, 1], align: 'left', verticalAlign: 'bottom' }));
  hud.add(hudText('Ammo', 'bottom-right', -28, 24, { text: '30 / 90', fontSize: 34, bold: true, color: [1, 0.9, 0.7, 1], align: 'right', verticalAlign: 'bottom' }));
  hud.add(hudText('Wave', 'top-left', 24, -18, { text: 'Wave 1 / 3', fontSize: 22, bold: true, color: [1, 0.85, 0.5, 1], align: 'left', verticalAlign: 'top' }));
  hud.add(hudText('Title', 'center', 0, 110, { text: '', fontSize: 58, bold: true, color: [1, 1, 1, 1], align: 'center', outlineWidth: 4, outlineColor: [0, 0, 0, 0.8] }));
  hud.add(hudText('Subtitle', 'center', 0, 50, { text: '', fontSize: 22, color: [1, 1, 1, 0.95], align: 'center', verticalAlign: 'top', lineHeight: 1.4, outlineWidth: 3 }));
  hud.add(hudText('Controls', 'bottom', 0, 12, {
    text: 'Mouse: aim   Left click: fire   R: reload   WASD: move   Shift: sprint   Space: jump   Esc: free the mouse',
    fontSize: 14,
    color: [1, 1, 1, 0.75],
    verticalAlign: 'bottom',
  }));

  // ---- sounds the scripts play
  const sounds = folder('Sounds');
  for (const [name, preset, volume, pitch] of [
    ['Shot Sound', 'laser', 0.3, 1.6],
    ['Empty Sound', 'blip', 0.5, 0.6],
    ['Reload Sound', 'select', 0.5, 0.7],
    ['Hit Sound', 'hit', 0.35, 1.4],
    ['Hurt Sound', 'thump', 0.8, 1],
    ['Pickup Sound', 'powerup', 0.6, 1.2],
    ['Clear Sound', 'coin', 0.7, 1],
    ['Win Sound', 'powerup', 0.8, 0.8],
    ['Lose Sound', 'explosion', 0.8, 0.6],
  ] as const) {
    sounds.add(soundObject(name, preset, { volume, pitch }));
  }
}
