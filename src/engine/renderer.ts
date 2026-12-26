import commonWGSL from './shaders/common.wgsl?raw';
import meshWGSL from './shaders/mesh.wgsl?raw';
import shadowWGSL from './shaders/shadow.wgsl?raw';
import gridWGSL from './shaders/grid.wgsl?raw';
import overlayWGSL from './shaders/overlay.wgsl?raw';
import mipmapWGSL from './shaders/mipmap.wgsl?raw';
import shape2dWGSL from './shaders/shape2d.wgsl?raw';
import skyWGSL from './shaders/sky.wgsl?raw';
import meshDataWGSL from './shaders/meshData.wgsl?raw';
import tonemapWGSL from './shaders/tonemap.wgsl?raw';
import bloomWGSL from './shaders/bloom.wgsl?raw';
import taaWGSL from './shaders/taa.wgsl?raw';
import { ParticleRenderer } from './particleRenderer';
import { mat4, vec3, type Mat4, type Vec3 } from './math';
import { VERTEX_STRIDE_BYTES, type Mesh } from './mesh';
import { LINEAR_TEXTURE_SLOTS, TEXTURE_SLOTS, type Material, type Texture } from './material';
import { toHalf, type HdrImage } from './loaders/hdr';
import type { CompressedFormat } from './textureTranscoder';
import { lodHidden, updateLODGroups } from './lodGroup';
import { Light, LIGHT_TYPE_INDEX } from './light';
import { MeshRenderer } from './meshRenderer';
import type { Scene } from './scene';
import type { Camera } from './camera';
import { OVERLAY_STRIDE_FLOATS, type OverlayBuilder } from './overlay';
import { Batch2D, VERTEX2D_FLOATS, type Draw2D } from './draw2d';
import { ATLAS_SIZE, fontAtlas } from './font';
import { Renderer2D } from './shapes2d';
import { hierarchyRank, layer2DIndex } from './layers2D';
import { Clip2D, Mask2D } from './mask2d';
import type { SkyMode } from './sky';
import { FrameGraph, type RenderTarget, type TextureHandle } from './frameGraph';
import { DrawList, OBJECT_FLOATS, type MeshBatch } from './batching';
import { SkinPalettes } from './skin';
import { MorphBuffers } from './morph';
import { GpuTimer } from './gpuTimer';
import { profiler } from './profiler';
import { MAX_LOCAL_SHADOW_LAYERS, MAX_SHADOW_CASCADES, assignLocalShadows, computeCascades, type LocalShadowLight } from './shadows';
import { frustumPlanes, selectLights } from './culling';
import { EnvironmentMaps, type EnvironmentHandles } from './environment';
import { adapterName, describeAdapter, isSoftwareAdapter, type AdapterDescription } from './gpuAdapter';
import { graphics, GraphicsError, type GraphicsBackend } from './graphics';
import { quality } from './quality';
import { MeshPipelines, allMeshVariantKeys, meshVariantKey, type MeshPass, type MeshVariantKey } from './pipelines';
import type { Antialiasing, PostProcessing } from './postProcessing';
import { CLUSTER_WGSL } from './clusters';
import { LightClustering } from './lightClustering';
import { FoliageRenderer, type FoliageDraw } from './foliageRenderer';
import { MeshCuller, type GpuCullFrame } from './meshCulling';
import { TERRAIN_LAYERS, Terrain, type TerrainData } from './terrain';

/** Lights a frame draws at most. Each pixel only loops over the ones its cluster lists (clusters.ts). */
export const MAX_LIGHTS = 4096;
/**
 * Each shadow view's matrix sits at its own offset of the shadow frame buffer (uniform offsets align to 256): the
 * cascades first, then the point and spot light layers.
 */
const SHADOW_SLOT_SIZE = 256;
const SHADOW_SLOTS = MAX_SHADOW_CASCADES + MAX_LOCAL_SHADOW_LAYERS;
/** One instance in the object storage buffer (model, normal matrix, previous model, skin offsets). */
const OBJECT_SIZE = OBJECT_FLOATS * 4;
const FRAME_UNIFORM_SIZE = 736;
const MATERIAL_UNIFORM_SIZE = 64;
const LIGHT_FLOATS = 16;
/** Main pass uses reversed-Z: clear to 0, 'greater' passes nearer fragments. */
const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';
/** Meshes and the sky render linear radiance into this; the tonemap pass turns it into display colors. */
const HDR_FORMAT: GPUTextureFormat = 'rgba16float';
/** Temporal antialiasing: each opaque surface's screen-space motion since the previous frame (UV units). */
const VELOCITY_FORMAT: GPUTextureFormat = 'rg16float';
/** Temporal antialiasing: how much of each new frame goes into the history (the rest is the reprojected past). */
const TAA_CURRENT_WEIGHT = 0.1;
/** Subpixel jitter positions (Halton 2, 3) before the sequence repeats. */
const TAA_SAMPLES = 8;
/** Bloom: at most this many levels, each half the size of the one before, from half resolution down. */
const MAX_BLOOM_LEVELS = 6;
const SHADOW_FORMAT: GPUTextureFormat = 'depth32float';
const TEXTURE_FORMAT: GPUTextureFormat = 'rgba8unorm-srgb';
/** Device features that let KTX2 textures stay compressed, requested when the adapter has them. */
const COMPRESSION_FEATURES = ['texture-compression-bc', 'texture-compression-astc', 'texture-compression-etc2'] as const;
/** The GPU format of each transcode target: for color slots (sRGB) and for data slots (linear). */
const COMPRESSED_GPU_FORMATS: Record<CompressedFormat, [GPUTextureFormat, GPUTextureFormat]> = {
  bc7: ['bc7-rgba-unorm-srgb', 'bc7-rgba-unorm'],
  astc: ['astc-4x4-unorm-srgb', 'astc-4x4-unorm'],
  etc2: ['etc2-rgba8unorm-srgb', 'etc2-rgba8unorm'],
  rgba8: ['rgba8unorm-srgb', 'rgba8unorm'],
};
/** For textures that hold data (normals, metallic-roughness, occlusion), not colors. */
const LINEAR_TEXTURE_FORMAT: GPUTextureFormat = 'rgba8unorm';

export interface RenderOptions {
  time?: number;
  /**
   * How far the frame is between two fixed steps (Time.alpha, 0…1), for blending physics poses. Passed through
   * for renderers that interpolate; this one draws the current poses.
   */
  alpha?: number;
  grid?: boolean;
  overlay?: OverlayBuilder | null;
  /** Immediate-mode 2D layer drawn over everything else (the engine passes `draw2d`). */
  draw2d?: Draw2D | null;
  /** Draw screen-space 2D components (default true). */
  screen2D?: boolean;
  /**
   * Draws into this texture (the renderer's `format`, with RENDER_ATTACHMENT usage) at its size instead of into the
   * canvas, always with MSAA, and leaves TAA's history alone: for thumbnails and captures between frames.
   */
  target?: GPUTexture | null;
}

/** One Foliage this frame: what to draw, and per view the bind groups of its near and LOD levels. */
interface FoliageFrame {
  draw: FoliageDraw;
  near: GPUBindGroup[];
  far: GPUBindGroup[] | null;
}

/** A terrain's group 1 (prepareTerrainMaterial) and what it was made from. */
interface TerrainGPU {
  data: TerrainData;
  splat: GPUTexture;
  splatVersion: number;
  uniform: GPUBuffer;
  textures: (Texture | null)[];
  group: GPUBindGroup | null;
}

export interface RenderStats {
  /** Draw calls of the main and overlay passes (a batch of instances is one). */
  drawCalls: number;
  triangles: number;
  /** Mesh instances drawn in the main pass. */
  instances: number;
  /** Mesh renderers skipped because they're outside the view. */
  culled: number;
  /** Mesh renderers in view that occlusion culling hid behind what's in front of them (GPU culling only; a few frames late). */
  occluded: number;
  lights: number;
  /** Lights in view that didn't fit under MAX_LIGHTS this frame (the least relevant ones). */
  lightsDropped: number;
  /** Mesh instances drawn into the shadow map, over all its cascades. */
  shadowCasters: number;
  /** 2D components drawn (shapes, images, text, widgets). */
  elements2D: number;
  /** Particle systems drawn (each one draw call). */
  particleSystems: number;
  /** Foliage instances scattered. */
  foliage: number;
  /**
   * Foliage instances the GPU drew for the camera, and into shadow maps. Read back asynchronously, so they describe a
   * frame a few frames back; -1 before the first arrives.
   */
  foliageDrawn: number;
  foliageShadows: number;
  /** Mesh pipelines built during the frame because they weren't prewarmed (each one a hitch). */
  pipelineBuilds: number;
}

const SKY_MODE_INDEX: Record<SkyMode, number> = { color: 0, gradient: 1, image: 2 };

/** The radical inverse of `i` in `base`: a low-discrepancy sequence in 0…1. */
function halton(i: number, base: number): number {
  let f = 1, r = 0;
  for (let n = i; n > 0; n = Math.floor(n / base)) {
    f /= base;
    r += f * (n % base);
  }
  return r;
}

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

/**
 * Forward renderer: shadow passes (a cascade each for one directional light, a layer each for point and spot
 * lights), an HDR main pass (lit meshes, the sky; 4x MSAA, or one jittered sample per pixel and a TAA resolve against
 * the previous frames), bloom, a tonemap pass, then the display-space overlay pass (editor grid, 2D, overlay helpers),
 * always 4x MSAA, resolved into the canvas. Each frame declares its passes on a FrameGraph, which orders them and owns
 * their transient textures.
 */
export class Renderer {
  readonly device: GPUDevice;
  readonly canvas: HTMLCanvasElement;
  /** What the adapter said about itself. */
  readonly adapter: AdapterDescription;
  /**
   * The browser gave a software adapter (SwiftShader, llvmpipe…): everything draws on the CPU, many times slower. Hosts
   * tell the user, since nothing else would (Chrome on Linux without Vulkan does this).
   */
  readonly softwareAdapter: boolean;
  /** The graphics path in use; scripts read it as `graphics.backend`. */
  readonly backend: GraphicsBackend;
  /** What KTX2 textures are transcoded into: the best compressed format this device samples (rgba8 without any). */
  readonly compressedFormat: CompressedFormat;
  readonly format: GPUTextureFormat;
  readonly sampleCount = 4;
  width = 0;
  height = 0;
  readonly stats: RenderStats = { drawCalls: 0, triangles: 0, instances: 0, culled: 0, occluded: 0, lights: 0, lightsDropped: 0, shadowCasters: 0, elements2D: 0, particleSystems: 0, foliage: 0, foliageDrawn: -1, foliageShadows: -1, pipelineBuilds: 0 };
  /** Skip meshes outside the camera's view (and, in the shadow passes, outside their cascade). */
  frustumCulling = true;
  /**
   * Opaque mesh renderers culled on the GPU (meshCulling.ts) instead of in DrawList.build(): on by default where the
   * device has `indirect-first-instance` (else ignored). RenderStats' instance, triangle and caster counts then come
   * back a few frames late.
   */
  gpuCulling = true;
  /**
   * With GPU culling, also hide the large groups' renderers that what's in front of them covers (meshCulling.ts): the
   * main pass is drawn in two, what was visible last frame first, then the rest tested against a depth pyramid of it.
   */
  occlusionCulling = true;

  private readonly context: GPUCanvasContext;
  /** Declares, orders and runs each frame's passes, and owns their transient textures (MSAA color, depth). */
  private readonly graph: FrameGraph;
  /** Times the graph's passes for the profiler; null when the device has no `timestamp-query`. */
  private readonly gpuTimer: GpuTimer | null;

  private readonly frameLayout: GPUBindGroupLayout;
  private readonly materialLayout: GPUBindGroupLayout;
  /** A terrain's group 1 in the terrain variant: its layers, splat map, a sampler and four layer textures (mesh.wgsl). */
  private readonly terrainLayout: GPUBindGroupLayout;
  /** Each terrain's group 1, and what it was made from. */
  private readonly terrainGPU = new WeakMap<Terrain, TerrainGPU>();
  private readonly objectLayout: GPUBindGroupLayout;
  private readonly shadowFrameLayout: GPUBindGroupLayout;

  /** Mesh and shadow pipelines by variant (see pipelines.ts). */
  readonly meshPipelines: MeshPipelines;
  private readonly gridPipeline: GPURenderPipeline;
  private readonly overlayDepthPipeline: GPURenderPipeline;
  private readonly overlayTopPipeline: GPURenderPipeline;
  private readonly mipPipelines: Record<'srgb' | 'linear' | 'hdr', GPURenderPipeline>;
  /** The sky into the main pass's targets: 4x MSAA, or one sample with the (unwritten) velocity target for TAA. */
  private readonly skyPipelines: Record<Antialiasing, GPURenderPipeline>;
  /** Per sample from the multisampled HDR target (MSAA), or per pixel from the TAA output, writing depth too. */
  private readonly tonemapPipelines: Record<Antialiasing, GPURenderPipeline>;
  private readonly tonemapBuffer: GPUBuffer;
  private readonly tonemapData = new Float32Array(8);
  private readonly taaPipeline: GPURenderPipeline;
  private readonly taaBuffer: GPUBuffer;
  private readonly taaData = new Float32Array(20);
  /** Ping-pong history of the TAA resolve: one is read (the previous frame), the other written. */
  private history: [GPUTexture, GPUTexture] | null = null;
  private historyIndex = 0;
  /** False until the history holds a frame of the current view (first frame, resize, new scene or camera). */
  private historyValid = false;
  private historyScene: Scene | null = null;
  private historyCamera: Camera | null = null;
  /** The previous frame's (unjittered) view-projection, for motion vectors. */
  private readonly prevViewProj = mat4.create();
  /** Each mesh renderer's world matrix when it was last drawn with TAA, and in which frame. */
  private readonly prevWorld = new WeakMap<MeshRenderer, { matrix: Mat4; frame: number }>();
  private frameCount = 0;
  private readonly bloomPipelines: Record<'prefilterMS' | 'prefilter' | 'down' | 'up', GPURenderPipeline>;
  private readonly bloomBuffer: GPUBuffer;
  private readonly bloomData = new Float32Array(4);
  /** Linear, clamped: bloom, the TAA history, and bloom's composite. */
  private readonly clampSampler: GPUSampler;
  /** What the tonemap pass samples when bloom is off. */
  private readonly blackTextureView: GPUTextureView;
  /** Bind groups over transient textures, remade when the pool hands out different ones (see bindGroup()). */
  private readonly bindGroups = new Map<string, { textures: GPUTexture[]; group: GPUBindGroup }>();
  private readonly world2DPipeline: GPURenderPipeline;
  private readonly screen2DPipeline: GPURenderPipeline;

  private readonly frameBuffer: GPUBuffer;
  private readonly lightBuffer: GPUBuffer;
  /** Clustered lighting: the per-cluster light lists the main pass reads, and the pass that fills them. */
  readonly clusters: LightClustering;
  private readonly shadowFrameBuffer: GPUBuffer;
  // Sized by the quality tier (`ensureShadowMaps()`).
  private shadowMap!: GPUTexture;
  private shadowMapView!: GPUTextureView;
  /** Point and spot light shadows: a layer per spot light, six per point light (see shadows.ts). */
  private localShadowMap!: GPUTexture;
  private localShadowMapView!: GPUTextureView;
  /** Each local shadow layer's matrix, for the main pass. */
  private readonly localShadowBuffer: GPUBuffer;
  private readonly localShadowData = new Float32Array(MAX_LOCAL_SHADOW_LAYERS * 16);
  private readonly viewPlanes = new Float32Array(24);
  /** The lights the frame draws (selectLights). */
  private readonly frameLights: Light[] = [];
  private frameBindGroup: GPUBindGroup;
  /** The sky texture `frameBindGroup` was made with (null: the white placeholder), and its view. */
  private frameSky: Texture | null = null;
  private frameSkyView!: GPUTextureView;
  /** The sky prefiltered for image-based lighting (see environment.ts). */
  private readonly environment: EnvironmentMaps;
  private readonly particles: ParticleRenderer;
  private readonly foliage: FoliageRenderer;
  private readonly meshCuller: MeshCuller;
  /** The frame's GPU culling (null: the CPU path), and the objects' bind group whose instance list is its output. */
  private gpuCull: GpuCullFrame | null = null;
  private gpuObjectBindGroup: GPUBindGroup | null = null;
  private gpuObjectKey: [GPUBindGroup | null, GPUBuffer | null] = [null, null];
  /** The frame's cascade count, for a shadow pass's view among the culled ones. */
  private frameCascades = 0;
  /** This frame's foliage, with object bind groups per view (its region of the foliage's objects). */
  private foliageDraws: FoliageFrame[] = [];
  /** Backward instance lists by length, for LOD levels (FoliageRenderer fills them from a region's end). */
  private readonly reversedLists = new Map<number, GPUBuffer>();
  /** 0, 1, 2…: the instance list foliage draws with (its objects are already in drawing order). */
  private identityBuffer: GPUBuffer | null = null;
  private identityCapacity = 0;
  private readonly shadowSampler: GPUSampler;
  private readonly skySampler: GPUSampler;
  /** One per shadow view (SHADOW_SLOTS): its matrix. */
  private readonly shadowFrameBindGroups: GPUBindGroup[];
  private readonly textureSampler: GPUSampler;
  private readonly mipSampler: GPUSampler;
  private readonly whiteTextureView: GPUTextureView;

  private objectBuffer: GPUBuffer | null = null;
  private objectBindGroup: GPUBindGroup | null = null;
  private objectCapacity = 0;
  /** The slots the frame draws (DrawList.instances), which the vertex stages look objects up through. */
  private instanceBuffer: GPUBuffer | null = null;
  private instanceCapacity = 0;
  /** Skinned renderers' joint matrices (the object group's binding 1), in matrices. */
  private jointBuffer: GPUBuffer | null = null;
  private jointCapacity = 0;
  private readonly skins = new SkinPalettes();
  /** Morph target deltas (the object group's binding 2, kept across frames) and morphing instances' weights (3). */
  private morphDeltaBuffer: GPUBuffer | null = null;
  private morphWeightBuffer: GPUBuffer | null = null;
  private morphWeightCapacity = 0;
  private readonly morphs = new MorphBuffers();
  private readonly drawList = new DrawList();

  private overlayBuffer: GPUBuffer | null = null;
  private overlayCapacity = 0;

  private readonly atlasTexture: GPUTexture;
  private readonly view2DBuffers: [GPUBuffer, GPUBuffer];
  /** World-space and screen-space 2D bind groups (same atlas, different view matrix). */
  private readonly view2DGroups: [GPUBindGroup, GPUBindGroup];
  private readonly layout2D: GPUBindGroupLayout;
  private readonly image2DSampler: GPUSampler;
  /** Image2D textures' world-space and screen-space bind groups, made when first drawn. */
  private readonly imageGroups2D = new WeakMap<GPUTexture, [GPUBindGroup | null, GPUBindGroup | null]>();
  private buffer2D: GPUBuffer | null = null;
  private capacity2D = 0;
  private atlasGeneration = -1;
  private readonly world2D = new Batch2D();
  private readonly screen2D = new Batch2D();
  private readonly list2D: { r: Renderer2D; layer: number; key: number; rank: number }[] = [];
  private readonly matrix2D = new Float32Array(16);
  private readonly clip2D = new Clip2D();

  private readonly frameData = new ArrayBuffer(FRAME_UNIFORM_SIZE);
  private readonly lightData = new Float32Array(MAX_LIGHTS * LIGHT_FLOATS);
  private readonly draws: MeshRenderer[] = [];
  private readonly materialData = new Float32Array(MATERIAL_UNIFORM_SIZE / 4);

  static async create(canvas: HTMLCanvasElement): Promise<Renderer> {
    if (!('gpu' in navigator) || !navigator.gpu) {
      if (globalThis.isSecureContext === false) throw new GraphicsError('insecure', 'WebGPU needs a page served over HTTPS (or from localhost).');
      throw new GraphicsError('no-webgpu', 'WebGPU is not available in this browser.');
    }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
    if (!adapter) throw new GraphicsError('no-adapter', 'No suitable WebGPU adapter was found.');
    // Optional: lets the profiler time passes on the GPU, and KTX2 textures stay compressed on it.
    // `indirect-first-instance`: GPU culling's indirect draws each start at their own region (meshCulling.ts).
    const requiredFeatures = (['timestamp-query', 'indirect-first-instance', ...COMPRESSION_FEATURES] as GPUFeatureName[]).filter((f) => adapter.features.has(f));
    try {
      const device = await adapter.requestDevice({ requiredFeatures });
      return new Renderer(canvas, device, describeAdapter(adapter));
    } catch (err) {
      throw new GraphicsError('no-device', (err as Error).message);
    }
  }

  private constructor(canvas: HTMLCanvasElement, device: GPUDevice, adapter: AdapterDescription) {
    this.canvas = canvas;
    this.device = device;
    this.adapter = adapter;
    this.softwareAdapter = isSoftwareAdapter(adapter);
    this.backend = this.softwareAdapter ? 'software' : 'webgpu';
    graphics._use(this.backend, adapterName(adapter));
    // `auto` quality starts low on a software adapter.
    quality.setDevice({ software: this.softwareAdapter });
    this.compressedFormat = device.features.has('texture-compression-bc') ? 'bc7' : device.features.has('texture-compression-astc') ? 'astc' : device.features.has('texture-compression-etc2') ? 'etc2' : 'rgba8';
    device.lost.then((info) => console.error(`WebGPU device lost (${info.reason}): ${info.message}`));
    device.addEventListener('uncapturederror', (e) => console.error('WebGPU error:', (e as GPUUncapturedErrorEvent).error.message));

    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('Could not create a WebGPU canvas context.');
    this.context = context;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format: this.format, alphaMode: 'opaque' });
    this.graph = new FrameGraph(device);
    this.gpuTimer = device.features.has('timestamp-query') ? new GpuTimer(device) : null;
    if (this.gpuTimer) this.gpuTimer.onResults = (names, ms) => profiler.setGpuTimes(names, ms);
    profiler.gpuSupported = !!this.gpuTimer;

    const VS = GPUShaderStage.VERTEX, FS = GPUShaderStage.FRAGMENT;

    // --- Bind group layouts -------------------------------------------------
    this.frameLayout = device.createBindGroupLayout({
      label: 'frame',
      entries: [
        { binding: 0, visibility: VS | FS, buffer: { type: 'uniform' } },
        { binding: 1, visibility: FS, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: FS, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 3, visibility: FS, sampler: { type: 'comparison' } },
        { binding: 4, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 5, visibility: FS, sampler: { type: 'filtering' } },
        { binding: 6, visibility: FS, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 7, visibility: FS, buffer: { type: 'read-only-storage' } },
        { binding: 8, visibility: FS, texture: { sampleType: 'float', viewDimension: 'cube' } },
        { binding: 9, visibility: FS, texture: { sampleType: 'float', viewDimension: 'cube' } },
        { binding: 10, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 11, visibility: FS, sampler: { type: 'filtering' } },
        { binding: 12, visibility: FS, buffer: { type: 'read-only-storage' } },
      ],
    });
    this.terrainLayout = device.createBindGroupLayout({
      label: 'terrain',
      entries: [
        { binding: 0, visibility: FS, buffer: { type: 'uniform' } },
        { binding: 1, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 2, visibility: FS, sampler: { type: 'filtering' } },
        ...[3, 4, 5, 6].map((binding) => ({ binding, visibility: FS, texture: { sampleType: 'float' as const } })),
      ],
    });
    this.materialLayout = device.createBindGroupLayout({
      label: 'material',
      entries: [
        { binding: 0, visibility: FS, buffer: { type: 'uniform' } },
        { binding: 1, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 2, visibility: FS, sampler: { type: 'filtering' } },
        { binding: 3, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 4, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 5, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 6, visibility: FS, texture: { sampleType: 'float' } },
      ],
    });
    this.objectLayout = device.createBindGroupLayout({
      label: 'object',
      entries: [
        { binding: 0, visibility: VS, buffer: { type: 'read-only-storage', minBindingSize: OBJECT_SIZE } },
        { binding: 1, visibility: VS, buffer: { type: 'read-only-storage', minBindingSize: 64 } },
        { binding: 2, visibility: VS, buffer: { type: 'read-only-storage', minBindingSize: 16 } },
        { binding: 3, visibility: VS, buffer: { type: 'read-only-storage', minBindingSize: 4 } },
        { binding: 4, visibility: VS, buffer: { type: 'read-only-storage', minBindingSize: 4 } },
      ],
    });
    this.shadowFrameLayout = device.createBindGroupLayout({
      label: 'shadow-frame',
      entries: [{ binding: 0, visibility: VS, buffer: { type: 'uniform' } }],
    });

    // --- Pipelines ----------------------------------------------------------
    const multisample: GPUMultisampleState = { count: this.sampleCount };
    this.meshPipelines = new MeshPipelines(device, {
      // The mesh shader finds its pixel's cluster with the grid's constants.
      common: CLUSTER_WGSL + commonWGSL,
      meshData: meshDataWGSL,
      mesh: meshWGSL,
      shadow: shadowWGSL,
      layouts: { frame: this.frameLayout, material: this.materialLayout, terrain: this.terrainLayout, object: this.objectLayout, shadowFrame: this.shadowFrameLayout },
      vertexStride: VERTEX_STRIDE_BYTES,
    });

    const frameOnlyLayout = device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout] });
    const gridModule = device.createShaderModule({ label: 'grid', code: commonWGSL + gridWGSL });
    this.gridPipeline = device.createRenderPipeline({
      label: 'grid',
      layout: frameOnlyLayout,
      vertex: { module: gridModule, entryPoint: 'vs_main' },
      fragment: { module: gridModule, entryPoint: 'fs_main', targets: [{ format: this.format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
      multisample,
    });

    const overlayModule = device.createShaderModule({ label: 'overlay', code: commonWGSL + overlayWGSL });
    const makeOverlayPipeline = (depthCompare: GPUCompareFunction) =>
      device.createRenderPipeline({
        label: `overlay-${depthCompare}`,
        layout: frameOnlyLayout,
        vertex: {
          module: overlayModule,
          entryPoint: 'vs_main',
          buffers: [
            {
              arrayStride: OVERLAY_STRIDE_FLOATS * 4,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x4' },
              ],
            },
          ],
        },
        fragment: { module: overlayModule, entryPoint: 'fs_main', targets: [{ format: this.format, blend: ALPHA_BLEND }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare },
        multisample,
      });
    this.overlayDepthPipeline = makeOverlayPipeline('greater-equal');
    this.overlayTopPipeline = makeOverlayPipeline('always');

    const skyModule = device.createShaderModule({ label: 'sky', code: commonWGSL + skyWGSL });
    const makeSkyPipeline = (label: string, targets: GPUColorTargetState[], count: number) =>
      device.createRenderPipeline({
        label,
        layout: frameOnlyLayout,
        vertex: { module: skyModule, entryPoint: 'vs_main' },
        fragment: { module: skyModule, entryPoint: 'fs_main', targets },
        primitive: { topology: 'triangle-list' },
        // At depth 0 (the far plane): passes only where the depth buffer still holds its clear value.
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater-equal' },
        multisample: { count },
      });
    this.skyPipelines = {
      msaa: makeSkyPipeline('sky', [{ format: HDR_FORMAT }], this.sampleCount),
      // The TAA pass reprojects the sky by the camera's motion, from its depth: no velocity written.
      taa: makeSkyPipeline('sky-taa', [{ format: HDR_FORMAT }, { format: VELOCITY_FORMAT, writeMask: 0 }], 1),
    };

    const tonemapModule = device.createShaderModule({ label: 'tonemap', code: tonemapWGSL });
    const makeTonemapPipeline = (entryPoint: string, depthStencil?: GPUDepthStencilState) =>
      device.createRenderPipeline({
        label: `tonemap ${entryPoint}`,
        layout: 'auto',
        vertex: { module: tonemapModule, entryPoint: 'vs_main' },
        fragment: { module: tonemapModule, entryPoint, targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' },
        ...(depthStencil ? { depthStencil } : {}),
        multisample,
      });
    this.tonemapPipelines = {
      msaa: makeTonemapPipeline('fs_msaa'),
      // Copies the scene's depth into the multisampled display depth for the overlay pass.
      taa: makeTonemapPipeline('fs_resolved', { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'always' }),
    };
    this.tonemapBuffer = device.createBuffer({ label: 'tonemap', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const fullscreen = (module: GPUShaderModule, entryPoint: string, format: GPUTextureFormat) =>
      device.createRenderPipeline({
        label: `${module.label} ${entryPoint}`,
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_main' },
        fragment: { module, entryPoint, targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      });
    this.taaPipeline = fullscreen(device.createShaderModule({ label: 'taa', code: taaWGSL }), 'fs_main', HDR_FORMAT);
    this.taaBuffer = device.createBuffer({ label: 'taa', size: this.taaData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const bloomModule = device.createShaderModule({ label: 'bloom', code: bloomWGSL });
    this.bloomPipelines = {
      prefilterMS: fullscreen(bloomModule, 'fs_prefilter_ms', HDR_FORMAT),
      prefilter: fullscreen(bloomModule, 'fs_prefilter', HDR_FORMAT),
      down: fullscreen(bloomModule, 'fs_down', HDR_FORMAT),
      up: fullscreen(bloomModule, 'fs_up', HDR_FORMAT),
    };
    this.bloomBuffer = device.createBuffer({ label: 'bloom', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const mipModule = device.createShaderModule({ label: 'mipmap', code: mipmapWGSL });
    const makeMipPipeline = (format: GPUTextureFormat) =>
      device.createRenderPipeline({
        label: `mipmap-${format}`,
        layout: 'auto',
        vertex: { module: mipModule, entryPoint: 'vs_main' },
        fragment: { module: mipModule, entryPoint: 'fs_main', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      });
    this.mipPipelines = { srgb: makeMipPipeline(TEXTURE_FORMAT), linear: makeMipPipeline(LINEAR_TEXTURE_FORMAT), hdr: makeMipPipeline('rgba16float') };

    const layout2D = (this.layout2D = device.createBindGroupLayout({
      label: '2d',
      entries: [
        { binding: 0, visibility: VS, buffer: { type: 'uniform' } },
        { binding: 1, visibility: FS, texture: { sampleType: 'float' } },
        { binding: 2, visibility: FS, sampler: { type: 'filtering' } },
      ],
    }));
    const module2D = device.createShaderModule({ label: 'shape2d', code: shape2dWGSL });
    const make2DPipeline = (label: string, depthCompare: GPUCompareFunction) =>
      device.createRenderPipeline({
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout2D] }),
        vertex: {
          module: module2D,
          entryPoint: 'vs_main',
          buffers: [
            {
              arrayStride: VERTEX2D_FLOATS * 4,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x2' },
                { shaderLocation: 2, offset: 20, format: 'float32x4' },
                { shaderLocation: 3, offset: 36, format: 'float32' },
              ],
            },
          ],
        },
        fragment: { module: module2D, entryPoint: 'fs_main', targets: [{ format: this.format, blend: ALPHA_BLEND }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        // Soft edges: test against the scene but don't write, so later 2D layers blend over earlier ones.
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare },
        multisample,
      });
    this.world2DPipeline = make2DPipeline('2d-world', 'greater-equal');
    this.screen2DPipeline = make2DPipeline('2d-screen', 'always');

    // --- Static resources ---------------------------------------------------
    this.frameBuffer = device.createBuffer({ label: 'frame', size: FRAME_UNIFORM_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.lightBuffer = device.createBuffer({ label: 'lights', size: MAX_LIGHTS * LIGHT_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.clusters = new LightClustering(device, this.lightBuffer);
    this.shadowFrameBuffer = device.createBuffer({
      label: 'shadow-frame',
      size: SHADOW_SLOTS * SHADOW_SLOT_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.ensureShadowMaps(quality.settings.shadowMapSize, quality.settings.localShadowMapSize);
    this.localShadowBuffer = device.createBuffer({
      label: 'local-shadow-matrices',
      size: MAX_LOCAL_SHADOW_LAYERS * 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.shadowSampler = device.createSampler({ compare: 'less', magFilter: 'linear', minFilter: 'linear' });
    // Equirectangular: wraps around horizontally, not over the poles.
    this.skySampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this.textureSampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
    });
    this.mipSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.clampSampler = device.createSampler({ label: 'clamp', magFilter: 'linear', minFilter: 'linear' });

    const white = device.createTexture({ size: [1, 1], format: TEXTURE_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: white }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
    this.whiteTextureView = white.createView();
    const black = device.createTexture({ label: 'black', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: black }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1]);
    this.blackTextureView = black.createView();

    this.atlasTexture = device.createTexture({
      label: 'font-atlas',
      size: [ATLAS_SIZE, ATLAS_SIZE],
      format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const atlasSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.image2DSampler = device.createSampler({ label: 'image-2d', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    const atlasView = this.atlasTexture.createView();
    const makeView2D = (label: string): [GPUBuffer, GPUBindGroup] => {
      const buffer = device.createBuffer({ label, size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const group = device.createBindGroup({
        label,
        layout: layout2D,
        entries: [
          { binding: 0, resource: { buffer } },
          { binding: 1, resource: atlasView },
          { binding: 2, resource: atlasSampler },
        ],
      });
      return [buffer, group];
    };
    const [worldBuf, worldGroup] = makeView2D('2d-world');
    const [screenBuf, screenGroup] = makeView2D('2d-screen');
    this.view2DBuffers = [worldBuf, screenBuf];
    this.view2DGroups = [worldGroup, screenGroup];

    this.environment = new EnvironmentMaps(device, commonWGSL);
    this.foliage = new FoliageRenderer(device);
    this.meshCuller = new MeshCuller(device);
    this.particles = new ParticleRenderer(
      device,
      this.frameLayout,
      commonWGSL,
      { hdr: HDR_FORMAT, velocity: VELOCITY_FORMAT, depth: DEPTH_FORMAT, sampleCount: this.sampleCount },
      { gpu: (t) => this.ensureTexture(t), white: this.whiteTextureView, sampler: this.textureSampler },
    );
    this.frameBindGroup = this.makeFrameBindGroup(null);
    this.shadowFrameBindGroups = Array.from({ length: SHADOW_SLOTS }, (_, i) =>
      device.createBindGroup({
        label: `shadow-frame ${i}`,
        layout: this.shadowFrameLayout,
        entries: [{ binding: 0, resource: { buffer: this.shadowFrameBuffer, offset: i * SHADOW_SLOT_SIZE, size: 80 } }],
      }));
  }

  // -------------------------------------------------------------------------

  private makeFrameBindGroup(sky: Texture | null): GPUBindGroup {
    this.frameSky = sky;
    this.frameSkyView = sky ? this.ensureTexture(sky).createView() : this.whiteTextureView;
    const env = this.environment;
    return this.device.createBindGroup({
      label: 'frame',
      layout: this.frameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.frameBuffer } },
        { binding: 1, resource: { buffer: this.lightBuffer } },
        { binding: 2, resource: this.shadowMapView },
        { binding: 3, resource: this.shadowSampler },
        { binding: 4, resource: this.frameSkyView },
        { binding: 5, resource: this.skySampler },
        { binding: 6, resource: this.localShadowMapView },
        { binding: 7, resource: { buffer: this.localShadowBuffer } },
        { binding: 8, resource: env.irradianceView },
        { binding: 9, resource: env.specularView },
        { binding: 10, resource: env.brdfView },
        { binding: 11, resource: env.sampler },
        { binding: 12, resource: { buffer: this.clusters.lists } },
      ],
    });
  }

  /**
   * The shadow maps at the quality tier's sizes: (re)made when a size changes, with the frame bind group that samples
   * them. Returns whether they were.
   */
  private ensureShadowMaps(size: number, localSize: number): boolean {
    if (this.shadowMap?.width === size && this.localShadowMap?.width === localSize) return false;
    this.shadowMap?.destroy();
    this.localShadowMap?.destroy();
    // A layer per cascade.
    this.shadowMap = this.device.createTexture({
      label: 'shadow-map',
      size: [size, size, MAX_SHADOW_CASCADES],
      format: SHADOW_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.shadowMapView = this.shadowMap.createView({ dimension: '2d-array' });
    this.localShadowMap = this.device.createTexture({
      label: 'local-shadow-map',
      size: [localSize, localSize, MAX_LOCAL_SHADOW_LAYERS],
      format: SHADOW_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.localShadowMapView = this.localShadowMap.createView({ dimension: '2d-array' });
    return true;
  }

  private resizeIfNeeded(): void {
    // The quality tier's render scale lowers the canvas's resolution; the browser scales it up to the page.
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * quality.settings.renderScale;
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    if (w === this.width && h === this.height) return;
    this.width = this.canvas.width = w;
    this.height = this.canvas.height = h;
    this.graph.setOutputSize(w, h);
  }

  private ensureMesh(mesh: Mesh): void {
    if (mesh.gpu) return;
    const vertexBuffer = this.device.createBuffer({
      label: `${mesh.name}-vertices`,
      size: Math.max(16, mesh.vertices.byteLength),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(vertexBuffer, 0, mesh.vertices);
    const indexBuffer = this.device.createBuffer({
      label: `${mesh.name}-indices`,
      size: Math.max(16, mesh.indices.byteLength),
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(indexBuffer, 0, mesh.indices);
    let skinBuffer: GPUBuffer | null = null;
    if (mesh.skin) {
      const data = mesh.skin.vertexData();
      skinBuffer = this.device.createBuffer({
        label: `${mesh.name}-skin`,
        size: Math.max(16, data.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.device.queue.writeBuffer(skinBuffer, 0, data);
    }
    mesh.gpu = { vertexBuffer, indexBuffer, skinBuffer };
  }

  /** Uploads `tex` as sRGB colors, or with `linear` as raw data (each copy filters its mips in its own space). */
  private ensureTexture(tex: Texture, linear = false): GPUTexture {
    const existing = linear ? tex.gpuLinear : tex.gpu;
    if (existing) return existing;
    if (tex.hdr) return this.ensureHdrTexture(tex, tex.hdr);
    if (tex.compressed) return this.ensureCompressedTexture(tex, tex.compressed, linear);
    const { width, height } = tex.source;
    const mipLevelCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const gpu = this.device.createTexture({
      label: linear ? `${tex.name} (linear)` : tex.name,
      size: [width, height],
      format: linear ? LINEAR_TEXTURE_FORMAT : TEXTURE_FORMAT,
      mipLevelCount,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture({ source: tex.source }, { texture: gpu }, [width, height]);
    this.generateMips(gpu, mipLevelCount, this.mipPipelines[linear ? 'linear' : 'srgb']);
    if (linear) tex.gpuLinear = gpu;
    else tex.gpu = gpu;
    return gpu;
  }

  /**
   * An HDR image: one rgba16float texture with averaged mips, which is both its sRGB-slot and linear-slot copy (its
   * values are linear radiance already, brighter than 1 where the image is).
   */
  private ensureHdrTexture(tex: Texture, image: HdrImage): GPUTexture {
    const { width, height, data } = image;
    const mipLevelCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const gpu = this.device.createTexture({
      label: `${tex.name} (hdr)`,
      size: [width, height],
      format: 'rgba16float',
      mipLevelCount,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const half = new Uint16Array(data.length);
    // Half floats top out at 65504; brighter texels (a sun's core) are clamped rather than becoming infinite.
    for (let i = 0; i < data.length; i++) half[i] = toHalf(Math.min(65504, Math.max(0, data[i])));
    this.device.queue.writeTexture({ texture: gpu }, half, { bytesPerRow: width * 8 }, [width, height]);
    this.generateMips(gpu, mipLevelCount, this.mipPipelines.hdr);
    tex.gpu = tex.gpuLinear = gpu;
    return gpu;
  }

  /**
   * A KTX2 texture: transcoded into the best compressed format the device samples (`compressedFormat`; RGBA where none,
   * or when the size isn't a whole number of 4×4 blocks), every mip level from the file. Only an RGBA copy of a file
   * without mips gets them generated: compressed formats can't be rendered into.
   */
  private ensureCompressedTexture(tex: Texture, compressed: NonNullable<Texture['compressed']>, linear: boolean): GPUTexture {
    const { width, height } = tex.source;
    let format = this.compressedFormat;
    if (format !== 'rgba8' && (width % 4 !== 0 || height % 4 !== 0)) format = 'rgba8';
    const image = (compressed.images[format] ??= compressed.transcoder.transcode(compressed.bytes, format));
    const block = format === 'rgba8' ? 1 : 4, blockBytes = format === 'rgba8' ? 4 : 16;
    const generate = format === 'rgba8' && image.levels.length === 1;
    const mipLevelCount = generate ? Math.floor(Math.log2(Math.max(width, height))) + 1 : image.levels.length;
    const gpu = this.device.createTexture({
      label: `${tex.name} (${format}${linear ? ', linear' : ''})`,
      size: [width, height],
      format: COMPRESSED_GPU_FORMATS[format][linear ? 1 : 0],
      mipLevelCount,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (generate ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
    });
    image.levels.forEach((level, mipLevel) => {
      // Copies cover whole blocks: a level smaller than one is its physical (padded) size.
      const w = Math.max(1, width >> mipLevel), h = Math.max(1, height >> mipLevel);
      const columns = Math.ceil(w / block), rows = Math.ceil(h / block);
      this.device.queue.writeTexture({ texture: gpu, mipLevel }, level.data, { bytesPerRow: columns * blockBytes, rowsPerImage: rows }, [columns * block, rows * block]);
    });
    if (generate) this.generateMips(gpu, mipLevelCount, this.mipPipelines[linear ? 'linear' : 'srgb']);
    if (linear) tex.gpuLinear = gpu;
    else tex.gpu = gpu;
    return gpu;
  }

  private generateMips(texture: GPUTexture, levels: number, pipeline: GPURenderPipeline): void {
    if (levels <= 1) return;
    const encoder = this.device.createCommandEncoder({ label: 'mipmaps' });
    for (let level = 1; level < levels; level++) {
      const bindGroup = this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: this.mipSampler },
        ],
      });
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
    }
    this.device.queue.submit([encoder.finish()]);
  }

  /**
   * A terrain's group 1: its layers' colors, roughness and repeats (TerrainLayers in mesh.wgsl, 96 bytes), its splat
   * map (an rgba8unorm texel per grid point, updated where the data's splat edits say) and its layer textures (sRGB;
   * white where a layer has none).
   */
  private prepareTerrainMaterial(t: Terrain): GPUBindGroup {
    const d = t.data!;
    const n = d.points;
    const layers = t.drawLayers();
    const textures = [0, 1, 2, 3].map((i) => layers[i]?.texture ?? null);
    let gpu = this.terrainGPU.get(t);
    if (gpu && (gpu.data !== d || gpu.splat.width !== n)) {
      gpu.splat.destroy();
      gpu = undefined;
    }
    if (!gpu) {
      const splat = this.device.createTexture({ label: `${t.gameObject.name} splat`, size: [n, n], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      gpu = {
        data: d,
        splat,
        splatVersion: -1,
        uniform: this.device.createBuffer({ label: `${t.gameObject.name} terrain`, size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        textures: [],
        group: null,
      };
      this.terrainGPU.set(t, gpu);
    }
    if (gpu.splatVersion !== d.splatVersion) {
      // Unpainted terrain is all the first layer.
      const weights = d.splat ?? Uint8Array.from({ length: n * n * TERRAIN_LAYERS }, (_, k) => (k % TERRAIN_LAYERS === 0 ? 255 : 0));
      const edits = gpu.splatVersion < 0 || !d.splat ? null : d.splatEditsSince(gpu.splatVersion);
      for (const [i0, j0, i1, j1] of edits ?? [[0, 0, n - 1, n - 1]]) {
        this.device.queue.writeTexture(
          { texture: gpu.splat, origin: [i0, j0] },
          weights,
          { offset: (j0 * n + i0) * TERRAIN_LAYERS, bytesPerRow: n * TERRAIN_LAYERS, rowsPerImage: n },
          [i1 - i0 + 1, j1 - j0 + 1],
        );
      }
      gpu.splatVersion = d.splatVersion;
    }
    if (!gpu.group || textures.some((tex, i) => tex !== gpu!.textures[i])) {
      gpu.textures = textures;
      gpu.group = this.device.createBindGroup({
        label: `${t.gameObject.name} terrain`,
        layout: this.terrainLayout,
        entries: [
          { binding: 0, resource: { buffer: gpu.uniform } },
          { binding: 1, resource: gpu.splat.createView() },
          { binding: 2, resource: this.textureSampler },
          ...textures.map((tex, i) => ({ binding: 3 + i, resource: tex ? this.ensureTexture(tex, false).createView() : this.whiteTextureView })),
        ],
      });
    }
    const u = new Float32Array(24);
    layers.forEach((l, i) => {
      u.set([l.color[0], l.color[1], l.color[2], l.roughness], i * 4);
      u[16 + i] = t.size / Math.max(l.tile, 1e-3);
    });
    new Uint32Array(u.buffer)[20] = d.resolution;
    this.device.queue.writeBuffer(gpu.uniform, 0, u);
    return gpu.group;
  }

  private prepareMaterial(m: Material): GPUBindGroup {
    if (m.terrain instanceof Terrain && m.terrain.data) return this.prepareTerrainMaterial(m.terrain);
    const textures = TEXTURE_SLOTS.map((slot) => m[slot]);
    if (!m.gpu || textures.some((t, i) => t !== m.gpu!.boundTextures[i])) {
      const uniformBuffer =
        m.gpu?.uniformBuffer ??
        this.device.createBuffer({ label: `${m.name}-material`, size: MATERIAL_UNIFORM_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      // Missing textures are white: a factor of 1 for every slot (the normal map is skipped by a flag instead).
      const views = TEXTURE_SLOTS.map((slot, i) => {
        const t = textures[i];
        return t ? this.ensureTexture(t, LINEAR_TEXTURE_SLOTS.has(slot)).createView() : this.whiteTextureView;
      });
      const bindGroup = this.device.createBindGroup({
        label: m.name,
        layout: this.materialLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: views[0] },
          { binding: 2, resource: this.textureSampler },
          ...views.slice(1).map((resource, i) => ({ binding: 3 + i, resource })),
        ],
      });
      m.gpu = { uniformBuffer, bindGroup, boundTextures: textures };
    }
    const d = this.materialData;
    d.set(m.baseColor, 0);
    d[4] = m.emissive[0] * m.emissiveStrength;
    d[5] = m.emissive[1] * m.emissiveStrength;
    d[6] = m.emissive[2] * m.emissiveStrength;
    d[7] = m.metallic;
    d[8] = m.roughness;
    d[9] = m.unlit ? 1 : 0;
    d[10] = m.alphaCutoff;
    d[11] = m.normalTexture ? 1 : 0;
    d[12] = m.normalScale;
    d[13] = m.occlusionStrength;
    d[14] = m.blend === 'opaque' ? 0 : 1;
    d[15] = m.blend === 'additive' ? 1 : 0;
    this.device.queue.writeBuffer(m.gpu.uniformBuffer, 0, d);
    return m.gpu.bindGroup;
  }

  /**
   * The object, instance, joint and morph storage buffers, grown to hold `objects` slots, `instances` drawn instances,
   * `joints` matrices and the morph data (the delta buffer follows MorphBuffers.deltas' size). Returns whether the
   * object buffer is new, and so holds none of the slots.
   */
  private ensureObjectCapacity(objects: number, instances: number, joints: number): boolean {
    const morphs = this.morphs;
    const deltaBytes = morphs.deltas.byteLength;
    if (
      objects <= this.objectCapacity && instances <= this.instanceCapacity && joints <= this.jointCapacity &&
      morphs.weightCount <= this.morphWeightCapacity && this.morphDeltaBuffer?.size === deltaBytes && this.objectBindGroup
    ) return false;
    const grow = (n: number, min: number) => Math.max(min, 2 ** Math.ceil(Math.log2(Math.max(1, n))));
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    let fresh = false;
    if (objects > this.objectCapacity || !this.objectBuffer) {
      this.objectCapacity = grow(objects, 64);
      this.objectBuffer?.destroy();
      this.objectBuffer = this.device.createBuffer({ label: 'objects', size: this.objectCapacity * OBJECT_SIZE, usage });
      fresh = true;
    }
    if (instances > this.instanceCapacity || !this.instanceBuffer) {
      this.instanceCapacity = grow(instances, 256);
      this.instanceBuffer?.destroy();
      this.instanceBuffer = this.device.createBuffer({ label: 'instances', size: this.instanceCapacity * 4, usage });
    }
    if (joints > this.jointCapacity || !this.jointBuffer) {
      this.jointCapacity = grow(joints, 64);
      this.jointBuffer?.destroy();
      this.jointBuffer = this.device.createBuffer({ label: 'joints', size: this.jointCapacity * 64, usage });
    }
    if (this.morphDeltaBuffer?.size !== deltaBytes) {
      this.morphDeltaBuffer?.destroy();
      this.morphDeltaBuffer = this.device.createBuffer({ label: 'morph deltas', size: deltaBytes, usage });
      // A new buffer has none of the deltas: upload them all.
      morphs.repacked = true;
    }
    if (morphs.weightCount > this.morphWeightCapacity || !this.morphWeightBuffer) {
      this.morphWeightCapacity = grow(morphs.weightCount, 256);
      this.morphWeightBuffer?.destroy();
      this.morphWeightBuffer = this.device.createBuffer({ label: 'morph weights', size: this.morphWeightCapacity * 4, usage });
    }
    this.objectBindGroup = this.device.createBindGroup({
      label: 'objects',
      layout: this.objectLayout,
      entries: [
        { binding: 0, resource: { buffer: this.objectBuffer } },
        { binding: 1, resource: { buffer: this.jointBuffer } },
        { binding: 2, resource: { buffer: this.morphDeltaBuffer } },
        { binding: 3, resource: { buffer: this.morphWeightBuffer } },
        { binding: 4, resource: { buffer: this.instanceBuffer } },
      ],
    });
    return fresh;
  }

  private uploadOverlay(overlay: OverlayBuilder): void {
    const floats = overlay.depth.length + overlay.top.length;
    const bytes = floats * 4;
    if (bytes > this.overlayCapacity) {
      this.overlayBuffer?.destroy();
      this.overlayCapacity = Math.max(64 * 1024, 2 ** Math.ceil(Math.log2(bytes)));
      this.overlayBuffer = this.device.createBuffer({ label: 'overlay', size: this.overlayCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    const data = new Float32Array(floats);
    data.set(overlay.depth, 0);
    data.set(overlay.top, overlay.depth.length);
    this.device.queue.writeBuffer(this.overlayBuffer!, 0, data);
  }

  /**
   * Builds the 2D vertex streams (world-space components, then screen-space components with the immediate layer's
   * drawers between them) and uploads them with any new glyphs and images. Returns the draws of the two parts, one per
   * texture change.
   */
  private prepare2D(scene: Scene, camera: Camera, viewProj: Mat4, options: RenderOptions): [Draw2DRange[], Draw2DRange[]] {
    const cssW = (!options.target && this.canvas.clientWidth) || this.width;
    const cssH = (!options.target && this.canvas.clientHeight) || this.height;
    const world = this.world2D, screen = this.screen2D;
    world.reset();
    screen.reset();
    const showScreen = options.screen2D ?? true;
    const list = this.list2D;
    list.length = 0;
    const cam = camera.position;
    for (const r of scene.query(Renderer2D)) {
      if (r instanceof Mask2D) continue; // draws nothing
      let key = 0;
      if (r.space === 'screen') {
        if (!showScreen) continue;
      } else {
        const w = r.transform.worldMatrix;
        key = (w[12] - cam[0]) ** 2 + (w[13] - cam[1]) ** 2 + (w[14] - cam[2]) ** 2;
      }
      list.push({ r, layer: layer2DIndex(r.layer), key, rank: hierarchyRank(r.transform) });
    }
    // By layer, then order, then back to front (world space), then the hierarchy (parents under their children).
    list.sort((a, b) => a.layer - b.layer || a.r.order - b.r.order || b.key - a.key || a.rank - b.rank);
    const immediate = options.draw2d;
    if (immediate) {
      immediate.width = cssW;
      immediate.height = cssH;
    }
    // Layer drawers go over their layer's screen-space components of their order and lower.
    const parts = immediate?._parts.some((d) => d.batch.length) ? immediate._parts.filter((d) => d.batch.length) : [];
    if (parts.length > 1) parts.sort((a, b) => layer2DIndex(a._layer!) - layer2DIndex(b._layer!) || a._order - b._order);
    let next = 0;
    const before = (d: Draw2D, layer: number, order: number) => (layer2DIndex(d._layer!) - layer || d._order - order) < 0;
    const clip = this.clip2D;
    clip.reset(scene, cssW, cssH);
    const popups: Renderer2D[] = [];
    for (const e of list) {
      const r = e.r;
      const batch = r.space === 'screen' ? screen : world;
      while (batch === screen && next < parts.length && before(parts[next], e.layer, r.order)) screen.append(parts[next++].batch);
      const start = batch.vertexCount;
      batch.matrix = r.targetMatrix(cssW, cssH, this.matrix2D);
      r.build(batch);
      batch.matrix = null;
      const planes = clip.planes(r);
      if (planes) batch.clipFrom(start, planes);
      if (r._popupOpen()) popups.push(r);
    }
    while (next < parts.length) screen.append(parts[next++].batch);
    if (immediate) screen.append(immediate.batch);
    // Open popups (a dropdown's list) go over everything else in their space, masks or not.
    for (const r of popups) {
      const batch = r.space === 'screen' ? screen : world;
      batch.matrix = r.targetMatrix(cssW, cssH, this.matrix2D);
      r._buildPopup(batch);
      batch.matrix = null;
    }
    this.stats.elements2D = list.length;
    list.length = 0;
    const worldFloats = world.length, screenFloats = screen.length;
    const total = worldFloats + screenFloats;
    if (total === 0) return [[], []];

    const device = this.device;
    const atlas = fontAtlas;
    if (atlas.generation !== this.atlasGeneration) {
      // A new or cleared atlas: upload all of it.
      this.atlasGeneration = atlas.generation;
      atlas.dirtyMin = 0;
      atlas.dirtyMax = ATLAS_SIZE - 1;
    }
    if (atlas.dirtyMin <= atlas.dirtyMax) {
      const y0 = atlas.dirtyMin, rows = atlas.dirtyMax - atlas.dirtyMin + 1;
      device.queue.writeTexture({ texture: this.atlasTexture, origin: [0, y0] }, atlas.data, { offset: y0 * ATLAS_SIZE, bytesPerRow: ATLAS_SIZE }, [ATLAS_SIZE, rows]);
      atlas.markClean();
    }

    const bytes = total * 4;
    if (bytes > this.capacity2D) {
      this.buffer2D?.destroy();
      this.capacity2D = Math.max(64 * 1024, 2 ** Math.ceil(Math.log2(bytes)));
      this.buffer2D = device.createBuffer({ label: '2d', size: this.capacity2D, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    const buf = this.buffer2D!;
    if (worldFloats) device.queue.writeBuffer(buf, 0, world.data, 0, worldFloats);
    if (screenFloats) device.queue.writeBuffer(buf, worldFloats * 4, screen.data, 0, screenFloats);
    device.queue.writeBuffer(this.view2DBuffers[0], 0, viewProj);
    // CSS pixels (y down) → NDC.
    device.queue.writeBuffer(this.view2DBuffers[1], 0, new Float32Array([2 / cssW, 0, 0, 0, 0, -2 / cssH, 0, 0, 0, 0, 0, 0, -1, 1, 0.5, 1]));
    const worldRanges = this.ranges2D(world, 0, 0, []);
    const screenRanges = this.ranges2D(screen, 1, world.vertexCount, []);
    return [worldRanges, screenRanges];
  }

  /** Appends the draws of `batch`, whose first vertex is `base` in the 2D buffer, uploading the images it shows. */
  private ranges2D(batch: Batch2D, space: 0 | 1, base: number, out: Draw2DRange[]): Draw2DRange[] {
    let first = 0;
    let group = this.view2DGroups[space];
    const end = (until: number) => {
      if (until > first) out.push({ first: base + first, count: until - first, group });
    };
    for (const run of batch.runs) {
      end(run.first);
      first = run.first;
      group = run.texture ? this.imageGroup2D(run.texture, space) : this.view2DGroups[space];
    }
    end(batch.vertexCount);
    return out;
  }

  /** The 2D bind group that samples `texture` instead of the font atlas. */
  private imageGroup2D(texture: Texture, space: 0 | 1): GPUBindGroup {
    // Not sRGB-decoded: 2D colors are display-space.
    const gpu = this.ensureTexture(texture, true);
    let groups = this.imageGroups2D.get(gpu);
    if (!groups) this.imageGroups2D.set(gpu, (groups = [null, null]));
    return (groups[space] ??= this.device.createBindGroup({
      label: `2d ${texture.name}`,
      layout: this.layout2D,
      entries: [
        { binding: 0, resource: { buffer: this.view2DBuffers[space] } },
        { binding: 1, resource: gpu.createView() },
        { binding: 2, resource: this.image2DSampler },
      ],
    }));
  }

  /** Renders one frame. World matrices must be up to date (Scene.updateMatrices). */
  render(scene: Scene, camera: Camera, options: RenderOptions = {}): RenderStats {
    const target = options.target ?? null;
    if (!target) return this.renderFrame(scene, camera, options);
    // Into another texture: the output size is the target's for this frame, and the canvas's again afterwards.
    const [w, h] = [this.width, this.height];
    this.width = target.width;
    this.height = target.height;
    this.graph.setOutputSize(this.width, this.height);
    try {
      return this.renderFrame(scene, camera, options);
    } finally {
      this.width = w;
      this.height = h;
      if (w > 0 && h > 0) this.graph.setOutputSize(w, h);
    }
  }

  /**
   * Renders `scene` into a new `width` × `height` image and reads it back as RGBA bytes (rows top to bottom). World
   * matrices must be up to date. Meant for thumbnails: the frame graph's pool is sized for it, then for the canvas again.
   */
  async renderToPixels(scene: Scene, camera: Camera, width: number, height: number, options: RenderOptions = {}): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const device = this.device;
    const texture = device.createTexture({
      label: 'capture',
      size: [width, height],
      format: this.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const buffer = device.createBuffer({ label: 'capture readback', size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      this.render(scene, camera, { ...options, target: texture });
      const encoder = device.createCommandEncoder({ label: 'capture readback' });
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const src = new Uint8Array(buffer.getMappedRange());
      const out = new Uint8ClampedArray(width * height * 4);
      const bgra = this.format === 'bgra8unorm';
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * bytesPerRow + x * 4, o = (y * width + x) * 4;
          out[o] = src[bgra ? i + 2 : i];
          out[o + 1] = src[i + 1];
          out[o + 2] = src[bgra ? i : i + 2];
          out[o + 3] = src[i + 3];
        }
      }
      buffer.unmap();
      return out;
    } finally {
      texture.destroy();
      buffer.destroy();
    }
  }

  private renderFrame(scene: Scene, camera: Camera, options: RenderOptions): RenderStats {
    const target = options.target ?? null;
    profiler.begin('prepare');
    if (!target) this.resizeIfNeeded();
    camera.aspect = this.width / this.height;
    const device = this.device;
    const stats = this.stats;
    stats.drawCalls = stats.triangles = stats.instances = stats.culled = stats.occluded = stats.lights = stats.lightsDropped = stats.shadowCasters = stats.elements2D = stats.particleSystems = stats.foliage = 0;
    const builds = this.meshPipelines.builds;
    const q = quality.settings;
    if (this.ensureShadowMaps(q.shadowMapSize, q.localShadowMapSize)) this.frameBindGroup = this.makeFrameBindGroup(this.frameSky);

    // Gather live renderables and lights from the scene's component registry.
    const draws = this.draws;
    draws.length = 0;
    // Hand-made levels of detail: each LODGroup's other levels are hidden for this view.
    updateLODGroups(scene, camera, q.lodBias);
    for (const r of scene.query(MeshRenderer)) if (r.mesh && r.material && r.mesh.indices.length > 0 && !lodHidden(r)) draws.push(r);
    // Terrain chunks, each at the detail its distance from the camera calls for: renderers of objects outside the scene.
    for (const t of scene.query(Terrain)) for (const r of t.renderers(camera.position)) draws.push(r);
    const viewProj = camera.viewProjection();
    // The lights that reach into the view, the most relevant first past MAX_LIGHTS (directional ones always).
    const lightObjects = this.frameLights;
    stats.lightsDropped = selectLights(scene.query(Light), camera.position, frustumPlanes(viewProj, this.viewPlanes), Math.min(MAX_LIGHTS, q.maxLights), lightObjects);
    // Temporal antialiasing: a subpixel offset per frame (meshes only: viewProj stays unjittered for the helpers drawn
    // after the resolve), and the history starts over on a new size, scene or camera.
    const post = scene.post;
    const antialiasing: Antialiasing = target ? 'msaa' : post.antialiasing;
    const taa = antialiasing === 'taa';
    let jitterX = 0, jitterY = 0;
    if (taa) {
      this.ensureHistory();
      if (scene !== this.historyScene || camera !== this.historyCamera) this.historyValid = false;
      this.historyScene = scene;
      this.historyCamera = camera;
      const i = (this.frameCount % TAA_SAMPLES) + 1;
      jitterX = ((halton(i, 2) - 0.5) * 2) / this.width;
      jitterY = ((halton(i, 3) - 0.5) * 2) / this.height;
    } else if (!target) {
      this.releaseHistory();
    }
    const prevViewProj = this.historyValid ? this.prevViewProj : viewProj;

    // Lights.
    let shadowIndex = -1;
    let shadowDir: Vec3 = [0, -1, 0];
    // The gradient sky's sun: the shadow-casting directional light, or else the first directional one.
    let sun: Light | null = null;
    let sunDir: Vec3 = [0, -1, 0];
    const ld = this.lightData;
    const localRequests: (LocalShadowLight | null)[] = [];
    lightObjects.forEach((light, i) => {
      const world = light.transform.worldMatrix;
      const pos = mat4.getTranslation(world);
      const dir = vec3.normalize(vec3.transformDir(world, [0, 0, -1]));
      const o = i * LIGHT_FLOATS;
      ld[o] = pos[0]; ld[o + 1] = pos[1]; ld[o + 2] = pos[2]; ld[o + 3] = LIGHT_TYPE_INDEX[light.type];
      ld[o + 4] = dir[0]; ld[o + 5] = dir[1]; ld[o + 6] = dir[2]; ld[o + 7] = light.range;
      ld[o + 8] = light.color[0]; ld[o + 9] = light.color[1]; ld[o + 10] = light.color[2]; ld[o + 11] = light.intensity;
      const outer = Math.min(89, Math.max(0.5, light.outerAngle));
      const inner = Math.min(outer - 0.01, Math.max(0, light.innerAngle));
      ld[o + 12] = Math.cos((inner * Math.PI) / 180); ld[o + 13] = Math.cos((outer * Math.PI) / 180); ld[o + 14] = -1; ld[o + 15] = 0;
      localRequests.push(light.castShadows && light.type !== 'directional' ? { type: light.type, position: pos, direction: dir, range: light.range, outerAngle: outer } : null);
      if (shadowIndex < 0 && light.type === 'directional' && light.castShadows) {
        shadowIndex = i;
        shadowDir = dir;
        sun = light;
        sunDir = dir;
      } else if (!sun && light.type === 'directional') {
        sun = light;
        sunDir = dir;
      }
    });
    // Point and spot shadows: layers for the lights that reach into the view, nearest first. A light's params.z is its
    // first layer (-1: none), params.w the texel size per unit of distance (common.wgsl).
    const localShadows = assignLocalShadows(localRequests, camera.position, frustumPlanes(viewProj, this.viewPlanes), Math.min(MAX_LOCAL_SHADOW_LAYERS, q.localShadowLayers), q.localShadowMapSize);
    const localViews: Mat4[] = [];
    localShadows.forEach((ls, i) => {
      if (!ls) return;
      ld[i * LIGHT_FLOATS + 14] = ls.layer;
      ld[i * LIGHT_FLOATS + 15] = ls.texelPerDistance;
      ls.views.forEach((v, f) => {
        localViews[ls.layer + f] = v;
        this.localShadowData.set(v, (ls.layer + f) * 16);
      });
    });
    if (localViews.length > 0) device.queue.writeBuffer(this.localShadowBuffer, 0, this.localShadowData, 0, localViews.length * 16);
    if (lightObjects.length > 0) device.queue.writeBuffer(this.lightBuffer, 0, ld, 0, lightObjects.length * LIGHT_FLOATS);
    stats.lights = lightObjects.length;

    const cascades = shadowIndex >= 0 ? computeCascades(camera, shadowDir, scene.shadowDistance, Math.min(scene.shadowCascades, q.shadowCascades), q.shadowMapSize) : [];
    // Each shadow view's slot: its matrix, then the time (shadow.wgsl's ShadowFrame; foliage wind sways with it).
    const shadowTime = new Float32Array([options.time ?? 0, 0, 0, 0]);
    const writeShadowView = (slot: number, m: Readonly<Mat4>) => {
      device.queue.writeBuffer(this.shadowFrameBuffer, slot * SHADOW_SLOT_SIZE, m as Float32Array<ArrayBuffer>);
      device.queue.writeBuffer(this.shadowFrameBuffer, slot * SHADOW_SLOT_SIZE + 64, shadowTime);
    };
    cascades.forEach((c, i) => writeShadowView(i, c.viewProj));
    localViews.forEach((v, i) => writeShadowView(MAX_SHADOW_CASCADES + i, v));

    // Frame uniforms (layout: shaders/common.wgsl).
    const fv = new Float32Array(this.frameData);
    const fi = new Int32Array(this.frameData);
    const fu = new Uint32Array(this.frameData);
    fv.set(viewProj, 0);
    fv.set([camera.position[0], camera.position[1], camera.position[2], 1], 16);
    const amb = vec3.scale(scene.ambientColor, scene.ambientIntensity);
    fv.set([amb[0], amb[1], amb[2], scene.exposure], 20);
    fu[24] = lightObjects.length;
    fi[25] = shadowIndex;
    fv[26] = options.time ?? 0;
    fv[27] = 1 / q.shadowMapSize;
    const sky = scene.sky;
    const skyMode = sky.effectiveMode;
    const skyTexture = skyMode === 'image' ? sky.texture : null;
    if (skyTexture !== this.frameSky) this.frameBindGroup = this.makeFrameBindGroup(skyTexture);
    fv.set(mat4.invert(viewProj) ?? mat4.create(), 28);
    fv.set([sky.top[0], sky.top[1], sky.top[2], sky.intensity], 44);
    fv.set([sky.horizon[0], sky.horizon[1], sky.horizon[2], 0], 48);
    fv.set([sky.ground[0], sky.ground[1], sky.ground[2], 0], 52);
    // Assigned in the forEach above, which TypeScript's narrowing doesn't follow.
    const sunLight = sun as Light | null;
    const sunRadius = (Math.max(0, sky.sunSize) * Math.PI) / 360;
    fv.set([-sunDir[0], -sunDir[1], -sunDir[2], sunLight && sky.sunSize > 0 ? Math.cos(sunRadius) : 2], 56);
    const sunColor = sunLight ? vec3.scale(sunLight.color, sunLight.intensity) : [0, 0, 0];
    fv.set([sunColor[0], sunColor[1], sunColor[2], sunLight ? sky.sunGlow : 0], 60);
    const mips = skyTexture?.gpu?.mipLevelCount ?? 1;
    fv.set([SKY_MODE_INDEX[skyMode], sky.lighting, (sky.rotation * Math.PI) / 180, mips], 64);
    // Cascades: where each ends, its texel size and a depth bias of about two texels, both turned into its depth range.
    const forward = vec3.normalize(vec3.sub(camera.target, camera.position));
    fv.set([forward[0], forward[1], forward[2], cascades.length], 68);
    for (let i = 0; i < MAX_SHADOW_CASCADES; i++) {
      const c = cascades[i];
      fv[72 + i] = c ? c.far : 0;
      fv[76 + i] = c ? c.texel : 0;
      fv[80 + i] = c ? (c.texel * 2) / c.depthRange : 0;
      if (c) fv.set(c.viewProj, 84 + i * 16);
    }
    fv.set(prevViewProj, 148);
    fv.set([jitterX, jitterY, 0, 0], 164);
    // Clustered lighting: the grid for this view and target, and how many lights (all directional) come before the
    // clustered ones.
    let firstLocal = 0;
    while (firstLocal < lightObjects.length && lightObjects[firstLocal].type === 'directional') firstLocal++;
    const grid = this.clusters.prepare(camera, camera.view(), this.width, this.height, lightObjects.length, firstLocal);
    fv.set([grid.tileWidth, grid.tileHeight, grid.sliceScale, grid.sliceBias], 168);
    fu[172] = firstLocal;
    fu[173] = fu[174] = fu[175] = 0;
    const fog = scene.fog;
    fv.set([fog.color[0], fog.color[1], fog.color[2], Math.max(0, fog.density)], 176);
    fv.set([fog.start, Math.max(0, fog.heightFalloff), fog.height, fog.sky], 180);
    device.queue.writeBuffer(this.frameBuffer, 0, this.frameData);

    // Cull against the view and the shadow map, batch what's left into instanced draws, and upload every instance's
    // matrices into one storage buffer.
    profiler.begin('cull + batch');
    const list = this.drawList;
    // Shadow views: the cascades, then the local layers (list.shadows follows that order).
    list.previousWorld = taa && this.historyValid ? this.previousWorldOf : null;
    // Skinned renderers' joint matrices (and last frame's, for motion vectors), and their posed bounds for culling.
    this.skins.prepare(draws, taa && this.historyValid);
    list.skins = this.skins.count > 0 ? this.skins : null;
    // Morphing renderers' weights (and the deltas of meshes drawn with targets for the first time), and their bounds.
    this.morphs.prepare(draws, taa && this.historyValid);
    list.morphs = this.morphs.weightCount > 1 ? this.morphs : null;
    // Levels of detail by screen size: cot(fov / 2) turns a radius over a distance into a share of half the screen
    // (orthographic views keep level 0).
    const lodScale = camera.orthographic ? 0 : q.lodBias / Math.tan(((camera.fovDeg * Math.PI) / 180) / 2);
    list.gpu = this.gpuCulling && this.device.features.has('indirect-first-instance');
    list.build(draws, viewProj, camera.position, [...cascades.map((c) => c.viewProj), ...localViews], this.frustumCulling, lodScale);
    if (taa) {
      // Where each renderer was this frame, for the next frame's motion vectors.
      for (const r of draws) {
        let e = this.prevWorld.get(r);
        if (!e) this.prevWorld.set(r, (e = { matrix: mat4.create(), frame: 0 }));
        e.matrix.set(r.transform.worldMatrix);
        e.frame = this.frameCount;
      }
    }
    profiler.end();
    stats.culled = list.culled;
    // Only the slots that changed go up, unless the buffer is new.
    if (this.ensureObjectCapacity(list.objectCount, list.instanceCount, this.skins.count)) {
      if (list.objectCount > 0) device.queue.writeBuffer(this.objectBuffer!, 0, list.objects, 0, list.objectCount * OBJECT_FLOATS);
    } else {
      for (const [first, count] of list.uploads) device.queue.writeBuffer(this.objectBuffer!, first * OBJECT_SIZE, list.objects, first * OBJECT_FLOATS, count * OBJECT_FLOATS);
    }
    if (list.instanceCount > 0) device.queue.writeBuffer(this.instanceBuffer!, 0, list.instances, 0, list.instanceCount);
    if (this.skins.count > 0) device.queue.writeBuffer(this.jointBuffer!, 0, this.skins.data, 0, this.skins.count * 16);
    const morphs = this.morphs;
    if (morphs.repacked) device.queue.writeBuffer(this.morphDeltaBuffer!, 0, morphs.deltas, 0, morphs.deltaCount * 4);
    else for (const [start, length] of morphs.uploads) device.queue.writeBuffer(this.morphDeltaBuffer!, start * 4, morphs.deltas, start, length);
    device.queue.writeBuffer(this.morphWeightBuffer!, 0, morphs.weights, 0, morphs.weightCount);
    for (const b of list.main) this.ensureMesh(b.mesh);
    for (const b of list.transparent) this.ensureMesh(b.mesh);
    for (const casters of list.shadows) for (const b of casters) this.ensureMesh(b.mesh);
    // GPU culling: the culler readies the frame from the list's tables, the views' planes and the camera.
    this.frameCascades = cascades.length;
    const occlusion = this.occlusionCulling ? { viewProj, width: this.width, height: this.height } : null;
    this.gpuCull = list.gpu ? this.meshCuller.prepare(list, [viewProj, ...cascades.map((c) => c.viewProj), ...localViews].map((m) => frustumPlanes(m)), camera.position, lodScale, occlusion) : null;
    if (this.gpuCull) {
      for (const b of this.gpuCull.tables.main) this.ensureMesh(b.mesh);
      for (const b of this.gpuCull.tables.shadow) this.ensureMesh(b.mesh);
      if (this.gpuObjectKey[0] !== this.objectBindGroup || this.gpuObjectKey[1] !== this.gpuCull.out) {
        this.gpuObjectKey = [this.objectBindGroup, this.gpuCull.out];
        this.gpuObjectBindGroup = this.device.createBindGroup({
          label: 'objects (culled on the GPU)',
          layout: this.objectLayout,
          entries: [
            { binding: 0, resource: { buffer: this.objectBuffer! } },
            { binding: 1, resource: { buffer: this.jointBuffer! } },
            { binding: 2, resource: { buffer: this.morphDeltaBuffer! } },
            { binding: 3, resource: { buffer: this.morphWeightBuffer! } },
            { binding: 4, resource: { buffer: this.gpuCull.out } },
          ],
        });
      }
      // The small groups' renderers culled on the CPU, and the large groups' a few frames ago on the GPU.
      stats.culled = list.culled + Math.max(0, this.meshCuller.counts.culled);
      stats.occluded = Math.max(0, this.meshCuller.counts.occluded);
    }

    const materialGroups = new Map<Material, GPUBindGroup>();
    for (const m of list.materials) materialGroups.set(m, this.prepareMaterial(m));

    profiler.begin('foliage');
    this.prepareFoliage(scene, camera, viewProj, cascades.map((c) => c.viewProj), localViews, materialGroups);
    profiler.end();

    const overlay = options.overlay && !options.overlay.isEmpty ? options.overlay : null;
    if (overlay) this.uploadOverlay(overlay);
    profiler.end();
    profiler.begin('2D');
    const [world2D, screen2D] = this.prepare2D(scene, camera, viewProj, options);
    profiler.end();
    profiler.begin('particles');
    this.particles.prepare(scene, camera);
    profiler.end();

    // The frame: a shadow pass per cascade into its layer of the persistent shadow map (when a directional light casts
    // shadows), the main pass (meshes and sky as linear radiance into a multisampled HDR target), the tonemap pass (into
    // the multisampled display target), then the display-space overlay pass (grid, 2D, editor helpers), resolved into
    // the canvas.
    const g = this.graph;
    const shadowMap = g.importTexture('shadow map', this.shadowMap);
    const output = g.importTexture('canvas', target ?? this.context.getCurrentTexture());
    // A changed gradient or image sky is baked again for image-based lighting before the main pass reads it. The key
    // is the frame's sky values (layout: common.wgsl), without how strongly it lights the scene (applied when read).
    let environment: EnvironmentHandles | null = null;
    if (skyMode !== 'color') {
      const key = fv.slice(44, 68);
      key[21] = 0;
      if (this.environment.needsBake(key, skyTexture)) {
        environment = this.environment.bake(g, key, skyTexture, this.frameBuffer, this.frameSkyView, this.skySampler);
      }
    }
    // Before the shadow and main passes, which draw what they write.
    this.foliage.addPass(g);
    if (this.gpuCull) this.meshCuller.addPass(g);
    cascades.forEach((_, i) => {
      g.addRenderPass(`shadow ${i}`, (pass) => {
        pass.depthAttachment(shadowMap, { depthClearValue: 1, depthLoadOp: 'clear', layer: i });
        return (encoder, res) => this.drawShadowCasters(encoder, i, list.shadows[i], materialGroups, res.target!);
      });
    });
    const localShadowMap = localViews.length > 0 ? g.importTexture('local shadow map', this.localShadowMap) : null;
    localViews.forEach((_, i) => {
      const slot = cascades.length + i;
      g.addRenderPass(`light shadow ${i}`, (pass) => {
        pass.depthAttachment(localShadowMap!, { depthClearValue: 1, depthLoadOp: 'clear', layer: i });
        return (encoder, res) => this.drawShadowCasters(encoder, MAX_SHADOW_CASCADES + i, list.shadows[slot], materialGroups, res.target!);
      });
    });
    // With TAA the main pass draws one sample per pixel (the resolve antialiases it) and its motion; the display-space
    // passes stay multisampled either way.
    const mainSamples = taa ? 1 : this.sampleCount;
    const hdr = g.createTexture('hdr color', { format: HDR_FORMAT, sampleCount: mainSamples });
    const velocity = taa ? g.createTexture('velocity', { format: VELOCITY_FORMAT }) : null;
    const depth = g.createTexture('main depth', { format: DEPTH_FORMAT, sampleCount: mainSamples });
    const display = g.createTexture('display color', { format: this.format, sampleCount: this.sampleCount });
    this.particles.addSimulation(g);
    this.clusters.addPass(g);
    const occluding = !!this.gpuCull?.occlusion;
    g.addRenderPass('main', (pass) => {
      pass.read(shadowMap); // through the frame bind group
      if (localShadowMap) pass.read(localShadowMap);
      if (environment) {
        pass.read(environment.specular);
        pass.read(environment.irradiance);
      }
      // Alpha 0 marks pixels nothing covers (meshes and the sky write 1): the tonemap pass shows the background there.
      pass.colorAttachment(hdr, { clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear' });
      if (velocity) pass.colorAttachment(velocity, { clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear' });
      pass.depthAttachment(depth, { depthClearValue: 0, depthLoadOp: 'clear' });
      return (encoder, res) => this.drawScene(encoder, list, materialGroups, skyMode, antialiasing, res.target!, occluding ? 'early' : 'all');
    });
    // Occlusion culling: the depth pyramid of what the early pass drew, the late cull against it, and the late pass
    // (what it found visible, then the sky and everything blended, which need every opaque surface in place).
    if (occluding) {
      this.meshCuller.addOcclusionPasses(g, depth, mainSamples > 1);
      g.addRenderPass('main late', (pass) => {
        pass.read(shadowMap);
        if (localShadowMap) pass.read(localShadowMap);
        if (environment) {
          pass.read(environment.specular);
          pass.read(environment.irradiance);
        }
        pass.colorAttachment(hdr, { loadOp: 'load' });
        if (velocity) pass.colorAttachment(velocity, { loadOp: 'load' });
        pass.depthAttachment(depth, { depthLoadOp: 'load' });
        return (encoder, res) => this.drawScene(encoder, list, materialGroups, skyMode, antialiasing, res.target!, 'late');
      });
    }
    // The image the post passes read: the HDR target, or with TAA this frame's history (the resolve's output).
    let sceneColor = hdr;
    if (taa && velocity) {
      const [current, previous] = this.historyIndex === 0 ? this.history! : [this.history![1], this.history![0]];
      const out = g.importTexture('taa history', current);
      const past = g.importTexture('taa previous', previous);
      const td = this.taaData;
      td.set(mat4.multiply(prevViewProj, mat4.invert(viewProj) ?? mat4.create()), 0);
      td[16] = this.historyValid ? 1 : 0;
      td[17] = TAA_CURRENT_WEIGHT;
      device.queue.writeBuffer(this.taaBuffer, 0, td);
      g.addRenderPass('taa', (pass) => {
        pass.read(hdr);
        pass.read(velocity);
        pass.read(depth);
        pass.read(past);
        pass.colorAttachment(out, { clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear' });
        return (encoder, res) => this.drawTaa(encoder, res.texture(hdr), res.texture(velocity), res.texture(depth), previous);
      });
      sceneColor = out;
      this.historyIndex ^= 1;
      this.historyValid = true;
    }
    const bloom = post.bloom > 0 && q.bloom ? this.addBloom(g, sceneColor, !taa, post, scene.exposure) : null;
    // With a sky, the background only shows where the sky pass doesn't draw (nowhere).
    const bg = skyMode === 'color' ? scene.background : [0, 0, 0];
    const td = this.tonemapData;
    td[0] = bg[0]; td[1] = bg[1]; td[2] = bg[2]; td[3] = scene.exposure;
    td[4] = 1 / this.width; td[5] = 1 / this.height; td[6] = bloom ? post.bloom : 0; td[7] = 0;
    device.queue.writeBuffer(this.tonemapBuffer, 0, td);
    // TAA: the overlay pass gets the scene's depth through the tonemap pass, as its own multisampled depth target.
    const displayDepth = taa ? g.createTexture('display depth', { format: DEPTH_FORMAT, sampleCount: this.sampleCount }) : null;
    g.addRenderPass('tonemap', (pass) => {
      pass.read(sceneColor);
      if (bloom) pass.read(bloom);
      if (displayDepth) {
        pass.read(depth);
        pass.depthAttachment(displayDepth, { depthClearValue: 0, depthLoadOp: 'clear' });
      }
      pass.colorAttachment(display, { clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear' });
      return (encoder, res) =>
        this.drawTonemap(encoder, antialiasing, res.texture(sceneColor), bloom ? res.texture(bloom) : null, displayDepth ? res.texture(depth) : null);
    });
    g.addRenderPass('overlay', (pass) => {
      pass.colorAttachment(display, { loadOp: 'load', resolveTarget: output });
      pass.depthAttachment(displayDepth ?? depth, { depthLoadOp: 'load' });
      return (encoder) => this.drawDisplay(encoder, { grid: !!options.grid, overlay, world2D, screen2D });
    });
    g.timer = profiler.enabled ? this.gpuTimer : null;
    profiler.begin('passes');
    g.execute();
    // The canvas's frames only: a thumbnail's counts would describe another view.
    if (!target) {
      this.foliage.readBack();
      if (this.gpuCull) this.meshCuller.readBack();
    }
    stats.foliageDrawn = this.foliage.drawn;
    stats.foliageShadows = this.foliage.drawnShadows;
    profiler.end();
    stats.pipelineBuilds = this.meshPipelines.builds - builds;
    // An offscreen frame isn't part of the canvas's sequence: the next one's motion vectors start from the last.
    if (!target) {
      this.prevViewProj.set(viewProj);
      this.frameCount++;
    }
    return stats;
  }

  /** Starts temporal antialiasing over from this frame, as after a cut (call when the view jumps). */
  resetHistory(): void {
    this.historyValid = false;
  }

  private readonly previousWorldOf = (r: MeshRenderer): Mat4 | null => {
    const e = this.prevWorld.get(r);
    return e && e.frame === this.frameCount - 1 ? e.matrix : null;
  };

  /** The TAA history textures, at the output size. */
  private ensureHistory(): void {
    const h = this.history;
    if (h && h[0].width === this.width && h[0].height === this.height) return;
    this.releaseHistory();
    const make = (i: number) =>
      this.device.createTexture({
        label: `taa history ${i}`,
        size: [this.width, this.height],
        format: HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
    this.history = [make(0), make(1)];
  }

  private releaseHistory(): void {
    this.history?.forEach((t) => t.destroy());
    this.history = null;
    this.historyValid = false;
  }

  /**
   * A bind group over textures that can change between frames (transients from the graph's pool, the TAA history):
   * the one made last time while they're the same, else a new one.
   */
  private bindGroup(key: string, textures: (GPUTexture | null)[], make: () => GPUBindGroup): GPUBindGroup {
    const deps = textures.filter((t): t is GPUTexture => !!t);
    const c = this.bindGroups.get(key);
    if (c && c.textures.length === deps.length && c.textures.every((t, i) => t === deps[i])) return c.group;
    const group = make();
    this.bindGroups.set(key, { textures: deps, group });
    return group;
  }

  /**
   * Declares the bloom passes over `source` (multisampled with MSAA): the prefilter into half resolution, the
   * downsample chain, then the upsample chain back to half resolution. Returns the result, which the tonemap pass adds.
   */
  private addBloom(g: FrameGraph, source: TextureHandle, multisampled: boolean, post: PostProcessing, exposure: number): TextureHandle {
    const w = Math.max(1, this.width >> 1), h = Math.max(1, this.height >> 1);
    const levels = Math.max(1, Math.min(MAX_BLOOM_LEVELS, Math.floor(Math.log2(Math.min(w, h))) - 2));
    // The threshold applies after exposure; the prefilter sees radiance before it.
    const threshold = post.bloomThreshold / Math.max(exposure, 1e-4);
    this.bloomData.set([threshold, threshold * 0.5, post.bloomScatter, 0]);
    this.device.queue.writeBuffer(this.bloomBuffer, 0, this.bloomData);
    const size = (i: number): [number, number] => [Math.max(1, w >> i), Math.max(1, h >> i)];
    const down = Array.from({ length: levels }, (_, i) => g.createTexture(`bloom ${i}`, { format: HDR_FORMAT, size: size(i) }));
    const p = this.bloomPipelines;
    g.addRenderPass('bloom prefilter', (pass) => {
      pass.read(source);
      pass.colorAttachment(down[0]);
      return (encoder, res) => {
        const pipeline = multisampled ? p.prefilterMS : p.prefilter;
        const tex = res.texture(source);
        const group = this.bindGroup(`bloom prefilter ${multisampled}`, [tex], () =>
          this.device.createBindGroup({
            label: 'bloom prefilter',
            layout: pipeline.getBindGroupLayout(0),
            entries: [{ binding: multisampled ? 0 : 1, resource: tex.createView() }, { binding: 4, resource: { buffer: this.bloomBuffer } }],
          }));
        this.drawFullscreen(encoder, pipeline, group);
      };
    });
    for (let i = 1; i < levels; i++) {
      const from = down[i - 1], to = down[i];
      g.addRenderPass(`bloom down ${i}`, (pass) => {
        pass.read(from);
        pass.colorAttachment(to);
        return (encoder, res) => {
          const tex = res.texture(from);
          const group = this.bindGroup(`bloom down ${i}`, [tex], () =>
            this.device.createBindGroup({
              label: `bloom down ${i}`,
              layout: p.down.getBindGroupLayout(0),
              entries: [{ binding: 2, resource: tex.createView() }, { binding: 3, resource: this.clampSampler }],
            }));
          this.drawFullscreen(encoder, p.down, group);
        };
      });
    }
    let low = down[levels - 1];
    for (let i = levels - 2; i >= 0; i--) {
      const from = low, own = down[i];
      const to = g.createTexture(`bloom up ${i}`, { format: HDR_FORMAT, size: size(i) });
      g.addRenderPass(`bloom up ${i}`, (pass) => {
        pass.read(from);
        pass.read(own);
        pass.colorAttachment(to);
        return (encoder, res) => {
          const a = res.texture(from), b = res.texture(own);
          const group = this.bindGroup(`bloom up ${i}`, [a, b], () =>
            this.device.createBindGroup({
              label: `bloom up ${i}`,
              layout: p.up.getBindGroupLayout(0),
              entries: [
                { binding: 2, resource: a.createView() },
                { binding: 3, resource: this.clampSampler },
                { binding: 4, resource: { buffer: this.bloomBuffer } },
                { binding: 5, resource: b.createView() },
              ],
            }));
          this.drawFullscreen(encoder, p.up, group);
        };
      });
      low = to;
    }
    return low;
  }

  private drawFullscreen(pass: GPURenderPassEncoder, pipeline: GPURenderPipeline, group: GPUBindGroup): void {
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
  }

  /** The TAA resolve: this frame's samples blended into the reprojected history (see taa.wgsl). */
  private drawTaa(pass: GPURenderPassEncoder, hdr: GPUTexture, velocity: GPUTexture, depth: GPUTexture, history: GPUTexture): void {
    const group = this.bindGroup('taa', [hdr, velocity, depth, history], () =>
      this.device.createBindGroup({
        label: 'taa',
        layout: this.taaPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: hdr.createView() },
          { binding: 1, resource: velocity.createView() },
          { binding: 2, resource: depth.createView() },
          { binding: 3, resource: history.createView() },
          { binding: 4, resource: this.clampSampler },
          { binding: 5, resource: { buffer: this.taaBuffer } },
        ],
      }));
    this.drawFullscreen(pass, this.taaPipeline, group);
  }

  /**
   * The attachments the mesh passes draw into, as the frame graph declares them: what mesh variants are made for. The
   * main pass's depend on the antialiasing.
   */
  meshTargets(antialiasing: Antialiasing = 'msaa'): Record<MeshPass, RenderTarget> {
    return {
      main: antialiasing === 'taa'
        ? { colorFormats: [HDR_FORMAT, VELOCITY_FORMAT], depthFormat: DEPTH_FORMAT, sampleCount: 1 }
        : { colorFormats: [HDR_FORMAT], depthFormat: DEPTH_FORMAT, sampleCount: this.sampleCount },
      shadow: { colorFormats: [], depthFormat: SHADOW_FORMAT, sampleCount: 1 },
    };
  }

  /** Every mesh pipeline variant this renderer can need. */
  meshVariantKeys(): MeshVariantKey[] {
    return allMeshVariantKeys({ main: [this.meshTargets('msaa').main, this.meshTargets('taa').main], shadow: this.meshTargets().shadow });
  }

  /**
   * Builds the mesh pipelines `scene` draws with in the background, so they're ready when it's rendered instead of
   * built in the middle of a frame. Call after a scene or an asset loads.
   */
  prewarm(scene: Scene): Promise<void> {
    const targets = this.meshTargets(scene.post.antialiasing);
    const keys: MeshVariantKey[] = [];
    for (const r of scene.query(MeshRenderer)) {
      if (!r.material) continue;
      keys.push(meshVariantKey('main', r.material, r.mesh, targets.main));
      if (r.castShadows) keys.push(meshVariantKey('shadow', r.material, r.mesh, targets.shadow));
    }
    return this.meshPipelines.prewarm(keys);
  }

  /**
   * A shadow pass (one view: a cascade or a point/spot light layer): depth only, on its own group 0 (the frame group
   * holds the shadow map it's drawing into), the view's matrix at `slot`. The alpha-tested variant reads the material
   * from group 2.
   */
  private drawShadowCasters(
    pass: GPURenderPassEncoder,
    slot: number,
    batches: MeshBatch[],
    materialGroups: Map<Material, GPUBindGroup>,
    target: RenderTarget,
  ): void {
    const stats = this.stats;
    pass.setBindGroup(0, this.shadowFrameBindGroups[slot]);
    if (batches.length > 0) pass.setBindGroup(1, this.objectBindGroup!);
    let currentPipeline: GPURenderPipeline | null = null;
    for (const b of batches) {
      const key = meshVariantKey('shadow', b.material, b.mesh, target);
      const pipeline = this.meshPipelines.get(key);
      if (pipeline !== currentPipeline) {
        pass.setPipeline(pipeline);
        currentPipeline = pipeline;
      }
      const gpu = b.mesh.gpu!;
      if (key.alphaTest) pass.setBindGroup(2, materialGroups.get(b.material)!);
      pass.setVertexBuffer(0, gpu.vertexBuffer);
      if (key.skinned) pass.setVertexBuffer(1, gpu.skinBuffer);
      pass.setIndexBuffer(gpu.indexBuffer, 'uint32');
      // The first instance is where the batch starts in the object buffer (the shader's instance index includes it).
      pass.drawIndexed(b.mesh.indices.length, b.count, 0, 0, b.first);
      stats.shadowCasters += b.count;
    }
    // Culled on the GPU: this view's shadow batches, drawn indirectly from the culler's regions.
    const gpu = this.gpuCull;
    if (gpu && gpu.tables.shadow.length) {
      const view = slot < MAX_SHADOW_CASCADES ? slot : this.frameCascades + slot - MAX_SHADOW_CASCADES;
      if (view < gpu.shadowViews) {
        pass.setBindGroup(1, this.gpuObjectBindGroup!);
        gpu.tables.shadow.forEach((b, i) => {
          const key = meshVariantKey('shadow', b.material, b.mesh, target);
          const pipeline = this.meshPipelines.get(key);
          if (pipeline !== currentPipeline) {
            pass.setPipeline(pipeline);
            currentPipeline = pipeline;
          }
          const mesh = b.mesh.gpu!;
          if (key.alphaTest) pass.setBindGroup(2, materialGroups.get(b.material)!);
          pass.setVertexBuffer(0, mesh.vertexBuffer);
          if (key.skinned) pass.setVertexBuffer(1, mesh.skinBuffer);
          pass.setIndexBuffer(mesh.indexBuffer, 'uint32');
          pass.drawIndexedIndirect(gpu.args, gpu.shadowArgs(view, i));
        });
        if (slot === 0) stats.shadowCasters += Math.max(0, this.meshCuller.counts.shadowCasters);
      }
    }
    // Foliage that casts shadows: a cascade is its view 1 + the cascade, a point/spot layer its firstLocal + the layer.
    for (const f of this.foliageDraws) {
      const view = slot < MAX_SHADOW_CASCADES ? (slot + 1 < f.draw.firstLocal ? slot + 1 : -1) : f.draw.firstLocal + slot - MAX_SHADOW_CASCADES;
      if (view > 0 && view < f.draw.views) this.drawFoliage(pass, f, view, 'shadow', 1, materialGroups, target);
    }
  }

  /**
   * One Foliage's instances in view `view`, drawn indirectly: the near level through `near[view]` (its region of
   * objects, bound as group `objectSlot`), the LOD level through `far[view]` (the same region, read from its end).
   */
  private drawFoliage(
    pass: GPURenderPassEncoder,
    f: FoliageFrame,
    view: number,
    kind: MeshPass,
    objectSlot: number,
    materialGroups: Map<Material, GPUBindGroup>,
    target: RenderTarget,
  ): void {
    const d = f.draw;
    const level = (mesh: Mesh, material: Material, group: GPUBindGroup, offset: number) => {
      const key = meshVariantKey(kind, material, mesh, target);
      pass.setPipeline(this.meshPipelines.get(key));
      if (kind === 'main') pass.setBindGroup(1, materialGroups.get(material)!);
      else if (key.alphaTest) pass.setBindGroup(2, materialGroups.get(material)!);
      pass.setBindGroup(objectSlot, group);
      const gpu = mesh.gpu!;
      pass.setVertexBuffer(0, gpu.vertexBuffer);
      pass.setIndexBuffer(gpu.indexBuffer, 'uint32');
      pass.drawIndexedIndirect(d.args, offset);
      this.stats.drawCalls++;
    };
    level(d.mesh, d.material, f.near[view], view * 40);
    if (d.lod && f.far) level(d.lod.mesh, d.lod.material, f.far[view], view * 40 + 20);
  }

  /**
   * The frame's foliage (FoliageRenderer.prepare): culled for the camera and, for casters, the shadow views; the meshes
   * and materials it draws with, and bind groups per view over its region of objects: the near level's with the
   * identity instance list, the LOD level's with that list backwards (its copies fill the region from the end).
   */
  private prepareFoliage(
    scene: Scene,
    camera: Camera,
    viewProj: Readonly<Mat4>,
    cascades: readonly Readonly<Mat4>[],
    locals: readonly Readonly<Mat4>[],
    materialGroups: Map<Material, GPUBindGroup>,
  ): void {
    const planes = (m: Readonly<Mat4>) => frustumPlanes(m);
    const draws = this.foliage.prepare(scene, camera.position, planes(viewProj), cascades.map(planes), locals.map(planes));
    let slots = 0;
    for (const d of draws) slots = Math.max(slots, d.region(0).slots);
    if (slots > this.identityCapacity) {
      this.identityCapacity = 2 ** Math.ceil(Math.log2(slots));
      this.identityBuffer?.destroy();
      this.identityBuffer = this.device.createBuffer({ label: 'foliage instances', size: this.identityCapacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(this.identityBuffer, 0, Uint32Array.from({ length: this.identityCapacity }, (_, i) => i));
    }
    const used = new Set<number>();
    const group = (d: FoliageDraw, v: number, list: GPUBuffer) => {
      const region = d.region(v);
      return this.device.createBindGroup({
        label: 'foliage objects',
        layout: this.objectLayout,
        entries: [
          { binding: 0, resource: { buffer: d.objects, offset: region.first * OBJECT_SIZE, size: region.slots * OBJECT_SIZE } },
          { binding: 1, resource: { buffer: this.jointBuffer! } },
          { binding: 2, resource: { buffer: this.morphDeltaBuffer! } },
          { binding: 3, resource: { buffer: this.morphWeightBuffer! } },
          { binding: 4, resource: { buffer: list, size: region.slots * 4 } },
        ],
      });
    };
    this.foliageDraws = draws.map((d) => {
      this.stats.foliage += d.count;
      for (const level of [d, d.lod]) {
        if (!level) continue;
        this.ensureMesh(level.mesh);
        if (!materialGroups.has(level.material)) materialGroups.set(level.material, this.prepareMaterial(level.material));
      }
      const near = Array.from({ length: d.views }, (_, v) => group(d, v, this.identityBuffer!));
      const far = d.lod ? Array.from({ length: d.views }, (_, v) => {
        const n = d.region(v).slots;
        used.add(n);
        return group(d, v, this.reversedList(n));
      }) : null;
      return { draw: d, near, far };
    });
    // Backward lists of sizes no region has any more go.
    for (const [n, buffer] of this.reversedLists) {
      if (used.has(n)) continue;
      buffer.destroy();
      this.reversedLists.delete(n);
    }
  }

  /** n − 1, n − 2, … 0: the instance list of a LOD level that fills an n-slot region from its end. */
  private reversedList(n: number): GPUBuffer {
    let buffer = this.reversedLists.get(n);
    if (!buffer) {
      buffer = this.device.createBuffer({ label: 'foliage far instances', size: n * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, Uint32Array.from({ length: n }, (_, i) => n - 1 - i));
      this.reversedLists.set(n, buffer);
    }
    return buffer;
  }

  /** The main pass, as linear radiance: opaque meshes, the sky behind them, then blended meshes back to front. */
  private drawScene(
    pass: GPURenderPassEncoder,
    list: DrawList,
    materialGroups: Map<Material, GPUBindGroup>,
    skyMode: SkyMode,
    antialiasing: Antialiasing,
    target: RenderTarget,
    phase: 'all' | 'early' | 'late' = 'all',
  ): void {
    const stats = this.stats;
    pass.setBindGroup(0, this.frameBindGroup);
    if (list.mainInstances > 0) pass.setBindGroup(2, this.objectBindGroup!);
    let currentPipeline: GPURenderPipeline | null = null;
    const draw = (b: MeshBatch) => {
      const key = meshVariantKey('main', b.material, b.mesh, target);
      const pipeline = this.meshPipelines.get(key);
      if (pipeline !== currentPipeline) {
        pass.setPipeline(pipeline);
        currentPipeline = pipeline;
      }
      const gpu = b.mesh.gpu!;
      pass.setBindGroup(1, materialGroups.get(b.material)!);
      pass.setVertexBuffer(0, gpu.vertexBuffer);
      if (key.skinned) pass.setVertexBuffer(1, gpu.skinBuffer);
      pass.setIndexBuffer(gpu.indexBuffer, 'uint32');
      pass.drawIndexed(b.mesh.indices.length, b.count, 0, 0, b.first);
      stats.drawCalls++;
      stats.instances += b.count;
      stats.triangles += b.mesh.triangleCount * b.count;
    };
    if (phase !== 'late') for (const b of list.main) draw(b);
    // Opaque renderers culled on the GPU: each batch drawn indirectly from its region (counts arrive a few frames late).
    // With occlusion culling the early pass draws what was seen last frame, the late pass what the depth pyramid let through.
    const gpu = this.gpuCull;
    if (gpu) {
      pass.setBindGroup(2, this.gpuObjectBindGroup!);
      gpu.tables.main.forEach((b, i) => {
        const key = meshVariantKey('main', b.material, b.mesh, target);
        const pipeline = this.meshPipelines.get(key);
        if (pipeline !== currentPipeline) {
          pass.setPipeline(pipeline);
          currentPipeline = pipeline;
        }
        const mesh = b.mesh.gpu!;
        pass.setBindGroup(1, materialGroups.get(b.material)!);
        pass.setVertexBuffer(0, mesh.vertexBuffer);
        if (key.skinned) pass.setVertexBuffer(1, mesh.skinBuffer);
        pass.setIndexBuffer(mesh.indexBuffer, 'uint32');
        pass.drawIndexedIndirect(gpu.args, phase === 'late' ? gpu.lateArgs(i) : gpu.mainArgs(i));
        stats.drawCalls++;
      });
      if (phase !== 'late') {
        const counts = this.meshCuller.counts;
        stats.instances += Math.max(0, counts.instances);
        stats.triangles += Math.max(0, counts.triangles);
      }
      if (list.mainInstances > 0) pass.setBindGroup(2, this.objectBindGroup!);
    }
    // The early pass ends with the opaque surfaces: the depth pyramid is built from them.
    if (phase === 'early') {
      for (const f of this.foliageDraws) this.drawFoliage(pass, f, 0, 'main', 2, materialGroups, target);
      return;
    }
    // Foliage, culled on the GPU (its view 0), then the scene's own objects again for what follows.
    if (phase === 'all' && this.foliageDraws.length) {
      for (const f of this.foliageDraws) this.drawFoliage(pass, f, 0, 'main', 2, materialGroups, target);
      if (list.mainInstances > 0) pass.setBindGroup(2, this.objectBindGroup!);
      currentPipeline = null;
    }

    if (skyMode !== 'color') {
      pass.setPipeline(this.skyPipelines[antialiasing]);
      pass.draw(3);
      stats.drawCalls++;
      currentPipeline = null;
    }
    for (const b of list.transparent) draw(b);
    const systems = this.particles.draw(pass, this.frameBindGroup, antialiasing);
    stats.drawCalls += systems;
    stats.particleSystems += systems;
  }

  /**
   * The tonemap pass: HDR radiance plus bloom to display colors, per sample with MSAA, per pixel from the TAA output
   * (which also writes `depth` into the display depth). See tonemap.wgsl.
   */
  private drawTonemap(pass: GPURenderPassEncoder, antialiasing: Antialiasing, source: GPUTexture, bloom: GPUTexture | null, depth: GPUTexture | null): void {
    const pipeline = this.tonemapPipelines[antialiasing];
    const group = this.bindGroup(`tonemap ${antialiasing} ${!!bloom}`, [source, bloom, depth], () => {
      const shared: GPUBindGroupEntry[] = [
        { binding: 1, resource: { buffer: this.tonemapBuffer } },
        { binding: 2, resource: bloom?.createView() ?? this.blackTextureView },
        { binding: 3, resource: this.clampSampler },
      ];
      const own: GPUBindGroupEntry[] = antialiasing === 'taa'
        ? [{ binding: 4, resource: source.createView() }, { binding: 5, resource: depth!.createView() }]
        : [{ binding: 0, resource: source.createView() }];
      return this.device.createBindGroup({ label: 'tonemap', layout: pipeline.getBindGroupLayout(0), entries: [...own, ...shared] });
    });
    this.drawFullscreen(pass, pipeline, group);
  }

  /** The overlay pass, display space: grid, world 2D, depth-tested overlay, screen 2D (HUD), then the overlay on top. */
  private drawDisplay(pass: GPURenderPassEncoder, f: DisplayPassInput): void {
    const { overlay, world2D, screen2D } = f;
    pass.setBindGroup(0, this.frameBindGroup);
    if (f.grid) {
      pass.setPipeline(this.gridPipeline);
      pass.draw(6);
    }

    if (world2D.length) {
      pass.setPipeline(this.world2DPipeline);
      this.draw2DRanges(pass, world2D);
    }

    // Editor helpers hidden by the scene, then the HUD, then the helpers that stay on top (gizmo, selection).
    const depthCount = overlay ? overlay.depth.length / OVERLAY_STRIDE_FLOATS : 0;
    const topCount = overlay ? overlay.top.length / OVERLAY_STRIDE_FLOATS : 0;
    if (depthCount > 0) {
      pass.setPipeline(this.overlayDepthPipeline);
      pass.setBindGroup(0, this.frameBindGroup);
      pass.setVertexBuffer(0, this.overlayBuffer!);
      pass.draw(depthCount);
    }
    if (screen2D.length) {
      pass.setPipeline(this.screen2DPipeline);
      this.draw2DRanges(pass, screen2D);
    }
    if (topCount > 0) {
      pass.setPipeline(this.overlayTopPipeline);
      pass.setBindGroup(0, this.frameBindGroup);
      pass.setVertexBuffer(0, this.overlayBuffer!);
      pass.draw(topCount, 1, depthCount);
    }
  }

  private draw2DRanges(pass: GPURenderPassEncoder, ranges: readonly Draw2DRange[]): void {
    pass.setVertexBuffer(0, this.buffer2D!);
    let bound: GPUBindGroup | null = null;
    for (const r of ranges) {
      if (r.group !== bound) pass.setBindGroup(0, (bound = r.group));
      pass.draw(r.count, 1, r.first);
      this.stats.drawCalls++;
    }
  }
}

/** One draw of the 2D vertex buffer: `count` vertices from `first`, with the font atlas or an image bound. */
interface Draw2DRange {
  first: number;
  count: number;
  group: GPUBindGroup;
}

interface DisplayPassInput {
  grid: boolean;
  overlay: OverlayBuilder | null;
  world2D: Draw2DRange[];
  screen2D: Draw2DRange[];
}

