// Generates public/models/lanternfall.glb, the model kit the Lanternfall example project is built from. For now (the
// greybox) that's the valley's ground, cut into 128 m chunks from the heightfield in src/lanternfall/valley.ts, and a
// grass tuft. Ground chunks are in world coordinates under a "Ground" node at the origin; the tuft stands on y = 0.
// Run with: npm run generate:lanternfall-glb
import { join } from 'node:path';
import { GlbBuilder } from './glb.mjs';
import { importTS, root } from './example-project.mjs';

const out = join(root, 'public', 'models', 'lanternfall.glb');
const valley = await importTS(`export * from './src/lanternfall/valley.ts';`);

const glb = new GlbBuilder();
const pbr = (name, color, roughness, extra = {}) => ({
  name,
  pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0, roughnessFactor: roughness },
  ...extra,
});
const materials = [pbr('Valley Ground', [0.16, 0.2, 0.1], 0.95), pbr('Grass Blades', [0.22, 0.34, 0.12], 0.8, { doubleSided: true })];
const meshes = [];
const nodes = [];
function node(name, { geometry, material, children = [] } = {}) {
  const n = { name };
  if (geometry) {
    meshes.push(glb.addMesh(name, geometry, material));
    n.mesh = meshes.length - 1;
  }
  if (children.length) n.children = children;
  nodes.push(n);
  return nodes.length - 1;
}

// ---- the ground
const chunks = [];
for (let cz = 0; cz < valley.CHUNKS_Z; cz++) {
  for (let cx = 0; cx < valley.CHUNKS_X; cx++) chunks.push(node(`Ground ${cx} ${cz}`, { geometry: valley.groundChunk(cx, cz), material: 0 }));
}
const ground = node('Ground', { children: chunks });

// ---- a grass tuft: five tapering blades around the center, leaning out, each a double-sided quad
function tuft() {
  const positions = [], normals = [], uvs = [], indices = [];
  const blades = 5;
  for (let i = 0; i < blades; i++) {
    const a = (i / blades) * Math.PI * 2 + 0.4 * (i % 2);
    const c = Math.cos(a), s = Math.sin(a);
    const h = 0.45 + 0.12 * ((i * 7) % 3), w = 0.05, lean = 0.12;
    // Bottom pair across the blade (perpendicular to its lean), top pair narrower and pushed outwards.
    const px = -s, pz = c;
    const base = positions.length / 3;
    positions.push(-px * w, 0, -pz * w, px * w, 0, pz * w, px * w * 0.3 + c * lean, h, pz * w * 0.3 + s * lean, -px * w * 0.3 + c * lean, h, -pz * w * 0.3 + s * lean);
    // Facing outwards and up a little, so the blades catch the sky's light.
    const l = Math.hypot(c, 0.6, s);
    for (let k = 0; k < 4; k++) normals.push(c / l, 0.6 / l, s / l);
    uvs.push(0, 1, 1, 1, 1, 0, 0, 0);
    indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return { positions, normals, uvs, indices };
}
const grass = node('Grass Tuft', { geometry: tuft(), material: 1 });

const kit = node('Lanternfall Kit', { children: [ground, grass] });
const gltf = {
  asset: { version: '2.0', generator: 'messier-engine lanternfall kit generator' },
  scene: 0,
  scenes: [{ name: 'Lanternfall Kit', nodes: [kit] }],
  nodes,
  meshes,
  materials,
};
const size = glb.write(out, gltf);
console.log(`Wrote ${out} (${size} bytes)`);
