import foliageCullWGSL from './shaders/foliageCull.wgsl?raw';
import { FOLIAGE_INSTANCE_FLOATS, Foliage } from './foliage';
import type { FrameGraph } from './frameGraph';
import type { Material } from './material';
import type { Vec3 } from './math';
import type { Mesh } from './mesh';
import type { Scene } from './scene';

/** Bytes per Object (meshData.wgsl), which the cull pass writes per drawn instance. */
const OBJECT_BYTES = 208;
/** Views a Foliage is culled for at most: the camera, four shadow cascades and twelve point/spot shadow layers. */
export const MAX_FOLIAGE_VIEWS = 17;
/**
 * Instances one view draws at most: its region of the object buffer (a view seeing more draws this many). A point or
 * spot shadow layer only reaches as far as its light, so its region is smaller. All 17 views' regions stay under the
 * 128 MB a storage binding may cover.
 */
const MAX_VISIBLE = 1 << 16;
const MAX_VISIBLE_LOCAL = 1 << 13;
/** The pass's uniform: 102 planes, the eye, the fade, the bounds, the counts, the wind and where the point/spot regions are (Params). */
const PARAMS_BYTES = (102 + 6) * 16;
const WORKGROUP = 64;

/** What the renderer draws for one Foliage: per view, its region of `objects` and its indirect arguments. */
export interface FoliageDraw {
  mesh: Mesh;
  material: Material;
  /** Views it was culled for: the camera, then (when it casts shadows) the cascades, then the point/spot layers. */
  views: number;
  /** The first point/spot layer's view (1 + the cascades it was culled for). */
  firstLocal: number;
  /** View v's region of `objects`: its first slot and its size, multiples of 16 (so it starts on 256 bytes). */
  region(v: number): { first: number; slots: number };
  objects: GPUBuffer;
  /** Per view, the near level's drawIndexedIndirect arguments, then the far level's (five u32 each). */
  args: GPUBuffer;
  /** The far level (drawn from the end of each view's region), or null. */
  lod: { mesh: Mesh; material: Material } | null;
  /** Instances scattered (the upper bound of what the views draw). */
  count: number;
}

interface FoliageGPU {
  key: string;
  count: number;
  instances: GPUBuffer | null;
  objects: GPUBuffer | null;
  objectSlots: number;
  args: GPUBuffer;
  params: GPUBuffer;
  group: GPUBindGroup | null;
  lastFrame: number;
}

/**
 * Draws Foliage (foliage.ts): uploads each one's instances when its scatter changes, and each frame culls them in the
 * `foliage` compute pass into per-view regions of Objects that the mesh pipelines draw with drawIndexedIndirect.
 */
export class FoliageRenderer {
  private readonly pipeline: GPUComputePipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly gpus = new Map<Foliage, FoliageGPU>();
  private readonly paramData = new ArrayBuffer(PARAMS_BYTES);
  private frame = 0;
  private culled: { gpu: FoliageGPU; groups: number; views: number }[] = [];
  /** Mappable buffers the views' counts are copied into after a frame; one is reused once its map resolved. */
  private readonly readbacks: { buffer: GPUBuffer; busy: boolean }[] = [];
  /**
   * Instances the last read back frame drew for the camera, and into shadow maps (all views but the camera's), over
   * every Foliage. Read back asynchronously, so they're a few frames behind; -1 until the first arrives.
   */
  drawn = -1;
  drawnShadows = -1;

  constructor(private readonly device: GPUDevice) {
    const storage = (type: GPUBufferBindingType): GPUBindGroupLayoutEntry['buffer'] => ({ type });
    this.layout = device.createBindGroupLayout({
      label: 'foliage cull',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: storage('read-only-storage') },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: storage('storage') },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: storage('storage') },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const module = device.createShaderModule({ label: 'foliage cull', code: foliageCullWGSL });
    this.pipeline = device.createComputePipeline({ label: 'foliage cull', layout, compute: { module, entryPoint: 'main' } });
  }

  /**
   * The frame's foliage: every live Foliage with something to scatter, culled for the camera (`camera`, 24 floats of
   * planes) and, for casters, the shadow cascades and the point/spot shadow layers, fading by the distance from `eye`.
   */
  prepare(scene: Scene, eye: Readonly<Vec3>, camera: Float32Array, cascades: readonly Float32Array[], locals: readonly Float32Array[]): FoliageDraw[] {
    const device = this.device;
    this.frame++;
    this.culled = [];
    const draws: FoliageDraw[] = [];
    for (const f of scene.query(Foliage)) {
      const look = f.look();
      if (!look || look.mesh.indices.length === 0) continue;
      const scatter = f.instances();
      if (scatter.count === 0) continue;
      let gpu = this.gpus.get(f);
      if (!gpu) {
        gpu = {
          key: '', count: 0, instances: null, objects: null, objectSlots: 0, group: null, lastFrame: 0,
          args: device.createBuffer({ label: 'foliage args', size: MAX_FOLIAGE_VIEWS * 44, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
          params: device.createBuffer({ label: 'foliage params', size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        };
        this.gpus.set(f, gpu);
      }
      gpu.lastFrame = this.frame;
      if (gpu.key !== scatter.key) {
        gpu.key = scatter.key;
        gpu.count = scatter.count;
        gpu.instances?.destroy();
        gpu.instances = device.createBuffer({ label: 'foliage instances', size: scatter.count * FOLIAGE_INSTANCE_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(gpu.instances, 0, scatter.data, 0, scatter.count * FOLIAGE_INSTANCE_FLOATS);
        gpu.group = null;
      }
      const views = [camera, ...(f.castShadows ? cascades.slice(0, 4) : []), ...(f.castShadows ? locals.slice(0, 12) : [])];
      const viewCount = views.length;
      const firstLocal = 1 + (f.castShadows ? Math.min(4, cascades.length) : 0);
      const regionSlots = Math.ceil(Math.min(scatter.count, MAX_VISIBLE) / 16) * 16;
      const localSlots = Math.ceil(Math.min(scatter.count, MAX_VISIBLE_LOCAL) / 16) * 16;
      const localBase = firstLocal * regionSlots;
      const slots = localBase + (viewCount - firstLocal) * localSlots;
      if (!gpu.objects || gpu.objectSlots < slots) {
        gpu.objects?.destroy();
        gpu.objectSlots = slots;
        // COPY_SRC: the render test reads the culled objects back.
        gpu.objects = device.createBuffer({ label: 'foliage objects', size: slots * OBJECT_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        gpu.group = null;
      }
      gpu.group ??= device.createBindGroup({
        label: 'foliage cull',
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: gpu.params } },
          { binding: 1, resource: { buffer: gpu.instances! } },
          { binding: 2, resource: { buffer: gpu.objects } },
          { binding: 3, resource: { buffer: gpu.args } },
        ],
      });

      const fv = new Float32Array(this.paramData);
      const fu = new Uint32Array(this.paramData);
      for (let v = 0; v < viewCount; v++) fv.set(views[v], v * 24);
      fv.set([eye[0], eye[1], eye[2], 0], 408);
      const lod = f.lodLook();
      fv.set([f.fadeStart, f.fadeEnd, lod ? f.lodDistance : 3e38, 0], 412);
      const m = look.mesh;
      // A sphere around both levels' bounds.
      const lo = lod ? lod.mesh.boundsMin.map((v, k) => Math.min(v, m.boundsMin[k])) : m.boundsMin;
      const hi = lod ? lod.mesh.boundsMax.map((v, k) => Math.max(v, m.boundsMax[k])) : m.boundsMax;
      const c: Vec3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
      const radius = Math.hypot(hi[0] - c[0], hi[1] - c[1], hi[2] - c[2]);
      fv.set([c[0], c[1], c[2], radius], 416);
      fu.set([scatter.count, viewCount, regionSlots, localSlots], 420);
      const toward = (f.windDirection * Math.PI) / 180;
      fv.set([Math.cos(toward) * f.windStrength, -Math.sin(toward) * f.windStrength, f.windSpeed, 0], 424);
      fu.set([firstLocal, localBase, 0, 0], 428);
      device.queue.writeBuffer(gpu.params, 0, this.paramData);
      // Every view starts the frame with no instances (and no slots taken).
      const args = new Uint32Array(MAX_FOLIAGE_VIEWS * 11);
      for (let v = 0; v < MAX_FOLIAGE_VIEWS; v++) {
        args[v * 10] = m.indices.length;
        args[v * 10 + 5] = lod?.mesh.indices.length ?? 0;
      }
      device.queue.writeBuffer(gpu.args, 0, args);

      this.culled.push({ gpu, groups: Math.ceil(scatter.count / WORKGROUP), views: viewCount });
      const region = (v: number) => (v < firstLocal ? { first: v * regionSlots, slots: regionSlots } : { first: localBase + (v - firstLocal) * localSlots, slots: localSlots });
      draws.push({ mesh: m, material: look.material, lod, views: viewCount, firstLocal, region, objects: gpu.objects, args: gpu.args, count: scatter.count });
    }
    // Foliage that's gone (or wasn't drawn for a while) frees its buffers.
    for (const [f, gpu] of this.gpus) {
      if (this.frame - gpu.lastFrame < 3) continue;
      gpu.instances?.destroy();
      gpu.objects?.destroy();
      gpu.args.destroy();
      gpu.params.destroy();
      this.gpus.delete(f);
    }
    return draws;
  }

  /**
   * After the frame is submitted: copies the views' counts out of the frame's indirect arguments and reads them back,
   * into `drawn` and `drawnShadows` when they arrive. Skipped while every readback buffer is still waiting.
   */
  readBack(): void {
    const culled = this.culled;
    if (!culled.length) {
      this.drawn = this.drawnShadows = 0;
      return;
    }
    const size = culled.length * MAX_FOLIAGE_VIEWS * 40;
    let rb = this.readbacks.find((b) => !b.busy && b.buffer.size >= size);
    if (!rb && this.readbacks.length < 3) {
      rb = { buffer: this.device.createBuffer({ label: 'foliage counts', size: Math.max(size, 256), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), busy: false };
      this.readbacks.push(rb);
    } else if (!rb) {
      // A small buffer that's free is swapped for a bigger one.
      const small = this.readbacks.findIndex((b) => !b.busy);
      if (small < 0) return;
      this.readbacks[small].buffer.destroy();
      rb = this.readbacks[small] = { buffer: this.device.createBuffer({ label: 'foliage counts', size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), busy: false };
    }
    const target = rb;
    const encoder = this.device.createCommandEncoder({ label: 'foliage counts' });
    culled.forEach(({ gpu }, i) => encoder.copyBufferToBuffer(gpu.args, 0, target.buffer, i * MAX_FOLIAGE_VIEWS * 40, MAX_FOLIAGE_VIEWS * 40));
    this.device.queue.submit([encoder.finish()]);
    target.busy = true;
    const views = culled.map((c) => c.views);
    target.buffer.mapAsync(GPUMapMode.READ, 0, size).then(
      () => {
        const counts = new Uint32Array(target.buffer.getMappedRange(0, size));
        let camera = 0, shadows = 0;
        views.forEach((n, i) => {
          for (let v = 0; v < n; v++) {
            const c = counts[(i * MAX_FOLIAGE_VIEWS + v) * 10 + 1] + counts[(i * MAX_FOLIAGE_VIEWS + v) * 10 + 6];
            if (v === 0) camera += c;
            else shadows += c;
          }
        });
        target.buffer.unmap();
        target.busy = false;
        this.drawn = camera;
        this.drawnShadows = shadows;
      },
      // A lost device or a destroyed buffer: this readback is simply dropped.
      () => (target.busy = false),
    );
  }

  /** Declares the pass. It writes buffers, which the graph doesn't track: declare it before the passes that draw them. */
  addPass(graph: FrameGraph): void {
    if (!this.culled.length) return;
    const culled = this.culled;
    graph.addComputePass('foliage', (pass) => {
      pass.sideEffect();
      return (pe) => {
        pe.setPipeline(this.pipeline);
        for (const { gpu, groups } of culled) {
          pe.setBindGroup(0, gpu.group!);
          pe.dispatchWorkgroups(groups);
        }
      };
    });
  }
}
