import { Component } from './component';
import { quat, type Quat, type Vec3 } from './math';
import { MeshRenderer } from './meshRenderer';
import { resolvePath } from './skin';
import { Terrain } from './terrain';
import type { GameObject } from './scene';
import type { Material } from './material';
import type { Mesh } from './mesh';

// Foliage: copies of one mesh (grass, flowers, stones, bushes) scattered over the surface of the meshes under an object,
// never objects of their own. A Foliage component on, say, the ground scatters its `source` object's mesh and material
// over the meshes of its object and everything under it (the source's own subtree aside), `density` per square meter,
// on slopes up to `maxSlope` and heights between `minHeight` and `maxHeight`. The scatter is seeded, so the same settings
// and surface always give the same instances and nothing but the settings is saved.
//
// The instances live on the GPU (foliageRenderer.ts): each frame a compute pass culls them against the camera (and,
// when they cast shadows, the shadow cascades and the point/spot shadow layers), thins them out with distance between `fadeStart` and `fadeEnd`, and draws
// what's left through the ordinary mesh pipelines with indirect draws. `cullFoliage()` here is that pass's CPU
// reference, which the render test compares it with. No GPU in this file.

/** Settings saved with a scene. Keep in sync with clone(). */
export const FOLIAGE_FIELDS = [
  'source', 'density', 'seed', 'scaleMin', 'scaleMax', 'alignToNormal', 'maxSlope', 'minHeight', 'maxHeight', 'fadeStart', 'fadeEnd', 'castShadows',
  'windStrength', 'windSpeed', 'windDirection', 'lodSource', 'lodDistance', 'mask', 'maskArea',
] as const;

/** Cells along each side of a density mask made by painting. */
export const MASK_SIZE = 256;

/** The settings that decide where instances go (the rest, fade, shadows and wind, apply when they're drawn). */
const SCATTER_FIELDS = ['source', 'lodSource', 'maskArea', 'density', 'seed', 'scaleMin', 'scaleMax', 'alignToNormal', 'maxSlope', 'minHeight', 'maxHeight'] as const;

/** Floats per instance: world position, scale, then the rotation quaternion. */
export const FOLIAGE_INSTANCE_FLOATS = 8;
/** Instances one Foliage scatters at most; past it, the rest of the surface stays bare. */
export const MAX_FOLIAGE_INSTANCES = 1 << 19;

type FoliageOptions = Partial<Pick<Foliage, (typeof FOLIAGE_FIELDS)[number]>>;

/** One scatter: the instances, and what they were made from. */
export interface FoliageInstances {
  /** FOLIAGE_INSTANCE_FLOATS per instance. */
  data: Float32Array<ArrayBuffer>;
  count: number;
  /** Changes whenever the instances do. */
  key: string;
  /** Whether MAX_FOLIAGE_INSTANCES cut the scatter short. */
  capped: boolean;
}

// Small ids for the scatter's key: which mesh, which renderer.
const ids = new WeakMap<object, number>();
let nextId = 1;
const objectId = (o: object) => {
  let id = ids.get(o);
  if (!id) ids.set(o, (id = nextId++));
  return id;
};
const meshId = objectId;

export class Foliage extends Component {
  /** Path from this object to the object whose mesh and material are scattered (often an inactive child). */
  source = '';
  /** Instances per square meter of surface. */
  density = 0.5;
  seed = 1;
  /** Each instance is scaled by a random amount between these. */
  scaleMin = 0.8;
  scaleMax = 1.2;
  /** 0: instances stand upright; 1: they lean with the surface. */
  alignToNormal = 0;
  /** Steeper surface (in degrees from level) stays bare. */
  maxSlope = 35;
  /** World heights the instances may stand at. */
  minHeight = -10000;
  maxHeight = 10000;
  /** Past `fadeStart` meters from the camera instances thin out, until none are left at `fadeEnd`. */
  fadeStart = 60;
  fadeEnd = 100;
  castShadows = false;
  /** How far the wind sways a point 1 m above the mesh's origin, in meters (0: still). */
  windStrength = 0;
  /** Sways per second. */
  windSpeed = 0.6;
  /** Degrees about the vertical: 0 blows toward +X, 90 toward −Z. */
  windDirection = 0;
  /** Path to an object with a simpler mesh (and its material) drawn instead past `lodDistance` ('' for none). */
  lodSource = '';
  /** Meters from the camera past which copies draw the LOD mesh, in every view (shadows switch with the camera's). */
  lodDistance = 40;
  /**
   * Where copies grow, painted in the editor: a square grid of density factors (0…255) over `maskArea`, encoded by
   * encodeMask(). Empty: everywhere. Outside the area the mask's edge cells apply.
   */
  mask = '';
  /** The mask's world rectangle: min x, min z, max x, max z. */
  maskArea = [0, 0, 0, 0];

  private _maskSource = '';
  private _maskGrid: MaskGrid | null = null;
  private _maskVersion = 0;

  private _scatter: FoliageInstances | null = null;

  constructor(opts: FoliageOptions = {}) {
    super();
    Object.assign(this, opts);
  }

  /** The object whose mesh and material are scattered, or null. */
  sourceObject(): GameObject | null {
    return this.source ? resolvePath(this.gameObject, this.source) : null;
  }

  /** The scattered mesh and its material, or null when the source has none (or a skinned mesh, which can't be). */
  look(): { mesh: Mesh; material: Material } | null {
    const src = this.sourceObject();
    return src?.mesh && src.material && !src.mesh.skin ? { mesh: src.mesh, material: src.material } : null;
  }

  /** The far level's mesh and material, or null when there's none (`lodSource` empty, missing or without a mesh). */
  lodLook(): { mesh: Mesh; material: Material } | null {
    const src = this.lodSource ? resolvePath(this.gameObject, this.lodSource) : null;
    return src?.mesh && src.material && !src.mesh.skin ? { mesh: src.mesh, material: src.material } : null;
  }

  /**
   * The renderers scattered over: this object's and its active descendants' (and their terrains' chunks), outside the
   * source's and the LOD source's subtrees.
   */
  surface(): MeshRenderer[] {
    const src = this.sourceObject();
    const lod = this.lodSource ? resolvePath(this.gameObject, this.lodSource) : null;
    const out: MeshRenderer[] = [];
    this.gameObject.traverse((o) => {
      if (o === src || o === lod || !o.activeInHierarchy) return true;
      const r = o.getComponent(MeshRenderer);
      if (r?.mesh) out.push(r);
      // A terrain's full-detail chunks.
      const t = o.getComponent(Terrain);
      if (t?.enabled) out.push(...t.surfaceRenderers());
    });
    return out;
  }

  /** The instances, scattered again when the settings, the source's mesh or the surface changed. */
  instances(): FoliageInstances {
    const surface = this.surface();
    const look = this.look();
    const mask = this.maskGrid();
    let key = SCATTER_FIELDS.map((f) => this[f]).join(',') + `|${look ? meshId(look.mesh) : 0}|${mask ? this._maskVersion : 0}`;
    for (const r of surface) {
      r.transform.worldMatrix; // brings the version up to date
      key += `|${objectId(r)}:${meshId(r.mesh!)}:${r.transform._worldVersion}`;
    }
    if (this._scatter?.key !== key) this._scatter = { ...scatterFoliage(this, surface), key };
    return this._scatter;
  }

  /** The decoded mask, or null when there's none (or it doesn't decode). Decoded again when `mask` changes. */
  maskGrid(): MaskGrid | null {
    if (this.mask !== this._maskSource) {
      this._maskSource = this.mask;
      this._maskGrid = this.mask ? decodeMask(this.mask) : null;
      this._maskVersion++;
    }
    return this._maskGrid;
  }

  /** The density factor at world (x, z): 0…1, bilinear between cells; 1 without a mask. */
  maskAt(x: number, z: number): number {
    const grid = this.maskGrid();
    return grid ? sampleMask(grid, this.maskArea, x, z) : 1;
  }

  /**
   * Paints the mask with a soft round brush: toward full density (or, with `erase`, none) by up to `strength` (0…1)
   * at the center, fading to nothing at `radius` meters. Without a mask yet, makes one full everywhere over the
   * surface's bounds first.
   */
  paint(x: number, z: number, radius: number, strength: number, erase: boolean): void {
    let grid = this.maskGrid();
    if (!grid) {
      this.maskArea = surfaceArea(this.surface());
      grid = { size: MASK_SIZE, cells: new Uint8Array(MASK_SIZE * MASK_SIZE).fill(255) };
    }
    const [x0, z0, x1, z1] = this.maskArea;
    const n = grid.size;
    const cw = (x1 - x0) / n, ch = (z1 - z0) / n;
    if (!(cw > 0 && ch > 0)) return;
    const target = erase ? 0 : 255;
    const ia = Math.max(0, Math.floor((x - radius - x0) / cw)), ib = Math.min(n - 1, Math.ceil((x + radius - x0) / cw));
    const ja = Math.max(0, Math.floor((z - radius - z0) / ch)), jb = Math.min(n - 1, Math.ceil((z + radius - z0) / ch));
    let changed = false;
    for (let j = ja; j <= jb; j++) {
      for (let i = ia; i <= ib; i++) {
        const d = Math.hypot(x0 + (i + 0.5) * cw - x, z0 + (j + 0.5) * ch - z) / Math.max(radius, 1e-6);
        if (d >= 1) continue;
        const k = Math.min(1, Math.max(0, strength)) * (1 - d * d) * (1 - d * d);
        const c = j * n + i, v = grid.cells[c];
        const next = Math.round(v + (target - v) * k);
        if (next !== v) {
          grid.cells[c] = next;
          changed = true;
        }
      }
    }
    if (!changed && this.mask) return;
    this.mask = this._maskSource = encodeMask(grid);
    this._maskGrid = grid;
    this._maskVersion++;
  }

  clone(): Foliage {
    const f = new Foliage();
    for (const k of FOLIAGE_FIELDS) (f as unknown as Record<string, unknown>)[k] = this[k];
    f.maskArea = [...this.maskArea];
    f.enabled = this.enabled;
    return f;
  }
}

/** A density mask: `size` × `size` factors (0…255), row by row along x, rows along z. */
export interface MaskGrid {
  size: number;
  cells: Uint8Array;
}

/**
 * A mask as text: its size, then its cells run-length encoded (a value byte and a varint run each) in base64, as in
 * "256:…". Painted masks are mostly long runs, so they stay small in a scene file.
 */
export function encodeMask(grid: MaskGrid): string {
  const out: number[] = [];
  const c = grid.cells;
  for (let i = 0; i < c.length; ) {
    let run = 1;
    while (i + run < c.length && c[i + run] === c[i]) run++;
    out.push(c[i]);
    for (let r = run; ; r >>>= 7) {
      if (r < 128) {
        out.push(r);
        break;
      }
      out.push((r & 127) | 128);
    }
    i += run;
  }
  let binary = '';
  for (let i = 0; i < out.length; i += 4096) binary += String.fromCharCode(...out.slice(i, i + 4096));
  return `${grid.size}:${btoa(binary)}`;
}

/** encodeMask()'s inverse, or null for text that isn't a whole mask. */
export function decodeMask(text: string): MaskGrid | null {
  const colon = text.indexOf(':');
  const size = Number(text.slice(0, colon));
  if (colon < 0 || !Number.isInteger(size) || size < 1 || size > 4096) return null;
  let binary: string;
  try {
    binary = atob(text.slice(colon + 1));
  } catch {
    return null;
  }
  const cells = new Uint8Array(size * size);
  let at = 0;
  for (let i = 0; i < binary.length && at <= cells.length; ) {
    const value = binary.charCodeAt(i++);
    let run = 0;
    for (let shift = 0; i < binary.length; shift += 7) {
      const b = binary.charCodeAt(i++);
      run |= (b & 127) << shift;
      if (b < 128) break;
    }
    if (at + run > cells.length) return null;
    cells.fill(value, at, at + run);
    at += run;
  }
  return at === cells.length ? { size, cells } : null;
}

/** The mask's factor (0…1) at world (x, z) over `area` [min x, min z, max x, max z]: bilinear, edges clamped. */
export function sampleMask(grid: MaskGrid, area: readonly number[], x: number, z: number): number {
  const n = grid.size;
  const fx = Math.min(n - 1, Math.max(0, ((x - area[0]) / (area[2] - area[0] || 1)) * n - 0.5));
  const fz = Math.min(n - 1, Math.max(0, ((z - area[1]) / (area[3] - area[1] || 1)) * n - 0.5));
  const i = Math.min(n - 2, Math.floor(fx)), j = Math.min(n - 2, Math.floor(fz));
  if (n === 1) return grid.cells[0] / 255;
  const tx = fx - i, tz = fz - j, c = grid.cells;
  const a = c[j * n + i] + (c[j * n + i + 1] - c[j * n + i]) * tx;
  const b = c[(j + 1) * n + i] + (c[(j + 1) * n + i + 1] - c[(j + 1) * n + i]) * tx;
  return (a + (b - a) * tz) / 255;
}

/** The world x/z rectangle the renderers' bounds cover. */
function surfaceArea(surface: readonly MeshRenderer[]): number[] {
  const area = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of surface) {
    const w = r.transform.worldMatrix, lo = r.mesh!.boundsMin, hi = r.mesh!.boundsMax;
    for (let k = 0; k < 8; k++) {
      const p = [k & 1 ? hi[0] : lo[0], k & 2 ? hi[1] : lo[1], k & 4 ? hi[2] : lo[2]];
      const x = w[0] * p[0] + w[4] * p[1] + w[8] * p[2] + w[12], z = w[2] * p[0] + w[6] * p[1] + w[10] * p[2] + w[14];
      area[0] = Math.min(area[0], x);
      area[1] = Math.min(area[1], z);
      area[2] = Math.max(area[2], x);
      area[3] = Math.max(area[3], z);
    }
  }
  return Number.isFinite(area[0]) ? area : [0, 0, 0, 0];
}

/** A deterministic hash of two integers to an unsigned 32-bit integer. */
function hash2(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
}

/** A small seeded generator (mulberry32): numbers in 0…1. */
function generator(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The rotation that turns +Y to the unit vector `to`. */
function fromUp(to: Readonly<Vec3>): Quat {
  // Axis up × to = (to.z, 0, −to.x); half-angle form avoids the trigonometry.
  const w = 1 + to[1];
  if (w < 1e-6) return [1, 0, 0, 0];
  const q: Quat = [to[2], 0, -to[0], w];
  const l = Math.hypot(...q);
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

/**
 * Scatters `f`'s instances over `surface` (world space). Each triangle gets area × density instances on average, from
 * a generator seeded by the Foliage's seed, the renderer's place in the surface and the triangle's, so instances stay
 * put when other parts of the surface change.
 */
export function scatterFoliage(f: Foliage, surface: readonly MeshRenderer[]): Omit<FoliageInstances, 'key'> {
  let data = new Float32Array(new ArrayBuffer(1024 * FOLIAGE_INSTANCE_FLOATS * 4));
  let count = 0;
  let capped = false;
  const minUp = Math.cos((Math.min(90, Math.max(0, f.maxSlope)) * Math.PI) / 180);
  const lo = Math.min(f.scaleMin, f.scaleMax), hi = Math.max(f.scaleMin, f.scaleMax);
  const density = Math.max(0, f.density);
  const mask = f.maskGrid();
  const p0 = [0, 0, 0], p1 = [0, 0, 0], p2 = [0, 0, 0], n0 = [0, 0, 0], n1 = [0, 0, 0], n2 = [0, 0, 0];
  surface.forEach((r, ri) => {
    if (capped || density === 0) return;
    const mesh = r.mesh!, v = mesh.vertices, idx = mesh.indices;
    const w = r.transform.worldMatrix, nm = r.transform.normalMatrix;
    const point = (i: number, out: number[]) => {
      const x = v[i * 8], y = v[i * 8 + 1], z = v[i * 8 + 2];
      out[0] = w[0] * x + w[4] * y + w[8] * z + w[12];
      out[1] = w[1] * x + w[5] * y + w[9] * z + w[13];
      out[2] = w[2] * x + w[6] * y + w[10] * z + w[14];
    };
    const normal = (i: number, out: number[]) => {
      const x = v[i * 8 + 3], y = v[i * 8 + 4], z = v[i * 8 + 5];
      out[0] = nm[0] * x + nm[4] * y + nm[8] * z;
      out[1] = nm[1] * x + nm[5] * y + nm[9] * z;
      out[2] = nm[2] * x + nm[6] * y + nm[10] * z;
    };
    for (let t = 0; t + 2 < idx.length && !capped; t += 3) {
      point(idx[t], p0);
      point(idx[t + 1], p1);
      point(idx[t + 2], p2);
      const ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
      const bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
      const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
      const area = Math.hypot(cx, cy, cz) / 2;
      const expected = area * density;
      const triangleSeed = hash2(hash2(f.seed, ri), t / 3);
      const random = generator(triangleSeed);
      const n = Math.floor(expected) + (random() < expected - Math.floor(expected) ? 1 : 0);
      if (n === 0) continue;
      normal(idx[t], n0);
      normal(idx[t + 1], n1);
      normal(idx[t + 2], n2);
      for (let k = 0; k < n; k++) {
        // A uniform point in the triangle.
        let u = random(), s = random();
        if (u + s > 1) {
          u = 1 - u;
          s = 1 - s;
        }
        const yaw = random() * Math.PI * 2, scale = lo + (hi - lo) * random();
        const px = p0[0] + ax * u + bx * s, py = p0[1] + ay * u + by * s, pz = p0[2] + az * u + bz * s;
        let nx = n0[0] + (n1[0] - n0[0]) * u + (n2[0] - n0[0]) * s;
        let ny = n0[1] + (n1[1] - n0[1]) * u + (n2[1] - n0[1]) * s;
        let nz = n0[2] + (n1[2] - n0[2]) * u + (n2[2] - n0[2]) * s;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        if (ny < minUp || py < f.minHeight || py > f.maxHeight) continue;
        // The mask thins copies out where it's painted down, by a number of the copy's own (not the generator's, so
        // copies where the mask is full stay exactly where they were without it).
        if (mask && hash2(triangleSeed ^ 0x6a09e667, k) / 4294967296 >= sampleMask(mask, f.maskArea, px, pz)) continue;
        if (count === MAX_FOLIAGE_INSTANCES) {
          capped = true;
          break;
        }
        // Lean toward the surface by alignToNormal, then turn about the (leaned) up axis.
        const a = Math.min(1, Math.max(0, f.alignToNormal));
        const ux = nx * a, uy = 1 - a + ny * a, uz = nz * a, ul = Math.hypot(ux, uy, uz);
        const q = quat.multiply(fromUp([ux / ul, uy / ul, uz / ul]), quat.fromAxisAngle([0, 1, 0], yaw));
        if ((count + 1) * FOLIAGE_INSTANCE_FLOATS > data.length) {
          const grown = new Float32Array(new ArrayBuffer(data.length * 2 * 4));
          grown.set(data);
          data = grown;
        }
        data.set([px, py, pz, scale, q[0], q[1], q[2], q[3]], count * FOLIAGE_INSTANCE_FLOATS);
        count++;
      }
    }
  });
  return { data, count, capped };
}

/** The fade's threshold for instance `i` (0…1, uniform, below 1): it's drawn while the fade at its distance is at most this. */
export function fadeThreshold(i: number): number {
  return hash2(i, 0x5bd1e995) / 4294967296;
}

/** How far into the fade `distance` is: 0 before `start`, 1 at `end` and past it. */
export function fadeAmount(distance: number, start: number, end: number): number {
  return end > start ? Math.min(1, Math.max(0, (distance - start) / (end - start))) : distance >= end ? 1 : 0;
}

/**
 * The CPU reference of the cull pass: the instances (`data`, `count`) whose bounding sphere is inside `planes` (24
 * floats, frustumPlanes()) and that the fade keeps at their distance from `eye`. `center` and `radius` are the mesh's
 * bounding sphere in its own space. With `far`, the ones farther than `lodDistance` go there instead (the LOD level).
 */
export function cullFoliage(
  data: Float32Array,
  count: number,
  planes: Float32Array,
  eye: Readonly<Vec3>,
  fadeStart: number,
  fadeEnd: number,
  center: Readonly<Vec3>,
  radius: number,
  far: number[] | null = null,
  lodDistance = Infinity,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const o = i * FOLIAGE_INSTANCE_FLOATS;
    const s = data[o + 3];
    const c = quat.rotateVec3([data[o + 4], data[o + 5], data[o + 6], data[o + 7]], [center[0] * s, center[1] * s, center[2] * s]);
    const x = data[o] + c[0], y = data[o + 1] + c[1], z = data[o + 2] + c[2], r = radius * s;
    const d = Math.hypot(x - eye[0], y - eye[1], z - eye[2]);
    if (fadeAmount(d, fadeStart, fadeEnd) > fadeThreshold(i)) continue;
    let inside = true;
    for (let p = 0; p < 24 && inside; p += 4) {
      const a = planes[p], b = planes[p + 1], cc = planes[p + 2];
      if (a * x + b * y + cc * z + planes[p + 3] < -r * Math.hypot(a, b, cc)) inside = false;
    }
    if (inside) (far && d > lodDistance ? far : out).push(i);
  }
  return out;
}
