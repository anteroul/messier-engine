// Generates public/models/outpost.glb, the model kit the Outpost example project (a first-person shooter) is built from:
// a rifle, a hover drone, a crate, an explosive barrel, a wall panel, a medkit, an ammo box and a drone pad. Each part
// is a top-level node; parts made of several materials have a child node per material, and empty nodes mark muzzles.
// Props stand on y = 0, so a prefab placed at ground height sits on the ground. Run with: npm run generate:outpost-glb
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlbBuilder, box, png } from './glb.mjs';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'outpost.glb');

// --- Geometry ---------------------------------------------------------------
/** Moves (and scales) a geometry: p' = p · scale + offset. */
function place(geo, offset, scale = [1, 1, 1]) {
  const positions = geo.positions.map((v, i) => v * scale[i % 3] + offset[i % 3]);
  // Non-uniform scales bend normals by the inverse scale.
  const normals = [];
  for (let i = 0; i < geo.normals.length; i += 3) {
    const n = [geo.normals[i] / scale[0], geo.normals[i + 1] / scale[1], geo.normals[i + 2] / scale[2]];
    const l = Math.hypot(...n) || 1;
    normals.push(n[0] / l, n[1] / l, n[2] / l);
  }
  return { positions, normals, uvs: geo.uvs.slice(), indices: geo.indices.slice() };
}

/** One geometry from several. */
function merge(...geos) {
  const m = { positions: [], normals: [], uvs: [], indices: [] };
  for (const g of geos) {
    const base = m.positions.length / 3;
    m.positions.push(...g.positions);
    m.normals.push(...g.normals);
    m.uvs.push(...g.uvs);
    m.indices.push(...g.indices.map((i) => i + base));
  }
  return m;
}

/** A capped cylinder along Y, centred on the origin. */
function cylinder(r, h, segments = 24) {
  const positions = [], normals = [], uvs = [], indices = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    positions.push(c * r, -h / 2, s * r, c * r, h / 2, s * r);
    normals.push(c, 0, s, c, 0, s);
    uvs.push(i / segments, 1, i / segments, 0);
  }
  for (let i = 0; i < segments; i++) {
    const a = i * 2;
    indices.push(a, a + 1, a + 3, a, a + 3, a + 2);
  }
  for (const y of [-1, 1]) {
    const center = positions.length / 3;
    positions.push(0, (y * h) / 2, 0);
    normals.push(0, y, 0);
    uvs.push(0.5, 0.5);
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
      positions.push(c * r, (y * h) / 2, s * r);
      normals.push(0, y, 0);
      uvs.push(0.5 + c / 2, 0.5 + s / 2);
    }
    for (let i = 0; i < segments; i++) {
      if (y > 0) indices.push(center, center + i + 2, center + i + 1);
      else indices.push(center, center + i + 1, center + i + 2);
    }
  }
  return { positions, normals, uvs, indices };
}

/** A cylinder along Z (barrels of guns), centred on the origin. */
function tube(r, length, segments = 16) {
  const c = cylinder(r, length, segments);
  const swap = (a) => {
    const o = [];
    for (let i = 0; i < a.length; i += 3) o.push(a[i], -a[i + 2], a[i + 1]);
    return o;
  };
  return { ...c, positions: swap(c.positions), normals: swap(c.normals) };
}

/** A UV sphere, centred on the origin. */
function sphere(r, segments = 24, rings = 16) {
  const positions = [], normals = [], uvs = [], indices = [];
  for (let y = 0; y <= rings; y++) {
    const v = y / rings, phi = v * Math.PI;
    for (let x = 0; x <= segments; x++) {
      const u = x / segments, theta = u * Math.PI * 2;
      const n = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
      positions.push(n[0] * r, n[1] * r, n[2] * r);
      normals.push(...n);
      uvs.push(u, v);
    }
  }
  for (let y = 0; y < rings; y++) {
    for (let x = 0; x < segments; x++) {
      const a = y * (segments + 1) + x, b = a + segments + 1;
      indices.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  return { positions, normals, uvs, indices };
}

// --- Textures ---------------------------------------------------------------
const SIZE = 128;
/** Deterministic value in 0…1 for integer coordinates. */
function hash(...v) {
  let h = 2166136261;
  for (const x of v) h = Math.imul(h ^ (x | 0), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}
const byte = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255);

// Crate: a frame of boards around diagonal planks.
const crateImage = png(SIZE, SIZE, (x, y) => {
  const frame = x < 14 || x >= SIZE - 14 || y < 14 || y >= SIZE - 14;
  const diagonal = Math.abs(x - y) < 10 || Math.abs(x + y - SIZE) < 10;
  const plank = frame ? Math.floor((x < 14 || x >= SIZE - 14 ? y : x) / 32) : Math.floor((x + y) / 22);
  const seam = frame ? x === 14 || x === SIZE - 15 || y === 14 || y === SIZE - 15 : (x + y) % 22 === 0;
  const grain = 0.88 + 0.12 * Math.sin(((frame ? x + y * 0.1 : x - y) + hash(plank) * 40) * 0.6) * hash(x >> 2, y >> 2, plank);
  const tone = (frame || diagonal ? 0.78 : 0.62) * grain * (0.9 + 0.1 * hash(plank, 7)) * (seam ? 0.45 : 1);
  return [byte(0.75 * tone), byte(0.52 * tone), byte(0.3 * tone), 255];
});

// Wall: concrete panels with seams, bolts and a hazard stripe along the foot.
const wallImage = png(SIZE, SIZE, (x, y) => {
  const seam = x % 64 < 2 || y % 64 < 2;
  const bolt = Math.hypot((x % 64) - 8, (y % 64) - 8) < 3;
  const stripe = y >= SIZE - 18;
  if (stripe) return Math.floor((x + y) / 12) % 2 ? [byte(0.9), byte(0.65), byte(0.08), 255] : [20, 20, 22, 255];
  const n = 0.85 + 0.15 * hash(x >> 1, y >> 1) * hash(x >> 3, y >> 3, 9);
  const v = seam ? 0.22 : bolt ? 0.75 : 0.5 * n;
  return [byte(v * 0.95), byte(v * 0.97), byte(v), 255];
});

// --- The kit ----------------------------------------------------------------
const glb = new GlbBuilder();
const images = [
  { name: 'crate.png', bufferView: glb.addView(crateImage), mimeType: 'image/png' },
  { name: 'wall.png', bufferView: glb.addView(wallImage), mimeType: 'image/png' },
];
const textures = images.map((_, i) => ({ source: i, sampler: 0 }));

const pbr = (name, color, metallic, roughness, extra = {}) => ({
  name,
  pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: metallic, roughnessFactor: roughness, ...extra },
});
const glowing = (name, color, strength) => ({
  ...pbr(name, [0, 0, 0], 0, 1),
  emissiveFactor: color,
  extensions: { KHR_materials_emissive_strength: { emissiveStrength: strength } },
});
const materials = [];
const M = {};
for (const m of [
  pbr('Gunmetal', [0.06, 0.065, 0.07], 1, 0.35),
  pbr('Polymer', [0.03, 0.03, 0.035], 0, 0.7),
  glowing('Sight', [0.2, 1, 0.85], 1.2),
  pbr('Drone Shell', [0.75, 0.77, 0.8], 0.8, 0.3),
  glowing('Drone Eye', [1, 0.12, 0.05], 4),
  pbr('Rotor', [0.1, 0.1, 0.11], 0.4, 0.5),
  { ...pbr('Crate Wood', [1, 1, 1], 0, 0.8), pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.8 } },
  pbr('Barrel Red', [0.6, 0.06, 0.03], 0.5, 0.45),
  glowing('Hazard Band', [1, 0.6, 0.05], 1.5),
  { ...pbr('Wall Concrete', [1, 1, 1], 0, 0.9), pbrMetallicRoughness: { baseColorTexture: { index: 1 }, metallicFactor: 0, roughnessFactor: 0.9 } },
  pbr('Medkit White', [0.85, 0.87, 0.88], 0, 0.4),
  glowing('Medkit Cross', [1, 0.1, 0.12], 2),
  pbr('Ammo Olive', [0.2, 0.24, 0.12], 0.2, 0.6),
  pbr('Brass', [1, 0.7, 0.3], 1, 0.3),
  pbr('Pad Steel', [0.2, 0.21, 0.23], 0.9, 0.4),
  glowing('Pad Light', [1, 0.25, 0.1], 2),
]) {
  M[m.name] = materials.length;
  materials.push(m);
}

const meshes = [];
const nodes = [];
/** A node; `mesh` is [geometry, material name]. Returns its index. */
function node(name, { mesh, translation, children = [] } = {}) {
  const n = { name };
  if (mesh) {
    meshes.push(glb.addMesh(name, mesh[0], M[mesh[1]]));
    n.mesh = meshes.length - 1;
  }
  if (translation) n.translation = translation;
  if (children.length) n.children = children;
  nodes.push(n);
  return nodes.length - 1;
}

// The rifle points along −Z; its origin is the grip, where the hand holds it.
const rifle = node('Rifle', {
  children: [
    node('Rifle Body', {
      mesh: [merge(
        place(box(1, 1, 1), [0, 0.05, -0.2], [0.07, 0.11, 0.55]), // receiver
        place(tube(0.018, 0.4), [0, 0.07, -0.65]), // barrel
        place(tube(0.03, 0.08), [0, 0.07, -0.85]), // muzzle brake
        place(box(1, 1, 1), [0, 0.0, -0.42], [0.075, 0.07, 0.2]), // handguard
      ), 'Gunmetal'],
    }),
    node('Rifle Stock', {
      mesh: [merge(
        place(box(1, 1, 1), [0, -0.06, 0.02], [0.05, 0.14, 0.06]), // grip
        place(box(1, 1, 1), [0, 0.02, 0.2], [0.055, 0.1, 0.25]), // stock
        place(box(1, 1, 1), [0, -0.08, -0.18], [0.045, 0.16, 0.07]), // magazine
      ), 'Polymer'],
    }),
    node('Rifle Sight', { mesh: [merge(place(tube(0.022, 0.12), [0, 0.15, -0.2]), place(box(1, 1, 1), [0, 0.12, -0.2], [0.02, 0.04, 0.04])), 'Sight'] }),
    node('Rifle Muzzle', { translation: [0, 0.07, -0.9] }),
  ],
});

// The drone faces −Z (its eye), so lookAt() aims it.
const drone = node('Drone', {
  children: [
    node('Drone Shell', {
      mesh: [merge(
        place(sphere(1), [0, 0, 0], [0.42, 0.3, 0.42]),
        place(box(1, 1, 1), [0, 0.02, 0], [1.3, 0.06, 0.12]), // arms
        place(box(1, 1, 1), [0, -0.22, -0.12], [0.08, 0.12, 0.22]), // gun mount
      ), 'Drone Shell'],
    }),
    node('Drone Eye', { mesh: [place(sphere(0.1, 16, 10), [0, 0.02, -0.38]), 'Drone Eye'] }),
    node('Drone Gun', { mesh: [place(tube(0.03, 0.3), [0, -0.26, -0.3]), 'Gunmetal'] }),
    node('Drone Rotor L', { translation: [-0.65, 0.08, 0], mesh: [cylinder(0.24, 0.02, 20), 'Rotor'] }),
    node('Drone Rotor R', { translation: [0.65, 0.08, 0], mesh: [cylinder(0.24, 0.02, 20), 'Rotor'] }),
    node('Drone Muzzle', { translation: [0, -0.26, -0.48] }),
  ],
});

const crate = node('Crate', { mesh: [place(box(1, 1, 1), [0, 0.5, 0]), 'Crate Wood'] });

const barrel = node('Barrel', {
  children: [
    node('Barrel Body', { mesh: [place(cylinder(0.38, 1.1, 24), [0, 0.55, 0]), 'Barrel Red'] }),
    node('Barrel Bands', {
      mesh: [merge(place(cylinder(0.39, 0.08, 24), [0, 0.3, 0]), place(cylinder(0.39, 0.08, 24), [0, 0.8, 0])), 'Hazard Band'],
    }),
  ],
});

const wall = node('Wall', { mesh: [place(box(1, 1, 1), [0, 1.5, 0], [4, 3, 0.4]), 'Wall Concrete'] });

const medkit = node('Medkit', {
  children: [
    node('Medkit Case', { mesh: [place(box(1, 1, 1), [0, 0.15, 0], [0.55, 0.3, 0.4]), 'Medkit White'] }),
    node('Medkit Cross', {
      mesh: [merge(place(box(1, 1, 1), [0, 0.305, 0], [0.26, 0.02, 0.08]), place(box(1, 1, 1), [0, 0.305, 0], [0.08, 0.02, 0.26])), 'Medkit Cross'],
    }),
  ],
});

const rounds = [];
for (let i = 0; i < 4; i++) rounds.push(place(cylinder(0.025, 0.12, 10), [-0.12 + i * 0.08, 0.31, 0]));
const ammo = node('Ammo Box', {
  children: [
    node('Ammo Case', { mesh: [place(box(1, 1, 1), [0, 0.13, 0], [0.5, 0.26, 0.3]), 'Ammo Olive'] }),
    node('Ammo Rounds', { mesh: [merge(...rounds), 'Brass'] }),
  ],
});

const pad = node('Drone Pad', {
  children: [
    node('Pad Base', { mesh: [place(cylinder(1.2, 0.12, 32), [0, 0.06, 0]), 'Pad Steel'] }),
    node('Pad Ring', { mesh: [place(cylinder(0.9, 0.02, 32), [0, 0.13, 0]), 'Pad Light'] }),
  ],
});

// Parts side by side, so the model also reads as a catalogue when it's opened as is.
const parts = [rifle, drone, crate, barrel, wall, medkit, ammo, pad];
parts.forEach((p, i) => {
  nodes[p].translation = [(i - parts.length / 2) * 2.5, nodes[p].translation?.[1] ?? 0, 0];
});
const root = nodes.length;
nodes.push({ name: 'Outpost Kit', children: parts });

const gltf = {
  asset: { version: '2.0', generator: 'messier-engine outpost kit generator' },
  extensionsUsed: ['KHR_materials_emissive_strength'],
  scene: 0,
  scenes: [{ name: 'Outpost Kit', nodes: [root] }],
  nodes,
  meshes,
  materials,
  textures,
  samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
  images,
};
const size = glb.write(out, gltf);
console.log(`Wrote ${out} (${size} bytes)`);
