// Screenshots for the command line and the MCP server: renders a scene with the engine's renderer through WebGPU
// (the Node side provides navigator.gpu, from Dawn), offscreen, and encodes a PNG. Node can't decode images, so
// textures are uploaded here: PNGs decoded by png.ts, anything else as a neutral placeholder. Engine-only.
import { Camera } from '../engine/camera';
import { TEXTURE_SLOTS, type Texture, type TextureSlot } from '../engine/material';
import { vec3, type Vec3 } from '../engine/math';
import { worldBounds } from '../engine/raycast';
import { Renderer } from '../engine/renderer';
import type { Scene } from '../engine/scene';
import { decodePNG, encodePNG, isPNG, type RGBAImage } from './png';

export interface ShotOptions {
  /** Pixels (default 1280 × 720). */
  width?: number;
  height?: number;
}

export interface Shot {
  png: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  /** What it was seen through: the scene camera's object name, or 'overview' (no camera: a view of everything). */
  view: string;
  /** Textures drawn as placeholders (not PNGs). */
  placeholders: number;
}

/**
 * What Node's createImageBitmap stand-in returns (scripts/messier.mjs installs it): the size, and the pixels when the
 * file was a PNG.
 */
export interface DecodedBitmap {
  width: number;
  height: number;
  close(): void;
  pixels: RGBAImage | null;
}

/** A createImageBitmap for Node: PNGs are decoded; other images get a 1 × 1 stand-in (placeholders when rendered). */
export async function decodeBitmap(source: Blob): Promise<DecodedBitmap> {
  const bytes = new Uint8Array(await source.arrayBuffer());
  let pixels: RGBAImage | null = null;
  if (isPNG(bytes)) {
    try {
      pixels = await decodePNG(bytes);
    } catch {
      pixels = null;
    }
  }
  return { width: pixels?.width ?? 1, height: pixels?.height ?? 1, close() {}, pixels };
}

let renderer: Promise<Renderer> | null = null;

/** One renderer per process, on a canvas that's never shown: every shot renders into a texture of its own. */
function getRenderer(): Promise<Renderer> {
  const context = { configure() {}, unconfigure() {}, getCurrentTexture: () => null };
  const canvas = { width: 1, height: 1, clientWidth: 1, clientHeight: 1, getContext: () => context };
  return (renderer ??= Renderer.create(canvas as unknown as HTMLCanvasElement).catch((err) => {
    renderer = null;
    throw err;
  }));
}

/** Renders `scene` through its active camera (or, without one, a view that frames everything) into a PNG. */
export async function screenshot(scene: Scene, opts: ShotOptions = {}): Promise<Shot> {
  const width = Math.max(16, Math.min(4096, Math.round(opts.width ?? 1280)));
  const height = Math.max(16, Math.min(4096, Math.round(opts.height ?? 720)));
  const r = await getRenderer();
  scene.updateMatrices();
  const placeholders = uploadTextures(r, scene);
  const camera = new Camera();
  let view = 'overview';
  const camObj = scene.activeCamera();
  if (camObj?.camera) {
    camObj.camera.applyTo(camera, camObj.worldMatrix);
    view = camObj.name;
  } else frame(scene, camera, width / height);
  camera.aspect = width / height;
  const rgba = await r.renderToPixels(scene, camera, width, height, { grid: false });
  // The canvas format has no alpha to speak of: make the image opaque.
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return { png: await encodePNG(width, height, rgba), width, height, view, placeholders };
}

/** Points `camera` at everything in the scene from a three-quarter view above. */
function frame(scene: Scene, camera: Camera, aspect: number): void {
  let min: Vec3 | null = null, max: Vec3 | null = null;
  for (const o of scene.root.children) {
    if (!o.activeInHierarchy) continue;
    const b = worldBounds(o);
    if (!b) continue;
    min = min ? vec3.min(min, b.min) : b.min;
    max = max ? vec3.max(max, b.max) : b.max;
  }
  const center: Vec3 = min && max ? vec3.scale(vec3.add(min, max), 0.5) : [0, 0, 0];
  const radius = min && max ? Math.max(0.5, vec3.length(vec3.sub(max, min)) / 2) : 3;
  camera.fovDeg = 45;
  const fit = Math.min(camera.fovDeg, camera.fovDeg * aspect) / 2;
  const distance = radius / Math.sin((fit * Math.PI) / 180);
  camera.target = center;
  camera.position = vec3.addScaled(center, vec3.normalize([1, 0.8, 1.4]), distance);
  camera.near = Math.max(0.01, distance - radius * 2);
  camera.far = distance + radius * 4;
}

/**
 * Gives every texture the scene draws (materials and the sky) its GPU copies, from decoded PNG pixels or a neutral
 * placeholder (white; a flat normal for normal maps), so the renderer never tries to upload a bitmap Node doesn't
 * have. Returns how many are placeholders.
 */
function uploadTextures(r: Renderer, scene: Scene): number {
  const slots = new Map<Texture, TextureSlot | 'sky'>();
  scene.traverse((o) => {
    const m = o.material;
    if (m) for (const slot of TEXTURE_SLOTS) if (m[slot] && !slots.has(m[slot]!)) slots.set(m[slot]!, slot);
  });
  if (scene.sky.texture) slots.set(scene.sky.texture, 'sky');
  let placeholders = 0;
  for (const [tex, slot] of slots) {
    // HDR images (.hdr panoramas) and KTX2 textures have their pixels already: the renderer uploads them itself.
    if ((tex.gpu && tex.gpuLinear) || tex.hdr || tex.compressed) continue;
    const pixels = (tex.source as unknown as Partial<DecodedBitmap>).pixels ?? null;
    if (!pixels) placeholders++;
    const image: RGBAImage = pixels ?? { width: 1, height: 1, data: new Uint8Array(slot === 'normalTexture' ? [128, 128, 255, 255] : [255, 255, 255, 255]) };
    tex.gpu ??= upload(r.device, image, 'rgba8unorm-srgb', tex.name);
    tex.gpuLinear ??= upload(r.device, image, 'rgba8unorm', `${tex.name} (linear)`);
  }
  return placeholders;
}

function upload(device: GPUDevice, image: RGBAImage, format: GPUTextureFormat, label: string): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [image.width, image.height],
    format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, image.data, { bytesPerRow: image.width * 4 }, [image.width, image.height]);
  return texture;
}
