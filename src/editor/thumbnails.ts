import {
  Camera,
  GameObject,
  Light,
  Scene,
  channelWidth,
  instantiatePrefab,
  quat,
  sampleChannel,
  vec3,
  worldBounds,
  type AnimationClip,
  type Asset,
  type AudioClip,
  type Texture,
} from '../engine';
import type { Editor } from './editor';
import { kindOf } from './project';

/** Pixel size thumbnails are made at (square), enough for the largest icons on a 2x display. */
const SIZE = 192;
/** Where the camera looks from, toward the model: a three-quarter view from above, like most asset browsers. */
const VIEW_DIR = vec3.normalize([1, 0.75, 1.25]);
const FOV = 30;

interface Entry {
  /** What the thumbnail was made from (the loaded model, texture, clip or prefab file): a new one makes it stale. */
  source: object;
  url: string | null;
  /** The theme a drawing (waveform, curves) was made in; null for renders and images, which look the same in any. */
  theme: string | null;
}

/** Sounds and animation clips are drawn in the theme's colors, so they're redrawn when it changes. */
const THEMED: ReadonlySet<string> = new Set(['sound', 'animation']);
const currentTheme = () => document.documentElement.dataset.theme ?? 'dark';

/** A color from the editor's palette (editor.css), as the current theme sets it. */
function themeColor(variable: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(variable).trim() || '#888';
}

/**
 * Preview images of assets for the Assets panel: models and prefabs rendered by the engine's renderer (offscreen, on a
 * transparent background), images scaled down, sounds as their waveform, animation clips as their curves. Made one at
 * a time between frames and kept until what they show is reloaded. Other files have none (the panel shows a glyph).
 */
export class Thumbnails {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: { asset: Asset; source: object; theme: string | null }[] = [];
  private busy = false;
  /** Called when a thumbnail is ready (or failed), to redraw the panel. */
  onChange: (() => void) | null = null;

  constructor(private readonly editor: Editor) {
    // The theme changed (Preferences, or the system's when following it): the panel asks again and gets redrawings.
    new MutationObserver(() => this.onChange?.()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  /** The thumbnail's URL, or null while it's being made, when there is none, or before the asset has loaded. */
  get(asset: Asset): string | null {
    const source = this.sourceOf(asset);
    if (!source) return null;
    const e = this.entries.get(asset.id);
    const theme = THEMED.has(kindOf(asset)) ? currentTheme() : null;
    if (e && e.source === source && e.theme === theme) return e.url;
    if (!this.queue.some((q) => q.asset.id === asset.id && q.source === source && q.theme === theme)) {
      this.queue.push({ asset, source, theme });
      this.pump();
    }
    return e?.url ?? null;
  }

  /** Drops thumbnails of assets that are gone. */
  retain(assets: readonly Asset[]): void {
    const ids = new Set(assets.map((a) => a.id));
    for (const id of this.entries.keys()) if (!ids.has(id)) this.entries.delete(id);
  }

  private sourceOf(asset: Asset): object | null {
    const pm = this.editor.project;
    switch (kindOf(asset)) {
      case 'model':
        return pm.prefabs.model(asset.id);
      case 'prefab':
        return asset.files[0]?.bytes ?? null;
      case 'image':
        return pm.texture(asset.id);
      case 'sound':
        return pm.audioClip(asset.id);
      case 'animation':
        return pm.animationClip(asset.id);
      default:
        return null;
    }
  }

  private pump(): void {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    // Between frames, so a thumbnail never lands in the middle of the editor's own.
    requestAnimationFrame(async () => {
      const { asset, source, theme } = this.queue.shift()!;
      let url: string | null = null;
      try {
        url = await this.make(asset, source);
      } catch (err) {
        console.warn(`No thumbnail for ${asset.name}: ${(err as Error).message}`);
      }
      // A prefab whose models haven't loaded yet renders empty: try again when the panel next asks.
      if (url || kindOf(asset) !== 'prefab') this.entries.set(asset.id, { source, url, theme });
      this.busy = false;
      this.onChange?.();
      this.pump();
    });
  }

  private async make(asset: Asset, source: object): Promise<string | null> {
    switch (kindOf(asset)) {
      case 'model':
        return this.renderObject(() => (source as GameObject).clone());
      case 'prefab':
        return this.renderObject((scene) => instantiatePrefab(asset.id, scene, this.editor.project.prefabs));
      case 'image':
        return imageThumbnail(source as Texture);
      case 'sound':
        return waveformThumbnail(source as AudioClip);
      case 'animation':
        return curvesThumbnail(source as AnimationClip);
      default:
        return null;
    }
  }

  /**
   * Renders an object in a scene of its own, lit by a key light, framed by its bounds. Rendered twice, over black and
   * over white: where the two differ is how much background shows through, which gives the image its alpha.
   */
  private async renderObject(build: (scene: Scene) => GameObject | null): Promise<string | null> {
    const scene = new Scene(this.editor.scene.scripts);
    const obj = build(scene);
    if (!obj) return null;
    scene.add(obj);
    scene.updateMatrices();
    const bounds = worldBounds(obj);
    if (!bounds) return null;
    const sun = new GameObject('Sun');
    sun.light = new Light('directional', [1, 0.97, 0.92], 2.6);
    sun.transform.rotation = quat.lookRotation(vec3.normalize([-0.6, -1, -0.35]));
    scene.add(sun);
    scene.ambientColor = [0.75, 0.8, 0.9];
    scene.ambientIntensity = 0.55;
    scene.updateMatrices();

    const center = vec3.scale(vec3.add(bounds.min, bounds.max), 0.5);
    const radius = Math.max(1e-3, vec3.length(vec3.sub(bounds.max, bounds.min)) / 2);
    const distance = radius / Math.sin(((FOV / 2) * Math.PI) / 180);
    const camera = new Camera();
    camera.fovDeg = FOV;
    camera.target = center;
    camera.position = vec3.addScaled(center, VIEW_DIR, distance);
    camera.near = Math.max(1e-3, distance - radius * 1.5);
    camera.far = distance + radius * 1.5;

    const renderer = this.editor.engine.renderer;
    const options = { grid: false, screen2D: false };
    scene.background = [0, 0, 0];
    const black = await renderer.renderToPixels(scene, camera, SIZE, SIZE, options);
    scene.background = [1, 1, 1];
    const white = await renderer.renderToPixels(scene, camera, SIZE, SIZE, options);
    const out = new ImageData(SIZE, SIZE);
    const px = out.data;
    for (let i = 0; i < px.length; i += 4) {
      // Over black: color × alpha. Over white: color × alpha + (1 − alpha), in every channel.
      const shown = (white[i] - black[i] + (white[i + 1] - black[i + 1]) + (white[i + 2] - black[i + 2])) / 3;
      const alpha = Math.max(0, Math.min(255, 255 - shown));
      px[i + 3] = alpha;
      if (alpha > 0) for (let c = 0; c < 3; c++) px[i + c] = (black[i + c] * 255) / alpha;
    }
    return canvasURL(SIZE, SIZE, (ctx) => ctx.putImageData(out, 0, 0));
  }
}

function canvasURL(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void): string | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  draw(ctx);
  return canvas.toDataURL('image/png');
}

/** The image scaled to fit, keeping its aspect ratio. */
function imageThumbnail(texture: Texture): string | null {
  const { width, height } = texture.source;
  const scale = Math.min(1, SIZE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  return canvasURL(w, h, (ctx) => {
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(texture.source, 0, 0, w, h);
  });
}

/** The sound's loudest peaks across its length, mirrored around the middle. */
function waveformThumbnail(clip: AudioClip): string | null {
  // A streamed clip has no samples to draw: the list shows the note glyph.
  if (clip.streamed) return null;
  const w = SIZE, h = Math.round(SIZE / 2);
  const samples = clip.channels[0];
  return canvasURL(w, h, (ctx) => {
    ctx.fillStyle = themeColor('--icon-sound');
    const per = Math.max(1, Math.floor(samples.length / w));
    for (let x = 0; x < w; x++) {
      let peak = 0;
      for (const ch of clip.channels) {
        for (let i = x * per, end = Math.min(ch.length, i + per); i < end; i++) peak = Math.max(peak, Math.abs(ch[i]));
      }
      const bar = Math.max(1, Math.min(1, peak) * (h - 2));
      ctx.fillRect(x, (h - bar) / 2, 1, bar);
    }
  });
}

/** Curve colors by component: x, y, z as the editor's axes, then w. */
const CURVE_COLORS = ['--x', '--y', '--z', '--icon-image'];
/** More curves than this are a tangle at thumbnail size. */
const MAX_CURVES = 16;

/**
 * Every animated value of the clip over its length, each scaled to the height on its own (so small motions show),
 * with the clip's events as ticks along the top. Values that never change are left out.
 */
function curvesThumbnail(clip: AnimationClip): string | null {
  const w = SIZE, h = Math.round(SIZE * 0.75), pad = 10;
  const samples = w - pad * 2;
  const curves: { color: string; values: Float32Array }[] = [];
  for (const channel of clip.channels) {
    const n = channelWidth(channel);
    const series = Array.from({ length: n }, () => new Float32Array(samples));
    const out = new Array<number>(n).fill(0);
    for (let i = 0; i < samples; i++) {
      sampleChannel(channel, (clip.duration * i) / Math.max(1, samples - 1), out);
      for (let c = 0; c < n; c++) series[c][i] = out[c];
    }
    series.forEach((values, c) => {
      if (curves.length < MAX_CURVES && Math.max(...values) - Math.min(...values) > 1e-4) {
        curves.push({ color: themeColor(CURVE_COLORS[c % CURVE_COLORS.length]), values });
      }
    });
  }
  if (!curves.length && !clip.events.length) return null;
  return canvasURL(w, h, (ctx) => {
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.globalAlpha = 0.9;
    for (const { color, values } of curves) {
      let min = Infinity, max = -Infinity;
      for (const v of values) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      ctx.strokeStyle = color;
      ctx.beginPath();
      values.forEach((v, i) => {
        const y = h - pad - ((v - min) / (max - min)) * (h - pad * 2);
        if (i === 0) ctx.moveTo(pad + i, y);
        else ctx.lineTo(pad + i, y);
      });
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = themeColor('--anim');
    for (const e of clip.events) {
      const x = pad + (clip.duration > 0 ? (e.time / clip.duration) * (samples - 1) : 0);
      ctx.beginPath();
      ctx.moveTo(x - 4, 0);
      ctx.lineTo(x + 4, 0);
      ctx.lineTo(x, 6);
      ctx.fill();
    }
  });
}
