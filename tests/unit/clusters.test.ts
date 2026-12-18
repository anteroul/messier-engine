import { check, eq } from './harness';
import { Camera } from '@root/src/engine/camera.ts';
import { vec3 } from '@root/src/engine/math.ts';
import {
  CLUSTER_COUNT,
  CLUSTER_ENTRIES,
  CLUSTER_HEADER,
  CLUSTER_X,
  CLUSTER_Y,
  CLUSTER_Z,
  assignLights,
  clusterAt,
  clusterGrid,
  clusterIndex,
  clusterList,
  sliceOf,
  viewSphere,
} from '@root/src/engine/clusters.ts';

// The clustered lighting grid and its CPU light assignment (the reference the GPU pass is compared with in
// tests/render): slices, tiles and boxes agree with how the shader finds a pixel's cluster, and no light that reaches
// a point is missing from that point's cluster.

let seed = 3;
const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

const W = 1280, H = 720;
const camera = new Camera();
camera.position = [2, 3, 10];
camera.target = [0, 1, 0];
camera.near = 0.1;
camera.far = 200;
camera.aspect = W / H;
const view = camera.view();
const viewProj = camera.viewProjection();
const grid = clusterGrid(camera.projection(), false, camera.near, camera.far, W, H);

eq('tiles cover the target', [grid.tileWidth * CLUSTER_X >= W, grid.tileHeight * CLUSTER_Y >= H, grid.tileWidth * (CLUSTER_X - 1) < W], [true, true, true]);
eq('slices: the near plane is the first, the far plane the last', [sliceOf(grid, camera.near), sliceOf(grid, camera.far * 0.999), sliceOf(grid, 1e6), sliceOf(grid, 0)], [0, CLUSTER_Z - 1, CLUSTER_Z - 1, 0]);
const edge = camera.near * Math.pow(camera.far / camera.near, 5 / CLUSTER_Z);
eq('…logarithmic: slice 5 starts at near · (far / near)^(5 / Z)', [sliceOf(grid, edge * 0.999), sliceOf(grid, edge * 1.001)], [4, 5]);

/** Where a world point lands: its pixel and view depth. */
function project(p: readonly number[]): { px: number; py: number; depth: number } | null {
  const m = viewProj;
  const cx = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const cy = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  if (cw <= camera.near) return null;
  const nx = cx / cw, ny = cy / cw;
  if (Math.abs(nx) >= 1 || Math.abs(ny) >= 1) return null;
  const forward = vec3.normalize(vec3.sub(camera.target, camera.position));
  return { px: ((nx + 1) / 2) * W, py: ((1 - ny) / 2) * H, depth: vec3.dot(vec3.sub(p as never, camera.position), forward) };
}

/** A random world point in view. */
function pointInView(): number[] {
  for (;;) {
    const p = [(random() - 0.5) * 120, (random() - 0.5) * 60, -random() * 150 + 8];
    if (project(p) && project(p)!.depth < camera.far) return p;
  }
}

// ---- every point in view is inside the box of the cluster the shader picks for it
let outside = 0;
for (let i = 0; i < 2000; i++) {
  const p = pointInView();
  const { px, py, depth } = project(p)!;
  const c = clusterAt(grid, px, py, depth);
  const v = [0, 0, 0, 0];
  viewSphere(view, p, 0, v as never, 0);
  const b = grid.bounds, o = c * 8, e = 1e-3;
  if (v[0] < b[o] - e || v[0] > b[o + 4] + e || v[1] < b[o + 1] - e || v[1] > b[o + 5] + e || v[2] < b[o + 2] - e || v[2] > b[o + 6] + e) outside++;
}
eq('a point lies in the box of its pixel\'s cluster', outside, 0);

// ---- assignment
const spheres = (lights: { p: number[]; r: number }[]) => {
  const out = new Float32Array(lights.length * 4);
  lights.forEach((l, i) => viewSphere(view, l.p, l.r, out, i));
  return out;
};
const listOf = (lists: Uint32Array, c: number) => Array.from(clusterList(lists, c));
const reached = (lists: Uint32Array, light: number) => {
  let n = 0;
  for (let c = 0; c < CLUSTER_COUNT; c++) if (listOf(lists, c).includes(light)) n++;
  return n;
};

// A small light in front of the camera, one far to the right edge, one behind the camera, one past the far plane; and
// a "directional" light first (index 0), which the grid leaves out.
const center = [0, 1, 0];
const few = assignLights(grid, spheres([{ p: [0, 0, 0], r: 1e9 }, { p: center, r: 0.5 }, { p: [0, 1, 25], r: 3 }, { p: [0, 1, -400], r: 5 }, { p: [0, 1, 0], r: 0 }]), 1);
eq('lights before firstLocal (directional) are left out', reached(few, 0), 0);
const near = project(center)!;
check('a small light reaches its own cluster', listOf(few, clusterAt(grid, near.px, near.py, near.depth)).includes(1));
const count = reached(few, 1);
check('…and only the few around it', count >= 1 && count <= 24, `${count}`);
const tileOf = (c: number) => [c % CLUSTER_X, Math.floor(c / CLUSTER_X) % CLUSTER_Y, Math.floor(c / (CLUSTER_X * CLUSTER_Y))];
const own = tileOf(clusterAt(grid, near.px, near.py, near.depth));
const far = [] as number[][];
for (let c = 0; c < CLUSTER_COUNT; c++) if (listOf(few, c).includes(1)) far.push(tileOf(c).map((v, k) => Math.abs(v - own[k])));
check('…next to its own cluster', far.every((d) => d[0] <= 1 && d[1] <= 1 && d[2] <= 2), JSON.stringify(far));
eq('a light behind the camera reaches no cluster', reached(few, 2), 0);
eq('a light past the far plane reaches no cluster', reached(few, 3), 0);
eq('a light without range reaches none', reached(few, 4), 0);
let total = 0, contiguous = true;
for (let c = 0; c < CLUSTER_COUNT; c++) {
  if (few[c * 2] !== total) contiguous = false;
  total += few[c * 2 + 1];
}
check('clusters take just the room they need in the shared list', contiguous && total === reached(few, 1), `${total}`);

// ---- no light that reaches a point is missing from the point's cluster
const many = Array.from({ length: 300 }, () => ({ p: pointInView(), r: 0.5 + random() * 12 }));
const manyLists = assignLights(grid, spheres(many), 0);
let missed = 0, checked = 0;
for (let i = 0; i < 3000; i++) {
  const p = pointInView();
  const { px, py, depth } = project(p)!;
  const list = listOf(manyLists, clusterAt(grid, px, py, depth));
  many.forEach((l, k) => {
    if (vec3.distance(l.p as never, p as never) > l.r) return;
    checked++;
    if (!list.includes(k)) missed++;
  });
}
check('no light reaching a point is missing from its cluster', missed === 0 && checked > 500, `${missed} of ${checked}`);
let ordered = true;
for (let c = 0; c < CLUSTER_COUNT; c++) {
  const l = listOf(manyLists, c);
  for (let k = 1; k < l.length; k++) if (l[k] <= l[k - 1]) ordered = false;
}
check('lists are in light order', ordered);

// ---- a crowded cluster loses none of its lights; only a full shared list cuts lists short
const crowded = Array.from({ length: 600 }, () => ({ p: center, r: 0.3 }));
const crowd = assignLights(grid, spheres(crowded), 0);
const c0 = clusterAt(grid, near.px, near.py, near.depth);
eq('a cluster reached by 600 lights lists all 600', [crowd[c0 * 2 + 1], listOf(crowd, c0)[599]], [600, 599]);
const huge = assignLights(grid, spheres([{ p: [0, 0, -40], r: 1e4 }]), 0);
eq('a light reaching every cluster is in every list', [Array.from({ length: CLUSTER_COUNT }, (_, c) => huge[c * 2 + 1]).every((n) => n === 1)], [true]);
const flood = new Float32Array((Math.ceil(CLUSTER_ENTRIES / CLUSTER_COUNT) + 2) * 4);
for (let i = 0; i < flood.length / 4; i++) flood.set([0, 0, -40, 1e4], i * 4);
const full = assignLights(grid, flood, 0);
const last = CLUSTER_COUNT - 1;
check('when the shared list runs out, the clusters after it are cut short, never past its end',
  full[0 * 2 + 1] === flood.length / 4 && full[last * 2 + 1] < flood.length / 4 && full.length === CLUSTER_HEADER + CLUSTER_ENTRIES &&
    Array.from({ length: CLUSTER_COUNT }, (_, c) => full[c * 2 + 1] === 0 || full[c * 2] + full[c * 2 + 1] <= CLUSTER_ENTRIES).every(Boolean),
  `${full[1]} ${full[last * 2 + 1]}`);

// ---- orthographic views: tiles are the same box at every depth
const ortho = new Camera();
Object.assign(ortho, { orthographic: true, orthoSize: 10, near: 0.5, far: 100, aspect: W / H, position: [0, 0, 20], target: [0, 0, 0] });
const og = clusterGrid(ortho.projection(), true, ortho.near, ortho.far, W, H);
const b0 = clusterIndex(3, 4, 2) * 8, b1 = clusterIndex(3, 4, 20) * 8;
eq('orthographic: a tile has the same x and y extent in every slice', [og.bounds[b0], og.bounds[b0 + 5]], [og.bounds[b1], og.bounds[b1 + 5]]);
check('…spanning the view: the left column starts at −orthoSize · aspect', Math.abs(og.bounds[clusterIndex(0, 0, 0) * 8] + 10 * (W / H)) < 1e-3, `${og.bounds[0]}`);
