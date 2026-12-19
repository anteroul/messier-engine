// Turns the frame's mesh renderers into instanced draws.
//
// Renderers that share a mesh and have materials that look the same (MeshRenderer.clone() copies the material, so
// duplicates rarely share one object) become one batch: a single drawIndexed with an instance count. Each view gets
// its own batches, built from the renderers its frustum sees: the camera's, and one per shadow view (a cascade, a
// spot light, a face of a point light). Shadow views ignore materials except for alpha-tested ones, so there a
// mesh's casters usually collapse into one batch.
//
// Blended materials can't be grouped freely: they're drawn after the opaque batches, back to front (by the distance
// from the eye to the center of their bounds), so only neighbours in that order that share a mesh and a look merge
// into a batch. They cast no shadows.
//
// Every renderer keeps a slot in `objects` (its Object: model, normal matrix, the model matrix of the previous frame
// for motion vectors, and where a skinned instance's joint matrices and a morphing instance's weights are) for as long
// as it's drawn, and a slot is only rewritten when that changes (`uploads` lists the ranges to send to the GPU). Each
// frame's draws list slots in `instances`, a batch's next to each other: the shaders read
// `objects[instances[instance_index]]`, and the instance index starts at the batch's `first`. Skinned instances of a
// mesh batch like any others (each reads its own palette), and are culled by the bounds of their pose (`skins`); so do
// morphing instances (their own weights, culled by their mesh's bounds grown by the weighted targets, `morphs`).
//
// Which renderers batch together only changes when the renderers, their meshes, their materials (compared with a copy
// taken when the groups were made) or whether they cast shadows change, so the groups are kept between frames and
// each frame only culls their members.
//
// No GPU here: tests/unit/batching.test.ts runs it under Node.

import type { Mat4, Vec3 } from './math';
import type { Mesh } from './mesh';
import { materialHash, materialsEqual, type Material } from './material';
import type { MeshRenderer } from './meshRenderer';
import { frustumPlanes } from './culling';
import type { SkinPalettes } from './skin';
import type { MorphBuffers } from './morph';
import { lodLevel, meshLods } from './lod';

const NO_LODS: readonly Mesh[] = [];

/** Floats per instance: the Object struct of meshData.wgsl (model, normal matrix, previous model, skin offsets). */
export const OBJECT_FLOATS = 52;

/** One instanced draw. */
export interface MeshBatch {
  mesh: Mesh;
  /** The material every instance is drawn with (the first of the look-alikes). */
  material: Material;
  /** Index of the first instance in the instance list. */
  first: number;
  count: number;
}

/**
 * One indirect draw of GPU culling (meshCulling.ts): a group at one level of detail, and its region of the cull pass's
 * output (the main pass's regions first, then each shadow view's block of the shadow batches' regions).
 */
export interface GpuBatch {
  readonly mesh: Mesh;
  readonly material: Material;
  /** Where its region starts: in the output (main batches), or in each shadow view's block (shadow batches). */
  readonly region: number;
  /** Instances it can hold: its group's members. */
  readonly capacity: number;
}

/** What the `mesh cull` pass works from: rebuilt when the groups change (or a lone renderer's mesh is swapped). */
export interface GpuCullTables {
  /** Opaque groups by level of detail, for the camera. */
  readonly main: GpuBatch[];
  /** Shadow groups by level of detail, for every shadow view. */
  readonly shadow: GpuBatch[];
  /** Per opaque renderer, ENTRY_WORDS u32: its slot, its first main batch and level count, its first shadow batch (or NONE) and level count, whether it uses lod. */
  readonly entries: Uint32Array<ArrayBuffer>;
  readonly entryCount: number;
  /** The main batches' regions together, which the shadow views' blocks follow. */
  readonly mainSize: number;
  /** One shadow view's block: the shadow batches' regions together. */
  readonly shadowStride: number;
}

export const ENTRY_WORDS = 8;
/**
 * Groups with at least this many renderers are culled on the GPU; smaller ones stay on the CPU, where a group out of a
 * view costs no draw (an indirect draw costs encoding even when it draws nothing, in every view).
 */
export const GPU_GROUP_MIN = 16;
export const NO_BATCH = 0xffffffff;

/** Renderers that draw as one batch wherever they're all in view: their indices in the renderer list, in order. */
interface Group {
  mesh: Mesh;
  material: Material;
  members: number[];
  /** The mesh's coarser levels when a member draws with `lod` (lod.ts); empty otherwise. */
  lods: readonly Mesh[];
}

export class DrawList {
  /** The camera's opaque batches, in order of their groups' first renderer. */
  readonly main: MeshBatch[] = [];
  /** The camera's blended batches, back to front: draw them in this order, after `main`. */
  readonly transparent: MeshBatch[] = [];
  /** The casters of each shadow view, in the order the views were given. */
  readonly shadows: MeshBatch[][] = [];
  /** A slot per renderer, OBJECT_FLOATS each. Grows as needed; slots below `objectCount` may be in use. */
  objects = new Float32Array<ArrayBuffer>(new ArrayBuffer(64 * OBJECT_FLOATS * 4));
  objectCount = 0;
  /** The slots this frame draws, every view's batches one after another. `instanceCount` are valid. */
  instances = new Uint32Array<ArrayBuffer>(new ArrayBuffer(256 * 4));
  instanceCount = 0;
  /** The slot ranges written this frame, [first slot, slot count]: what the GPU's copy of `objects` needs. */
  readonly uploads: [number, number][] = [];
  /** The skinned renderers' palettes this frame (prepared before build()), or null when none are skinned. */
  skins: SkinPalettes | null = null;
  /** The morphing renderers' weights this frame (prepared before build()), or null when none morph. */
  morphs: MorphBuffers | null = null;
  /** Instances the camera draws (opaque and blended), and the ones of all the shadow views. */
  mainInstances = 0;
  shadowInstances = 0;
  /** Renderers left out of the main pass because they're outside the view. */
  culled = 0;
  /** Times the groups were made again (the renderers or how they look changed). */
  regroups = 0;
  /** Times a renderer's new mesh was swapped into its groups instead (a terrain chunk changing its level of detail). */
  meshSwaps = 0;
  /**
   * GPU culling (meshCulling.ts): set by the renderer before build(). Then build() leaves the opaque batches (`main`,
   * `shadows`) empty and keeps `gpuTables` for the `mesh cull` pass instead; blended renderers stay on the CPU.
   */
  gpu = false;
  private gpuTables: GpuCullTables | null = null;
  /** Slots handed to new renderers since GPU culling last asked (takeFreshSlots()): their GPU level state starts over. */
  private readonly freshSlots = new Set<number>();
  /** Bumped whenever the tables are made again, so the cull pass knows to upload them. */
  gpuVersion = 0;
  /** The distinct materials of the batches (the ones that need their uniforms uploaded). */
  readonly materials = new Set<Material>();
  /**
   * A renderer's world matrix in the previous frame, for motion vectors (temporal antialiasing). Null, or no
   * function: it didn't move.
   */
  previousWorld: ((r: MeshRenderer) => Readonly<Mat4> | null) | null = null;

  // The objects' skin offsets are integers: written through this view of the same memory.
  private objectWords = new Uint32Array(this.objects.buffer);
  private readonly viewPlanes = new Float32Array(24);
  private readonly lightPlanes = new Float32Array(24);
  private readonly sorted: { index: number; distance: number }[] = [];

  // ---- the groups, and what they were made from
  private readonly renderers: MeshRenderer[] = [];
  private readonly meshes: Mesh[] = [];
  private readonly materialsOf: Material[] = [];
  private readonly casts: boolean[] = [];
  private readonly lodOn: boolean[] = [];
  /** A copy of each material as it was when the groups were made. */
  private readonly snapshots = new Map<Material, Material>();
  /** Per renderer, the look-alike it draws with. */
  private readonly canonical: Material[] = [];
  /** Opaque renderers by mesh and look; shadow casters by mesh (and look, when alpha tested); the blended ones. */
  private mainGroups: Group[] = [];
  private shadowGroups: Group[] = [];
  private blendedIndices: number[] = [];
  /** Per renderer, its main and shadow group (null: none), and how many renderers use each mesh. */
  private mainGroupOf: (Group | null)[] = [];
  private shadowGroupOf: (Group | null)[] = [];
  private readonly meshUsers = new Map<Mesh, number>();

  // ---- slots
  private readonly slotOf = new Map<MeshRenderer, number>();
  /** Per renderer index, its slot (valid while the groups are). */
  private slots = new Uint32Array(0);
  private readonly freeSlots: number[] = [];
  /** Per slot: the world version it holds, and whether it was written last frame (its previous matrix catches up). */
  private slotVersion = new Float64Array(64);
  private slotMoved = new Uint8Array(64);
  /** Per slot, its world-space bounding box as a center and half extents (six floats), updated with the slot. */
  private slotBounds = new Float32Array(64 * 6);
  /** Per slot, the local box (min, max) its world box was made from: a mesh's bounds can change in place. */
  private slotLocal = new Float64Array(64 * 6).fill(NaN);
  /** Per slot, the level of detail it was drawn at last (hysteresis needs it). */
  private slotLevel = new Uint8Array(64);
  /** Per renderer index, this frame's level of detail (0 without a chain). */
  private levels = new Uint8Array(0);
  private hadPrevious = false;

  // ---- per frame
  private visible = new Uint8Array(0);
  /** A run of written slots that follow each other: `writtenFrom` … `writtenTo` (−1: none open). */
  private writtenFrom = -1;
  private writtenTo = -1;

  /**
   * Builds the batches for `renderers` (each with a mesh and a material), seen from `eye` through `viewProj`.
   * `shadowViews` are the view-projection matrices shadow maps are drawn with. With `cull` off every renderer is
   * drawn in every view.
   */
  build(
    renderers: readonly MeshRenderer[],
    viewProj: Readonly<Mat4>,
    eye: Readonly<Vec3>,
    shadowViews: readonly Readonly<Mat4>[] = [],
    cull = true,
    lodScale = 0,
  ): void {
    this.main.length = this.transparent.length = this.shadows.length = this.uploads.length = 0;
    this.instanceCount = this.mainInstances = this.shadowInstances = this.culled = 0;
    this.materials.clear();
    if (!this.groupsFit(renderers)) this.regroup(renderers);
    this.writeSlots(renderers);
    // GPU culling takes the large groups (gpuCull); the rest stays here, where a group out of view costs no draw.
    const onGpu = this.gpu && cull ? (g: Group | null) => !!g && g.members.length >= GPU_GROUP_MIN : () => false;

    // The camera: cull every renderer once, then fill the opaque groups with the ones in view.
    const n = renderers.length;
    if (this.visible.length < n) this.visible = new Uint8Array(n);
    const visible = this.visible;
    const view = frustumPlanes(viewProj, this.viewPlanes);
    for (let i = 0; i < n; i++) {
      if (onGpu(this.mainGroupOf[i])) {
        visible[i] = 0;
        continue;
      }
      const inView = !cull || !this.outside(view, i);
      visible[i] = inView ? 1 : 0;
      if (!inView) this.culled++;
    }
    this.chooseLevels(eye, lodScale);
    for (const g of this.mainGroups) {
      if (onGpu(g)) this.materials.add(g.material);
      else this.emit(g, visible, this.main, g.material);
    }

    // Blended: farthest first (ties keep the renderers' order: the sort is stable); runs that look the same share a batch.
    const sorted = this.sorted;
    for (const i of this.blendedIndices) {
      if (!visible[i]) continue;
      const r = renderers[i], w = r.transform.worldMatrix;
      const { min: a, max: b } = this.boundsOf(r);
      const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, cz = (a[2] + b[2]) / 2;
      const dx = w[0] * cx + w[4] * cy + w[8] * cz + w[12] - eye[0];
      const dy = w[1] * cx + w[5] * cy + w[9] * cz + w[13] - eye[1];
      const dz = w[2] * cx + w[6] * cy + w[10] * cz + w[14] - eye[2];
      sorted.push({ index: i, distance: dx * dx + dy * dy + dz * dz });
    }
    sorted.sort((a, b) => b.distance - a.distance);
    let last: MeshBatch | null = null;
    for (const { index } of sorted) {
      const mesh = this.meshes[index], material = this.canonical[index];
      if (last && last.mesh === mesh && last.material === material) last.count++;
      else this.transparent.push((last = { mesh, material, first: this.instanceCount, count: 1 }));
      this.pushInstance(this.slots[index]);
      this.materials.add(material);
    }
    sorted.length = 0;
    this.mainInstances = this.instanceCount;

    for (const shadowViewProj of shadowViews) {
      const light = frustumPlanes(shadowViewProj, this.lightPlanes);
      const out: MeshBatch[] = [];
      // Only alpha-tested casters read their material; the others can share one, whatever they look like.
      let anyMaterial: Material | null = null;
      for (const g of this.shadowGroups) {
        if (onGpu(g)) {
          if (g.material.alphaCutoff > 0) this.materials.add(g.material);
          continue;
        }
        // Casters draw one level coarser than the camera sees them: shadows hide the difference.
        const levelCount = g.lods.length;
        for (let level = 0; level <= levelCount; level++) {
          const first = this.instanceCount;
          for (const i of g.members) {
            if (levelCount && (this.lodOn[i] ? Math.min(levelCount, this.levels[i] + 1) : 0) !== level) continue;
            if (!cull || !this.outside(light, i)) this.pushInstance(this.slots[i]);
          }
          const count = this.instanceCount - first;
          if (count === 0) continue;
          const material = g.material.alphaCutoff > 0 ? g.material : (anyMaterial ??= g.material);
          out.push({ mesh: level ? g.lods[level - 1] : g.mesh, material, first, count });
          this.materials.add(material);
        }
      }
      this.shadows.push(out);
    }
    this.shadowInstances = this.instanceCount - this.mainInstances;
  }

  /** The slots handed to new renderers since the last call (their GPU level-of-detail state starts over). */
  takeFreshSlots(): number[] {
    const out = [...this.freshSlots];
    this.freshSlots.clear();
    return out;
  }

  /** Per slot, its world box (center and half extents, six floats): what GPU culling tests (meshCulling.ts). */
  get boundsData(): Float32Array<ArrayBuffer> {
    return this.slotBounds;
  }

  /** The tables of GPU culling, made again when the groups were. */
  get gpuCull(): GpuCullTables {
    return (this.gpuTables ??= this.makeGpuTables());
  }

  private makeGpuTables(): GpuCullTables {
    this.gpuVersion++;
    const batchesOf = (groups: Group[], out: GpuBatch[]) => {
      const first = new Map<Group, number>();
      let size = 0;
      for (const g of groups) {
        first.set(g, out.length);
        for (let level = 0; level <= g.lods.length; level++) {
          // Regions start on 64 slots (256 bytes), so a batch's instances stay apart from its neighbours'.
          const capacity = g.members.length;
          out.push({
            get mesh() { return level ? g.lods[level - 1] : g.mesh; },
            material: g.material,
            region: size,
            capacity,
          });
          size += Math.ceil(capacity / 64) * 64;
        }
      }
      return { first, size };
    };
    const main: GpuBatch[] = [], shadow: GpuBatch[] = [];
    const large = (g: Group) => g.members.length >= GPU_GROUP_MIN;
    const m = batchesOf(this.mainGroups.filter(large), main), sh = batchesOf(this.shadowGroups.filter(large), shadow);
    const n = this.renderers.length;
    const entries = new Uint32Array(Math.max(1, n) * ENTRY_WORDS);
    let count = 0;
    for (let i = 0; i < n; i++) {
      const mg = this.mainGroupOf[i] && m.first.has(this.mainGroupOf[i]!) ? this.mainGroupOf[i] : null;
      const sg = this.shadowGroupOf[i] && sh.first.has(this.shadowGroupOf[i]!) ? this.shadowGroupOf[i] : null;
      if (!mg && !sg) continue;
      const o = count++ * ENTRY_WORDS;
      entries[o] = this.slots[i];
      entries[o + 1] = mg ? m.first.get(mg)! : NO_BATCH;
      entries[o + 2] = mg ? mg.lods.length : this.mainGroupOf[i]?.lods.length ?? 0;
      entries[o + 3] = sg ? sh.first.get(sg)! : NO_BATCH;
      entries[o + 4] = sg ? sg.lods.length : 0;
      entries[o + 5] = this.lodOn[i] ? 1 : 0;
    }
    return { main, shadow, entries, entryCount: count, mainSize: m.size, shadowStride: sh.size };
  }

  /** Whether the groups were made from these renderers, as they are now. */
  private groupsFit(renderers: readonly MeshRenderer[]): boolean {
    if (renderers.length !== this.renderers.length) return false;
    for (let i = 0; i < renderers.length; i++) {
      const r = renderers[i];
      const m = r.material!;
      if (r !== this.renderers[i] || m !== this.materialsOf[i] || r.castShadows !== this.casts[i] || r.lod !== this.lodOn[i]) return false;
      if (r.mesh !== this.meshes[i] && !this.swapMesh(i, r.mesh!)) return false;
    }
    for (const [m, copy] of this.snapshots) if (!materialsEqual(m, copy)) return false;
    return true;
  }

  /**
   * Puts renderer `i`'s new mesh into its groups in place, when nothing else changes by it: the renderer is alone in
   * its groups and in using its old mesh, and no other renderer uses the new one (a terrain chunk changing its level
   * of detail, every frame or two while the camera moves). Returns false when the groups must be made again.
   */
  private swapMesh(i: number, mesh: Mesh): boolean {
    const old = this.meshes[i];
    const main = this.mainGroupOf[i], shadow = this.shadowGroupOf[i];
    if (this.meshUsers.get(old) !== 1 || this.meshUsers.has(mesh) || (main && main.members.length !== 1) || (shadow && shadow.members.length !== 1)) return false;
    const lods = this.lodOn[i] ? meshLods(mesh) : NO_LODS;
    if (main) (main.mesh = mesh), (main.lods = lods);
    if (shadow) (shadow.mesh = mesh), (shadow.lods = lods);
    this.meshes[i] = mesh;
    this.meshUsers.delete(old);
    this.meshUsers.set(mesh, 1);
    this.meshSwaps++;
    return true;
  }

  /** Makes the groups again, and gives renderers that are new slots (and frees the slots of the ones that are gone). */
  private regroup(renderers: readonly MeshRenderer[]): void {
    this.regroups++;
    this.gpuTables = null;
    const n = renderers.length;
    this.renderers.length = this.meshes.length = this.materialsOf.length = this.casts.length = this.lodOn.length = this.canonical.length = 0;
    this.snapshots.clear();
    // Look-alike materials share the first one seen.
    const buckets = new Map<number, Material[]>();
    for (const r of renderers) {
      const m = r.material!;
      this.renderers.push(r);
      this.meshes.push(r.mesh!);
      this.materialsOf.push(m);
      this.casts.push(r.castShadows);
      this.lodOn.push(r.lod);
      if (!this.snapshots.has(m)) this.snapshots.set(m, m.clone());
      const hash = materialHash(m);
      const bucket = buckets.get(hash);
      if (!bucket) {
        buckets.set(hash, [m]);
        this.canonical.push(m);
        continue;
      }
      let same = bucket.find((b) => b === m || materialsEqual(b, m));
      if (!same) bucket.push((same = m));
      this.canonical.push(same);
    }

    const byKey = new Map<Mesh, Map<Material | null, Group>>();
    const group = (list: Group[], mesh: Mesh, key: Material | null, material: Material, i: number): Group => {
      let forMesh = byKey.get(mesh);
      if (!forMesh) byKey.set(mesh, (forMesh = new Map()));
      let g = forMesh.get(key);
      if (!g) {
        forMesh.set(key, (g = { mesh, material, members: [], lods: NO_LODS }));
        list.push(g);
      }
      g.members.push(i);
      if (this.lodOn[i] && !g.lods.length) g.lods = meshLods(mesh);
      return g;
    };
    this.mainGroups = [];
    this.blendedIndices = [];
    this.mainGroupOf = new Array(n).fill(null);
    this.shadowGroupOf = new Array(n).fill(null);
    this.meshUsers.clear();
    for (let i = 0; i < n; i++) {
      this.meshUsers.set(this.meshes[i], (this.meshUsers.get(this.meshes[i]) ?? 0) + 1);
      const m = this.canonical[i];
      if (m.blend === 'opaque') this.mainGroupOf[i] = group(this.mainGroups, this.meshes[i], m, m, i);
      else this.blendedIndices.push(i);
    }
    byKey.clear();
    this.shadowGroups = [];
    for (let i = 0; i < n; i++) {
      const m = this.canonical[i];
      if (!this.casts[i] || m.blend !== 'opaque') continue;
      this.shadowGroupOf[i] = group(this.shadowGroups, this.meshes[i], m.alphaCutoff > 0 ? m : null, m, i);
    }

    // Slots: renderers that are gone give theirs back, new ones take free ones first.
    const present = new Set(renderers);
    for (const [r, slot] of this.slotOf) {
      if (present.has(r)) continue;
      this.slotOf.delete(r);
      this.freeSlots.push(slot);
    }
    // Lowest first, so the used slots stay packed toward the start.
    this.freeSlots.sort((a, b) => b - a);
    if (this.slots.length < n) this.slots = new Uint32Array(Math.max(n, this.slots.length * 2));
    for (let i = 0; i < n; i++) {
      let slot = this.slotOf.get(renderers[i]);
      if (slot === undefined) {
        slot = this.freeSlots.pop() ?? this.objectCount++;
        this.slotOf.set(renderers[i], slot);
        this.reserveSlots(this.objectCount);
        // Whatever the slot held belongs to someone else, its level of detail too (both paths start it from 0).
        this.slotVersion[slot] = -1;
        this.slotLevel[slot] = 0;
        this.freshSlots.add(slot);
      }
      this.slots[i] = slot;
    }
  }

  /** Writes the slots whose Object changed, and records them in `uploads`. */
  private writeSlots(renderers: readonly MeshRenderer[]): void {
    const previous = this.previousWorld;
    // Turning motion vectors on or off changes every slot's previous matrix.
    const all = !!previous !== this.hadPrevious;
    this.hadPrevious = !!previous;
    const data = this.objects, words = this.objectWords;
    this.writtenFrom = -1;
    for (let i = 0; i < renderers.length; i++) {
      const r = renderers[i], t = r.transform, slot = this.slots[i];
      const w = t.worldMatrix;
      const skin = this.skins?.get(r) ?? null;
      const morph = this.morphs?.get(r) ?? null;
      const local = skin ?? morph ?? { min: r.mesh!.boundsMin, max: r.mesh!.boundsMax };
      // Both checked: localChanged() also records the box.
      const reshaped = this.localChanged(slot, local.min, local.max);
      const moved = t._worldVersion !== this.slotVersion[slot] || reshaped;
      // A slot written last frame is written again, so its previous matrix catches up with the one it has now.
      if (!all && !moved && !skin && !morph && !(previous && this.slotMoved[slot])) {
        this.slotMoved[slot] = 0;
        this.closeRun();
        continue;
      }
      this.slotMoved[slot] = moved ? 1 : 0;
      this.slotVersion[slot] = t._worldVersion;
      const o = slot * OBJECT_FLOATS;
      data.set(w, o);
      data.set(t.normalMatrix, o + 16);
      data.set(previous?.(r) ?? w, o + 32);
      words[o + 48] = skin?.first ?? 0;
      words[o + 49] = skin?.previous ?? 0;
      words[o + 50] = morph?.deltas ?? 0;
      words[o + 51] = morph?.weights ?? 0;
      this.writeBounds(slot, w, local);
      this.openRun(slot);
    }
    this.closeRun();
    // Slots in `uploads` are in renderer order: merge them into ascending runs.
    if (this.uploads.length > 1) {
      this.uploads.sort((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const [start, count] of this.uploads) {
        const tail = merged[merged.length - 1];
        if (tail && tail[0] + tail[1] >= start) tail[1] = Math.max(tail[1], start + count - tail[0]);
        else merged.push([start, count]);
      }
      this.uploads.length = 0;
      this.uploads.push(...merged);
    }
  }

  private openRun(slot: number): void {
    if (this.writtenFrom >= 0 && slot === this.writtenTo + 1) {
      this.writtenTo = slot;
      return;
    }
    this.closeRun();
    this.writtenFrom = this.writtenTo = slot;
  }
  private closeRun(): void {
    if (this.writtenFrom < 0) return;
    this.uploads.push([this.writtenFrom, this.writtenTo - this.writtenFrom + 1]);
    this.writtenFrom = -1;
  }

  /** Whether renderer `i`'s world box lies entirely outside one of the planes. */
  private outside(planes: Float32Array, i: number): boolean {
    const b = this.slotBounds, o = this.slots[i] * 6;
    const cx = b[o], cy = b[o + 1], cz = b[o + 2], ex = b[o + 3], ey = b[o + 4], ez = b[o + 5];
    for (let p = 0; p < 24; p += 4) {
      const a = planes[p], bb = planes[p + 1], c = planes[p + 2];
      if (a * cx + bb * cy + c * cz + planes[p + 3] + ex * Math.abs(a) + ey * Math.abs(bb) + ez * Math.abs(c) < 0) return true;
    }
    return false;
  }

  /** Whether slot `slot`'s world box was made from another local box (and records this one). */
  private localChanged(slot: number, min: Readonly<Vec3>, max: Readonly<Vec3>): boolean {
    const l = this.slotLocal, o = slot * 6;
    if (l[o] === min[0] && l[o + 1] === min[1] && l[o + 2] === min[2] && l[o + 3] === max[0] && l[o + 4] === max[1] && l[o + 5] === max[2]) return false;
    l[o] = min[0]; l[o + 1] = min[1]; l[o + 2] = min[2]; l[o + 3] = max[0]; l[o + 4] = max[1]; l[o + 5] = max[2];
    return true;
  }

  /**
   * Slot `slot`'s world box: the local box `min`…`max` through `w`, as an axis-aligned box. A little looser than the
   * transformed box for a turned object, so culling by it stays on the safe side.
   */
  private writeBounds(slot: number, w: Readonly<Mat4>, { min, max }: { min: Readonly<Vec3>; max: Readonly<Vec3> }): void {
    const cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2, cz = (min[2] + max[2]) / 2;
    const ex = (max[0] - min[0]) / 2, ey = (max[1] - min[1]) / 2, ez = (max[2] - min[2]) / 2;
    const b = this.slotBounds, o = slot * 6;
    b[o] = w[0] * cx + w[4] * cy + w[8] * cz + w[12];
    b[o + 1] = w[1] * cx + w[5] * cy + w[9] * cz + w[13];
    b[o + 2] = w[2] * cx + w[6] * cy + w[10] * cz + w[14];
    b[o + 3] = Math.abs(w[0]) * ex + Math.abs(w[4]) * ey + Math.abs(w[8]) * ez;
    b[o + 4] = Math.abs(w[1]) * ex + Math.abs(w[5]) * ey + Math.abs(w[9]) * ez;
    b[o + 5] = Math.abs(w[2]) * ex + Math.abs(w[6]) * ey + Math.abs(w[10]) * ez;
  }

  /** The renderer's bounds: its mesh's, the posed ones of a skinned renderer, or the morphed ones. */
  private boundsOf(r: MeshRenderer): { min: Readonly<Vec3>; max: Readonly<Vec3> } {
    const b = this.skins?.get(r) ?? this.morphs?.get(r);
    return b ?? { min: r.mesh!.boundsMin, max: r.mesh!.boundsMax };
  }

  /** The group's members that `visible` marks, as a batch drawn with `material`: one per level of detail in use. */
  private emit(g: Group, visible: Uint8Array, out: MeshBatch[], material: Material): void {
    const levelCount = g.lods.length;
    for (let level = 0; level <= levelCount; level++) {
      const first = this.instanceCount;
      for (const i of g.members) if (visible[i] && (!levelCount || this.levels[i] === level)) this.pushInstance(this.slots[i]);
      const count = this.instanceCount - first;
      if (count === 0) continue;
      out.push({ mesh: level ? g.lods[level - 1] : g.mesh, material, first, count });
      this.materials.add(material);
    }
  }

  /**
   * Each renderer's level of detail this frame, by its world box's size on screen from `eye` (`lodScale` is the
   * projection's cot(fov / 2); 0 draws every renderer at level 0).
   */
  private chooseLevels(eye: Readonly<Vec3>, lodScale: number): void {
    const n = this.renderers.length;
    if (this.levels.length < n) this.levels = new Uint8Array(Math.max(n, this.levels.length * 2));
    this.levels.fill(0, 0, n);
    if (!(lodScale > 0)) return;
    const b = this.slotBounds;
    for (let i = 0; i < n; i++) {
      if (!this.lodOn[i]) continue;
      const g = this.mainGroupOf[i] ?? this.shadowGroupOf[i];
      const levels = g?.lods.length ?? 0;
      if (!levels) continue;
      const slot = this.slots[i], o = slot * 6;
      const radius = Math.hypot(b[o + 3], b[o + 4], b[o + 5]);
      const distance = Math.max(1e-6, Math.hypot(b[o] - eye[0], b[o + 1] - eye[1], b[o + 2] - eye[2]));
      const level = lodLevel((radius / distance) * lodScale, levels, this.slotLevel[slot]);
      this.slotLevel[slot] = level;
      this.levels[i] = level;
    }
  }

  private pushInstance(slot: number): void {
    if (this.instanceCount === this.instances.length) {
      const grown = new Uint32Array(new ArrayBuffer(this.instances.length * 2 * 4));
      grown.set(this.instances);
      this.instances = grown;
    }
    this.instances[this.instanceCount++] = slot;
  }

  private reserveSlots(count: number): void {
    if (count * OBJECT_FLOATS > this.objects.length) {
      const grown = new Float32Array(new ArrayBuffer(2 ** Math.ceil(Math.log2(count)) * OBJECT_FLOATS * 4));
      grown.set(this.objects);
      this.objects = grown;
      this.objectWords = new Uint32Array(grown.buffer);
    }
    if (count > this.slotVersion.length) {
      const size = 2 ** Math.ceil(Math.log2(count));
      const level = new Uint8Array(size);
      level.set(this.slotLevel);
      this.slotLevel = level;
      const version = new Float64Array(size).fill(-1);
      version.set(this.slotVersion);
      this.slotVersion = version;
      const moved = new Uint8Array(size);
      moved.set(this.slotMoved);
      this.slotMoved = moved;
      const bounds = new Float32Array(size * 6);
      bounds.set(this.slotBounds);
      this.slotBounds = bounds;
      const local = new Float64Array(size * 6).fill(NaN);
      local.set(this.slotLocal);
      this.slotLocal = local;
    }
  }
}
