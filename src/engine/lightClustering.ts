import clustersWGSL from './shaders/clusters.wgsl?raw';
import { CLUSTER_COUNT, CLUSTER_LIST_ENTRIES, CLUSTER_WGSL, clusterGrid, type ClusterGrid } from './clusters';
import type { Camera } from './camera';
import type { FrameGraph } from './frameGraph';
import type { Mat4 } from './math';

/** Clusters per workgroup of the `light clustering` pass (its @workgroup_size). */
const WORKGROUP = 64;
/** The pass's uniform: the view matrix, then the light count and the first local light (clusters.wgsl's Params). */
const PARAMS_SIZE = 80;

/**
 * The GPU side of clustered lighting (clusters.ts has the grid and the CPU reference): the clusters' boxes, rebuilt
 * when the projection or the target size changes, and the `light clustering` compute pass that fills the lists the
 * mesh shader reads (`lists`, bound in the frame group).
 */
export class LightClustering {
  /** An offset and a count per cluster, then the shared list of light indices (clusters.ts). Read by the main pass. */
  readonly lists: GPUBuffer;
  /** How much of the shared list the pass has handed out: zeroed every frame before it runs. */
  private readonly used: GPUBuffer;
  private readonly zero = new Uint32Array(1);
  private readonly params: GPUBuffer;
  private readonly bounds: GPUBuffer;
  private readonly pipeline: GPUComputePipeline;
  private readonly bindGroup: GPUBindGroup;
  private readonly paramData = new ArrayBuffer(PARAMS_SIZE);
  private grid: ClusterGrid | null = null;
  /** What the boxes were last built for. */
  private key = '';

  constructor(private readonly device: GPUDevice, lights: GPUBuffer) {
    this.params = device.createBuffer({ label: 'cluster params', size: PARAMS_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bounds = device.createBuffer({ label: 'cluster bounds', size: CLUSTER_COUNT * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    // COPY_SRC: the render test reads the lists back to compare them with the CPU reference.
    this.lists = device.createBuffer({ label: 'cluster lights', size: CLUSTER_LIST_ENTRIES * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.used = device.createBuffer({ label: 'cluster lights used', size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const layout = device.createBindGroupLayout({
      label: 'light clustering',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    this.pipeline = device.createComputePipeline({
      label: 'light clustering',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ label: 'light clustering', code: CLUSTER_WGSL + clustersWGSL }), entryPoint: 'main' },
    });
    this.bindGroup = device.createBindGroup({
      label: 'light clustering',
      layout,
      entries: [
        { binding: 0, resource: { buffer: this.params } },
        { binding: 1, resource: { buffer: lights } },
        { binding: 2, resource: { buffer: this.bounds } },
        { binding: 3, resource: { buffer: this.lists } },
        { binding: 4, resource: { buffer: this.used } },
      ],
    });
  }

  /**
   * The grid for this frame's view into a `width` × `height` target (its boxes uploaded when they changed), and the
   * pass's inputs: the frame's lights up to `lightCount`, of which those before `firstLocal` are directional.
   */
  prepare(camera: Camera, view: Readonly<Mat4>, width: number, height: number, lightCount: number, firstLocal: number): ClusterGrid {
    const projection = camera.projection();
    const key = `${width} ${height} ${camera.orthographic} ${Array.from(projection).join(' ')}`;
    if (!this.grid || key !== this.key) {
      this.grid = clusterGrid(projection, camera.orthographic, camera.near, camera.far, width, height, this.grid ?? undefined);
      this.key = key;
      this.device.queue.writeBuffer(this.bounds, 0, this.grid.bounds);
    }
    new Float32Array(this.paramData, 0, 16).set(view);
    const counts = new Uint32Array(this.paramData, 64, 2);
    counts[0] = lightCount;
    counts[1] = firstLocal;
    this.device.queue.writeBuffer(this.params, 0, this.paramData);
    this.device.queue.writeBuffer(this.used, 0, this.zero);
    return this.grid;
  }

  /** Declares the pass. It writes a buffer, which the graph doesn't track: declare it before the main pass. */
  addPass(graph: FrameGraph): void {
    graph.addComputePass('light clustering', (pass) => {
      pass.sideEffect();
      return (pe) => {
        pe.setPipeline(this.pipeline);
        pe.setBindGroup(0, this.bindGroup);
        pe.dispatchWorkgroups(Math.ceil(CLUSTER_COUNT / WORKGROUP));
      };
    });
  }

  destroy(): void {
    this.params.destroy();
    this.bounds.destroy();
    this.lists.destroy();
    this.used.destroy();
  }
}
