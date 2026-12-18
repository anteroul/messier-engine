import particleWGSL from './shaders/particles.wgsl?raw';
import particleSimWGSL from './shaders/particleSim.wgsl?raw';
import type { Camera } from './camera';
import type { FrameGraph } from './frameGraph';
import type { Texture } from './material';
import { mat4, vec3, type Vec3 } from './math';
import { PARTICLE_SHAPE_INDEX, ParticleSystem, type ParticleBlend, type ParticleStep } from './particles';
import { BLEND_STATES } from './pipelines';
import type { Antialiasing } from './postProcessing';
import type { Scene } from './scene';

// The GPU half of particle systems (particles.ts). Each live system gets a ring buffer of particles (64 bytes a slot)
// in a storage buffer. Every frame the steps the system queued since the last render become compute dispatches, one
// uniform slot each (dynamic offsets), which spawn into the next slots of the ring and move the rest; the main pass
// then draws a quad per slot (particles.wgsl), after the transparent meshes, systems back to front. Buffers of systems
// that weren't rendered for a few frames are freed.

const PARTICLE_BYTES = 64;
/** Uniform slots are 256 bytes apart (minUniformBufferOffsetAlignment). */
const SIM_SLOT_BYTES = 256;
const SIM_SLOT_FLOATS = SIM_SLOT_BYTES / 4;
/** A frame dispatches at most this many steps per system; more are merged (a view hidden for a while). */
const MAX_STEPS = 32;
const DRAW_BYTES = 128;
const WORKGROUP = 64;
/** Frames a system's buffers outlive its last render. */
const KEEP_FRAMES = 3;

export interface ParticleTargets {
  hdr: GPUTextureFormat;
  velocity: GPUTextureFormat;
  depth: GPUTextureFormat;
  /** Samples of the main pass with MSAA (with TAA it has one). */
  sampleCount: number;
}

interface SystemGpu {
  capacity: number;
  particles: GPUBuffer;
  sim: GPUBuffer;
  simGroup: GPUBindGroup;
  draw: GPUBuffer;
  drawGroup: GPUBindGroup | null;
  /** The texture drawGroup binds (null: the white placeholder). */
  drawTexture: GPUTexture | null;
  /** Next slot to spawn into. */
  head: number;
  /** Seconds simulated, for the turbulence. */
  time: number;
  /** Steps dispatched so far: each step's random seed. */
  serial: number;
  /** Steps to dispatch this frame. */
  steps: number;
  /** Where the emitter was after the last step (world space). */
  lastPos: Vec3 | null;
  lastFrame: number;
}

interface Draw {
  gpu: SystemGpu;
  blend: ParticleBlend;
  depth: number;
}

export class ParticleRenderer {
  private readonly systems = new Map<ParticleSystem, SystemGpu>();
  private readonly simLayout: GPUBindGroupLayout;
  private readonly drawLayout: GPUBindGroupLayout;
  private readonly simPipeline: GPUComputePipeline;
  private readonly drawModule: GPUShaderModule;
  private readonly drawPipelineLayout: GPUPipelineLayout;
  private readonly drawPipelines = new Map<string, GPURenderPipeline>();
  private readonly simData = new Float32Array(SIM_SLOT_FLOATS * MAX_STEPS);
  private readonly simWords = new Uint32Array(this.simData.buffer);
  private readonly drawData = new Float32Array(DRAW_BYTES / 4);
  private frame = 0;
  /** This frame's work, from prepare(). */
  private simulated: SystemGpu[] = [];
  private draws: Draw[] = [];

  constructor(
    private readonly device: GPUDevice,
    frameLayout: GPUBindGroupLayout,
    common: string,
    private readonly targets: ParticleTargets,
    private readonly textures: { gpu(texture: Texture): GPUTexture; white: GPUTextureView; sampler: GPUSampler },
  ) {
    const CS = GPUShaderStage.COMPUTE;
    this.simLayout = device.createBindGroupLayout({
      label: 'particle simulation',
      entries: [
        { binding: 0, visibility: CS, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: SIM_SLOT_BYTES } },
        { binding: 1, visibility: CS, buffer: { type: 'storage' } },
      ],
    });
    this.simPipeline = device.createComputePipeline({
      label: 'particle simulation',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.simLayout] }),
      compute: { module: device.createShaderModule({ label: 'particle simulation', code: particleSimWGSL }), entryPoint: 'main' },
    });
    const VS = GPUShaderStage.VERTEX, FS = GPUShaderStage.FRAGMENT;
    this.drawLayout = device.createBindGroupLayout({
      label: 'particles',
      entries: [
        { binding: 0, visibility: VS, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: VS | FS, buffer: { type: 'uniform' } },
        { binding: 2, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 3, visibility: FS, sampler: { type: 'filtering' } },
      ],
    });
    this.drawModule = device.createShaderModule({ label: 'particles', code: common + particleWGSL });
    this.drawPipelineLayout = device.createPipelineLayout({ label: 'particles', bindGroupLayouts: [frameLayout, this.drawLayout] });
  }

  /** Systems drawn in the last frame, for RenderStats. */
  get drawCount(): number {
    return this.draws.length;
  }

  /**
   * Takes every live system's queued steps and writes this frame's uniforms. Call once per rendered frame, before
   * addSimulation() and the main pass.
   */
  prepare(scene: Scene, camera: Camera): void {
    const device = this.device;
    this.frame++;
    this.simulated = [];
    this.draws = [];
    const forward = vec3.normalize(vec3.sub(camera.target, camera.position));
    let right = vec3.cross(forward, camera.up);
    right = vec3.length(right) > 1e-6 ? vec3.normalize(right) : [1, 0, 0];
    const up = vec3.normalize(vec3.cross(right, forward));

    for (const system of scene.query(ParticleSystem)) {
      const capacity = system.capacity;
      let gpu = this.systems.get(system);
      if (gpu && gpu.capacity !== capacity) {
        this.release(gpu);
        gpu = undefined;
      }
      if (!gpu) {
        gpu = this.create(capacity);
        this.systems.set(system, gpu);
      }
      gpu.lastFrame = this.frame;
      const world = system.transform.worldMatrix;
      const position: Vec3 = [world[12], world[13], world[14]];

      const { steps, clear } = system._takeSteps();
      const merged = mergeSteps(steps);
      if (clear && merged.length === 0) merged.push({ dt: 0, spawn: 0, burst: 0 });
      gpu.steps = merged.length;
      if (merged.length) {
        const from = gpu.lastPos ?? position;
        merged.forEach((step, i) => this.writeStep(system, gpu!, step, i, merged.length, from, position, clear && i === 0, scene));
        device.queue.writeBuffer(gpu.sim, 0, this.simData, 0, merged.length * SIM_SLOT_FLOATS);
        this.simulated.push(gpu);
      }
      gpu.lastPos = position;

      const d = this.drawData;
      d.set(system.space === 'local' ? world : mat4.create(), 0);
      d.set([right[0], right[1], right[2], Math.max(0, finite(system.stretch))], 16);
      const texture = system.texture ? this.textures.gpu(system.texture) : null;
      d.set([up[0], up[1], up[2], texture ? 1 : 0], 20);
      d.set(system.endColor, 24);
      d.set([Math.max(0, finite(system.endSize, 1)), Math.max(0, finite(system.intensity, 1)), system.blend === 'additive' ? 1 : 0, 0], 28);
      device.queue.writeBuffer(gpu.draw, 0, d);
      if (!gpu.drawGroup || gpu.drawTexture !== texture) {
        gpu.drawTexture = texture;
        gpu.drawGroup = device.createBindGroup({
          label: 'particles',
          layout: this.drawLayout,
          entries: [
            { binding: 0, resource: { buffer: gpu.particles } },
            { binding: 1, resource: { buffer: gpu.draw } },
            { binding: 2, resource: texture ? texture.createView() : this.textures.white },
            { binding: 3, resource: this.textures.sampler },
          ],
        });
      }
      this.draws.push({ gpu, blend: system.blend === 'alpha' ? 'alpha' : 'additive', depth: vec3.dot(vec3.sub(position, camera.position), forward) });
    }
    // Back to front, so blended systems cover each other in order.
    this.draws.sort((a, b) => b.depth - a.depth);

    for (const [system, gpu] of this.systems) {
      if (this.frame - gpu.lastFrame <= KEEP_FRAMES) continue;
      this.release(gpu);
      this.systems.delete(system);
    }
  }

  /** The compute pass that runs this frame's steps. Declare it before the main pass, which draws what it writes. */
  addSimulation(graph: FrameGraph): void {
    if (!this.simulated.length) return;
    const systems = this.simulated;
    graph.addComputePass('particles', (pass) => {
      // It writes buffers, which the graph doesn't track: kept, and ordered by declaration before the main pass.
      pass.sideEffect();
      return (pe) => {
        pe.setPipeline(this.simPipeline);
        for (const gpu of systems) {
          const groups = Math.ceil(gpu.capacity / WORKGROUP);
          for (let i = 0; i < gpu.steps; i++) {
            pe.setBindGroup(0, gpu.simGroup, [i * SIM_SLOT_BYTES]);
            pe.dispatchWorkgroups(groups);
          }
        }
      };
    });
  }

  /** Draws the systems inside the main pass, after the transparent meshes. Returns how many draw calls it made. */
  draw(pass: GPURenderPassEncoder, frameGroup: GPUBindGroup, antialiasing: Antialiasing): number {
    if (!this.draws.length) return 0;
    pass.setBindGroup(0, frameGroup);
    let current: GPURenderPipeline | null = null;
    for (const d of this.draws) {
      const pipeline = this.pipeline(d.blend, antialiasing);
      if (pipeline !== current) {
        pass.setPipeline(pipeline);
        current = pipeline;
      }
      pass.setBindGroup(1, d.gpu.drawGroup!);
      pass.draw(6, d.gpu.capacity);
    }
    return this.draws.length;
  }

  /** Every pipeline, built ahead (tests). */
  allPipelines(): GPURenderPipeline[] {
    return (['additive', 'alpha'] as const).flatMap((b) => (['msaa', 'taa'] as const).map((a) => this.pipeline(b, a)));
  }

  private pipeline(blend: ParticleBlend, antialiasing: Antialiasing): GPURenderPipeline {
    const key = `${blend} ${antialiasing}`;
    let p = this.drawPipelines.get(key);
    if (p) return p;
    const t = this.targets;
    const taa = antialiasing === 'taa';
    // With TAA the main pass also has the velocity target: particles leave it to what's behind them, like blended meshes.
    const targets: GPUColorTargetState[] = [{ format: t.hdr, blend: BLEND_STATES[blend]! }];
    if (taa) targets.push({ format: t.velocity, writeMask: 0 });
    p = this.device.createRenderPipeline({
      label: `particles ${key}`,
      layout: this.drawPipelineLayout,
      vertex: { module: this.drawModule, entryPoint: 'vs_main' },
      fragment: { module: this.drawModule, entryPoint: 'fs_main', targets },
      primitive: { topology: 'triangle-list' },
      // Behind what's opaque, and never hiding anything (reversed-Z).
      depthStencil: { format: t.depth, depthWriteEnabled: false, depthCompare: 'greater' },
      multisample: { count: taa ? 1 : t.sampleCount },
    });
    this.drawPipelines.set(key, p);
    return p;
  }

  /** One step's uniforms (layout: Sim in particleSim.wgsl) into slot `i`. */
  private writeStep(system: ParticleSystem, gpu: SystemGpu, step: ParticleStep, i: number, n: number, from: Vec3, to: Vec3, clear: boolean, scene: Scene): void {
    const f = this.simData;
    const u = this.simWords;
    const o = i * SIM_SLOT_FLOATS;
    const local = system.space === 'local';
    const world = system.transform.worldMatrix;
    // Where the emitter was at the start and end of this step: the frame's move, split evenly between its steps.
    const start = vec3.lerp(from, to, i / n);
    const end = vec3.lerp(from, to, (i + 1) / n);
    if (local) f.set(mat4.create(), o);
    else {
      f.set(world, o);
      f[o + 12] = end[0];
      f[o + 13] = end[1];
      f[o + 14] = end[2];
    }
    if (local) f.set([0, 0, 0, clear ? 1 : 0], o + 16);
    else f.set([start[0], start[1], start[2], clear ? 1 : 0], o + 16);
    let gravity = vec3.scale(scene.physics.gravity, finite(system.gravity));
    if (local) gravity = vec3.transformDir(mat4.invert(world) ?? mat4.create(), gravity);
    f.set([gravity[0], gravity[1], gravity[2], Math.max(0, finite(system.drag))], o + 20);
    const dt = Math.max(0, step.dt);
    gpu.time += dt;
    const scale = Math.max(1e-3, finite(system.noiseScale, 1));
    f.set([finite(system.noise), 1 / scale, gpu.time, dt], o + 24);
    // Bursts take the first slots (spawned where the emitter is now), the rate's the rest (spread along its path).
    const burst = Math.min(gpu.capacity, Math.max(0, Math.floor(step.burst)));
    const spawn = Math.min(gpu.capacity, burst + Math.max(0, Math.floor(step.spawn)));
    u[o + 28] = gpu.head;
    u[o + 29] = spawn;
    u[o + 30] = gpu.capacity;
    u[o + 31] = gpu.serial++;
    gpu.head = (gpu.head + spawn) % gpu.capacity;
    const deg = Math.PI / 180;
    f.set([PARTICLE_SHAPE_INDEX[system.shape] ?? 0, Math.max(0, finite(system.radius)), Math.min(180, Math.max(0, finite(system.angle))) * deg, burst], o + 32);
    f.set([Math.max(0, finite(system.box[0])) / 2, Math.max(0, finite(system.box[1])) / 2, Math.max(0, finite(system.box[2])) / 2, 0], o + 36);
    const range = (v: readonly number[], min = 0) => [Math.max(min, finite(v[0])), Math.max(min, finite(v[1]))];
    f.set([...range(system.lifetime, 1e-3), ...range(system.speed)], o + 40);
    f.set([...range(system.size), finite(system.rotation[0]) * deg, finite(system.rotation[1]) * deg], o + 44);
    f.set([finite(system.spin[0]) * deg, finite(system.spin[1]) * deg, 0, 0], o + 48);
    f.set(system.color, o + 52);
    f.set(system.color2, o + 56);
  }

  private create(capacity: number): SystemGpu {
    const device = this.device;
    // Zeroed at creation: age 0 and life 0, which the shaders treat as empty (age >= life).
    const particles = device.createBuffer({ label: 'particles', size: capacity * PARTICLE_BYTES, usage: GPUBufferUsage.STORAGE });
    const sim = device.createBuffer({ label: 'particle steps', size: SIM_SLOT_BYTES * MAX_STEPS, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const draw = device.createBuffer({ label: 'particle draw', size: DRAW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const simGroup = device.createBindGroup({
      label: 'particle simulation',
      layout: this.simLayout,
      entries: [
        { binding: 0, resource: { buffer: sim, size: SIM_SLOT_BYTES } },
        { binding: 1, resource: { buffer: particles } },
      ],
    });
    return { capacity, particles, sim, simGroup, draw, drawGroup: null, drawTexture: null, head: 0, time: 0, serial: 0, steps: 0, lastPos: null, lastFrame: 0 };
  }

  private release(gpu: SystemGpu): void {
    gpu.particles.destroy();
    gpu.sim.destroy();
    gpu.draw.destroy();
  }
}

const finite = (v: number, fallback = 0) => (Number.isFinite(v) ? v : fallback);

/** At most MAX_STEPS steps: neighbours merged, keeping their total time and spawns. */
function mergeSteps(steps: ParticleStep[]): ParticleStep[] {
  if (steps.length <= MAX_STEPS) return steps;
  const out: ParticleStep[] = [];
  const per = steps.length / MAX_STEPS;
  for (let i = 0; i < MAX_STEPS; i++) {
    const merged = { dt: 0, spawn: 0, burst: 0 };
    for (let j = Math.floor(i * per); j < Math.floor((i + 1) * per); j++) {
      merged.dt += steps[j].dt;
      merged.spawn += steps[j].spawn;
      merged.burst += steps[j].burst;
    }
    out.push(merged);
  }
  return out;
}
