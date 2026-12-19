import { TERRAIN_LAYERS, Terrain, TerrainData } from '../../engine/terrain';

// The shape of Lanternfall's valley: a seeded heightfield turned into a terrain (TERRAIN_RESOLUTION cells over
// TERRAIN_SIZE meters, centered on the origin) with its splat layers painted by rule: grass, the terraces' mud, rock on
// steep ground, the shrine's stone. The builder stands lanterns on it with `groundHeight()`, which reads the terrain as it
// draws, so they sit on the drawn surface.
//
// The valley runs along X. A river winds down its middle at y ≈ −2; north of it (+Z) the hillside climbs about 300 m
// to the shrine ridge, south of it (−Z) rice terraces step up the other side.

/** The valley's half sizes: where its lanterns and the flight go, −HALF_X … HALF_X by −HALF_Z … HALF_Z. */
export const HALF_X = 768;
export const HALF_Z = 512;
/** The terrain: square, a little past the valley's ends. */
export const TERRAIN_SIZE = 1536;
export const TERRAIN_RESOLUTION = 256;
/** The river's water surface. */
export const WATER_LEVEL = -1;
/** Where the shrine's plateau starts (z). */
export const SHRINE_Z = 400;
/** The splat layers, in order. */
export const LAYERS = ['Grass', 'Terraces', 'Rock', 'Shrine Stone'] as const;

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

let valley: TerrainData | null = null;

/** The valley as terrain data: heights from fieldHeight() at the grid's points, and the layers' weights by rule. */
export function valleyTerrain(): TerrainData {
  if (valley) return valley;
  const n = TERRAIN_RESOLUTION, cell = TERRAIN_SIZE / n, half = TERRAIN_SIZE / 2;
  const d = new TerrainData('Valley', n);
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) d.heights[j * (n + 1) + i] = fieldHeight(-half + i * cell, -half + j * cell);
  const w = d.splatWeights();
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = -half + i * cell, z = -half + j * cell;
      // Slope from the neighbouring points: 0 level, 1 at 45°.
      const sx = (d.at(i + 1, j) - d.at(i - 1, j)) / (2 * cell), sz = (d.at(i, j + 1) - d.at(i, j - 1)) / (2 * cell);
      const slope = Math.hypot(sx, sz);
      const rock = smoothstep(0.45, 0.8, slope);
      const stone = (1 - smoothstep(60, 90, Math.abs(x))) * smoothstep(SHRINE_Z - 10, SHRINE_Z + 10, z);
      const terrace = onTerraces(x, z) && z < riverZ(x) - 40 ? 1 : 0;
      const weights = [1, terrace, rock, stone];
      // Later layers cover earlier ones.
      for (let k = 1; k < TERRAIN_LAYERS; k++) for (let m = 0; m < k; m++) weights[m] *= 1 - weights[k];
      const sum = weights.reduce((a, b) => a + b, 0) || 1;
      const o = (j * (n + 1) + i) * TERRAIN_LAYERS;
      let left = 255;
      for (let k = 0; k < TERRAIN_LAYERS; k++) {
        const v = k === TERRAIN_LAYERS - 1 ? left : Math.round((weights[k] / sum) * 255);
        w[o + k] = Math.min(left, v);
        left -= w[o + k];
      }
    }
  }
  valley = d;
  return d;
}

let reader: Terrain | null = null;

/** The ground's height at (x, z), as the terrain's full-detail triangles have it. */
export function groundHeight(x: number, z: number): number {
  reader ??= new Terrain({ data: valleyTerrain(), size: TERRAIN_SIZE });
  return reader.heightAt(x, z);
}
