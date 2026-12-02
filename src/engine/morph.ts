// Morph targets (blend shapes): alternative vertex positions and normals of a mesh, stored as offsets from its own,
// that a renderer blends in by weight (MeshRenderer.morphWeights), as glTF does. A face smiles or blinks, a mesh
// swells; skinning still applies afterwards.
//
// The targets live on the Mesh (Mesh.morph), so a mesh ref brings them back; the weights are the renderer's, so every
// object drawing a mesh has its own, and a clip animates them like any field ('morphWeights', one value per target).
//
// Blending happens in the vertex shaders (morph() in meshData.wgsl). Every drawn mesh with targets gets a place in
// one storage buffer of deltas (MorphBuffers.deltas: per vertex, per target, the position offset and the normal offset
// as two vec4f), which is uploaded once per mesh. Each frame, every instance with a nonzero weight writes its weights
// into a second buffer (MorphBuffers.weights: the target count, the weights now, the weights in the previous frame for
// motion vectors), and its Object says where both start (skin.z and skin.w; 0 in skin.w means no morph, so the
// weights buffer starts with an unused 0).
//
// No GPU here: tests/unit/morph.test.ts runs it under Node.

import type { Vec3 } from './math';
import type { MeshRenderer } from './meshRenderer';

/** Floats per vertex per target in the delta buffer: position offset (xyz, 0) and normal offset (xyz, 0). */
export const MORPH_DELTA_FLOATS = 8;

export class MorphTargets {
  /** A name per target (glTF's `extras.targetNames`, or "Target n"). */
  readonly names: string[];
  /** Weights a renderer starts with (glTF's mesh weights). */
  readonly defaultWeights: number[];
  /** Per vertex, then per target: MORPH_DELTA_FLOATS floats. The layout the shader reads. */
  readonly deltas: Float32Array<ArrayBuffer>;
  readonly vertexCount: number;
  /** Per target, the box of its position offsets (min xyz, max xyz), to bound the morphed mesh. */
  readonly deltaBounds: Float32Array<ArrayBuffer>;

  /**
   * `positions` and `normals` hold one array per target with 3 floats per vertex (a missing normals array means the
   * target leaves normals alone).
   */
  constructor(names: string[], positions: ArrayLike<number>[], normals: (ArrayLike<number> | null)[], vertexCount: number, defaultWeights: number[] = []) {
    const count = positions.length;
    this.names = Array.from({ length: count }, (_, t) => names[t] || `Target ${t}`);
    this.defaultWeights = Array.from({ length: count }, (_, t) => Number.isFinite(defaultWeights[t]) ? defaultWeights[t] : 0);
    this.vertexCount = vertexCount;
    const d = (this.deltas = new Float32Array(vertexCount * count * MORPH_DELTA_FLOATS));
    const b = (this.deltaBounds = new Float32Array(count * 6));
    for (let t = 0; t < count; t++) {
      const p = positions[t], n = normals[t];
      b.set([0, 0, 0, 0, 0, 0], t * 6);
      for (let v = 0; v < vertexCount; v++) {
        const o = (v * count + t) * MORPH_DELTA_FLOATS;
        for (let k = 0; k < 3; k++) {
          const dp = p[v * 3 + k] ?? 0;
          d[o + k] = dp;
          d[o + 4 + k] = n ? (n[v * 3 + k] ?? 0) : 0;
          b[t * 6 + k] = Math.min(b[t * 6 + k], dp);
          b[t * 6 + 3 + k] = Math.max(b[t * 6 + 3 + k], dp);
        }
      }
    }
  }

  get count(): number {
    return this.names.length;
  }

  /** The target with this name, or -1. */
  indexOf(name: string): number {
    return this.names.indexOf(name);
  }

  /**
   * A box around the mesh (`min`, `max`: its own bounds) morphed by `weights`, written into `outMin` / `outMax`: each
   * weighted target can move vertices at most by its offsets' box.
   */
  bounds(min: Readonly<Vec3>, max: Readonly<Vec3>, weights: readonly number[], outMin: Vec3, outMax: Vec3): void {
    for (let k = 0; k < 3; k++) {
      outMin[k] = min[k];
      outMax[k] = max[k];
    }
    const b = this.deltaBounds;
    for (let t = 0; t < this.count; t++) {
      const w = weights[t] ?? 0;
      if (!w) continue;
      for (let k = 0; k < 3; k++) {
        const lo = b[t * 6 + k] * w, hi = b[t * 6 + 3 + k] * w;
        outMin[k] += Math.min(lo, hi);
        outMax[k] += Math.max(lo, hi);
      }
    }
  }

  /**
   * Morphs interleaved vertices (`stride` floats each: position, then normal) by `weights` into `out`. What the vertex
   * shader does, for raycasts and tests.
   */
  apply(vertices: ArrayLike<number>, stride: number, weights: readonly number[], out: Float32Array): Float32Array {
    out.set(vertices as ArrayLike<number>);
    const n = this.count;
    for (let v = 0; v < this.vertexCount; v++) {
      for (let t = 0; t < n; t++) {
        const w = weights[t] ?? 0;
        if (!w) continue;
        const o = (v * n + t) * MORPH_DELTA_FLOATS;
        for (let k = 0; k < 3; k++) {
          out[v * stride + k] += this.deltas[o + k] * w;
          out[v * stride + 3 + k] += this.deltas[o + 4 + k] * w;
        }
      }
    }
    return out;
  }
}

/** Where a morphing renderer's data is this frame, and its morphed bounds in its own space. */
export interface MorphDraw {
  /** First vec4f of its mesh's deltas (Object.skin.z). */
  deltas: number;
  /** Index of its weight record (Object.skin.w). */
  weights: number;
  min: Vec3;
  max: Vec3;
}

interface MorphEntry extends MorphDraw {
  frame: number;
  /** The weights drawn last frame. */
  last: number[];
  lastFrame: number;
}

/** The frame's morph data: the deltas of every mesh drawn with targets (kept across frames) and the instances' weights. */
export class MorphBuffers {
  /** The packed deltas. Meshes are only added at the end, so `uploads` say what changed; a repack sets `repacked`. */
  deltas = new Float32Array<ArrayBuffer>(new ArrayBuffer(1024 * 4));
  /** vec4fs of `deltas` in use. */
  deltaCount = 0;
  /** Meshes' delta ranges (in floats) written since the last frame, to upload; with `repacked`, upload everything. */
  readonly uploads: [number, number][] = [];
  repacked = false;
  /** Weight records: at 0 an unused 0; then per morphing instance its target count, its weights, its last weights. */
  weights = new Float32Array<ArrayBuffer>(new ArrayBuffer(256 * 4));
  weightCount = 1;
  private frame = 0;
  private readonly offsets = new Map<object, number>();
  private readonly lastUsed = new Map<object, number>();
  private readonly entries = new Map<MeshRenderer, MorphEntry>();

  /**
   * Lays out the morphing renderers among `renderers` (those whose mesh has targets and with any nonzero weight, now
   * or last frame). With `previous`, the last weights are the previous frame's; otherwise the current ones.
   */
  prepare(renderers: readonly MeshRenderer[], previous: boolean): void {
    const frame = ++this.frame;
    this.uploads.length = 0;
    this.repacked = false;
    this.weightCount = 1;
    this.weights[0] = 0;
    const live = new Set<MorphTargets>();
    for (const r of renderers) {
      const morph = r.mesh?.morph;
      if (!morph || morph.count === 0) continue;
      const w = r.syncMorphWeights();
      let e = this.entries.get(r);
      const last = previous && e && e.lastFrame === frame - 1 ? e.last : w;
      if (!w.some((x) => x !== 0) && !last.some((x) => x !== 0)) {
        if (e) e.lastFrame = -1;
        continue;
      }
      if (!e) this.entries.set(r, (e = { deltas: 0, weights: 0, min: [0, 0, 0], max: [0, 0, 0], frame: 0, last: [], lastFrame: -1 }));
      const n = morph.count;
      this.reserveWeights(this.weightCount + 1 + 2 * n);
      const at = this.weightCount;
      this.weights[at] = n;
      for (let t = 0; t < n; t++) {
        this.weights[at + 1 + t] = w[t] ?? 0;
        this.weights[at + 1 + n + t] = last[t] ?? 0;
      }
      this.weightCount += 1 + 2 * n;
      e.weights = at;
      e.frame = frame;
      morph.bounds(r.mesh!.boundsMin, r.mesh!.boundsMax, w, e.min, e.max);
      e.last = [...w];
      e.lastFrame = frame;
      live.add(morph);
      this.lastUsed.set(morph, frame);
    }
    for (const [r, e] of this.entries) if (e.frame !== frame && e.lastFrame !== frame) this.entries.delete(r);
    this.place(live, frame);
    for (const [r, e] of this.entries) if (e.frame === frame) e.deltas = this.offsets.get(r.mesh!.morph!)!;
  }

  /** A renderer's morph data this frame (after prepare()), or null when it doesn't morph. */
  get(r: MeshRenderer): MorphDraw | null {
    const e = this.entries.get(r);
    return e && e.frame === this.frame ? e : null;
  }

  /** Gives every live target set a place in `deltas`: new ones at the end, or a repack of the live ones when full. */
  private place(live: ReadonlySet<MorphTargets>, frame: number): void {
    const missing = [...live].filter((m) => !this.offsets.has(m));
    if (!missing.length) return;
    const needed = missing.reduce((s, m) => s + m.deltas.length / 4, 0);
    if ((this.deltaCount + needed) * 4 > this.deltas.length) {
      // Full: keep what was drawn in the last few frames, packed from the start.
      for (const [m, used] of this.lastUsed) if (frame - used > 3) this.lastUsed.delete(m);
      const keep = [...this.lastUsed.keys()] as MorphTargets[];
      const total = keep.reduce((s, m) => s + m.deltas.length / 4, 0);
      if (total * 4 > this.deltas.length) this.deltas = new Float32Array(new ArrayBuffer(2 ** Math.ceil(Math.log2(total * 4)) * 4));
      this.offsets.clear();
      this.deltaCount = 0;
      for (const m of keep) this.write(m);
      this.repacked = true;
      return;
    }
    for (const m of missing) this.uploads.push(this.write(m));
  }

  private write(m: MorphTargets): [number, number] {
    const start = this.deltaCount * 4;
    this.deltas.set(m.deltas, start);
    this.offsets.set(m, this.deltaCount);
    this.deltaCount += m.deltas.length / 4;
    return [start, m.deltas.length];
  }

  private reserveWeights(count: number): void {
    if (count <= this.weights.length) return;
    const grown = new Float32Array(new ArrayBuffer(2 ** Math.ceil(Math.log2(count)) * 4));
    grown.set(this.weights.subarray(0, this.weightCount));
    this.weights = grown;
  }
}
