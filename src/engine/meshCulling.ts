import meshCullWGSL from './shaders/meshCull.wgsl?raw';
import hizWGSL from './shaders/hiz.wgsl?raw';
import type { DrawList, GpuCullTables } from './batching';
import { ENTRY_WORDS } from './batching';
import type { FrameGraph, TextureHandle } from './frameGraph';
import type { Mat4 } from './math';
import { LOD_SCREEN_SIZE } from './lod';
import type { Vec3 } from './math';

// GPU culling of the scene's opaque mesh renderers: DrawList keeps the slots, the groups and their tables (batching.ts),
// and each frame the `mesh cull` compute pass tests every renderer against the camera and the shadow views, picks its
// level of detail, and fills each batch's region of `out` and its drawIndexedIndirect arguments, which the main and
// shadow passes draw (every batch's first instance points at its region: the device needs `indirect-first-instance`).
// Blended renderers stay on the CPU, which sorts them. The counts come back a few frames late, for RenderStats.

/** Views culled at most: the camera, four cascades and twelve point/spot shadow layers. */
export const MAX_CULL_VIEWS = 17;
/** The pass's uniform: 102 planes, the eye, the counts, the regions, the camera's matrix, occlusion (Params in meshCull.wgsl). */
const PARAMS_BYTES = (102 + 3 + 4 + 1) * 16;
const WORKGROUP = 64;

/** What the renderer draws with for a frame culled on the GPU. */
export interface GpuCullFrame {
  tables: GpuCullTables;
  /** Five u32 per draw: the main batches, then each shadow view's shadow batches. */
  args: GPUBuffer;
  /** The culled slots: what the objects' instance list is, for these draws. */
  out: GPUBuffer;
  /** Shadow views culled (after the camera). */
  shadowViews: number;
  /** Byte offset of a main batch's arguments (the early phase's, or all with occlusion off), of its late phase's, and of a shadow batch's for shadow view `view` (0-based). */
  mainArgs(batch: number): number;
  lateArgs(batch: number): number;
  shadowArgs(view: number, batch: number): number;
  /** Whether occlusion culling runs: the main pass is then split around the depth pyramid and the late cull. */
  occlusion: boolean;
}

/** Occlusion culling's view of a frame: the camera's unjittered view-projection and the size of the main pass. */
export interface OcclusionView {
  viewProj: Readonly<Mat4>;
  width: number;
  height: number;
}

export class MeshCuller {
  private readonly pipeline: GPUComputePipeline;
  private readonly layout: GPUBindGroupLayout;
  private params: GPUBuffer;
  private bounds: GPUBuffer | null = null;
  private boundsSlots = 0;
  private entries: GPUBuffer | null = null;
  private batches: GPUBuffer | null = null;
  private args: GPUBuffer | null = null;
  private out: GPUBuffer | null = null;
  private levels: GPUBuffer | null = null;
  private seen: GPUBuffer | null = null;
  private levelSlots = 0;
  /** The depth pyramid (r32float, a mip chain the size of the main pass), its views, and its pipelines. */
  private hiz: GPUTexture | null = null;
  private hizMips: GPUTextureView[] = [];
  private hizAll: GPUTextureView | null = null;
  private hizReduce: GPUBindGroup[] = [];
  private readonly hizPipelines: { fromDepthMs: GPUComputePipeline; fromDepth: GPUComputePipeline; reduce: GPUComputePipeline };
  private readonly latePipeline: GPUComputePipeline;
  private occlusionOn = false;
  /** The pyramid's first bind group, kept while the frame graph hands out the same depth texture. */
  private hizFirst: { depth: GPUTexture; level0: GPUTextureView; group: GPUBindGroup } | null = null;
  private group: GPUBindGroup | null = null;
  private version = -1;
  private readonly paramData = new ArrayBuffer(PARAMS_BYTES);
  private pending: { entries: number; mainEntries: number; mainBatches: number; shadowBatches: number; views: number; triangles: Uint32Array } | null = null;
  private readonly readbacks: { buffer: GPUBuffer; busy: boolean }[] = [];
  /**
   * The last read back frame's counts: instances and triangles the camera drew, renderers it culled, and instances
   * drawn into shadow maps. A few frames behind; -1 until the first arrives.
   */
  counts = { instances: -1, triangles: -1, culled: -1, occluded: -1, shadowCasters: -1 };

  constructor(private readonly device: GPUDevice) {
    const buffer = (type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type } });
    this.layout = device.createBindGroupLayout({
      label: 'mesh cull',
      entries: [
        ...(['uniform', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage', 'storage', 'storage'] as GPUBufferBindingType[]).map((t, i) => ({ ...buffer(t), binding: i })),
        { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { ...buffer('storage'), binding: 8 },
      ],
    });
    const module = device.createShaderModule({ label: 'mesh cull', code: meshCullWGSL });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    this.pipeline = device.createComputePipeline({ label: 'mesh cull', layout, compute: { module, entryPoint: 'main' } });
    this.latePipeline = device.createComputePipeline({ label: 'mesh cull late', layout, compute: { module, entryPoint: 'late' } });
    const hiz = device.createShaderModule({ label: 'depth pyramid', code: hizWGSL });
    const hizPipeline = (entryPoint: string) => device.createComputePipeline({ label: `depth pyramid ${entryPoint}`, layout: 'auto', compute: { module: hiz, entryPoint } });
    this.hizPipelines = { fromDepthMs: hizPipeline('fromDepthMs'), fromDepth: hizPipeline('fromDepth'), reduce: hizPipeline('reduce') };
    this.params = device.createBuffer({ label: 'mesh cull params', size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /**
   * Readies a frame: uploads what changed (the slots' boxes, the tables) and the arguments with no instances yet, for
   * views `planes` (24 floats each: the camera, then the shadow views) seen from `eye`. Null when nothing is opaque.
   */
  prepare(list: DrawList, planes: readonly Float32Array[], eye: Readonly<Vec3>, lodScale: number, occlusion: OcclusionView | null = null): GpuCullFrame | null {
    const device = this.device;
    const tables = list.gpuCull;
    this.pending = null;
    if (tables.entryCount === 0) return null;
    const views = Math.min(planes.length, MAX_CULL_VIEWS);
    const shadowViews = views - 1;
    const mainBatches = tables.main.length, shadowBatches = tables.shadow.length;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    let rebind = false;

    // The slots' world boxes: whole when the buffer is new, else the slots DrawList wrote this frame.
    const slots = Math.max(list.objectCount, 1);
    if (!this.bounds || this.boundsSlots < slots) {
      this.bounds?.destroy();
      this.boundsSlots = 2 ** Math.ceil(Math.log2(Math.max(64, slots)));
      this.bounds = device.createBuffer({ label: 'mesh cull bounds', size: this.boundsSlots * 24, usage });
      device.queue.writeBuffer(this.bounds, 0, list.boundsData, 0, list.objectCount * 6);
      rebind = true;
    } else {
      for (const [first, count] of list.uploads) device.queue.writeBuffer(this.bounds, first * 24, list.boundsData, first * 6, count * 6);
    }
    const fresh = list.takeFreshSlots();
    if (!this.levels || this.levelSlots < slots) {
      this.levels?.destroy();
      this.seen?.destroy();
      this.levelSlots = this.boundsSlots;
      this.levels = device.createBuffer({ label: 'mesh cull levels', size: this.levelSlots * 4, usage });
      this.seen = device.createBuffer({ label: 'mesh cull seen', size: this.levelSlots * 4, usage });
      rebind = true;
    } else if (fresh.length) {
      // Slots new renderers took start their level of detail and their visibility over (new buffers are zeros already).
      const zero = new Uint32Array(1);
      for (const slot of fresh) {
        device.queue.writeBuffer(this.levels, slot * 4, zero);
        device.queue.writeBuffer(this.seen!, slot * 4, zero);
      }
    }
    // The depth pyramid, the size of the main pass (a 1×1 stand-in while occlusion culling is off).
    const w = occlusion ? Math.max(1, occlusion.width) : 1, h = occlusion ? Math.max(1, occlusion.height) : 1;
    if (!this.hiz || this.hiz.width !== w || this.hiz.height !== h) {
      this.hiz?.destroy();
      const mips = Math.floor(Math.log2(Math.max(w, h))) + 1;
      this.hiz = device.createTexture({ label: 'depth pyramid', size: [w, h], format: 'r32float', mipLevelCount: mips, usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
      this.hizMips = Array.from({ length: mips }, (_, m) => this.hiz!.createView({ baseMipLevel: m, mipLevelCount: 1 }));
      this.hizAll = this.hiz.createView();
      this.hizReduce = this.hizMips.slice(1).map((next, i) =>
        device.createBindGroup({ layout: this.hizPipelines.reduce.getBindGroupLayout(0), entries: [{ binding: 2, resource: this.hizMips[i] }, { binding: 3, resource: next }] }));
      rebind = true;
    }
    // A frame after occlusion was off draws everything early once: nothing was marked seen meanwhile.
    if (occlusion && !this.occlusionOn) device.queue.writeBuffer(this.seen!, 0, new Uint32Array(this.levelSlots));
    this.occlusionOn = !!occlusion;
    // The tables, when the groups changed.
    if (this.version !== list.gpuVersion || !this.entries) {
      this.version = list.gpuVersion;
      const grow = (b: GPUBuffer | null, bytes: number, label: string) => {
        if (b && b.size >= bytes) return b;
        b?.destroy();
        rebind = true;
        return device.createBuffer({ label, size: Math.max(256, 2 ** Math.ceil(Math.log2(bytes))), usage });
      };
      this.entries = grow(this.entries, tables.entryCount * ENTRY_WORDS * 4, 'mesh cull entries');
      device.queue.writeBuffer(this.entries, 0, tables.entries, 0, tables.entryCount * ENTRY_WORDS);
      const table = new Uint32Array(Math.max(1, mainBatches + shadowBatches) * 4);
      [...tables.main, ...tables.shadow].forEach((b, i) => (table[i * 4] = b.region));
      this.batches = grow(this.batches, table.byteLength, 'mesh cull batches');
      device.queue.writeBuffer(this.batches, 0, table);
    }
    // Every draw starts with no instances, its first instance at its region: the main batches' early regions, their
    // late ones after them, then each shadow view's block. One more u32 counts what occlusion hid.
    const draws = 2 * mainBatches + shadowViews * shadowBatches;
    const args = new Uint32Array(draws * 5 + 4);
    const triangles = new Uint32Array(Math.max(1, mainBatches));
    tables.main.forEach((b, i) => {
      args[i * 5] = args[(mainBatches + i) * 5] = b.mesh.indices.length;
      args[i * 5 + 4] = b.region;
      args[(mainBatches + i) * 5 + 4] = tables.mainSize + b.region;
      triangles[i] = b.mesh.triangleCount;
    });
    const shadowBase = 2 * tables.mainSize;
    for (let v = 0; v < shadowViews; v++) {
      tables.shadow.forEach((b, i) => {
        const o = (2 * mainBatches + v * shadowBatches + i) * 5;
        args[o] = b.mesh.indices.length;
        args[o + 4] = shadowBase + v * tables.shadowStride + b.region;
      });
    }
    if (!this.args || this.args.size < args.byteLength) {
      this.args?.destroy();
      this.args = device.createBuffer({ label: 'mesh cull args', size: Math.max(256, 2 ** Math.ceil(Math.log2(args.byteLength))), usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      rebind = true;
    }
    device.queue.writeBuffer(this.args, 0, args);
    const outSize = Math.max(64, shadowBase + shadowViews * tables.shadowStride) * 4;
    if (!this.out || this.out.size < outSize) {
      this.out?.destroy();
      // COPY_SRC: the render test reads the culled slots back.
      this.out = device.createBuffer({ label: 'mesh cull out', size: 2 ** Math.ceil(Math.log2(outSize)), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      rebind = true;
    }
    if (rebind || !this.group) {
      this.group = device.createBindGroup({
        label: 'mesh cull',
        layout: this.layout,
        entries: [
          ...[this.params, this.bounds, this.entries, this.batches!, this.args, this.out, this.levels].map((buffer, binding) => ({ binding, resource: { buffer } })),
          { binding: 7, resource: this.hizAll! },
          { binding: 8, resource: { buffer: this.seen! } },
        ],
      });
    }
    const fv = new Float32Array(this.paramData), fu = new Uint32Array(this.paramData);
    for (let v = 0; v < views; v++) fv.set(planes[v], v * 24);
    fv.set([eye[0], eye[1], eye[2], lodScale], 408);
    fu.set([tables.entryCount, views, mainBatches, shadowBatches], 412);
    fu.set([shadowBase, tables.shadowStride, 0, tables.mainSize], 416);
    fv[418] = LOD_SCREEN_SIZE;
    if (occlusion) fv.set(occlusion.viewProj, 420);
    fu.set([occlusion ? 1 : 0, this.hizMips.length, draws * 5, 0], 436);
    device.queue.writeBuffer(this.params, 0, this.paramData);
    let mainEntries = 0;
    for (let i = 0; i < tables.entryCount; i++) if (tables.entries[i * ENTRY_WORDS + 1] !== 0xffffffff) mainEntries++;
    this.pending = { entries: tables.entryCount, mainEntries, mainBatches, shadowBatches, views, triangles };
    return {
      tables,
      args: this.args,
      out: this.out,
      shadowViews,
      occlusion: !!occlusion,
      mainArgs: (batch) => batch * 20,
      lateArgs: (batch) => (mainBatches + batch) * 20,
      shadowArgs: (view, batch) => (2 * mainBatches + view * shadowBatches + batch) * 20,
    };
  }

  /** Declares the pass. It writes buffers, which the graph doesn't track: declare it before the passes that draw them. */
  addPass(graph: FrameGraph): void {
    const pending = this.pending;
    if (!pending) return;
    graph.addComputePass('mesh cull', (pass) => {
      pass.sideEffect();
      return (pe) => {
        pe.setPipeline(this.pipeline);
        pe.setBindGroup(0, this.group!);
        pe.dispatchWorkgroups(Math.ceil(pending.entries / WORKGROUP));
      };
    });
  }

  /**
   * Occlusion culling's two passes, between the early and the late main pass: the depth pyramid from `depth` (what the
   * early pass drew; `multisampled` with MSAA), then the late cull against it. Declare them after the early main pass
   * and before the late one: the graph runs a read declared between two writers between them.
   */
  addOcclusionPasses(graph: FrameGraph, depth: TextureHandle, multisampled: boolean): void {
    const pending = this.pending;
    if (!pending || !this.occlusionOn) return;
    const pyramid = graph.importTexture('depth pyramid', this.hiz!);
    graph.addComputePass('depth pyramid', (pass) => {
      pass.read(depth);
      pass.writeStorage(pyramid);
      return (pe, res) => {
        const groups = (n: number) => Math.ceil(n / 8);
        const first = multisampled ? this.hizPipelines.fromDepthMs : this.hizPipelines.fromDepth;
        pe.setPipeline(first);
        const texture = res.texture(depth);
        if (this.hizFirst?.depth !== texture || this.hizFirst.level0 !== this.hizMips[0]) {
          const group = this.device.createBindGroup({ layout: first.getBindGroupLayout(0), entries: [{ binding: 0, resource: res.view(depth) }, { binding: 1, resource: this.hizMips[0] }] });
          this.hizFirst = { depth: texture, level0: this.hizMips[0], group };
        }
        pe.setBindGroup(0, this.hizFirst.group);
        pe.dispatchWorkgroups(groups(this.hiz!.width), groups(this.hiz!.height));
        // Each level from the one before: separate dispatches, so each reads what the previous one wrote.
        pe.setPipeline(this.hizPipelines.reduce);
        this.hizReduce.forEach((group, i) => {
          pe.setBindGroup(0, group);
          pe.dispatchWorkgroups(groups(Math.max(1, this.hiz!.width >> (i + 1))), groups(Math.max(1, this.hiz!.height >> (i + 1))));
        });
      };
    });
    graph.addComputePass('mesh cull late', (pass) => {
      pass.read(pyramid);
      pass.sideEffect();
      return (pe) => {
        pe.setPipeline(this.latePipeline);
        pe.setBindGroup(0, this.group!);
        pe.dispatchWorkgroups(Math.ceil(pending.entries / WORKGROUP));
      };
    });
  }

  /** After the frame is submitted: reads its counts back into `counts`, a few frames late. Skipped while the buffers are busy. */
  readBack(): void {
    const p = this.pending;
    if (!p) {
      this.counts = { instances: 0, triangles: 0, culled: 0, occluded: 0, shadowCasters: 0 };
      return;
    }
    const draws = 2 * p.mainBatches + (p.views - 1) * p.shadowBatches;
    const bytes = draws * 20 + 4;
    const size = Math.max(256, Math.ceil(bytes / 256) * 256);
    let rb = this.readbacks.find((b) => !b.busy && b.buffer.size >= size);
    if (!rb) {
      const free = this.readbacks.findIndex((b) => !b.busy);
      if (free < 0 && this.readbacks.length >= 3) return;
      const buffer = this.device.createBuffer({ label: 'mesh cull counts', size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      if (free >= 0) {
        this.readbacks[free].buffer.destroy();
        rb = this.readbacks[free] = { buffer, busy: false };
      } else this.readbacks.push((rb = { buffer, busy: false }));
    }
    const target = rb;
    const encoder = this.device.createCommandEncoder({ label: 'mesh cull counts' });
    encoder.copyBufferToBuffer(this.args!, 0, target.buffer, 0, Math.ceil(bytes / 4) * 4);
    this.device.queue.submit([encoder.finish()]);
    target.busy = true;
    target.buffer.mapAsync(GPUMapMode.READ, 0, size).then(
      () => {
        const a = new Uint32Array(target.buffer.getMappedRange(0, size));
        let instances = 0, triangles = 0, shadows = 0;
        for (let b = 0; b < p.mainBatches; b++) {
          // Early and late: every main batch is drawn in one phase or the other.
          const n = a[b * 5 + 1] + a[(p.mainBatches + b) * 5 + 1];
          instances += n;
          triangles += n * p.triangles[b];
        }
        for (let d = 2 * p.mainBatches; d < draws; d++) shadows += a[d * 5 + 1];
        const occluded = a[draws * 5];
        target.buffer.unmap();
        target.busy = false;
        this.counts = { instances, triangles, culled: Math.max(0, p.mainEntries - instances), occluded, shadowCasters: shadows };
      },
      () => (target.busy = false),
    );
  }
}
