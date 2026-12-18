// Shader variants for the mesh family of pipelines (the main pass and the shadow pass).
//
// Everything that changes a mesh pipeline is a field of a MeshVariantKey; meshVariantKey() derives it from the pass,
// the material, the mesh and the pass's render target, and the draw loops ask MeshPipelines for the pipeline of that
// key. Material features that a uniform or a placeholder texture can express (unlit, alpha cutoff in the main pass,
// the material maps) stay runtime branches in mesh.wgsl, so they don't multiply pipelines.
//
// A branch inside a stage that every variant of a pass has should be a WGSL `override` constant, set from the key
// through the pipeline's `constants`. Different vertex inputs, bindings or stages can't be overridden away (an entry
// point's interface is fixed), so those use another entry point or another combination of WGSL pieces: the shadow
// pass's alpha test is one (UVs in, a fragment stage the opaque variant doesn't have), skinning another (a second
// vertex buffer of joints and weights, vs_skinned). Shader modules and pipeline layouts are cached apart from
// pipelines, since many variants share them.

import { BLEND_MODES, type BlendMode, type Material } from './material';
import { SKIN_STRIDE_BYTES } from './skin';
import type { RenderTarget } from './frameGraph';

export type MeshPass = 'main' | 'shadow';

/** Everything that selects a mesh pipeline. Plain data; variantKeyString() is its identity. */
export interface MeshVariantKey {
  pass: MeshPass;
  cull: GPUCullMode;
  /** Discard below the material's alpha cutoff. Only the shadow pass uses it; the main pass branches at runtime. */
  alphaTest: boolean;
  /** The mesh has a skin: joint indices and weights from a second vertex buffer, joint matrices from the object group. */
  skinned: boolean;
  /** Main pass: how the color is blended in. Blended variants test depth without writing it. */
  blend: BlendMode;
  /**
   * Main pass: a terrain's material (terrain.ts): its own group 1 (splat layers, splat map, layer textures) and
   * fs_terrain, which blends the layers before the usual lighting.
   */
  terrain: boolean;
  /** Null for depth-only passes. */
  colorFormat: GPUTextureFormat | null;
  /**
   * Main pass with temporal antialiasing: the second color target, where opaque surfaces write their screen-space
   * motion (fs_velocity). Null otherwise.
   */
  velocityFormat: GPUTextureFormat | null;
  sampleCount: number;
  depthFormat: GPUTextureFormat;
  /** Reversed-Z 'greater' for the main pass, 'less' for shadow maps. */
  depthCompare: GPUCompareFunction;
}

/** The key's fields in a fixed order, for its string form. Add new fields here too. */
const KEY_FIELDS = ['pass', 'cull', 'alphaTest', 'skinned', 'blend', 'terrain', 'colorFormat', 'velocityFormat', 'sampleCount', 'depthFormat', 'depthCompare'] as const satisfies readonly (keyof MeshVariantKey)[];

export function variantKeyString(key: MeshVariantKey): string {
  return KEY_FIELDS.map((f) => `${f}=${String(key[f])}`).join(';');
}

/**
 * The pipeline key for drawing `mesh` with `material` in `pass` into `target`. The only place that decides mesh
 * pipelines: draw loops, prewarming and tests all go through it.
 */
export function meshVariantKey(
  pass: MeshPass,
  material: Pick<Material, 'doubleSided' | 'alphaCutoff' | 'blend'> & { readonly terrain?: unknown },
  mesh: { readonly skin: unknown } | null,
  target: RenderTarget,
): MeshVariantKey {
  if (!target.depthFormat) throw new Error(`Mesh pipelines need a depth attachment (${pass} pass)`);
  const shadow = pass === 'shadow';
  return {
    pass,
    // Shadow maps draw both faces, so thin and open meshes cast shadows from either side.
    cull: shadow || material.doubleSided ? 'none' : 'back',
    alphaTest: shadow && material.alphaCutoff > 0,
    skinned: !!mesh?.skin,
    blend: shadow ? 'opaque' : material.blend,
    // Shadow maps only need positions, which terrain chunks have like any mesh.
    terrain: !shadow && !!material.terrain,
    colorFormat: target.colorFormats[0] ?? null,
    velocityFormat: shadow ? null : (target.colorFormats[1] ?? null),
    sampleCount: target.sampleCount,
    depthFormat: target.depthFormat,
    depthCompare: shadow ? 'less' : 'greater',
  };
}

/**
 * Every valid key for these targets (a pass may draw into several: the main pass's MSAA and TAA targets): the variants
 * a project can need. Tests build them all.
 */
export function allMeshVariantKeys(targets: Record<MeshPass, RenderTarget | readonly RenderTarget[]>): MeshVariantKey[] {
  const out: MeshVariantKey[] = [];
  // Rigid variants first, then the skinned ones.
  for (const skin of [null, true]) {
    for (const pass of ['main', 'shadow'] as const) {
      const list = targets[pass];
      for (const target of 'depthFormat' in list ? [list] : list) {
        for (const doubleSided of [false, true]) {
          for (const alphaCutoff of [0, 0.5]) {
            for (const blend of BLEND_MODES) out.push(meshVariantKey(pass, { doubleSided, alphaCutoff, blend }, { skin }, target));
          }
        }
        // Terrain chunks: opaque, one-sided, no skin.
        if (!skin) out.push(meshVariantKey(pass, { doubleSided: false, alphaCutoff: 0, blend: 'opaque', terrain: true }, null, target));
      }
    }
  }
  const seen = new Set<string>();
  return out.filter((k) => {
    const s = variantKeyString(k);
    return !seen.has(s) && !!seen.add(s);
  });
}

/**
 * The shader writes straight (not premultiplied) color with the opacity in alpha. The target's alpha is coverage (0
 * where nothing was drawn, which the tonemap pass fills with the background), so blending keeps it up to date.
 */
export const BLEND_STATES: Record<BlendMode, GPUBlendState | null> = {
  opaque: null,
  alpha: {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  },
  additive: {
    color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
    alpha: { srcFactor: 'one-minus-dst-alpha', dstFactor: 'one', operation: 'add' },
  },
};

/** The main pass's fragment stage: the material's or the terrain's, with the motion vector when TAA wants it. */
function fragmentEntry(key: MeshVariantKey): string {
  if (key.terrain) return key.velocityFormat ? 'fs_terrain_velocity' : 'fs_terrain';
  return key.velocityFormat ? 'fs_velocity' : 'fs_main';
}

/** The skinned variants' second vertex buffer: joint indices at `location`, weights at the next one (skin.ts). */
function skinBuffer(location: number): GPUVertexBufferLayout {
  return {
    arrayStride: SKIN_STRIDE_BYTES,
    attributes: [
      { shaderLocation: location, offset: 0, format: 'uint16x4' },
      { shaderLocation: location + 1, offset: 8, format: 'float32x4' },
    ],
  };
}

/** What the variants are made of: the WGSL pieces and the bind group layouts the renderer owns. */
export interface MeshPipelineSources {
  /** Prepended to the main pass shader (frame bindings, skyRadiance). */
  common: string;
  /** Prepended to both mesh shaders: the Material, Object and SkinIn structs, mirrored by the renderer's packing. */
  meshData: string;
  mesh: string;
  shadow: string;
  layouts: {
    frame: GPUBindGroupLayout;
    material: GPUBindGroupLayout;
    /** A terrain's group 1 (the terrain variant's, in place of the material's). */
    terrain: GPUBindGroupLayout;
    object: GPUBindGroupLayout;
    shadowFrame: GPUBindGroupLayout;
  };
  /** Interleaved mesh vertex stride (position 3, normal 3, uv 2 floats). */
  vertexStride: number;
}

/** Mesh pipelines by variant: built on demand (counted, so hitches show) or ahead of time with prewarm(). */
export class MeshPipelines {
  /** Pipelines built synchronously by get() so far. RenderStats.pipelineBuilds reports a frame's share. */
  builds = 0;
  private readonly pipelines = new Map<string, GPURenderPipeline>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly modules = new Map<string, GPUShaderModule>();
  private readonly layouts = new Map<string, GPUPipelineLayout>();

  constructor(
    private readonly device: GPUDevice,
    private readonly sources: MeshPipelineSources,
  ) {}

  /** Pipelines in the cache. */
  get size(): number {
    return this.pipelines.size;
  }

  has(key: MeshVariantKey): boolean {
    return this.pipelines.has(variantKeyString(key));
  }

  /** The pipeline for `key`, built now if it isn't cached (a hitch, counted in `builds`). */
  get(key: MeshVariantKey): GPURenderPipeline {
    const id = variantKeyString(key);
    let p = this.pipelines.get(id);
    if (!p) {
      p = this.device.createRenderPipeline(this.describe(key, id));
      this.pipelines.set(id, p);
      this.builds++;
    }
    return p;
  }

  /** Builds the pipelines of `keys` that aren't cached, in the background (createRenderPipelineAsync). */
  prewarm(keys: readonly MeshVariantKey[]): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const key of keys) {
      const id = variantKeyString(key);
      if (this.pipelines.has(id)) continue;
      let job = this.pending.get(id);
      if (!job) {
        job = this.device
          .createRenderPipelineAsync(this.describe(key, id))
          .then((p) => {
            // get() may have built it meanwhile; keep that one.
            if (!this.pipelines.has(id)) this.pipelines.set(id, p);
          })
          .finally(() => this.pending.delete(id));
        this.pending.set(id, job);
      }
      jobs.push(job);
    }
    return Promise.all(jobs).then(() => undefined);
  }

  private module(name: 'mesh' | 'shadow'): GPUShaderModule {
    let m = this.modules.get(name);
    if (!m) {
      const s = this.sources;
      const code = name === 'mesh' ? s.common + s.meshData + s.mesh : s.meshData + s.shadow;
      m = this.device.createShaderModule({ label: name, code });
      this.modules.set(name, m);
    }
    return m;
  }

  /**
   * Main: frame, material, object. Shadow: its own group 0 (the frame group holds the shadow map being drawn into),
   * then object, then, for the alpha test, the material (the same bind groups the main pass uses).
   */
  private pipelineLayout(key: MeshVariantKey): GPUPipelineLayout {
    const id = key.pass === 'main' ? (key.terrain ? 'main+terrain' : 'main') : key.alphaTest ? 'shadow+material' : 'shadow';
    let l = this.layouts.get(id);
    if (!l) {
      const { frame, material, terrain, object, shadowFrame } = this.sources.layouts;
      const groups =
        id === 'main' ? [frame, material, object] : id === 'main+terrain' ? [frame, terrain, object] : id === 'shadow' ? [shadowFrame, object] : [shadowFrame, object, material];
      l = this.device.createPipelineLayout({ label: id, bindGroupLayouts: groups });
      this.layouts.set(id, l);
    }
    return l;
  }

  private describe(key: MeshVariantKey, label: string): GPURenderPipelineDescriptor {
    const stride = this.sources.vertexStride;
    const layout = this.pipelineLayout(key);
    const primitive: GPUPrimitiveState = { topology: 'triangle-list', cullMode: key.cull, frontFace: 'ccw' };
    const multisample: GPUMultisampleState = { count: key.sampleCount };
    if (key.pass === 'main') {
      const module = this.module('mesh');
      const blend = BLEND_STATES[key.blend];
      const targets: GPUColorTargetState[] = key.colorFormat ? [{ format: key.colorFormat, ...(blend ? { blend } : {}) }] : [];
      // Blended surfaces leave the motion of what's behind them (writeMask 0): history is reprojected by that.
      if (key.velocityFormat) targets.push({ format: key.velocityFormat, writeMask: blend ? 0 : 0xf });
      const buffers: GPUVertexBufferLayout[] = [{
        arrayStride: stride,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x3' },
          { shaderLocation: 2, offset: 24, format: 'float32x2' },
        ],
      }];
      if (key.skinned) buffers.push(skinBuffer(3));
      return {
        label,
        layout,
        vertex: { module, entryPoint: key.skinned ? 'vs_skinned' : 'vs_main', buffers },
        fragment: { module, entryPoint: fragmentEntry(key), targets },
        primitive,
        // Blended surfaces don't hide what's behind them: they're drawn sorted, after everything that writes depth.
        depthStencil: { format: key.depthFormat, depthWriteEnabled: !blend, depthCompare: key.depthCompare },
        multisample,
      };
    }
    // The opaque shadow variant reads positions only and has no fragment stage. The alpha test needs UVs in, so it's
    // another entry point (an override can't change an entry point's inputs), with a fragment stage that discards.
    const module = this.module('shadow');
    const attributes: GPUVertexAttribute[] = [{ shaderLocation: 0, offset: 0, format: 'float32x3' }];
    if (key.alphaTest) attributes.push({ shaderLocation: 1, offset: 24, format: 'float32x2' });
    const buffers: GPUVertexBufferLayout[] = [{ arrayStride: stride, attributes }];
    if (key.skinned) buffers.push(skinBuffer(2));
    const entryPoint = key.alphaTest ? (key.skinned ? 'vs_alpha_skinned' : 'vs_alpha') : key.skinned ? 'vs_skinned' : 'vs_main';
    return {
      label,
      layout,
      vertex: { module, entryPoint, buffers },
      ...(key.alphaTest ? { fragment: { module, entryPoint: 'fs_alpha', targets: [] } } : {}),
      primitive,
      depthStencil: { format: key.depthFormat, depthWriteEnabled: true, depthCompare: key.depthCompare, depthBias: 2, depthBiasSlopeScale: 2.5 },
      multisample,
    };
  }
}
