// Generates public/models/tentacle.glb: a skinned glTF 2.0 binary asset exercising skins and animations. A tapered
// tube two units tall follows a chain of four joints (a vertex follows the two nearest by height), with three clips:
// "Sway" (linear rotations and a translation), "Curl" (cubic spline rotations) and "Pulse" (step scale keys).
// Run with: npm run generate:skinned
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlbBuilder } from './glb.mjs';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'tentacle.glb');
const glb = new GlbBuilder();

const HEIGHT = 2;
const BONES = 4;
const SPACING = HEIGHT / BONES;
const SIDES = 16;
const RINGS = 24;

// --- Geometry: rings from the bottom (radius 0.22) to the tip (0.03), each vertex weighted to its nearest joints.
const positions = [], normals = [], uvs = [], joints = [], weights = [], indices = [];
for (let r = 0; r <= RINGS; r++) {
  const y = (r / RINGS) * HEIGHT;
  const radius = 0.22 + (0.03 - 0.22) * (r / RINGS);
  // The radius shrinks with height: tilt the normals up by the slope.
  const slope = (0.22 - 0.03) / HEIGHT;
  const f = Math.min(y / SPACING, BONES - 1);
  const i = Math.min(Math.floor(f), BONES - 2);
  const w = Math.min(1, f - i);
  for (let s = 0; s <= SIDES; s++) {
    const a = (s / SIDES) * Math.PI * 2;
    const cx = Math.cos(a), cz = Math.sin(a);
    positions.push(cx * radius, y, cz * radius);
    const l = Math.hypot(1, slope);
    normals.push(cx / l, slope / l, cz / l);
    uvs.push(s / SIDES, 1 - r / RINGS);
    joints.push(i, i + 1, 0, 0);
    weights.push(1 - w, w, 0, 0);
  }
}
for (let r = 0; r < RINGS; r++) {
  for (let s = 0; s < SIDES; s++) {
    const a = r * (SIDES + 1) + s, b = a + SIDES + 1;
    // Counter-clockwise seen from outside.
    indices.push(a, b, a + 1, a + 1, b, b + 1);
  }
}

const mesh = {
  name: 'TentacleBody',
  primitives: [{
    attributes: {
      POSITION: glb.addAccessor(positions, 'VEC3', 5126, true),
      NORMAL: glb.addAccessor(normals, 'VEC3', 5126),
      TEXCOORD_0: glb.addAccessor(uvs, 'VEC2', 5126),
      JOINTS_0: glb.addAccessor(joints, 'VEC4', 5123, false, 34962),
      WEIGHTS_0: glb.addAccessor(weights, 'VEC4', 5126),
    },
    indices: glb.addAccessor(indices, 'SCALAR', 5123),
    material: 0,
  }],
};

// --- Skeleton: Bone0 at the base, each next one SPACING above its parent. Bind pose: joint j at height j × SPACING.
const BONE_NODE = 3;
const inverseBind = [];
for (let j = 0; j < BONES; j++) inverseBind.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -j * SPACING, 0, 1);
const skin = { name: 'TentacleSkin', joints: Array.from({ length: BONES }, (_, j) => BONE_NODE + j), skeleton: BONE_NODE, inverseBindMatrices: glb.addAccessor(inverseBind, 'MAT4', 5126, false, null) };

// --- Animations
const key = (values, type) => glb.addAccessor(values, type, 5126, false, null);
const times = (list) => glb.addAccessor(list, 'SCALAR', 5126, true, null);
const rotZ = (rad) => [0, 0, Math.sin(rad / 2), Math.cos(rad / 2)];
const rotX = (rad) => [Math.sin(rad / 2), 0, 0, Math.cos(rad / 2)];

// Sway: each joint bends around Z, a little behind the one below it, and the base bobs. Two seconds, looping.
const swayTimes = Array.from({ length: 9 }, (_, k) => k * 0.25);
const sway = { name: 'Sway', samplers: [], channels: [] };
const swayInput = times(swayTimes);
for (let j = 1; j < BONES; j++) {
  const values = swayTimes.flatMap((t) => rotZ(0.35 * Math.sin(Math.PI * t - j * 0.6)));
  sway.samplers.push({ input: swayInput, output: key(values, 'VEC4'), interpolation: 'LINEAR' });
  sway.channels.push({ sampler: sway.samplers.length - 1, target: { node: BONE_NODE + j, path: 'rotation' } });
}
sway.samplers.push({ input: swayInput, output: key(swayTimes.flatMap((t) => [0, 0.05 * Math.sin(Math.PI * 2 * t), 0]), 'VEC3'), interpolation: 'LINEAR' });
sway.channels.push({ sampler: sway.samplers.length - 1, target: { node: BONE_NODE, path: 'translation' } });

// Curl: the upper joints roll forward around X and back, as cubic splines (in-tangent, value, out-tangent per key).
const curl = { name: 'Curl', samplers: [], channels: [] };
const curlInput = times([0, 1, 2]);
for (let j = 1; j < BONES; j++) {
  const zero = [0, 0, 0, 0];
  const values = [...zero, ...rotX(0), ...zero, ...zero, ...rotX(0.5), ...zero, ...zero, ...rotX(0), ...zero];
  curl.samplers.push({ input: curlInput, output: key(values, 'VEC4'), interpolation: 'CUBICSPLINE' });
  curl.channels.push({ sampler: curl.samplers.length - 1, target: { node: BONE_NODE + j, path: 'rotation' } });
}

// Pulse: the tip swells and shrinks in steps.
const pulse = {
  name: 'Pulse',
  samplers: [{ input: times([0, 0.5, 1]), output: key([1, 1, 1, 1.6, 1.6, 1.6, 1, 1, 1], 'VEC3'), interpolation: 'STEP' }],
  channels: [{ sampler: 0, target: { node: BONE_NODE + BONES - 1, path: 'scale' } }],
};

const gltf = {
  asset: { version: '2.0', generator: 'messier-engine sample generator' },
  scene: 0,
  scenes: [{ name: 'Tentacle', nodes: [0] }],
  nodes: [
    { name: 'Tentacle', children: [1, 2] },
    { name: 'Body', mesh: 0, skin: 0 },
    { name: 'Armature', children: [BONE_NODE] },
    ...Array.from({ length: BONES }, (_, j) => ({
      name: `Bone${j}`,
      translation: [0, j === 0 ? 0 : SPACING, 0],
      ...(j < BONES - 1 ? { children: [BONE_NODE + j + 1] } : {}),
    })),
  ],
  meshes: [mesh],
  skins: [skin],
  animations: [sway, curl, pulse],
  materials: [{ name: 'Skin', pbrMetallicRoughness: { baseColorFactor: [0.55, 0.18, 0.42, 1], metallicFactor: 0, roughnessFactor: 0.45 } }],
};

const size = glb.write(out, gltf);
console.log(`Wrote ${out} (${size} bytes)`);
