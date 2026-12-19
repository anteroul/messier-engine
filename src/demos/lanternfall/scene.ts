import {
  CameraComponent,
  Foliage,
  RigidBody,
  Terrain,
  TerrainLayer,
  type TerrainData,
  GameObject,
  Light,
  Material,
  createCube,
  createCylinder,
  createPlane,
  quat,
  vec3,
  type Scene,
  type Texture,
  type Vec3,
} from '../../engine';
import { addScripts, group, hudText, lightObject, meshObject, seeded, type ScriptList } from '../arcade/shared';
import { MOON_DIR } from './sky';
import { HALF_X, LAYERS, SHRINE_Z, TERRAIN_SIZE, WATER_LEVEL, groundHeight, onTerraces, riverZ } from './valley';

// Lanternfall's greybox: the valley (its ground from the kit, lanternfall.glb), about 600 lanterns that are all point
// lights, tens of thousands of grass tufts (Foliage, culled on the GPU) and the moon. It's sized past what the renderer handles today on purpose, so the
// benchmark shows where the limits are before Phase 5 moves them (docs/design/lanternfall.md, docs/design/phase-5-scale.md).
// Lanterns are prefab instances, so the scene file stays a list of placements; the grass is one Foliage on the ground.
//
// Two scenes: Valley, to look around in with a free camera, and Benchmark, which loads Valley into itself and flies a
// fixed path through it while the profiler records.

/** Makes a prefab asset from an object (its source), under `prefabs/` in the project. */
export type PrefabMaker = (name: string, source: GameObject) => void;

/** The parts of the imported kit, by node name. `part()` returns a copy. */
export interface LanternfallKit {
  part(name: string): GameObject;
}

/** Grass tufts per square meter of the valley floor and the terraces (Foliage; steeper ground stays bare). */
export const GRASS_DENSITY = 0.035;

/** Lantern light: warm, short-ranged, and every one casts shadows (the renderer picks the ones that get a shadow map). */
const LANTERN_COLOR: Vec3 = [1, 0.55, 0.22];

export function buildLanternfallPrefabs(makePrefab: PrefabMaker): void {
  const paper = new Material('Lantern Paper', { baseColor: [0.9, 0.5, 0.25, 1], emissive: [1, 0.5, 0.2], emissiveStrength: 2.5, roughness: 0.9 });
  const wood = new Material('Lantern Wood', { baseColor: [0.2, 0.12, 0.07, 1], roughness: 0.8 });
  const stone = new Material('Lantern Stone', { baseColor: [0.35, 0.34, 0.32, 1], roughness: 0.95 });

  // A paper lantern on a post. The shade doesn't cast shadows, or it would shut its own light in.
  const lantern = new GameObject('Lantern');
  lantern.add(meshObject('Post', createCylinder(0.05, 1.6, 8), wood, [0, 0.8, 0]));
  const shade = lantern.add(meshObject('Shade', createCylinder(0.22, 0.42, 12), paper, [0, 1.75, 0]));
  shade.castShadows = false;
  const light = new Light('point', LANTERN_COLOR, 3);
  light.castShadows = true;
  lantern.add(lightObject('Light', light, [0, 1.75, 0], 9));
  makePrefab('Lantern', lantern);

  // A stone lantern for the shrine: a pillar with a lit firebox and a cap.
  const stoneLantern = new GameObject('Stone Lantern');
  const cube = createCube(1);
  stoneLantern.add(meshObject('Pillar', cube, stone, [0, 0.55, 0], [0.35, 1.1, 0.35]));
  const box = stoneLantern.add(meshObject('Firebox', cube, paper, [0, 1.3, 0], [0.45, 0.4, 0.45]));
  box.castShadows = false;
  stoneLantern.add(meshObject('Cap', cube, stone, [0, 1.6, 0], [0.75, 0.15, 0.75]));
  const stoneLight = new Light('point', LANTERN_COLOR, 2.5);
  stoneLight.castShadows = true;
  stoneLantern.add(lightObject('Light', stoneLight, [0, 1.3, 0], 8));
  makePrefab('Stone Lantern', stoneLantern);

}

/** The night: settings both scenes share (an additively loaded scene leaves its own settings behind). */
function night(scene: Scene, sky: Texture): void {
  // An HDR panorama (sky.ts): the moon in it is far brighter than white, so it blooms and lights the valley a little.
  Object.assign(scene.sky, {
    mode: 'image',
    texture: sky,
    intensity: 1,
    lighting: 0.6,
    rotation: 0,
  });
  scene.ambientIntensity = 0.15;
  scene.exposure = 1.4;
  scene.shadowDistance = 150;
  scene.shadowCascades = 4;
  scene.post.bloom = 0.3;
  // Night mist lying in the valley: thin overhead, so the shrine ridge stands out of it, and the color of the horizon
  // so far slopes fade into the sky.
  Object.assign(scene.fog, { density: 0.0025, color: [0.025, 0.03, 0.06], start: 30, heightFalloff: 0.012, height: 0, sky: 0.7 });
}

/** A point on the ground at (x, z), `up` meters above it. */
const onGround = (x: number, z: number, up = 0): Vec3 => [x, groundHeight(x, z) + up, z];

export function buildValley(scene: Scene, kit: LanternfallKit, data: TerrainData, sky: Texture, scripts: ScriptList): void {
  const script = addScripts(scene, scripts);
  night(scene, sky);

  /** A prefab instance under `parent`, standing on the ground at (x, z) and turned `yaw` degrees. */
  const place = (prefab: string, parent: GameObject, x: number, z: number, yaw = 0): GameObject => {
    const o = scene.instantiate(prefab, parent);
    if (!o) throw new Error(`Lanternfall: no prefab ${prefab}`);
    o.transform.position = onGround(x, z);
    if (yaw) o.transform.setEulerDeg(0, yaw, 0);
    return o;
  };

  // ---- the ground (a terrain with the valley's layers) and the river
  const ground = scene.add(new GameObject('Ground'));
  const terrain = ground.attachComponent(new Terrain({ data, size: TERRAIN_SIZE }));
  terrain.layers = [
    new TerrainLayer({ name: LAYERS[0], color: [0.16, 0.22, 0.1], roughness: 0.95 }),
    new TerrainLayer({ name: LAYERS[1], color: [0.18, 0.15, 0.09], roughness: 0.6 }),
    new TerrainLayer({ name: LAYERS[2], color: [0.2, 0.19, 0.18], roughness: 0.9 }),
    new TerrainLayer({ name: LAYERS[3], color: [0.3, 0.29, 0.27], roughness: 0.85 }),
  ];
  ground.rigidBody = new RigidBody('static', { shape: 'terrain' });
  const water = meshObject('River', createPlane(1), new Material('River Water', { baseColor: [0.02, 0.05, 0.08, 0.85], roughness: 0.05, blend: 'alpha' }), [0, WATER_LEVEL, 0], [TERRAIN_SIZE, 1, TERRAIN_SIZE]);
  water.castShadows = false;
  scene.add(water);

  // ---- lanterns: along both river banks, at the terraces' corners, up the shrine's steps and around its plateau
  const lanterns = scene.add(group('Lanterns'));
  const river = lanterns.add(group('River'));
  for (let x = -HALF_X + 60; x <= HALF_X - 60; x += 8) {
    for (const side of [-1, 1]) place('Lantern', river, x, riverZ(x) + side * 15);
  }
  const terraces = lanterns.add(group('Terraces'));
  const random = seeded(7);
  for (let x = -500; x <= 300; x += 42) {
    for (let d = 90; d <= 430; d += 40) {
      const z = riverZ(x) - d + (random() - 0.5) * 8;
      if (onTerraces(x, z)) place('Lantern', terraces, x + (random() - 0.5) * 8, z);
    }
  }
  const shrine = lanterns.add(group('Shrine'));
  // The steps climb straight up the hillside at x = 0, from the river to the plateau.
  for (let z = riverZ(0) + 30; z < SHRINE_Z; z += 9) {
    for (const side of [-1, 1]) place('Stone Lantern', shrine, side * 4, z);
  }
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    place('Stone Lantern', shrine, Math.cos(a) * 28, SHRINE_Z + 40 + Math.sin(a) * 28, (-a * 180) / Math.PI);
  }

  // ---- grass: one Foliage over the terrain, scattering the kit's tuft (an inactive child) on the valley floor and
  // the terraces, clear of the river and off the steep hillside
  const tuft = ground.add(kit.part('Grass Tuft'));
  tuft.castShadows = false;
  tuft.setActive(false);
  ground.attachComponent(new Foliage({
    source: 'Grass Tuft', density: GRASS_DENSITY, seed: 11, scaleMin: 0.7, scaleMax: 1.5, maxSlope: 22, minHeight: WATER_LEVEL + 0.4,
    fadeStart: 50, fadeEnd: 110, windStrength: 0.08, windSpeed: 0.5, windDirection: 20,
  }));

  // ---- the moon: the shadow-casting directional light, shining away from the moon in the sky's panorama
  const moon = new Light('directional', [0.55, 0.65, 1], 0.35);
  moon.castShadows = true;
  const moonObj = lightObject('Moon', moon, [0, 400, 0]);
  moonObj.transform.rotation = quat.lookRotation(vec3.scale(MOON_DIR, -1));
  scene.add(moonObj);

  // ---- a free camera over the river, looking up the valley toward the shrine
  const camera = new GameObject('Camera');
  camera.camera = new CameraComponent({ fovDeg: 60, near: 0.2, far: 1500 });
  camera.transform.position = onGround(-120, riverZ(-120) - 40, 18);
  camera.transform.lookAt([0, 60, SHRINE_Z - 80]);
  camera.attachComponent(script('FreeFly'));
  scene.add(camera);
  scene.add(hudText('Controls', 'bottom', 0, 12, {
    text: 'WASD: fly   Q / E: down / up   Shift: faster   right mouse (or click): look',
    fontSize: 14,
    color: [1, 1, 1, 0.8],
    verticalAlign: 'bottom',
  }));
}

/**
 * The benchmark flight's keys: [camera position, look target] pairs. Low along the river past the bank lanterns, up
 * over the terraces, across the valley and up the shrine's steps, then a wide view back over the whole lit valley.
 */
export function benchmarkPath(): [Vec3, Vec3][] {
  const r = (x: number, off: number) => riverZ(x) + off;
  return [
    [onGround(-660, r(-660, -30), 10), onGround(-560, r(-560, 0), 2)],
    [onGround(-520, r(-520, -24), 8), onGround(-420, r(-420, 0), 2)],
    [onGround(-380, r(-380, -22), 8), onGround(-280, r(-280, 0), 2)],
    [onGround(-250, r(-250, -30), 6), onGround(-140, r(-140, -40), 3)],
    // Low over the valley floor, through the grass.
    [onGround(-215, r(-215, -45), 3.5), onGround(-120, r(-120, -50), 1.5)],
    [onGround(-180, r(-180, -55), 3), onGround(-90, r(-90, -80), 1.5)],
    [onGround(-150, r(-150, -150), 18), onGround(-60, r(-60, -260), 6)],
    [onGround(-20, r(-20, -300), 30), onGround(0, r(0, 60), 10)],
    [onGround(10, r(10, -120), 35), onGround(0, r(0, 140), 20)],
    [onGround(12, r(12, 60), 12), onGround(0, r(0, 200), 10)],
    [onGround(14, 260, 10), onGround(0, SHRINE_Z, 4)],
    [onGround(14, 320, 12), onGround(0, SHRINE_Z + 20, 4)],
    [onGround(16, 370, 14), onGround(-20, SHRINE_Z + 50, 4)],
    [onGround(30, SHRINE_Z + 30, 14), onGround(-40, SHRINE_Z + 60, 2)],
    [onGround(60, SHRINE_Z + 40, 90), onGround(-60, r(-60, 0), 0)],
    [onGround(0, SHRINE_Z + 60, 200), onGround(-150, r(-150, -100), 0)],
  ];
}

export function buildBenchmark(scene: Scene, sky: Texture, scripts: ScriptList): void {
  const script = addScripts(scene, scripts);
  night(scene, sky);
  const camera = new GameObject('Flight');
  // Above the Valley's own camera, which comes along when the Valley loads.
  camera.camera = new CameraComponent({ fovDeg: 60, near: 0.2, far: 1500, priority: 10 });
  camera.attachComponent(script('Benchmark'));
  scene.add(camera);
  scene.add(hudText('Benchmark Status', 'top-left', 20, -16, { text: '', fontSize: 20, bold: true, color: [1, 0.85, 0.6, 1], align: 'left', verticalAlign: 'top' }));
}
