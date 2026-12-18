// Clustered forward lighting: the view is cut into a grid of clusters (CLUSTER_X × CLUSTER_Y tiles across the screen,
// CLUSTER_Z slices in depth, logarithmic between the near and far planes), and each cluster lists the point and spot
// lights whose range reaches into it. The mesh shader then loops over its pixel's cluster only, not over every light.
//
// This module is the grid's math and a CPU reference of the assignment, without the GPU: the renderer uploads the
// clusters' boxes from here and runs the same test in the `light clustering` compute pass (shaders/clusters.wgsl),
// and the tests compare the two. Directional lights stay out of the grid: they light every pixel, so the shader loops
// over them first, as before.
//
// The lists' buffer (`clusterLights` in WGSL) starts with an offset and a count per cluster (CLUSTER_HEADER entries),
// followed by one shared list of light indices that the clusters take room in (CLUSTER_ENTRIES of them): a cluster's
// lights are at CLUSTER_HEADER + offset … + count, in ascending light order. Clusters take only the room they need, so
// a crowded one (many small lights far away) loses none. Only when the whole list runs out are the clusters that
// asked last cut short; the GPU hands out room in no fixed order, so which ones those are may change between frames.

import type { Mat4 } from './math';

export const CLUSTER_X = 16;
export const CLUSTER_Y = 9;
export const CLUSTER_Z = 24;
export const CLUSTER_COUNT = CLUSTER_X * CLUSTER_Y * CLUSTER_Z;
/** Entries before the shared list: an offset and a count per cluster. */
export const CLUSTER_HEADER = CLUSTER_COUNT * 2;
/** Light indices the clusters share: about 150 per cluster on average, 2 MB. */
export const CLUSTER_ENTRIES = 1 << 19;
/** u32 entries of the lists' buffer. */
export const CLUSTER_LIST_ENTRIES = CLUSTER_HEADER + CLUSTER_ENTRIES;

/** The grid's constants as WGSL, prepended to the shaders that use it, so they can't drift from these. */
export const CLUSTER_WGSL = `const CLUSTER_X = ${CLUSTER_X}u;
const CLUSTER_Y = ${CLUSTER_Y}u;
const CLUSTER_Z = ${CLUSTER_Z}u;
const CLUSTER_COUNT = ${CLUSTER_COUNT}u;
const CLUSTER_HEADER = ${CLUSTER_HEADER}u;
const CLUSTER_ENTRIES = ${CLUSTER_ENTRIES}u;
`;

/** A grid for one view: where its tiles and slices are, and each cluster's view-space box. */
export interface ClusterGrid {
  /** The render target's size in pixels. */
  width: number;
  height: number;
  /** A tile's size in pixels (the last row and column may be cut short by the target's edge). */
  tileWidth: number;
  tileHeight: number;
  /** View depths of the first slice's near side and the last slice's far side. */
  near: number;
  far: number;
  /** A view depth d is in slice floor(log(d) · sliceScale + sliceBias). */
  sliceScale: number;
  sliceBias: number;
  /** Per cluster, its view-space box (the camera looks along −Z): min x, y, z, 0, then max x, y, z, 0. */
  bounds: Float32Array<ArrayBuffer>;
}

/** Index of the cluster at tile (x, y), slice z. Tile row 0 is the top of the screen, like pixel rows. */
export function clusterIndex(x: number, y: number, z: number): number {
  return (z * CLUSTER_Y + y) * CLUSTER_X + x;
}

/** The slice that view depth `depth` (distance along the view direction) falls in, clamped to the grid. */
export function sliceOf(grid: ClusterGrid, depth: number): number {
  const s = Math.floor(Math.log(Math.max(depth, 1e-6)) * grid.sliceScale + grid.sliceBias);
  return Math.min(CLUSTER_Z - 1, Math.max(0, s));
}

/** The cluster that the pixel at (px, py) at view depth `depth` falls in, as the mesh shader finds it. */
export function clusterAt(grid: ClusterGrid, px: number, py: number, depth: number): number {
  const x = Math.min(CLUSTER_X - 1, Math.floor(px / grid.tileWidth));
  const y = Math.min(CLUSTER_Y - 1, Math.floor(py / grid.tileHeight));
  return clusterIndex(x, y, sliceOf(grid, depth));
}

/**
 * The grid for a view with `projection` (perspective or orthographic, as `Camera.projection()` makes them), its near
 * and far planes, drawn into a `width` × `height` target. Reuses `out`'s bounds array when it's given.
 */
export function clusterGrid(projection: Readonly<Mat4>, orthographic: boolean, near: number, far: number, width: number, height: number, out?: ClusterGrid): ClusterGrid {
  const n = Math.max(near, 1e-4);
  const f = Math.max(far, n * 1.001);
  const sliceScale = CLUSTER_Z / Math.log(f / n);
  const grid: ClusterGrid = out ?? { width, height, tileWidth: 0, tileHeight: 0, near: n, far: f, sliceScale, sliceBias: 0, bounds: new Float32Array(CLUSTER_COUNT * 8) };
  grid.width = width;
  grid.height = height;
  grid.tileWidth = Math.ceil(width / CLUSTER_X);
  grid.tileHeight = Math.ceil(height / CLUSTER_Y);
  grid.near = n;
  grid.far = f;
  grid.sliceScale = sliceScale;
  grid.sliceBias = -Math.log(n) * sliceScale;
  const p = projection;
  const b = grid.bounds;
  // View-space x (or y) of a point at NDC `ndc` and view depth d: ndc·d / p (perspective), (ndc − offset) / p (ortho).
  const side = (ndc: number, scale: number, offset: number, d: number) => (orthographic ? (ndc - offset) / scale : (ndc * d) / scale);
  for (let z = 0; z < CLUSTER_Z; z++) {
    const d0 = n * Math.pow(f / n, z / CLUSTER_Z);
    const d1 = z === CLUSTER_Z - 1 ? f : n * Math.pow(f / n, (z + 1) / CLUSTER_Z);
    for (let y = 0; y < CLUSTER_Y; y++) {
      // NDC y grows upwards; tile rows grow downwards.
      const top = 1 - (2 * y * grid.tileHeight) / height;
      const bottom = 1 - (2 * Math.min(height, (y + 1) * grid.tileHeight)) / height;
      for (let x = 0; x < CLUSTER_X; x++) {
        const left = (2 * x * grid.tileWidth) / width - 1;
        const right = (2 * Math.min(width, (x + 1) * grid.tileWidth)) / width - 1;
        const xs = [side(left, p[0], p[12], d0), side(right, p[0], p[12], d0), side(left, p[0], p[12], d1), side(right, p[0], p[12], d1)];
        const ys = [side(bottom, p[5], p[13], d0), side(top, p[5], p[13], d0), side(bottom, p[5], p[13], d1), side(top, p[5], p[13], d1)];
        const o = clusterIndex(x, y, z) * 8;
        b[o] = Math.min(...xs); b[o + 1] = Math.min(...ys); b[o + 2] = -d1; b[o + 3] = 0;
        b[o + 4] = Math.max(...xs); b[o + 5] = Math.max(...ys); b[o + 6] = -d0; b[o + 7] = 0;
      }
    }
  }
  return grid;
}

/**
 * The CPU reference of the `light clustering` pass: fills `out` (CLUSTER_LIST_ENTRIES u32s) with each cluster's lights,
 * giving the clusters room in the shared list in cluster order. `spheres` holds a view-space center and a range per
 * light (four floats each), in the frame's light order; lights before `firstLocal` (the directional ones) and lights
 * with no range are left out, as in the shader.
 */
export function assignLights(grid: ClusterGrid, spheres: ArrayLike<number>, firstLocal: number, out: Uint32Array = new Uint32Array(CLUSTER_LIST_ENTRIES)): Uint32Array {
  const b = grid.bounds;
  const lightCount = spheres.length / 4;
  let used = 0;
  for (let c = 0; c < CLUSTER_COUNT; c++) {
    const o = c * 8;
    const offset = used;
    for (let i = firstLocal; i < lightCount; i++) {
      const sx = spheres[i * 4], sy = spheres[i * 4 + 1], sz = spheres[i * 4 + 2], r = spheres[i * 4 + 3];
      if (!(r > 0)) continue;
      // The squared distance from the sphere's center to the box.
      const dx = Math.max(b[o] - sx, 0, sx - b[o + 4]);
      const dy = Math.max(b[o + 1] - sy, 0, sy - b[o + 5]);
      const dz = Math.max(b[o + 2] - sz, 0, sz - b[o + 6]);
      if (dx * dx + dy * dy + dz * dz > r * r) continue;
      if (used < CLUSTER_ENTRIES) out[CLUSTER_HEADER + used] = i;
      used++;
    }
    out[c * 2] = offset;
    out[c * 2 + 1] = Math.max(0, Math.min(used, CLUSTER_ENTRIES) - offset);
  }
  return out;
}

/** Cluster `c`'s light indices in a lists buffer (`assignLights()`'s, or the GPU's read back). */
export function clusterList(lists: Uint32Array, c: number): Uint32Array {
  const offset = lists[c * 2], count = lists[c * 2 + 1];
  return lists.subarray(CLUSTER_HEADER + offset, CLUSTER_HEADER + offset + count);
}

/** Light `i`'s view-space sphere into `out` at `i * 4`: its world position through `view`, and its range. */
export function viewSphere(view: Readonly<Mat4>, position: ArrayLike<number>, range: number, out: Float32Array, i: number): void {
  const [x, y, z] = [position[0], position[1], position[2]];
  out[i * 4] = view[0] * x + view[4] * y + view[8] * z + view[12];
  out[i * 4 + 1] = view[1] * x + view[5] * y + view[9] * z + view[13];
  out[i * 4 + 2] = view[2] * x + view[6] * y + view[10] * z + view[14];
  out[i * 4 + 3] = range;
}
