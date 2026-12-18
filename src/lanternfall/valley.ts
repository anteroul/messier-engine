// The shape of Lanternfall's valley: a seeded heightfield on a regular grid, shared by the kit generator
// (scripts/generate-lanternfall-glb.mjs, which turns it into the ground chunks of lanternfall.glb) and the scene
// builder (which stands lanterns and grass on it). Plain math, no engine imports, so both can run it.
//
// The valley runs along X. A river winds down its middle at y ≈ −2; north of it (+Z) the hillside climbs about 300 m
// to the shrine ridge, south of it (−Z) rice terraces step up the other side. Heights are sampled at the grid's
// points, and `groundHeight()` interpolates them the way the ground mesh's triangles do, so what stands on it sits on
// the drawn surface.

/** Grid spacing, in meters. */
export const CELL = 8;
/** Cells per ground chunk, each way: a chunk is CHUNK × CELL = 128 m square. */
export const CHUNK = 16;
/** Chunks along X and Z. */
export const CHUNKS_X = 12;
export const CHUNKS_Z = 8;
/** The valley's half sizes: it covers −HALF_X … HALF_X by −HALF_Z … HALF_Z. */
export const HALF_X = (CHUNKS_X * CHUNK * CELL) / 2;
export const HALF_Z = (CHUNKS_Z * CHUNK * CELL) / 2;
/** Grid points along X and Z. */
export const POINTS_X = CHUNKS_X * CHUNK + 1;
export const POINTS_Z = CHUNKS_Z * CHUNK + 1;
/** The river's water surface. */
export const WATER_LEVEL = -1;
/** Where the shrine's plateau starts (z) and its height. */
export const SHRINE_Z = 400;

/** The river's center line: its z at `x`. */
export function riverZ(x: number): number {
  return 50 * Math.sin(x / 170) + 22 * Math.sin(x / 61 + 1);
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** A deterministic hash of a lattice point to 0…1. */
function hash(ix: number, iz: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Smooth value noise in −1…1, with features about `scale` meters across. */
function noise(x: number, z: number, scale: number, seed: number): number {
  const fx = x / scale, fz = z / scale;
  const ix = Math.floor(fx), iz = Math.floor(fz);
  const tx = fx - ix, tz = fz - iz;
  const sx = tx * tx * (3 - 2 * tx), sz = tz * tz * (3 - 2 * tz);
  const a = hash(ix, iz, seed), b = hash(ix + 1, iz, seed), c = hash(ix, iz + 1, seed), d = hash(ix + 1, iz + 1, seed);
  return (a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz) * 2 - 1;
}

/** Whether (x, z) is on the terraced side, where the slope is cut into steps. */
export function onTerraces(x: number, z: number): boolean {
  return z < riverZ(x) && x > -520 && x < 320;
}

/** The terrain's height at any point (the smooth field the grid samples). */
export function fieldHeight(x: number, z: number): number {
  const d = z - riverZ(x);
  // Bumps only upward, so the floor never dips under the river's surface away from the channel.
  const rough = 2 * (noise(x, z, 60, 1) + 1) + 0.6 * (noise(x, z, 17, 2) + 1);
  // The river's channel, then a flat-ish valley floor.
  const channel = -3 * (1 - smoothstep(6, 16, Math.abs(d)));
  if (d >= 0) {
    // North: the hillside up to the shrine ridge, highest behind the shrine (x ≈ 0).
    const top = 300 - 60 * smoothstep(0, HALF_X, Math.abs(x));
    const hill = top * smoothstep(70, SHRINE_Z - riverZ(x) * 0.2, d);
    return channel + hill + rough * smoothstep(20, 60, d) * (1 - smoothstep(SHRINE_Z - 40, SHRINE_Z, z));
  }
  // South: a gentler slope, cut into terraces 3 m high where the paddies are.
  const slope = 140 * smoothstep(60, 470, -d);
  const blend = smoothstep(-560, -500, x) * (1 - smoothstep(300, 360, x));
  const steps = Math.floor(slope / 3) * 3 + (slope % 3) * 0.12;
  return channel + slope + (steps - slope) * blend + rough * (1 - blend * 0.8) * smoothstep(20, 60, -d);
}

let grid: Float32Array | null = null;

/** The heights at the grid's points, row by row along X (index `iz * POINTS_X + ix`). */
export function gridHeights(): Float32Array {
  if (grid) return grid;
  grid = new Float32Array(POINTS_X * POINTS_Z);
  for (let iz = 0; iz < POINTS_Z; iz++) {
    for (let ix = 0; ix < POINTS_X; ix++) grid[iz * POINTS_X + ix] = fieldHeight(ix * CELL - HALF_X, iz * CELL - HALF_Z);
  }
  return grid;
}

/**
 * The ground's height at (x, z) as the ground mesh draws it: each cell is split into two triangles along the diagonal
 * from its (−x, −z) corner to its (+x, +z) corner, as `groundChunk()` triangulates.
 */
export function groundHeight(x: number, z: number): number {
  const h = gridHeights();
  const fx = Math.min(POINTS_X - 1.0001, Math.max(0, (x + HALF_X) / CELL));
  const fz = Math.min(POINTS_Z - 1.0001, Math.max(0, (z + HALF_Z) / CELL));
  const ix = Math.floor(fx), iz = Math.floor(fz);
  const tx = fx - ix, tz = fz - iz;
  const at = (dx: number, dz: number) => h[(iz + dz) * POINTS_X + ix + dx];
  const h00 = at(0, 0), h11 = at(1, 1);
  return tx >= tz ? h00 + (at(1, 0) - h00) * tx + (h11 - at(1, 0)) * tz : h00 + (at(0, 1) - h00) * tz + (h11 - at(0, 1)) * tx;
}

/** A ground chunk's geometry, in world coordinates: positions, normals (from the field's slope), uvs, indices. */
export function groundChunk(cx: number, cz: number): { positions: number[]; normals: number[]; uvs: number[]; indices: number[] } {
  const h = gridHeights();
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const height = (ix: number, iz: number) => h[Math.min(POINTS_Z - 1, Math.max(0, iz)) * POINTS_X + Math.min(POINTS_X - 1, Math.max(0, ix))];
  for (let j = 0; j <= CHUNK; j++) {
    for (let i = 0; i <= CHUNK; i++) {
      const ix = cx * CHUNK + i, iz = cz * CHUNK + j;
      positions.push(ix * CELL - HALF_X, height(ix, iz), iz * CELL - HALF_Z);
      // Central differences across chunk borders too, so neighbouring chunks shade seamlessly.
      const nx = height(ix - 1, iz) - height(ix + 1, iz), nz = height(ix, iz - 1) - height(ix, iz + 1), ny = 2 * CELL;
      const l = Math.hypot(nx, ny, nz);
      normals.push(nx / l, ny / l, nz / l);
      uvs.push(ix / 4, iz / 4);
    }
  }
  const row = CHUNK + 1;
  for (let j = 0; j < CHUNK; j++) {
    for (let i = 0; i < CHUNK; i++) {
      const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
      // Counterclockwise seen from above (+Y), split along a–d as groundHeight() assumes.
      indices.push(a, d, b, a, c, d);
    }
  }
  return { positions, normals, uvs, indices };
}
