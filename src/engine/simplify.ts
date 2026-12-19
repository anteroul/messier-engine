// Mesh simplification for levels of detail: quadric error metrics (Garland & Heckbert) with half-edge collapses, so a
// simplified mesh only drops vertices and never invents new ones. No GPU and no engine state: plain arrays in and out,
// deterministic for the same input (levels are rebuilt on load like primitives).
//
// What keeps the shape whole:
// - Border vertices (on an edge only one triangle uses) and seam vertices (a position several vertices share with
//   different normals or uvs, like a UV seam or a hard edge) never move, so open edges, seams and hard edges stay put
//   and neighbouring pieces don't crack apart.
// - A collapse that would flip a triangle, or join two vertices that share more than the two triangles of their edge
//   (the link condition, which keeps the surface a manifold), is refused.

/** Interleaved vertex layout of Mesh: position (3), normal (3), uv (2). */
const STRIDE = 8;

export interface SimplifyOptions {
  /** Stop once at most this many triangles are left. */
  targetTriangles: number;
  /**
   * Stop before a collapse whose error is above this, as a distance relative to the mesh's size (0.01: about 1% of
   * its bounding box's diagonal). Infinity by default: only the target counts.
   */
  maxError?: number;
}

export interface SimplifyResult {
  /** The kept triangles, indexing the original vertices. */
  indices: Uint32Array<ArrayBuffer>;
  /** The largest error a collapse made, relative to the mesh's size like maxError. */
  error: number;
}

/** A 4×4 symmetric quadric as its 10 distinct entries. */
type Quadric = Float64Array;

function planeQuadric(q: Quadric, a: number, b: number, c: number, d: number, w: number): void {
  q[0] += w * a * a; q[1] += w * a * b; q[2] += w * a * c; q[3] += w * a * d;
  q[4] += w * b * b; q[5] += w * b * c; q[6] += w * b * d;
  q[7] += w * c * c; q[8] += w * c * d;
  q[9] += w * d * d;
}

function quadricError(q: Quadric, o: number, x: number, y: number, z: number): number {
  return (
    q[o] * x * x + 2 * q[o + 1] * x * y + 2 * q[o + 2] * x * z + 2 * q[o + 3] * x +
    q[o + 4] * y * y + 2 * q[o + 5] * y * z + 2 * q[o + 6] * y +
    q[o + 7] * z * z + 2 * q[o + 8] * z +
    q[o + 9]
  );
}

/** A binary min-heap of collapse candidates, keyed by cost. */
class Heap {
  private cost: number[] = [];
  private item: number[] = [];

  get size(): number {
    return this.cost.length;
  }

  push(cost: number, item: number): void {
    let i = this.cost.length;
    this.cost.push(cost);
    this.item.push(item);
    while (i > 0) {
      const p = (i - 1) >> 1;
      // Ties go to the smaller item, so the order (and the result) doesn't depend on insertion details.
      if (this.cost[p] < cost || (this.cost[p] === cost && this.item[p] <= item)) break;
      this.cost[i] = this.cost[p];
      this.item[i] = this.item[p];
      i = p;
    }
    this.cost[i] = cost;
    this.item[i] = item;
  }

  /** Removes the cheapest; returns its item (its cost is in `lastCost`). */
  pop(): number {
    const top = this.item[0];
    this.lastCost = this.cost[0];
    const cost = this.cost.pop()!, item = this.item.pop()!;
    const n = this.cost.length;
    if (n) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mc = cost, mi = item;
        if (l < n && (this.cost[l] < mc || (this.cost[l] === mc && this.item[l] < mi))) (m = l), (mc = this.cost[l]), (mi = this.item[l]);
        if (r < n && (this.cost[r] < mc || (this.cost[r] === mc && this.item[r] < mi))) m = r;
        if (m === i) break;
        this.cost[i] = this.cost[m];
        this.item[i] = this.item[m];
        i = m;
      }
      this.cost[i] = cost;
      this.item[i] = item;
    }
    return top;
  }

  lastCost = 0;
}

/**
 * Simplifies an indexed triangle mesh (Mesh's interleaved vertices) toward `targetTriangles`. Returns the triangles
 * kept, over the same vertices; vertices no triangle uses any more are left for the caller to drop.
 */
export function simplifyMesh(vertices: Float32Array, indices: Uint32Array, options: SimplifyOptions): SimplifyResult {
  return simplifyLevels(vertices, indices, [options.targetTriangles], options.maxError)[0];
}

/**
 * One simplification run toward the smallest of `targets` (triangle counts), keeping what it had as it passed each:
 * a whole chain of levels of detail for the price of the last. Results are in the order of `targets`; a level the
 * run couldn't reach (maxError, or nothing left to collapse) is as far as it got.
 */
export function simplifyLevels(vertices: Float32Array, indices: Uint32Array, targets: readonly number[], maxErrorOption?: number): SimplifyResult[] {
  const n = vertices.length / STRIDE;
  const triCount = indices.length / 3;
  const tris = Uint32Array.from(indices);
  const alive = new Uint8Array(triCount).fill(1);
  let live = triCount;

  // The mesh's size, for relative errors.
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = vertices[i * STRIDE + k];
    if (v < min[k]) min[k] = v;
    if (v > max[k]) max[k] = v;
  }
  const size = Math.max(1e-12, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]));
  const maxError = maxErrorOption ?? Infinity;
  const order = targets.map((t, i) => ({ t, i })).sort((a, b) => b.t - a.t);
  const results: SimplifyResult[] = new Array(targets.length);
  const snapshot = (error: number): SimplifyResult => {
    const out: number[] = [];
    for (let t = 0; t < triCount; t++) if (alive[t]) out.push(tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]);
    return { indices: Uint32Array.from(out), error };
  };
  let next = 0;
  const take = (error: number) => {
    while (next < order.length && live <= order[next].t) results[order[next++].i] = snapshot(error);
  };
  take(0);
  if (next === order.length || n === 0) {
    for (; next < order.length; next++) results[order[next].i] = snapshot(0);
    return results;
  }

  // Position ids: vertices at exactly the same place share one, so topology is by position (seams don't split it).
  const posId = new Uint32Array(n);
  // Welded by the positions' exact bits: a hash of them, then a check of the vertices in that bucket.
  const bits = new Uint32Array(vertices.buffer, vertices.byteOffset, vertices.length);
  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const o = i * STRIDE;
    // −0 and 0 are the same place.
    const x = bits[o] === 0x80000000 ? 0 : bits[o], y = bits[o + 1] === 0x80000000 ? 0 : bits[o + 1], z = bits[o + 2] === 0x80000000 ? 0 : bits[o + 2];
    const hash = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0;
    let list = buckets.get(hash);
    if (!list) buckets.set(hash, (list = []));
    let id = -1;
    for (const j of list) if (vertices[j * STRIDE] === vertices[o] && vertices[j * STRIDE + 1] === vertices[o + 1] && vertices[j * STRIDE + 2] === vertices[o + 2]) id = j;
    if (id < 0) list.push((id = i));
    posId[i] = id;
  }
  // Locked: on a border (an edge, by position, that only one triangle uses) or a seam (a position used by vertices
  // that differ in normal or uv).
  const locked = new Uint8Array(n);
  const sameAttrs = (a: number, b: number) => {
    for (let k = 3; k < STRIDE; k++) if (vertices[a * STRIDE + k] !== vertices[b * STRIDE + k]) return false;
    return true;
  };
  for (let i = 0; i < n; i++) if (posId[i] !== i && !sameAttrs(i, posId[i])) locked[i] = locked[posId[i]] = 1;
  for (let i = 0; i < n; i++) if (locked[posId[i]]) locked[i] = 1;
  const edgeUses = new Map<number, number>();
  const edgeKey = (a: number, b: number) => (a < b ? a * n + b : b * n + a);
  for (let t = 0; t < triCount; t++) for (let e = 0; e < 3; e++) {
    const key = edgeKey(posId[tris[t * 3 + e]], posId[tris[t * 3 + ((e + 1) % 3)]]);
    edgeUses.set(key, (edgeUses.get(key) ?? 0) + 1);
  }
  for (let t = 0; t < triCount; t++) for (let e = 0; e < 3; e++) {
    const a = posId[tris[t * 3 + e]], b = posId[tris[t * 3 + ((e + 1) % 3)]];
    if (edgeUses.get(edgeKey(a, b)) !== 1) continue;
    locked[a] = locked[b] = 1;
  }
  for (let i = 0; i < n; i++) if (locked[posId[i]]) locked[i] = 1;

  // Triangles around each vertex, and each vertex's quadric (the planes of its triangles, weighted by area).
  const around: number[][] = Array.from({ length: n }, () => []);
  const quadrics: Quadric = new Float64Array(n * 10);
  const px = (i: number) => vertices[i * STRIDE], py = (i: number) => vertices[i * STRIDE + 1], pz = (i: number) => vertices[i * STRIDE + 2];
  for (let t = 0; t < triCount; t++) {
    const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
    around[a].push(t);
    around[b].push(t);
    around[c].push(t);
    const ux = px(b) - px(a), uy = py(b) - py(a), uz = pz(b) - pz(a);
    const vx = px(c) - px(a), vy = py(c) - py(a), vz = pz(c) - pz(a);
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-20) continue;
    nx /= len; ny /= len; nz /= len;
    const d = -(nx * px(a) + ny * py(a) + nz * pz(a));
    for (const v of [a, b, c]) planeQuadric(quadrics.subarray(v * 10, v * 10 + 10), nx, ny, nz, d, len / 2);
  }
  // Vertices at one position share a quadric, so a seam's sides weigh the same surface.
  for (let i = 0; i < n; i++) if (posId[i] !== i) for (let k = 0; k < 10; k++) quadrics[posId[i] * 10 + k] += quadrics[i * 10 + k];
  for (let i = 0; i < n; i++) if (posId[i] !== i) quadrics.copyWithin(i * 10, posId[i] * 10, posId[i] * 10 + 10);

  const removed = new Uint8Array(n);
  const stamp = new Uint32Array(n);
  const target = new Int32Array(n).fill(-1);
  const heap = new Heap();

  // A vertex has a handful of neighbours: small arrays searched linearly beat sets here.
  const neighbours = (u: number): number[] => {
    const out: number[] = [];
    for (const t of around[u]) {
      if (!alive[t]) continue;
      for (let k = 0; k < 3; k++) {
        const w = tris[t * 3 + k];
        if (w !== u && !out.includes(w)) out.push(w);
      }
    }
    return out;
  };
  const neighbourPositions = (u: number): number[] => {
    const out: number[] = [];
    for (const t of around[u]) {
      if (!alive[t]) continue;
      for (let k = 0; k < 3; k++) {
        const w = tris[t * 3 + k];
        if (w !== u && !out.includes(posId[w])) out.push(posId[w]);
      }
    }
    return out;
  };

  /** Whether moving u onto v keeps every remaining triangle of u facing the same way and the surface a manifold. */
  const valid = (u: number, v: number, pu = neighbourPositions(u)): boolean => {
    const pv = neighbourPositions(v);
    let shared = 0;
    for (const p of pu) if (pv.includes(p)) shared++;
    // An interior edge has exactly two triangles, so exactly two shared neighbours.
    if (shared !== 2) return false;
    for (const t of around[u]) {
      if (!alive[t]) continue;
      const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
      if (a === v || b === v || c === v || posId[a] === posId[v] || posId[b] === posId[v] || posId[c] === posId[v]) continue;
      // The triangle's normal before and after u moves to v (unnormalized), without allocating.
      const a2 = a === u ? v : a, b2 = b === u ? v : b, c2 = c === u ? v : c;
      let ux = px(b) - px(a), uy = py(b) - py(a), uz = pz(b) - pz(a);
      let wx = px(c) - px(a), wy = py(c) - py(a), wz = pz(c) - pz(a);
      const n0 = uy * wz - uz * wy, n1 = uz * wx - ux * wz, n2 = ux * wy - uy * wx;
      ux = px(b2) - px(a2); uy = py(b2) - py(a2); uz = pz(b2) - pz(a2);
      wx = px(c2) - px(a2); wy = py(c2) - py(a2); wz = pz(c2) - pz(a2);
      const m0 = uy * wz - uz * wy, m1 = uz * wx - ux * wz, m2 = ux * wy - uy * wx;
      const lb = Math.sqrt(n0 * n0 + n1 * n1 + n2 * n2), la = Math.sqrt(m0 * m0 + m1 * m1 + m2 * m2);
      if (la < 1e-12 * lb) return false;
      if ((n0 * m0 + n1 * m1 + n2 * m2) < 0.2 * lb * la) return false;
    }
    return true;
  };

  /** u's cheapest valid collapse: pushes it on the heap (cost in the quadric's units). */
  const plan = (u: number): void => {
    stamp[u]++;
    target[u] = -1;
    if (locked[u] || removed[u]) return;
    // Cheapest first (ties by index, for determinism); the first valid one wins.
    const options = neighbours(u).map((v) => ({ v, cost: Math.max(0, quadricError(quadrics, u * 10, px(v), py(v), pz(v))) }));
    options.sort((a, b) => a.cost - b.cost || a.v - b.v);
    const pu = neighbourPositions(u);
    let best = Infinity, bestV = -1;
    for (const o of options) {
      if (!valid(u, o.v, pu)) continue;
      best = o.cost;
      bestV = o.v;
      break;
    }
    if (bestV < 0) return;
    target[u] = bestV;
    // The heap holds u with its stamp, so stale entries are recognised when popped.
    heap.push(best, u * 4096 + (stamp[u] % 4096));
  };

  for (let u = 0; u < n; u++) plan(u);
  let error = 0;
  while (heap.size && next < order.length) {
    const item = heap.pop();
    const u = Math.floor(item / 4096);
    if (removed[u] || item % 4096 !== stamp[u] % 4096) continue;
    const v = target[u];
    if (v < 0 || removed[v] || !valid(u, v)) {
      plan(u);
      continue;
    }
    const e = Math.sqrt(heap.lastCost / Math.max(1e-30, quadrics[u * 10 + 0] + quadrics[u * 10 + 4] + quadrics[u * 10 + 7])) / size;
    if (e > maxError) break;
    error = Math.max(error, e);
    // Collapse: u's triangles move onto v; the ones that had both die.
    const touched = neighbours(u);
    for (const t of around[u]) {
      if (!alive[t]) continue;
      let hasV = false;
      for (let k = 0; k < 3; k++) if (tris[t * 3 + k] === v || posId[tris[t * 3 + k]] === posId[v]) hasV = true;
      if (hasV) {
        alive[t] = 0;
        live--;
        continue;
      }
      for (let k = 0; k < 3; k++) if (tris[t * 3 + k] === u) tris[t * 3 + k] = v;
      around[v].push(t);
    }
    around[u] = [];
    // Dead triangles would otherwise pile up in v's list and slow every later look at it.
    around[v] = around[v].filter((t) => alive[t] === 1);
    removed[u] = 1;
    for (let k = 0; k < 10; k++) quadrics[v * 10 + k] += quadrics[u * 10 + k];
    for (const w of touched) plan(w);
    take(error);
  }
  // Levels it couldn't reach get where it stopped.
  for (; next < order.length; next++) results[order[next].i] = snapshot(error);
  return results;
}

/** Drops the vertices no index uses: the compact vertices and indices of a simplified mesh. */
export function compactMesh(vertices: Float32Array, indices: Uint32Array): { vertices: Float32Array<ArrayBuffer>; indices: Uint32Array<ArrayBuffer> } {
  const remap = new Int32Array(vertices.length / STRIDE).fill(-1);
  let count = 0;
  const outIdx = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (remap[v] < 0) remap[v] = count++;
    outIdx[i] = remap[v];
  }
  const outV = new Float32Array(count * STRIDE);
  for (let v = 0; v < remap.length; v++) if (remap[v] >= 0) outV.set(vertices.subarray(v * STRIDE, v * STRIDE + STRIDE), remap[v] * STRIDE);
  return { vertices: outV, indices: outIdx };
}
