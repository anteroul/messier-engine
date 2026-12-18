import { Component } from './component';
import { Material, type Texture } from './material';
import { mat4, type Mat4, type Vec3 } from './math';
import { Mesh, type ResourceRef } from './mesh';
import { MeshRenderer } from './meshRenderer';
import { GameObject } from './scene';

// Terrain: a heightfield ground. Its heights live in a TerrainData (a `.terrain` asset: a square grid of
// (resolution + 1)² heights in meters), spread over `size` × `size` meters centered on the object; the object's own
// material (a MeshRenderer without a mesh) colors it, and its world transform moves, turns and scales it like any mesh.
//
// It draws as chunks of CHUNK × CHUNK cells, each at one of LOD_LEVELS detail levels picked by its distance from the
// camera (every level halves the vertices along each side), with skirts hanging from their edges so neighbouring levels
// don't show cracks. The chunks are MeshRenderers of hidden objects the Terrain owns (not in the scene): the renderer
// adds them to the frame's draws, so they're culled, batched, shadowed and lit like any mesh. Raycasts walk the grid,
// the physics world builds a heightfield collider for a RigidBody whose shape is 'terrain', and navmesh bakes and
// Foliage take its full-detail triangles. No GPU in this file.

/** Cells along a chunk's side at full detail. */
export const TERRAIN_CHUNK = 32;
/** Detail levels: level l draws every 2^l-th grid point. */
export const TERRAIN_LOD_LEVELS = 4;
/** Resolutions a TerrainData may have: whole chunks, 32 … 2048 cells along a side. */
export const TERRAIN_RESOLUTIONS = [32, 64, 128, 256, 512, 1024, 2048] as const;

export const TERRAIN_EXTENSION = '.terrain';
export const isTerrainFile = (name: string) => name.toLowerCase().endsWith(TERRAIN_EXTENSION);
const MAGIC = 0x5245544d; // "MTER", little-endian
/** Version 2 added the optional splat weights (flag 1 in the header's last word). */
const FILE_VERSION = 2;
/** Splat layers a terrain blends at most. */
export const TERRAIN_LAYERS = 4;
const HEADER_BYTES = 16;

/** Settings saved with a scene (the data is saved as a ref, `data`). Keep in sync with clone(). */
export const TERRAIN_FIELDS = ['size', 'textureScale'] as const;

/** Grid points edited: the rectangle from (i0, j0) to (i1, j1), inclusive. */
export type TerrainRegion = [i0: number, j0: number, i1: number, j1: number];

/** Sculpting tools: raise or lower the ground, smooth it, or flatten it toward a height. */
export type SculptTool = 'raise' | 'lower' | 'smooth' | 'flatten';
export const SCULPT_TOOLS: readonly SculptTool[] = ['raise', 'lower', 'smooth', 'flatten'];

/** Edits a TerrainData remembers, so a terrain that missed a few rebuilds only the chunks they touched. */
const EDIT_LOG = 64;

/** A terrain's heights: (resolution + 1)² of them in meters, row by row along x, rows along z. */
export class TerrainData {
  /** Bumped by every edit (which callers make through `heights` and then `changed()`). */
  version = 0;
  private readonly _edits: { version: number; region: TerrainRegion }[] = [];
  /** Set when the data comes from (or is saved as) a project asset. */
  ref?: ResourceRef;
  /**
   * How much each splat layer covers each grid point: TERRAIN_LAYERS bytes per point, in the heights' order, summing to
   * 255 (about). Null until painted: all the first layer.
   */
  splat: Uint8Array<ArrayBuffer> | null = null;
  /** Bumped by every splat edit (`splatChanged()`), with the regions in a log like the heights'. */
  splatVersion = 0;
  private readonly _splatEdits: { version: number; region: TerrainRegion }[] = [];

  constructor(
    public name: string,
    readonly resolution: number,
    readonly heights: Float32Array<ArrayBuffer> = new Float32Array((resolution + 1) * (resolution + 1)),
  ) {
    if (!(TERRAIN_RESOLUTIONS as readonly number[]).includes(resolution)) throw new Error(`terrain resolution ${resolution} isn't one of ${TERRAIN_RESOLUTIONS.join(', ')}`);
    if (heights.length !== (resolution + 1) * (resolution + 1)) throw new Error('terrain heights don\'t match the resolution');
  }

  /** Points along a side. */
  get points(): number {
    return this.resolution + 1;
  }

  /** The height at grid point (i, j), clamped to the grid. */
  at(i: number, j: number): number {
    const n = this.resolution;
    return this.heights[Math.min(n, Math.max(0, j)) * (n + 1) + Math.min(n, Math.max(0, i))];
  }

  /**
   * Call after editing `heights`: drawing, collisions and everything else built from them update. `region` (the grid
   * points edited) lets the drawing rebuild only the chunks it touches; without it, everything is.
   */
  changed(region?: TerrainRegion): void {
    this.version++;
    this._edits.push({ version: this.version, region: region ?? [0, 0, this.resolution, this.resolution] });
    if (this._edits.length > EDIT_LOG) this._edits.shift();
  }

  /** The regions edited after `version`, or null when they're too long ago to know (treat it as everything). */
  editsSince(version: number): TerrainRegion[] | null {
    if (version === this.version) return [];
    const first = this._edits[0];
    if (!first || first.version > version + 1) return null;
    return this._edits.filter((e) => e.version > version).map((e) => e.region);
  }

  /** Call after editing `splat` (or setting it): the terrain's splat map updates over `region` (everything without it). */
  splatChanged(region?: TerrainRegion): void {
    this.splatVersion++;
    this._splatEdits.push({ version: this.splatVersion, region: region ?? [0, 0, this.resolution, this.resolution] });
    if (this._splatEdits.length > EDIT_LOG) this._splatEdits.shift();
  }

  /** The splat regions edited after `version`, or null when that's too long ago to know (treat it as everything). */
  splatEditsSince(version: number): TerrainRegion[] | null {
    if (version === this.splatVersion) return [];
    const first = this._splatEdits[0];
    if (!first || first.version > version + 1) return null;
    return this._splatEdits.filter((e) => e.version > version).map((e) => e.region);
  }

  /** The splat weights, made (all the first layer) if there were none. */
  splatWeights(): Uint8Array<ArrayBuffer> {
    if (!this.splat) {
      this.splat = new Uint8Array(this.points * this.points * TERRAIN_LAYERS);
      for (let k = 0; k < this.splat.length; k += TERRAIN_LAYERS) this.splat[k] = 255;
    }
    return this.splat;
  }

  /** The lowest and highest heights. */
  range(): [number, number] {
    let lo = Infinity, hi = -Infinity;
    for (const h of this.heights) {
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
    return [lo, hi];
  }
}

/**
 * The `.terrain` file of `data`: a 16-byte header ("MTER", version, resolution, flags), the heights as float32, then
 * with flag 1 the splat weights (TERRAIN_LAYERS bytes per point).
 */
export function encodeTerrain(data: TerrainData): Uint8Array<ArrayBuffer> {
  const splat = data.splat;
  const out = new Uint8Array(HEADER_BYTES + data.heights.byteLength + (splat?.byteLength ?? 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, FILE_VERSION, true);
  view.setUint32(8, data.resolution, true);
  view.setUint32(12, splat ? 1 : 0, true);
  const heights = new DataView(out.buffer, HEADER_BYTES);
  for (let i = 0; i < data.heights.length; i++) heights.setFloat32(i * 4, data.heights[i], true);
  if (splat) out.set(splat, HEADER_BYTES + data.heights.byteLength);
  return out;
}

/** encodeTerrain()'s inverse (version 1 files too). Throws on bytes that aren't a terrain this version reads. */
export function decodeTerrain(bytes: Uint8Array, name: string): TerrainData {
  if (bytes.byteLength < HEADER_BYTES) throw new Error('not a terrain file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) throw new Error('not a terrain file');
  const version = view.getUint32(4, true);
  if (version > FILE_VERSION) throw new Error(`terrain file version ${version} is newer than this engine reads (${FILE_VERSION})`);
  const resolution = view.getUint32(8, true);
  const flags = version >= 2 ? view.getUint32(12, true) : 0;
  const count = (resolution + 1) * (resolution + 1);
  const splatBytes = flags & 1 ? count * TERRAIN_LAYERS : 0;
  if (bytes.byteLength < HEADER_BYTES + count * 4 + splatBytes) throw new Error('terrain file is cut short');
  const heights = new Float32Array(count);
  for (let i = 0; i < count; i++) heights[i] = view.getFloat32(HEADER_BYTES + i * 4, true);
  const data = new TerrainData(name, resolution, heights);
  if (splatBytes) data.splat = bytes.slice(HEADER_BYTES + count * 4, HEADER_BYTES + count * 4 + splatBytes);
  return data;
}

const dataIds = new WeakMap<TerrainData, number>();
let nextDataId = 1;
/** A small id per TerrainData object (another object is other heights, whatever its version). */
function dataId(d: TerrainData): number {
  let id = dataIds.get(d);
  if (!id) dataIds.set(d, (id = nextDataId++));
  return id;
}

/** A layer's fields, as the editor edits them (scenes save the texture as a ref). Keep in sync with clone(). */
export const TERRAIN_LAYER_FIELDS = ['name', 'color', 'texture', 'tile', 'roughness'] as const;

/** A splat layer: a color times an optional texture repeating every `tile` meters, and its roughness. */
export class TerrainLayer {
  name = 'Layer';
  /** Linear color (times the texture). */
  color: Vec3 = [0.5, 0.5, 0.5];
  /** An sRGB image, or null (the color alone). */
  texture: Texture | null = null;
  /** Meters per repeat of the texture. */
  tile = 4;
  roughness = 0.9;

  constructor(init: Partial<Pick<TerrainLayer, 'name' | 'color' | 'texture' | 'tile' | 'roughness'>> = {}) {
    Object.assign(this, init);
  }

  clone(): TerrainLayer {
    return new TerrainLayer({ name: this.name, color: [...this.color] as Vec3, texture: this.texture, tile: this.tile, roughness: this.roughness });
  }
}

/** One chunk's renderer at the detail it draws with now. */
interface Chunk {
  holder: GameObject;
  renderer: MeshRenderer;
  level: number;
}

export class Terrain extends Component {
  /** The heights (a `.terrain` asset), or null (nothing drawn). */
  data: TerrainData | null = null;
  /** Width and depth in meters (the object's local units), centered on the object. */
  size = 100;
  /** Meters per repeat of the material's textures (when there are no layers and the material colors the terrain). */
  textureScale = 4;
  /** Splat layers (up to TERRAIN_LAYERS), blended by the data's splat weights. Empty: the object's material colors it. */
  layers: TerrainLayer[] = [];

  private _chunks: Chunk[] = [];
  /** Full-detail chunk renderers that aren't drawn: the surface Foliage and navmesh bakes read. */
  private _surface: MeshRenderer[] = [];
  /** Chunk meshes by meshSlot(): per chunk, per level, with and without skirts. */
  private _meshes: (Mesh | undefined)[] = [];
  private _built = '';
  /** The data's version the cached meshes were made for. */
  private _seen = -1;
  private _placed = -1;
  /** What the chunks are drawn with: a material whose `terrain` is this, which the renderer draws with the layers. */
  private _material: Material | null = null;

  constructor(opts: Partial<Pick<Terrain, 'data' | (typeof TERRAIN_FIELDS)[number]>> = {}) {
    super();
    Object.assign(this, opts);
  }

  /** Meters between grid points. */
  get cellSize(): number {
    return this.data ? this.size / this.data.resolution : 0;
  }

  /** The height (local y) at local (x, z), as the full-detail triangles have it; 0 off the terrain or without data. */
  heightAt(x: number, z: number): number {
    const d = this.data;
    if (!d) return 0;
    const n = d.resolution, cell = this.size / n;
    const fx = Math.min(n - 1e-6, Math.max(0, (x + this.size / 2) / cell));
    const fz = Math.min(n - 1e-6, Math.max(0, (z + this.size / 2) / cell));
    const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j;
    const h00 = d.at(i, j), h10 = d.at(i + 1, j), h01 = d.at(i, j + 1), h11 = d.at(i + 1, j + 1);
    // Each cell is split from its (−x, −z) corner to its (+x, +z) corner, as chunkMesh() triangulates.
    return tx >= tz ? h00 + (h10 - h00) * tx + (h11 - h10) * tz : h00 + (h01 - h00) * tz + (h11 - h01) * tx;
  }

  /**
   * Where a ray (local space; `dir` needn't be unit length) first meets the terrain, as a distance along `dir` in its
   * units, or null. Walks the cells the ray crosses (above the terrain's lowest point), testing their two triangles.
   */
  raycastLocal(origin: Readonly<Vec3>, dir: Readonly<Vec3>): number | null {
    const d = this.data;
    if (!d) return null;
    const half = this.size / 2, n = d.resolution, cell = this.size / n;
    const [lo, hi] = d.range();
    // Clip the ray to the terrain's box.
    let t0 = 0, t1 = Infinity;
    const min = [-half, lo - 1e-3, -half], max = [half, hi + 1e-3, half];
    for (let k = 0; k < 3; k++) {
      if (Math.abs(dir[k]) < 1e-12) {
        if (origin[k] < min[k] || origin[k] > max[k]) return null;
        continue;
      }
      let a = (min[k] - origin[k]) / dir[k], b = (max[k] - origin[k]) / dir[k];
      if (a > b) [a, b] = [b, a];
      t0 = Math.max(t0, a);
      t1 = Math.min(t1, b);
      if (t0 > t1) return null;
    }
    // Grid traversal (Amanatides–Woo) over x and z, from where the ray enters the box.
    const px = origin[0] + dir[0] * t0, pz = origin[2] + dir[2] * t0;
    let i = Math.min(n - 1, Math.max(0, Math.floor((px + half) / cell)));
    let j = Math.min(n - 1, Math.max(0, Math.floor((pz + half) / cell)));
    const stepI = dir[0] > 0 ? 1 : -1, stepJ = dir[2] > 0 ? 1 : -1;
    const next = (c: number, step: number, p0: number, dk: number) => (Math.abs(dk) < 1e-12 ? Infinity : ((-half + (c + (step > 0 ? 1 : 0)) * cell - p0) / dk));
    let tMaxI = t0 + next(i, stepI, px, dir[0]), tMaxJ = t0 + next(j, stepJ, pz, dir[2]);
    const tDeltaI = Math.abs(dir[0]) < 1e-12 ? Infinity : cell / Math.abs(dir[0]);
    const tDeltaJ = Math.abs(dir[2]) < 1e-12 ? Infinity : cell / Math.abs(dir[2]);
    const p = (gi: number, gj: number): Vec3 => [-half + gi * cell, d.at(gi, gj), -half + gj * cell];
    for (let guard = 0; guard < 4 * n + 4 && i >= 0 && j >= 0 && i < n && j < n; guard++) {
      const a = p(i, j), b = p(i + 1, j), c = p(i, j + 1), e = p(i + 1, j + 1);
      const hit = minT(rayTriangle(origin, dir, a, e, b), rayTriangle(origin, dir, a, c, e));
      if (hit !== null && hit >= t0 - 1e-6) return hit;
      if (Math.min(tMaxI, tMaxJ) > t1) break;
      if (tMaxI < tMaxJ) {
        i += stepI;
        tMaxI += tDeltaI;
      } else {
        j += stepJ;
        tMaxJ += tDeltaJ;
      }
    }
    return null;
  }

  /**
   * The chunk renderers to draw this frame, each at the detail its distance from `eye` (world space) calls for. Their
   * objects follow this one's world transform, material and shadow setting.
   */
  renderers(eye: Readonly<Vec3>): MeshRenderer[] {
    const d = this.data;
    if (!d || !this.attached) return [];
    this.sync();
    const world = this.transform.worldMatrix;
    const chunks = d.resolution / TERRAIN_CHUNK;
    const chunkSize = this.size / chunks;
    // The world size of a chunk, for its distance in chunks (scaled objects switch detail at scaled distances).
    const scale = Math.max(Math.hypot(world[0], world[1], world[2]), Math.hypot(world[8], world[9], world[10]), 1e-6);
    const material = this.material();
    const casts = this.gameObject.castShadows;
    const out: MeshRenderer[] = [];
    this._chunks.forEach((chunk, k) => {
      const cx = k % chunks, cz = Math.floor(k / chunks);
      const lx = -this.size / 2 + (cx + 0.5) * chunkSize, lz = -this.size / 2 + (cz + 0.5) * chunkSize;
      const ly = d.at(Math.min(d.resolution, (cx + 0.5) * TERRAIN_CHUNK), Math.min(d.resolution, (cz + 0.5) * TERRAIN_CHUNK));
      const wx = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
      const wy = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
      const wz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
      // Distance in chunk widths, past the chunk's own half width. Level l covers 2^(l−1) … 2^l of them (level 0 up to
      // one), with a tenth of slack each way so a chunk on a boundary doesn't flicker between levels.
      const dist = Math.max(0, Math.hypot(wx - eye[0], wy - eye[1], wz - eye[2]) / (chunkSize * scale) - 0.75);
      let level = chunk.level;
      while (level < TERRAIN_LOD_LEVELS - 1 && dist > 2 ** level * 1.1) level++;
      while (level > 0 && dist < 2 ** (level - 1) * 0.9) level--;
      chunk.level = level;
      const mesh = this.chunkMesh(cx, cz, chunk.level);
      if (chunk.renderer.mesh !== mesh) chunk.renderer.mesh = mesh;
      chunk.renderer.material = material;
      chunk.renderer.castShadows = casts;
      out.push(chunk.renderer);
    });
    return out;
  }

  /** Full-detail renderers of every chunk (not drawn), following this object: what Foliage and navmesh bakes use. */
  surfaceRenderers(): MeshRenderer[] {
    if (!this.data || !this.attached) return [];
    this.sync();
    const chunks = this.data.resolution / TERRAIN_CHUNK;
    this._surface.forEach((r, k) => {
      const mesh = this.chunkMesh(k % chunks, Math.floor(k / chunks), 0, false);
      if (r.mesh !== mesh) r.mesh = mesh;
    });
    return this._surface;
  }

  /** The mesh of chunk (cx, cz) at detail `level`, with skirts unless `skirts` is false. Cached per data version. */
  chunkMesh(cx: number, cz: number, level: number, skirts = true): Mesh {
    const d = this.data!;
    const slot = ((cz * (d.resolution / TERRAIN_CHUNK) + cx) * TERRAIN_LOD_LEVELS + level) * 2 + (skirts ? 1 : 0);
    return (this._meshes[slot] ??= buildChunk(d, this.size, cx, cz, level, skirts));
  }

  /**
   * Sculpts the heights around local (x, z) with a soft round brush of `radius` meters: `raise` and `lower` move them
   * by up to `amount` meters at the center, `smooth` and `flatten` (toward `level`) move them by up to the share
   * `amount` (0…1) of the way. Returns the grid points changed (null: none), already reported to `data.changed()`.
   */
  /**
   * The material the chunks are drawn with (the renderer's terrain variant): a Material whose `terrain` is this. It's
   * opaque and one-sided; the layers (`drawLayers()`) and the splat map color it.
   */
  material(): Material {
    if (!this._material) {
      this._material = new Material(`${this.gameObject?.name ?? 'Terrain'} terrain`);
      this._material.terrain = this;
    }
    return this._material;
  }

  /**
   * The layers as drawn: `layers` (up to TERRAIN_LAYERS), or without any, the object's material as the one layer (its
   * color, texture and roughness, repeating every `textureScale` meters).
   */
  drawLayers(): { color: Vec3; texture: Texture | null; tile: number; roughness: number }[] {
    if (this.layers.length) return this.layers.slice(0, TERRAIN_LAYERS).map((l) => ({ color: l.color, texture: l.texture, tile: l.tile, roughness: l.roughness }));
    const m = this.gameObject?.material;
    return [{ color: m ? [m.baseColor[0], m.baseColor[1], m.baseColor[2]] : [0.5, 0.5, 0.5], texture: m?.baseColorTexture ?? null, tile: this.textureScale, roughness: m?.roughness ?? 0.9 }];
  }

  /**
   * Paints splat layer `layer` around local (x, z) with a soft round brush of `radius` meters: up to `strength` (0…1)
   * of the way to covering it fully at the center, the other layers giving way in proportion. Returns the grid points
   * changed (null: none), already reported to `data.splatChanged()`.
   */
  paintSplat(x: number, z: number, radius: number, strength: number, layer: number): TerrainRegion | null {
    const d = this.data;
    if (!d || radius <= 0 || layer < 0 || layer >= TERRAIN_LAYERS) return null;
    const n = d.resolution, cell = this.size / n, half = this.size / 2;
    const i0 = Math.max(0, Math.floor((x - radius + half) / cell)), i1 = Math.min(n, Math.ceil((x + radius + half) / cell));
    const j0 = Math.max(0, Math.floor((z - radius + half) / cell)), j1 = Math.min(n, Math.ceil((z + radius + half) / cell));
    if (i0 > i1 || j0 > j1) return null;
    const w = d.splatWeights();
    let changed = false;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const r = Math.hypot(-half + i * cell - x, -half + j * cell - z) / radius;
        if (r >= 1) continue;
        const k = Math.min(1, Math.max(0, strength)) * (1 - r * r) * (1 - r * r);
        const o = (j * (n + 1) + i) * TERRAIN_LAYERS;
        const old = w[o + layer];
        const next = Math.min(255, Math.round(old + (255 - old) * k));
        if (next === old) continue;
        // The others shrink in proportion, keeping the sum at 255.
        const rest = 255 - old, left = 255 - next;
        let sum = next;
        for (let c = 0; c < TERRAIN_LAYERS; c++) {
          if (c === layer) continue;
          w[o + c] = rest > 0 ? Math.floor((w[o + c] * left) / rest) : 0;
          sum += w[o + c];
        }
        w[o + layer] = next + (255 - sum);
        changed = true;
      }
    }
    if (!changed) return null;
    const region: TerrainRegion = [i0, j0, i1, j1];
    d.splatChanged(region);
    return region;
  }

  sculpt(x: number, z: number, radius: number, amount: number, tool: SculptTool, level = 0): TerrainRegion | null {
    const d = this.data;
    if (!d || radius <= 0) return null;
    const n = d.resolution, cell = this.size / n, half = this.size / 2;
    const i0 = Math.max(0, Math.floor((x - radius + half) / cell)), i1 = Math.min(n, Math.ceil((x + radius + half) / cell));
    const j0 = Math.max(0, Math.floor((z - radius + half) / cell)), j1 = Math.min(n, Math.ceil((z + radius + half) / cell));
    if (i0 > i1 || j0 > j1) return null;
    // Smoothing reads the heights as they were before this dab.
    const before = tool === 'smooth' ? d.heights.slice() : null;
    let changed = false;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const r = Math.hypot(-half + i * cell - x, -half + j * cell - z) / radius;
        if (r >= 1) continue;
        const k = (1 - r * r) * (1 - r * r);
        const at = j * (n + 1) + i, h = d.heights[at];
        let next = h;
        if (tool === 'raise') next = h + amount * k;
        else if (tool === 'lower') next = h - amount * k;
        else if (tool === 'flatten') next = h + (level - h) * Math.min(1, amount) * k;
        else {
          const b = before!, row = n + 1;
          const avg = (b[j * row + Math.max(0, i - 1)] + b[j * row + Math.min(n, i + 1)] + b[Math.max(0, j - 1) * row + i] + b[Math.min(n, j + 1) * row + i]) / 4;
          next = h + (avg - h) * Math.min(1, amount) * k;
        }
        if (next !== h) {
          d.heights[at] = next;
          changed = true;
        }
      }
    }
    if (!changed) return null;
    const region: TerrainRegion = [i0, j0, i1, j1];
    d.changed(region);
    return region;
  }

  /** Makes the chunk objects (and drops cached meshes) when the data, size or texture scale changed; places them. */
  private sync(): void {
    const d = this.data!;
    const built = `${dataId(d)}:${d.resolution}:${this.size}:${this.textureScale}`;
    if (built === this._built && d.version !== this._seen) {
      // Only the chunks an edit touched (and their neighbours, whose edge normals read across) are made again.
      const edits = d.editsSince(this._seen);
      const chunks = d.resolution / TERRAIN_CHUNK;
      this._meshes.forEach((mesh, slot) => {
        if (!mesh) return;
        const k = Math.floor(slot / (TERRAIN_LOD_LEVELS * 2)), cx = k % chunks, cz = Math.floor(k / chunks);
        const a0 = cx * TERRAIN_CHUNK - 1, a1 = (cx + 1) * TERRAIN_CHUNK + 1, b0 = cz * TERRAIN_CHUNK - 1, b1 = (cz + 1) * TERRAIN_CHUNK + 1;
        if (edits && !edits.some(([i0, j0, i1, j1]) => i1 >= a0 && i0 <= a1 && j1 >= b0 && j0 <= b1)) return;
        mesh.destroy();
        this._meshes[slot] = undefined;
      });
      this._seen = d.version;
    }
    if (built !== this._built) {
      for (const m of this._meshes) m?.destroy();
      this._meshes = [];
      const count = (d.resolution / TERRAIN_CHUNK) ** 2;
      const make = (): MeshRenderer => new GameObject(`${this.gameObject.name} chunk`).attachComponent(new MeshRenderer());
      if (this._chunks.length !== count) {
        this._chunks = Array.from({ length: count }, () => {
          const renderer = make();
          return { holder: renderer.gameObject, renderer, level: 0 };
        });
        this._surface = Array.from({ length: count }, make);
      }
      this._built = built;
      this._seen = d.version;
      this._placed = -1;
    }
    // The chunk objects follow this one's world transform (they aren't in the scene, so they have no parent).
    const world = this.transform.worldMatrix;
    if (this.transform._worldVersion !== this._placed) {
      this._placed = this.transform._worldVersion;
      const { t, r, s } = mat4.decompose(world as Mat4);
      for (const c of [...this._chunks.map((c) => c.renderer), ...this._surface]) {
        c.transform.position = [t[0], t[1], t[2]];
        c.transform.rotation = [r[0], r[1], r[2], r[3]];
        c.transform.scale = [s[0], s[1], s[2]];
      }
    }
  }

  clone(): Terrain {
    // The data is an asset, shared like a mesh.
    const t = new Terrain({ data: this.data, size: this.size, textureScale: this.textureScale });
    t.layers = this.layers.map((l) => l.clone());
    t.enabled = this.enabled;
    return t;
  }
}

/** A chunk's mesh: its grid points at detail `level` (positions, normals from the full-detail grid, uvs), and skirts. */
function buildChunk(d: TerrainData, size: number, cx: number, cz: number, level: number, skirts: boolean): Mesh {
  const step = 2 ** level;
  const side = TERRAIN_CHUNK / step + 1;
  const n = d.resolution, cell = size / n, half = size / 2;
  const i0 = cx * TERRAIN_CHUNK, j0 = cz * TERRAIN_CHUNK;
  const verts: number[] = [];
  const idx: number[] = [];
  const vertex = (gi: number, gj: number, drop: number) => {
    const x = -half + gi * cell, z = -half + gj * cell;
    // Normal from the slopes around the point, at full detail (so coarser levels shade like the finest).
    const nx = d.at(gi - 1, gj) - d.at(gi + 1, gj), nz = d.at(gi, gj - 1) - d.at(gi, gj + 1), ny = 2 * cell;
    const l = Math.hypot(nx, ny, nz);
    // uv runs 0…1 across the whole terrain: the splat map's coordinates (layers repeat it by their tiles).
    verts.push(x, d.at(gi, gj) - drop, z, nx / l, ny / l, nz / l, gi / n, gj / n);
    return verts.length / 8 - 1;
  };
  for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) vertex(i0 + i * step, j0 + j * step, 0);
  for (let j = 0; j + 1 < side; j++) {
    for (let i = 0; i + 1 < side; i++) {
      const a = j * side + i, b = a + 1, c = a + side, e = c + 1;
      // Counterclockwise from above, split from the (−x, −z) corner to the (+x, +z) one (Terrain.heightAt()).
      idx.push(a, e, b, a, c, e);
    }
  }
  if (skirts) {
    // A strip hanging down from each edge, deep enough to cover the step to a coarser neighbour.
    const drop = cell * step * 2;
    const edges: [number, number][][] = [
      Array.from({ length: side }, (_, i) => [i, 0]),
      Array.from({ length: side }, (_, i) => [side - 1, i]),
      Array.from({ length: side }, (_, i) => [side - 1 - i, side - 1]),
      Array.from({ length: side }, (_, i) => [0, side - 1 - i]),
    ];
    for (const edge of edges) {
      for (let k = 0; k + 1 < edge.length; k++) {
        const [ia, ja] = edge[k], [ib, jb] = edge[k + 1];
        const top0 = ja * side + ia, top1 = jb * side + ib;
        const low0 = vertex(i0 + ia * step, j0 + ja * step, drop), low1 = vertex(i0 + ib * step, j0 + jb * step, drop);
        // The edges run clockwise seen from above (x right, z toward the viewer): this order faces the strip out.
        idx.push(top0, low1, low0, top0, top1, low1);
      }
    }
  }
  const mesh = new Mesh(`Terrain ${cx},${cz} L${level}`, new Float32Array(verts), new Uint32Array(idx));
  return mesh;
}

/** Möller–Trumbore: the distance along `dir` to triangle (a, b, c), either face, or null. */
function rayTriangle(o: Readonly<Vec3>, dir: Readonly<Vec3>, a: Vec3, b: Vec3, c: Vec3): number | null {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const p = [dir[1] * e2[2] - dir[2] * e2[1], dir[2] * e2[0] - dir[0] * e2[2], dir[0] * e2[1] - dir[1] * e2[0]];
  const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  const s = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
  const u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) * inv;
  if (u < -1e-7 || u > 1 + 1e-7) return null;
  const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
  const v = (dir[0] * q[0] + dir[1] * q[1] + dir[2] * q[2]) * inv;
  if (v < -1e-7 || u + v > 1 + 1e-7) return null;
  const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) * inv;
  return t >= 0 ? t : null;
}

const minT = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
