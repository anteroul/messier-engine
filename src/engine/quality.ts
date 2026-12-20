// Quality tiers: how much rendering work a frame may cost, so one project runs on a phone and looks its best on a
// desktop. A tier scales the scene's own settings down (resolution, shadows, lights, levels of detail, particles,
// bloom); it never changes what's saved with the scene. `auto` picks a tier from the device and then follows the frame
// rate. No GPU or DOM here: the renderer and the particle systems read `quality.settings` each frame.

import { MAX_LOCAL_SHADOW_LAYERS, MAX_SHADOW_CASCADES } from './shadows';
import { Signal } from './signal';

export type QualityTier = 'low' | 'medium' | 'high';
/** A tier, or `auto`: the device's tier to start with, then lower or higher as the frame rate asks. */
export type QualityLevel = QualityTier | 'auto';
export const QUALITY_TIERS: readonly QualityTier[] = ['low', 'medium', 'high'];
export const QUALITY_LEVELS: readonly QualityLevel[] = ['auto', 'low', 'medium', 'high'];

export interface QualitySettings {
  /** The canvas's resolution as a share of its device pixels (which are capped at 2 per CSS pixel). */
  readonly renderScale: number;
  /** Texels along a side of each directional shadow cascade. */
  readonly shadowMapSize: number;
  /** At most this many cascades, whatever the scene asks for. */
  readonly shadowCascades: number;
  /** Texels along a side of each point and spot light shadow layer. */
  readonly localShadowMapSize: number;
  /** Point and spot shadow layers (a spot light takes one, a point light six). */
  readonly localShadowLayers: number;
  /** At most this many lights per frame (the renderer's own limit applies too); the least relevant go first. */
  readonly maxLights: number;
  /** Multiplies an object's size on screen when levels of detail are picked: below 1, coarser levels come nearer. */
  readonly lodBias: number;
  /** Multiplies how many particles emitters spawn. */
  readonly particleScale: number;
  /** Whether the scene's bloom is drawn. */
  readonly bloom: boolean;
}

/** `high` is the renderer as it is without tiers, so a scene looks the same as before at it. */
export const QUALITY_PRESETS: Readonly<Record<QualityTier, QualitySettings>> = {
  low: {
    renderScale: 0.5, shadowMapSize: 1024, shadowCascades: 2, localShadowMapSize: 512, localShadowLayers: 6,
    maxLights: 256, lodBias: 0.5, particleScale: 0.35, bloom: false,
  },
  medium: {
    renderScale: 0.75, shadowMapSize: 1536, shadowCascades: 3, localShadowMapSize: 768, localShadowLayers: MAX_LOCAL_SHADOW_LAYERS,
    maxLights: 1024, lodBias: 0.75, particleScale: 0.6, bloom: true,
  },
  high: {
    renderScale: 1, shadowMapSize: 2048, shadowCascades: MAX_SHADOW_CASCADES, localShadowMapSize: 1024, localShadowLayers: MAX_LOCAL_SHADOW_LAYERS,
    maxLights: Infinity, lodBias: 1, particleScale: 1, bloom: true,
  },
};

export function isQualityLevel(v: unknown): v is QualityLevel {
  return typeof v === 'string' && (QUALITY_LEVELS as readonly string[]).includes(v);
}

/** project.json's `quality`: a level, or `auto` (the default) for anything else, with a warning when it's set. */
export function readQualityLevel(v: unknown, warnings?: string[]): QualityLevel {
  if (isQualityLevel(v)) return v;
  if (v !== undefined) warnings?.push(`Unknown quality level ${JSON.stringify(v)}: using auto.`);
  return 'auto';
}

/** What `auto` starts from: the host's guess at the device. */
export interface QualityDevice {
  /** WebGPU draws on the CPU (gpuAdapter.ts). */
  software?: boolean;
  /** A phone or tablet. */
  mobile?: boolean;
}

/** The tier `auto` starts at on a device. */
export function startingTier(device: QualityDevice): QualityTier {
  return device.software ? 'low' : device.mobile ? 'medium' : 'high';
}

// The governor. It only sees frame times, and a display's refresh rate caps them, so headroom never shows: it steps
// down when frames are slow over a window, and tries a tier up again after a stretch of full-speed frames. A tier it
// had to leave is retried later each time (backoff), so a device on the edge doesn't flip back and forth.
/** Seconds of frames judged together. */
const WINDOW = 2;
/** Below this average frame rate, step down. */
const SLOW_FPS = 50;
/** At or above this average frame rate, the window counts toward stepping up. */
const FAST_FPS = 57;
/** Seconds of fast windows before trying the next tier up; doubled for each time that tier was left. */
const UP_AFTER = 10;
/** Seconds after a change that aren't judged (new shadow maps, pipelines and buffers make the first frames slow). */
const SETTLE = 1;
/** A frame longer than this is a hitch (loading, a hidden tab), not a frame rate: it starts the window over. */
const HITCH = 0.25;

/** The quality the renderer draws at: a level the game or host sets, and the tier in use. */
export class Quality {
  /** Emitted when the tier in use changes. */
  readonly changed = new Signal();
  private _level: QualityLevel = 'high';
  private _tier: QualityTier = 'high';
  private _device: QualityDevice = {};
  // The governor's state.
  private _settle = SETTLE;
  private _windowTime = 0;
  private _windowFrames = 0;
  private _fastTime = 0;
  private readonly _left: Record<QualityTier, number> = { low: 0, medium: 0, high: 0 };

  /** What was asked for: a tier, or `auto`. */
  get level(): QualityLevel {
    return this._level;
  }

  /** The tier in use (with `auto`, the one the frame rate settled on). */
  get current(): QualityTier {
    return this._tier;
  }

  get settings(): QualitySettings {
    return QUALITY_PRESETS[this._tier];
  }

  /** Sets the level; `auto` starts over from the device's tier. Unknown values are ignored. */
  set(level: QualityLevel): void {
    if (!isQualityLevel(level)) return;
    this._level = level;
    for (const t of QUALITY_TIERS) this._left[t] = 0;
    this.use(level === 'auto' ? startingTier(this._device) : level);
  }

  /** The host's description of the device, for `auto` (the renderer reports a software adapter). */
  setDevice(device: QualityDevice): void {
    this._device = { ...this._device, ...device };
    if (this._level === 'auto') this.set('auto');
  }

  /** A rendered frame took `seconds` (real time): `auto` follows the frame rate. */
  frame(seconds: number): void {
    if (this._level !== 'auto' || !(seconds > 0)) return;
    if (seconds > HITCH) {
      this._windowTime = this._windowFrames = 0;
      return;
    }
    if (this._settle > 0) {
      this._settle -= seconds;
      return;
    }
    this._windowTime += seconds;
    this._windowFrames++;
    if (this._windowTime < WINDOW) return;
    const fps = this._windowFrames / this._windowTime;
    const time = this._windowTime;
    this._windowTime = this._windowFrames = 0;
    const i = QUALITY_TIERS.indexOf(this._tier);
    if (fps < SLOW_FPS) {
      if (i > 0) {
        this._left[this._tier]++;
        this.use(QUALITY_TIERS[i - 1]);
      }
      return;
    }
    if (fps < FAST_FPS || i === QUALITY_TIERS.length - 1) {
      this._fastTime = 0;
      return;
    }
    this._fastTime += time;
    const up = QUALITY_TIERS[i + 1];
    if (this._fastTime >= UP_AFTER * 2 ** this._left[up]) this.use(up);
  }

  private use(tier: QualityTier): void {
    this._settle = SETTLE;
    this._windowTime = this._windowFrames = this._fastTime = 0;
    if (tier === this._tier) return;
    this._tier = tier;
    this.changed.emit();
  }
}

/** The engine's quality: `high` until the host or the game sets it (the player sets the project's). */
export const quality = new Quality();
