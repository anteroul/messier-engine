import { check, eq, near, throws } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Material } from '@root/src/engine/material.ts';
import { createCube } from '@root/src/engine/primitives.ts';
import { mat4, quat, vec3 } from '@root/src/engine/math.ts';
import { RigidBody, initPhysics } from '@root/src/engine/physics.ts';
import { raycastScene } from '@root/src/engine/raycast.ts';
import { NavMeshSurface } from '@root/src/engine/navigation.ts';
import { FOLIAGE_INSTANCE_FLOATS, Foliage } from '@root/src/engine/foliage.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { TERRAIN_CHUNK, Terrain, TerrainData, TerrainLayer, decodeTerrain, encodeTerrain } from '@root/src/engine/terrain.ts';

// Terrain without the GPU: the .terrain file, heights between grid points, chunk meshes and their levels of detail,
// raycasts, the physics heightfield, navmesh bakes and foliage on it, and saving.

/** Heights that differ along x and z (a tilted, rippled surface), so an axis mix-up shows. */
function rolling(resolution: number, size: number): TerrainData {
  const d = new TerrainData('Rolling', resolution);
  const cell = size / resolution;
  for (let j = 0; j <= resolution; j++) {
    for (let i = 0; i <= resolution; i++) {
      const x = -size / 2 + i * cell, z = -size / 2 + j * cell;
      d.heights[j * (resolution + 1) + i] = 0.15 * x + 0.05 * z + Math.sin(x / 6) * Math.cos(z / 9) * 2;
    }
  }
  return d;
}

// ---- the file
const data = rolling(64, 128);
const back = decodeTerrain(encodeTerrain(data), 'Rolling');
eq('a terrain encodes to a file and back', [back.resolution, [...back.heights]], [64, [...data.heights]]);
throws('bytes that aren\'t a terrain are refused', () => decodeTerrain(new Uint8Array(40), 'x'), /not a terrain/);
throws('resolutions are whole chunks', () => new TerrainData('x', 100), /resolution/);

// ---- heights and the grid
const scene = new Scene();
const ground = scene.add(new GameObject('Ground'));
const terrain = ground.attachComponent(new Terrain({ data, size: 128 }));
ground.material = new Material('Grass');
scene.updateMatrices();
near('at a grid point, its height', terrain.heightAt(-64 + 10 * 2, -64 + 7 * 2), data.at(10, 7), 1e-5);
near('between them, on the triangle the point is in', terrain.heightAt(-64 + 10.5 * 2, -64 + 7.25 * 2), data.at(10, 7) + (data.at(11, 7) - data.at(10, 7)) * 0.5 + (data.at(11, 8) - data.at(11, 7)) * 0.25, 1e-5);
let rayOff = 0;
for (let k = 0; k < 200; k++) {
  const x = Math.sin(k * 1.7) * 60, z = Math.cos(k * 2.3) * 60;
  const t = terrain.raycastLocal([x + 7, 50, z - 5], [-7 / 60, -1, 5 / 60]);
  if (t === null) {
    rayOff++;
    continue;
  }
  const p = [x + 7 - (7 / 60) * t, 50 - t, z - 5 + (5 / 60) * t];
  if (Math.abs(p[1] - terrain.heightAt(p[0], p[2])) > 1e-3) rayOff++;
}
eq('a slanted ray lands on the surface the heights describe', rayOff, 0);
eq('a ray that misses the terrain finds nothing', [terrain.raycastLocal([200, 50, 0], [0, -1, 0]), terrain.raycastLocal([0, 50, 0], [0, 1, 0])], [null, null]);
const flatRay = terrain.raycastLocal([-80, 5, 3], [1, 0, 0]);
check('a level ray from the side hits the slope', flatRay !== null && Math.abs(terrain.heightAt(-80 + flatRay, 3) - 5) < 1e-3, `${flatRay}`);

// ---- chunks and their levels of detail
const fine = terrain.chunkMesh(0, 0, 0, false), coarse = terrain.chunkMesh(0, 0, 3, false);
eq('a chunk at full detail has a vertex per grid point; each level halves them per side', [fine.vertices.length / 8, coarse.vertices.length / 8], [(TERRAIN_CHUNK + 1) ** 2, (TERRAIN_CHUNK / 8 + 1) ** 2]);
const skirted = terrain.chunkMesh(0, 0, 0);
check('skirts hang below the edges', skirted.boundsMin[1] < fine.boundsMin[1] && skirted.indices.length === fine.indices.length + 4 * TERRAIN_CHUNK * 6);
// Each skirt triangle faces away from the chunk's middle (or it would be culled from outside, leaving cracks).
let inward = 0;
{
  const v = skirted.vertices, idx = skirted.indices, mid = [(skirted.boundsMin[0] + skirted.boundsMax[0]) / 2, (skirted.boundsMin[2] + skirted.boundsMax[2]) / 2];
  for (let k = fine.indices.length; k < idx.length; k += 3) {
    const p = [0, 1, 2].map((m) => [v[idx[k + m] * 8], v[idx[k + m] * 8 + 1], v[idx[k + m] * 8 + 2]]);
    const n = vec3.cross(vec3.sub(p[1] as never, p[0] as never), vec3.sub(p[2] as never, p[0] as never));
    const c = [(p[0][0] + p[1][0] + p[2][0]) / 3 - mid[0], (p[0][2] + p[1][2] + p[2][2]) / 3 - mid[1]];
    if (n[0] * c[0] + n[2] * c[1] <= 0) inward++;
  }
}
eq('…facing out', inward, 0);
// Neighbouring chunks share their edge points exactly.
const right = terrain.chunkMesh(1, 0, 0, false);
let seam = 0;
for (let j = 0; j <= TERRAIN_CHUNK; j++) {
  const a = (j * (TERRAIN_CHUNK + 1) + TERRAIN_CHUNK) * 8, b = j * (TERRAIN_CHUNK + 1) * 8;
  if (fine.vertices[a] !== right.vertices[b] || fine.vertices[a + 1] !== right.vertices[b + 1] || fine.vertices[a + 2] !== right.vertices[b + 2]) seam++;
}
eq('neighbouring chunks meet exactly', seam, 0);
const near0 = terrain.renderers([0, 20, 0]);
eq('a chunk renderer per chunk, drawn with the terrain\'s material (its layers; the object\'s material as one)', [near0.length, near0.every((r) => r.material === terrain.material() && r.material.terrain === terrain), terrain.drawLayers()[0].color], [4, true, [...ground.material!.baseColor.slice(0, 3)]]);
const levels = (eye: [number, number, number]) => terrain.renderers(eye).map((r) => Number(/L(\d)/.exec(r.mesh!.name)![1]));
eq('up close every chunk is at full detail', levels([0, 5, 0]), [0, 0, 0, 0]);
const far = levels([0, 5, 2000]);
check('far away they\'re coarse', far.every((l) => l === 3), far.join());
const atEdge = levels([0, 5, 64 + 32 + 64 * 1.05]);
const nudged = levels([0, 5, 64 + 32 + 64 * 0.98]);
eq('a little way back over a boundary keeps the level (no flicker)', nudged, atEdge);
ground.transform.position = [100, 2, 0];
scene.updateMatrices();
terrain.renderers([0, 5, 0]);
check('chunk renderers follow the object', near0[0].transform.worldMatrix[12] === 100 && near0[0].transform.worldMatrix[13] === 2);
ground.transform.position = [0, 0, 0];
scene.updateMatrices();

// ---- raycastScene finds it
ground.transform.rotation = quat.fromEulerDeg(0, 30, 0);
scene.updateMatrices();
const hit = raycastScene(scene, { origin: [5, 40, -3], dir: [0, -1, 0] });
const local = vec3.transformPoint(mat4.invert(ground.transform.worldMatrix)!, hit?.point ?? [0, 0, 0]);
check('raycastScene hits a turned terrain where its heights are', hit?.object === ground && Math.abs(hit.point[1] - terrain.heightAt(local[0], local[2])) < 1e-3, JSON.stringify(hit?.point));
ground.transform.rotation = [0, 0, 0, 1];
scene.updateMatrices();

// ---- physics: a heightfield collider where the heights are
await initPhysics();
ground.rigidBody = new RigidBody('static', { shape: 'terrain' });
scene.setRunning(true);
scene.update(1 / 60, 0, true);
let physicsOff = 0;
const probes: string[] = [];
for (const [x, z] of [[-40, -30], [35, -20], [-10, 45], [50, 50], [0, 0], [-55, 10]]) {
  const h = scene.physics.raycast([x, 60, z], [0, -1, 0]);
  const want = terrain.heightAt(x, z);
  if (!h || Math.abs(h.point[1] - want) > 0.02) physicsOff++;
  probes.push(`${x},${z}: ${h?.point[1].toFixed(3)} / ${want.toFixed(3)}`);
}
eq('the physics heightfield matches the heights (rows along z, columns along x)', physicsOff, 0);
if (physicsOff) console.log(probes.join('\n'));
const ball = scene.add(new GameObject('Ball'));
ball.mesh = createCube(0.5);
ball.transform.position = [20, 12, 10];
ball.rigidBody = new RigidBody('dynamic', { shape: 'sphere', radius: 0.5, friction: 1, angularDamping: 5 });
for (let i = 0; i < 360; i++) scene.update(1 / 60, 0, true);
check('a ball dropped on it comes to rest on the surface', ball.transform.position[1] - terrain.heightAt(ball.transform.position[0], ball.transform.position[2]) < 0.7 && ball.transform.position[1] > terrain.heightAt(ball.transform.position[0], ball.transform.position[2]),
  `${ball.transform.position.map((v) => v.toFixed(2))}`);
scene.setRunning(false);
scene.remove(ball);

// ---- navmesh bakes and foliage take its triangles
const nav = scene.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface({ maxSlope: 60 }));
check('a navmesh bakes over it', !!nav.bake() && (() => {
  const p = scene.navigation.samplePosition([10, terrain.heightAt(10, -10), -10], 0.5);
  return !!p && Math.abs(p[1] - terrain.heightAt(10, -10)) < 0.5;
})());
scene.remove(nav.gameObject);
const tuft = ground.add(new GameObject('Tuft'));
tuft.mesh = createCube(0.2);
tuft.material = new Material('tuft');
tuft.setActive(false);
const grass = ground.attachComponent(new Foliage({ source: 'Tuft', density: 0.5, maxSlope: 90 }));
const tufts = grass.instances();
let offSurface = 0;
for (let i = 0; i < tufts.count; i++) {
  const o = i * FOLIAGE_INSTANCE_FLOATS;
  if (Math.abs(tufts.data[o + 1] - terrain.heightAt(tufts.data[o], tufts.data[o + 2])) > 1e-3) offSurface++;
}
check('Foliage on the terrain\'s object scatters over it, on the surface', Math.abs(tufts.count - 128 * 128 * 0.5) < 128 * 128 * 0.5 * 0.05 && offSurface === 0, `${tufts.count}, ${offSurface} off`);
data.heights[0] += 1;
data.changed();
check('editing the heights scatters again', grass.instances() !== tufts);

// ---- sculpting
{
  const flat = new TerrainData('Flat', 128);
  const t = ground.attachComponent(new Terrain({ data: flat, size: 128 }));
  ground.detachComponent(terrain);
  t.renderers([0, 5, 0]);
  const meshesBefore = t.renderers([0, 5, 0]).map((r) => r.mesh);
  const region = t.sculpt(-40, -40, 6, 2, 'raise');
  check('raise lifts the middle most and leaves outside the brush alone', !!region && Math.abs(t.heightAt(-40, -40) - 2) < 1e-6 && t.heightAt(-40 + 6.5, -40) === 0 && t.heightAt(-40 + 3, -40) > 0 && t.heightAt(-40 + 3, -40) < 2);
  const meshesAfter = t.renderers([0, 5, 0]).map((r) => r.mesh);
  eq('only the chunk it touched is rebuilt', meshesAfter.map((m, k) => m !== meshesBefore[k]), [true, ...Array(15).fill(false)]);
  t.sculpt(-40, -40, 6, 1.5, 'lower');
  near('lower takes it down', t.heightAt(-40, -40), 0.5, 1e-6);
  const peak = t.heightAt(-40, -40);
  for (let k = 0; k < 20; k++) t.sculpt(-40, -40, 8, 1, 'smooth');
  check('smooth evens out the bump', t.heightAt(-40, -40) < peak * 0.7 && t.heightAt(-40, -40) > 0, `${t.heightAt(-40, -40)}`);
  for (let k = 0; k < 10; k++) t.sculpt(20, 20, 5, 1, 'flatten', 3);
  near('flatten brings the ground to the level', t.heightAt(20, 20), 3, 1e-3);
  eq('a brush off the terrain changes nothing', t.sculpt(500, 500, 4, 1, 'raise'), null);
  const v = flat.version;
  flat.changed();
  eq('an edit without a region rebuilds everything', flat.editsSince(v), [[0, 0, 128, 128]]);
  ground.detachComponent(t);
  ground.attachComponent(terrain, 0);
}

// ---- splat layers
{
  const d = new TerrainData('Splat', 64);
  check('unpainted data has no splat weights (all the first layer)', d.splat === null);
  const t = new Terrain({ data: d, size: 64 });
  const holder = scene.add(new GameObject('Splatted'));
  holder.attachComponent(t);
  holder.material = new Material('Base', { baseColor: [0.2, 0.6, 0.1, 1], roughness: 0.7 });
  eq('without layers the object\'s material is the one layer', t.drawLayers().map((l) => [l.color.map((c) => +c.toFixed(2)), l.tile, l.roughness]), [[[0.2, 0.6, 0.1], 4, 0.7]]);
  t.layers = [new TerrainLayer({ name: 'Grass', color: [0.2, 0.5, 0.1] }), new TerrainLayer({ name: 'Rock', color: [0.4, 0.4, 0.4], tile: 8 })];
  eq('with layers, those', t.drawLayers().map((l) => l.tile), [4, 8]);
  const region = t.paintSplat(10, 10, 6, 1, 1);
  const w = d.splat!;
  const at = (x: number, z: number) => {
    const i = Math.round((x + 32) / 1), j = Math.round((z + 32) / 1), o = (j * 65 + i) * 4;
    return [...w.subarray(o, o + 4)];
  };
  let sums = true;
  for (let k = 0; k < w.length; k += 4) if (w[k] + w[k + 1] + w[k + 2] + w[k + 3] !== 255) sums = false;
  check('painting a layer covers the middle with it, every point still summing to 255', !!region && at(10, 10)[1] === 255 && at(10, 10)[0] === 0 && at(-20, -20)[0] === 255 && sums, JSON.stringify([at(10, 10), at(13, 10), at(-20, -20)]));
  const edge = at(14, 10);
  check('…fading out toward the brush\'s edge', edge[1] > 0 && edge[1] < 255 && edge[0] + edge[1] === 255, JSON.stringify(edge));
  eq('the edit is in the splat log, not the heights\'', [d.splatVersion, d.version, d.splatEditsSince(0)!.length], [1, 0, 1]);
  const file = decodeTerrain(encodeTerrain(d), 'Splat');
  eq('the splat weights are saved in the file (version 2)', [...(file.splat ?? [])], [...w]);
  // A version 1 file (no splat flag) still reads.
  const v1 = encodeTerrain(new TerrainData('Old', 32));
  new DataView(v1.buffer).setUint32(4, 1, true);
  eq('a version 1 file still opens', decodeTerrain(v1, 'Old').resolution, 32);
  check('the terrain\'s material only equals itself', t.material().terrain === t && t.renderers([0, 5, 0]).every((r) => r.material === t.material()));
  const savedSplat = serializeScene(scene, []);
  const back = (savedSplat.objects.find((o) => o.name === 'Splatted') as never as { terrain: { layers: unknown } }).terrain.layers;
  eq('layers are saved with the scene', back, [{ name: 'Grass', color: [0.2, 0.5, 0.1], tile: 4, roughness: 0.9 }, { name: 'Rock', color: [0.4, 0.4, 0.4], tile: 8, roughness: 0.9 }]);
  const reloaded = new Scene();
  applySceneData(reloaded, savedSplat, { mesh: () => createCube(1), texture: () => null }, []);
  eq('…and loaded back', reloaded.findByName('Splatted')!.getComponent(Terrain)!.layers.map((l) => l.name), ['Grass', 'Rock']);
  scene.remove(holder);
}

// ---- saved and loaded
data.ref = { asset: 'terrain-asset', index: 0 };
const saved = serializeScene(scene, []);
eq('saved as its settings and a ref to its data', (saved.objects.find((o) => o.name === 'Ground') as never as { terrain: unknown }).terrain, { size: 128, textureScale: 4, data: { asset: 'terrain-asset', index: 0 } });
const loaded = new Scene();
const warnings: string[] = [];
applySceneData(loaded, saved, { mesh: () => createCube(1), texture: () => null, terrain: (ref) => ('asset' in ref && ref.asset === 'terrain-asset' ? data : null) }, warnings);
const t2 = loaded.findByName('Ground')!.getComponent(Terrain)!;
eq('…and loaded back', [t2.data === data, t2.size, warnings], [true, 128, []]);
const missing: string[] = [];
applySceneData(new Scene(), saved, { mesh: () => createCube(1), texture: () => null }, missing);
check('without its data it loads empty, with a warning', missing.some((w) => w.includes('terrain data not found')), missing.join('; '));
eq('clone() shares the data (an asset, like a mesh)', [terrain.clone().data === data, terrain.clone().size], [true, 128]);
