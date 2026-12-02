// Generates public/models/blob.glb: a glTF 2.0 binary asset exercising morph targets. A sphere ("Body") and a ring
// around it ("Belt", a second primitive of the same mesh) share two targets, "Squash" (flattened and widened) and
// "Spikes" (every other ring pushed out). The node's weights (0.25, 0) override the mesh's (0, 0). Two clips animate
// the weights: "Wobble" (linear, two seconds) and "Pop" (step keys).
// Run with: npm run generate:morph
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlbBuilder } from './glb.mjs';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'blob.glb');
const glb = new GlbBuilder();

const SEGMENTS = 24;
const RINGS = 16;
const RADIUS = 0.5;

/** A primitive's attributes and indices, with a function giving each target's offset for a vertex. */
function primitive(positions, normals, indices, offsets, material) {
  const targets = offsets.map((offset) => {
    const dp = [], dn = [];
    for (let v = 0; v < positions.length / 3; v++) {
      const [px, py, pz, nx, ny, nz] = offset(v, positions.slice(v * 3, v * 3 + 3), normals.slice(v * 3, v * 3 + 3));
      dp.push(px, py, pz);
      dn.push(nx, ny, nz);
    }
    return { POSITION: glb.addAccessor(dp, 'VEC3', 5126, true), NORMAL: glb.addAccessor(dn, 'VEC3', 5126) };
  });
  return {
    attributes: { POSITION: glb.addAccessor(positions, 'VEC3', 5126, true), NORMAL: glb.addAccessor(normals, 'VEC3', 5126) },
    indices: glb.addAccessor(indices, 'SCALAR', 5123),
    targets,
    material,
  };
}

// --- Body: a UV sphere.
const sphere = { positions: [], normals: [], indices: [], ring: [] };
for (let r = 0; r <= RINGS; r++) {
  const phi = (r / RINGS) * Math.PI;
  for (let s = 0; s <= SEGMENTS; s++) {
    const theta = (s / SEGMENTS) * Math.PI * 2;
    const n = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
    sphere.positions.push(...n.map((c) => c * RADIUS));
    sphere.normals.push(...n);
    sphere.ring.push(r);
  }
}
for (let r = 0; r < RINGS; r++) {
  for (let s = 0; s < SEGMENTS; s++) {
    const a = r * (SEGMENTS + 1) + s, b = a + SEGMENTS + 1;
    // Counter-clockwise seen from outside.
    sphere.indices.push(a, a + 1, b, a + 1, b + 1, b);
  }
}

// --- Belt: a band around the equator, a little wider than the sphere.
const belt = { positions: [], normals: [], indices: [] };
for (const y of [-0.06, 0.06]) {
  for (let s = 0; s <= SEGMENTS; s++) {
    const theta = (s / SEGMENTS) * Math.PI * 2;
    const cx = Math.cos(theta), cz = Math.sin(theta);
    belt.positions.push(cx * RADIUS * 1.04, y, cz * RADIUS * 1.04);
    belt.normals.push(cx, 0, cz);
  }
}
for (let s = 0; s < SEGMENTS; s++) {
  const a = s, b = s + SEGMENTS + 1;
  belt.indices.push(a, b, a + 1, a + 1, b, b + 1);
}

// Squash: half as tall, a third wider; normals tilt toward the poles (left alone on the belt, which stays vertical).
const squash = (_v, [x, y, z], [nx, ny, nz]) => [x * 0.35, -y * 0.5, z * 0.35, 0, ny * 0.3, 0];
const squashBelt = (_v, [x, , z]) => [x * 0.35, 0, z * 0.35, 0, 0, 0];
// Spikes: every other ring of the sphere pushed out along its normal; the belt follows the equator ring.
const spikes = (v, _p, [nx, ny, nz]) => (sphere.ring[v] % 2 === 0 ? [nx * 0.25, ny * 0.25, nz * 0.25, 0, 0, 0] : [0, 0, 0, 0, 0, 0]);
const spikesBelt = (_v, _p, [nx, , nz]) => [nx * 0.25, 0, nz * 0.25, 0, 0, 0];

const mesh = {
  name: 'Blob',
  weights: [0, 0],
  extras: { targetNames: ['Squash', 'Spikes'] },
  primitives: [
    primitive(sphere.positions, sphere.normals, sphere.indices, [squash, spikes], 0),
    primitive(belt.positions, belt.normals, belt.indices, [squashBelt, spikesBelt], 1),
  ],
};

// --- Animations: two weights per key.
const key = (values, type) => glb.addAccessor(values, type, 5126, false, null);
const times = (list) => glb.addAccessor(list, 'SCALAR', 5126, true, null);
const wobble = {
  name: 'Wobble',
  samplers: [{ input: times([0, 0.5, 1, 1.5, 2]), output: key([0, 0, 1, 0, 0, 0, 0, 1, 0, 0], 'SCALAR'), interpolation: 'LINEAR' }],
  channels: [{ sampler: 0, target: { node: 1, path: 'weights' } }],
};
const pop = {
  name: 'Pop',
  samplers: [{ input: times([0, 0.5, 1]), output: key([0, 0, 0, 1, 0, 0], 'SCALAR'), interpolation: 'STEP' }],
  channels: [{ sampler: 0, target: { node: 1, path: 'weights' } }],
};

const gltf = {
  asset: { version: '2.0', generator: 'messier-engine sample generator' },
  scene: 0,
  scenes: [{ name: 'Blob', nodes: [0] }],
  nodes: [
    { name: 'Blob', children: [1] },
    { name: 'Body', mesh: 0, weights: [0.25, 0], translation: [0, RADIUS, 0] },
  ],
  meshes: [mesh],
  animations: [wobble, pop],
  materials: [
    { name: 'Jelly', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.75, 0.45, 1], metallicFactor: 0, roughnessFactor: 0.3 } },
    { name: 'Belt', pbrMetallicRoughness: { baseColorFactor: [0.9, 0.7, 0.15, 1], metallicFactor: 0.8, roughnessFactor: 0.35 } },
  ],
};

const size = glb.write(out, gltf);
console.log(`Wrote ${out} (${size} bytes)`);
