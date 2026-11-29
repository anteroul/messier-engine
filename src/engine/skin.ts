// Skinned meshes: vertices that follow a skeleton of joints (bones), each moved by up to four joints by weight.
//
// The skin lives on the Mesh (Mesh.skin) next to the vertices it deforms, so a mesh ref (an imported model's n-th
// mesh) brings it back when a scene loads and nothing else needs saving. Joints are ordinary objects in the
// hierarchy, found by paths from the object that draws the mesh ('..' is the parent), so a copy of the hierarchy
// (GameObject.clone, a prefab instance, Play's scene copy) drives its own copy of the skeleton.
//
// Skinning happens in the vertex shader (mesh.wgsl's and shadow.wgsl's vs_skinned*): each frame the renderer writes
// every skinned renderer's joint matrices, its *palette*, into one storage buffer, and the instance's Object says
// where its palette starts. A palette matrix is the joint's world matrix times its inverse bind matrix, taken into
// the renderer's local space, so the shader still applies the object's model matrix after skinning and everything
// downstream (normal matrix, motion vectors, culling in local space) works as for any mesh. As glTF requires, the
// skinned object's own transform then doesn't move the mesh; only its joints do.
//
// No GPU here: tests/unit/animation.test.ts runs it under Node.

import { mat4, type Mat4, type Vec3 } from './math';
import type { GameObject } from './scene';
import type { Transform } from './transform';
import type { MeshRenderer } from './meshRenderer';

/** Joints that move each vertex, at most. */
export const MAX_INFLUENCES = 4;
/** Bytes per vertex of a skinned mesh's second vertex buffer: joint indices (4 × uint16), then weights (4 × float32). */
export const SKIN_STRIDE_BYTES = 24;

const scratch = mat4.create();
const scratchInv = mat4.create();

export class Skin {
  /** Each joint's path from the object that draws the mesh: child names separated by '/', '..' for the parent. */
  readonly joints: string[];
  /** 16 floats per joint: from the mesh's space at bind time into the joint's space. */
  readonly inverseBindMatrices: Float32Array<ArrayBuffer>;
  /** MAX_INFLUENCES joint indices per vertex. */
  readonly jointIndices: Uint16Array<ArrayBuffer>;
  /** MAX_INFLUENCES weights per vertex, summing to 1. */
  readonly jointWeights: Float32Array<ArrayBuffer>;
  /**
   * Per joint, six floats: the box (min xyz, max xyz) of the vertices it moves, in the bind pose. Empty (min > max)
   * for joints that move nothing. Each transformed by its palette matrix (which moves those vertices rigidly), their
   * union bounds the posed mesh (culling).
   */
  readonly jointBounds: Float32Array<ArrayBuffer>;
  private _vertexData: Uint8Array<ArrayBuffer> | null = null;

  /**
   * `vertices` are the mesh's interleaved vertices (`stride` floats each, position first), for the joint bounds.
   * Weights are normalized; indices out of range lose their weight.
   */
  constructor(
    joints: string[],
    inverseBindMatrices: Float32Array<ArrayBuffer> | null,
    jointIndices: Uint16Array<ArrayBuffer>,
    jointWeights: Float32Array<ArrayBuffer>,
    vertices: ArrayLike<number>,
    stride: number,
  ) {
    const count = joints.length;
    this.joints = joints;
    this.inverseBindMatrices = new Float32Array(count * 16);
    for (let j = 0; j < count; j++) {
      if (inverseBindMatrices && inverseBindMatrices.length >= (j + 1) * 16) this.inverseBindMatrices.set(inverseBindMatrices.subarray(j * 16, j * 16 + 16), j * 16);
      else this.inverseBindMatrices.set(mat4.create(), j * 16);
    }
    this.jointIndices = jointIndices;
    this.jointWeights = jointWeights;
    for (let v = 0; v < jointWeights.length; v += MAX_INFLUENCES) {
      let sum = 0;
      for (let k = v; k < v + MAX_INFLUENCES; k++) {
        if (jointIndices[k] >= count || !(jointWeights[k] > 0)) jointWeights[k] = jointIndices[k] = 0;
        sum += jointWeights[k];
      }
      // A vertex no joint moves stays with the first one.
      if (sum <= 0) jointWeights[v] = 1;
      else if (Math.abs(sum - 1) > 1e-6) for (let k = v; k < v + MAX_INFLUENCES; k++) jointWeights[k] /= sum;
    }

    const bounds = (this.jointBounds = new Float32Array(count * 6));
    for (let j = 0; j < count; j++) bounds.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], j * 6);
    const vertexCount = Math.min(vertices.length / stride, jointWeights.length / MAX_INFLUENCES);
    for (let v = 0; v < vertexCount; v++) {
      const x = vertices[v * stride], y = vertices[v * stride + 1], z = vertices[v * stride + 2];
      for (let k = 0; k < MAX_INFLUENCES; k++) {
        if (jointWeights[v * MAX_INFLUENCES + k] <= 0) continue;
        const b = jointIndices[v * MAX_INFLUENCES + k] * 6;
        bounds[b] = Math.min(bounds[b], x);
        bounds[b + 1] = Math.min(bounds[b + 1], y);
        bounds[b + 2] = Math.min(bounds[b + 2], z);
        bounds[b + 3] = Math.max(bounds[b + 3], x);
        bounds[b + 4] = Math.max(bounds[b + 4], y);
        bounds[b + 5] = Math.max(bounds[b + 5], z);
      }
    }
  }

  get jointCount(): number {
    return this.joints.length;
  }

  /** The skin vertex buffer's contents (SKIN_STRIDE_BYTES per vertex). */
  vertexData(): Uint8Array<ArrayBuffer> {
    if (this._vertexData) return this._vertexData;
    const count = this.jointWeights.length / MAX_INFLUENCES;
    const out = new Uint8Array(count * SKIN_STRIDE_BYTES);
    const view = new DataView(out.buffer);
    for (let v = 0; v < count; v++) {
      for (let k = 0; k < MAX_INFLUENCES; k++) {
        view.setUint16(v * SKIN_STRIDE_BYTES + k * 2, this.jointIndices[v * MAX_INFLUENCES + k], true);
        view.setFloat32(v * SKIN_STRIDE_BYTES + 8 + k * 4, this.jointWeights[v * MAX_INFLUENCES + k], true);
      }
    }
    return (this._vertexData = out);
  }

  /** The joint objects for drawing this skin on `owner`, by path; null where a path doesn't resolve. */
  resolve(owner: GameObject): (Transform | null)[] {
    return this.joints.map((p) => resolvePath(owner, p)?.transform ?? null);
  }

  /**
   * Writes the palette (16 floats per joint) at `offset` of `out`: each joint's world matrix times its inverse bind
   * matrix, in the space of `ownerWorld`. A missing joint keeps its vertices in the bind pose.
   */
  palette(ownerWorld: Readonly<Mat4>, joints: readonly (Transform | null)[], out: Float32Array, offset: number): void {
    const inv = mat4.invert(ownerWorld as Mat4, scratchInv) ?? mat4.create();
    for (let j = 0; j < this.joints.length; j++) {
      const t = joints[j];
      if (!t) {
        out.set(IDENTITY, offset + j * 16);
        continue;
      }
      mat4.multiply(t.worldMatrix, this.inverseBindMatrices.subarray(j * 16, j * 16 + 16) as Mat4, scratch);
      mat4.multiply(inv, scratch, out.subarray(offset + j * 16, offset + j * 16 + 16) as Mat4);
    }
  }

  /**
   * The box around the mesh posed by the palette at `offset` of `palette`, in the owner's space: the union of the
   * joints' boxes. False (bounds untouched) when no joint moves any vertex.
   */
  bounds(palette: Float32Array, offset: number, min: Vec3, max: Vec3): boolean {
    const b = this.jointBounds;
    let any = false;
    min[0] = min[1] = min[2] = Infinity;
    max[0] = max[1] = max[2] = -Infinity;
    for (let j = 0; j < this.joints.length; j++) {
      const o = j * 6;
      if (b[o] > b[o + 3]) continue;
      any = true;
      const m = offset + j * 16;
      for (let k = 0; k < 3; k++) {
        // Center and half extents of the box, the extents along the transformed axes.
        const c = palette[m + 12 + k] + palette[m + k] * (b[o] + b[o + 3]) / 2 + palette[m + 4 + k] * (b[o + 1] + b[o + 4]) / 2 + palette[m + 8 + k] * (b[o + 2] + b[o + 5]) / 2;
        const e =
          Math.abs(palette[m + k]) * (b[o + 3] - b[o]) / 2 +
          Math.abs(palette[m + 4 + k]) * (b[o + 4] - b[o + 1]) / 2 +
          Math.abs(palette[m + 8 + k]) * (b[o + 5] - b[o + 2]) / 2;
        min[k] = Math.min(min[k], c - e);
        max[k] = Math.max(max[k], c + e);
      }
    }
    return any;
  }
}

const IDENTITY = mat4.create();

/** Where a skinned renderer's palettes are in SkinPalettes.data (in matrices), and its posed bounds in its own space. */
export interface SkinDraw {
  first: number;
  /** The previous frame's palette, for motion vectors; `first` when there is none. */
  previous: number;
  min: Vec3;
  max: Vec3;
}

interface SkinEntry extends SkinDraw {
  frame: number;
  joints: number;
  /** The palette drawn last frame (kept while motion vectors are wanted). */
  last: Float32Array<ArrayBuffer> | null;
  lastFrame: number;
}

/** The frame's joint matrices: a palette per skinned renderer, then the previous frame's ones. */
export class SkinPalettes {
  /** 16 floats per matrix; `count` matrices are valid. */
  data = new Float32Array<ArrayBuffer>(new ArrayBuffer(64 * 16 * 4));
  count = 0;
  private frame = 0;
  private readonly entries = new Map<MeshRenderer, SkinEntry>();

  /**
   * Computes the palettes of the skinned renderers among `renderers`. With `previous`, the ones they had last frame
   * follow (a renderer that wasn't drawn then gets its current one).
   */
  prepare(renderers: readonly MeshRenderer[], previous: boolean): void {
    const frame = ++this.frame;
    this.count = 0;
    const skinned: SkinEntry[] = [];
    for (const r of renderers) {
      const skin = r.mesh?.skin;
      if (!skin || skin.jointCount === 0) continue;
      let e = this.entries.get(r);
      if (!e) this.entries.set(r, (e = { first: 0, previous: 0, min: [0, 0, 0], max: [0, 0, 0], frame: 0, joints: 0, last: null, lastFrame: -1 }));
      const n = skin.jointCount;
      this.reserve(this.count + n);
      e.first = e.previous = this.count;
      e.frame = frame;
      e.joints = n;
      skin.palette(r.transform.worldMatrix, r.joints, this.data, this.count * 16);
      this.count += n;
      if (!skin.bounds(this.data, e.first * 16, e.min, e.max)) {
        e.min = [...r.mesh!.boundsMin];
        e.max = [...r.mesh!.boundsMax];
      }
      skinned.push(e);
    }
    for (const [r, e] of this.entries) if (e.frame !== frame) this.entries.delete(r);
    if (!previous) {
      for (const e of skinned) e.last = null;
      return;
    }
    for (const e of skinned) {
      if (e.last && e.lastFrame === frame - 1 && e.last.length === e.joints * 16) {
        this.reserve(this.count + e.joints);
        this.data.set(e.last, this.count * 16);
        e.previous = this.count;
        this.count += e.joints;
      }
      if (e.last?.length !== e.joints * 16) e.last = new Float32Array(e.joints * 16);
      e.last.set(this.data.subarray(e.first * 16, (e.first + e.joints) * 16));
      e.lastFrame = frame;
    }
  }

  /** A skinned renderer's palettes and bounds this frame (after prepare()), or null. */
  get(r: MeshRenderer): SkinDraw | null {
    const e = this.entries.get(r);
    return e && e.frame === this.frame ? e : null;
  }

  private reserve(count: number): void {
    if (count * 16 <= this.data.length) return;
    const grown = new Float32Array(new ArrayBuffer(2 ** Math.ceil(Math.log2(count)) * 64));
    grown.set(this.data.subarray(0, this.count * 16));
    this.data = grown;
  }
}

/** The object at `path` from `from`: child names separated by '/', '..' for the parent, '' or '.' for itself. */
export function resolvePath(from: GameObject, path: string): GameObject | null {
  let o: GameObject | null = from;
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    o = seg === '..' ? o.parent : (o.children.find((c) => c.name === seg) ?? null);
    if (!o) return null;
  }
  return o;
}

/** The path from `from` to `to` that resolvePath() follows back, or null when they aren't in the same hierarchy. */
export function relativePath(from: GameObject, to: GameObject): string | null {
  const up: GameObject[] = [];
  for (let o: GameObject | null = from; o; o = o.parent) up.push(o);
  const down: string[] = [];
  for (let o: GameObject | null = to; o; o = o.parent) {
    const i = up.indexOf(o);
    if (i >= 0) return [...Array<string>(i).fill('..'), ...down.reverse()].join('/');
    down.push(o.name);
  }
  return null;
}
