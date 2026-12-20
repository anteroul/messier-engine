import { Component } from './component';
import type { Texture } from './material';
import { quality } from './quality';
import type { Vec2, Vec3, Vec4 } from './math';
import type { Scene } from './scene';

// Particle systems: the component holds the emitter's settings and decides when and how many particles to spawn; the
// particles themselves live on the GPU (particleRenderer.ts), simulated and drawn by the renderer, so a system costs
// the CPU the same for ten particles or ten thousand. They're visual only: scripts can't read particle positions.
//
// Each frame `updateParticles()` advances every live system by the frame's time (game time in Play, real time in the
// editor, which previews every system) and queues a step for the renderer: how long it was and how many particles
// it spawned. The renderer runs the steps it finds, in order, when it next draws the scene.

export type ParticleShape = 'point' | 'sphere' | 'hemisphere' | 'cone' | 'box';
export const PARTICLE_SHAPES: readonly ParticleShape[] = ['point', 'sphere', 'hemisphere', 'cone', 'box'];
export const PARTICLE_SHAPE_INDEX: Record<ParticleShape, number> = { point: 0, sphere: 1, hemisphere: 2, cone: 3, box: 4 };

/** How particles mix with what's behind them: added light (fire, sparks, magic) or covering it by their alpha (smoke, dust). */
export type ParticleBlend = 'additive' | 'alpha';
export const PARTICLE_BLENDS: readonly ParticleBlend[] = ['additive', 'alpha'];

/** `world`: particles stay where they were emitted (trails, smoke); `local`: they move with the object (an aura). */
export type ParticleSpace = 'world' | 'local';
export const PARTICLE_SPACES: readonly ParticleSpace[] = ['world', 'local'];

/** Settings saved with a scene (the texture is saved as a ref). Keep in sync with clone(). */
export const PARTICLE_FIELDS = [
  'playOnStart', 'looping', 'duration', 'rate', 'burst', 'maxParticles',
  'lifetime', 'speed', 'size', 'endSize', 'rotation', 'spin',
  'color', 'color2', 'endColor', 'intensity',
  'gravity', 'drag', 'noise', 'noiseScale',
  'shape', 'radius', 'angle', 'box', 'stretch', 'blend', 'space',
] as const;

/** At most this many particles per system (a GPU buffer of 64 bytes each). */
export const MAX_PARTICLES = 100_000;

/**
 * What the renderer simulates next: `dt` seconds, with `spawn` particles emitted over them (by the rate: spread along
 * the emitter's path) and `burst` emitted at once at its end (bursts and `emit()`: where the emitter is now).
 */
export interface ParticleStep {
  dt: number;
  spawn: number;
  burst: number;
}

/** Steps kept for a renderer that hasn't drawn the scene for a while (a hidden view, a headless run). */
const MAX_PENDING_SECONDS = 2;
const MAX_PENDING_STEPS = 240;

type ParticleInit = Partial<Pick<ParticleSystem, (typeof PARTICLE_FIELDS)[number] | 'texture'>>;

/**
 * Emits particles from its object: camera-facing sprites that fly out, fall, slow down, swirl, grow or shrink and fade
 * from one color to another over their lifetime. Shapes emit around the object's local +Y (a cone sprays upward).
 * Plays by itself when the scene starts (`playOnStart`); scripts call `play()`, `stop()`, `emit(count)` and `clear()`.
 */
export class ParticleSystem extends Component {
  /** Starts emitting whenever it becomes live in a running scene: when Play starts, or when its object is activated. */
  playOnStart = true;
  /** Starts over at the end of each cycle; otherwise it stops emitting after `duration` (the particles live on). */
  looping = true;
  /** Seconds a cycle lasts. */
  duration = 5;
  /** Particles emitted per second. */
  rate = 40;
  /** Particles emitted at once when a cycle starts. */
  burst = 0;
  /** The most alive at once: past it, new particles take the oldest ones' places. */
  maxParticles = 1000;
  /** Seconds a particle lives: a random value between the two. */
  lifetime: Vec2 = [0.8, 1.6];
  /** Speed it starts with (meters per second), between the two. */
  speed: Vec2 = [2, 3.5];
  /** Size it starts with (meters across), between the two. */
  size: Vec2 = [0.08, 0.16];
  /** Its size at the end of its life, times its start size. */
  endSize = 1;
  /** Starting rotation (degrees), between the two. */
  rotation: Vec2 = [0, 0];
  /** Spin (degrees per second), between the two. */
  spin: Vec2 = [0, 0];
  /** Starting color, linear RGBA: random between `color` and `color2`. */
  color: Vec4 = [1, 0.85, 0.5, 1];
  color2: Vec4 = [1, 0.6, 0.25, 1];
  /** The color every particle fades to by the end of its life. */
  endColor: Vec4 = [1, 0.25, 0.05, 0];
  /** Brightness: past 1 it glows with bloom. */
  intensity = 2;
  /** Gravity, times the scene's: 1 falls like a stone, a little below 0 rises (smoke). */
  gravity = 0.5;
  /** How fast particles slow down, per second. */
  drag = 0;
  /** Turbulence: how hard a swirling field pushes particles (m/s²). */
  noise = 0;
  /** Size of the swirls (meters). */
  noiseScale = 1;
  /** Where particles start and which way they go: around the object's local +Y. */
  shape: ParticleShape = 'cone';
  /** Sphere, hemisphere and cone: the radius they start within. */
  radius = 0.2;
  /** Cone: how far directions spread from +Y (degrees). */
  angle = 20;
  /** Box: its size (particles start inside it and head up +Y). */
  box: Vec3 = [1, 1, 1];
  /** Stretches particles along their motion, by seconds of travel (sparks, rain). 0 keeps them round. */
  stretch = 0;
  blend: ParticleBlend = 'additive';
  /** An image for every particle, times its color (null: a soft round dot). */
  texture: Texture | null = null;
  space: ParticleSpace = 'world';

  _playing = false;
  _autoplayed = false;
  /** Seconds into the cycle. */
  _cycle = 0;
  /** Particles owed by the rate, less than one. */
  _carry = 0;
  /** Kill every particle before the next step. */
  _clear = false;
  /** Steps since the renderer last simulated, oldest first. */
  _steps: ParticleStep[] = [];
  /** When recent particles spawned (`_clock` time) and how many, for `particleCount`. */
  _batches: [time: number, count: number][] = [];
  _clock = 0;
  /** Editor preview: seconds since a one-shot finished, before it plays again (the first preview starts at once). */
  _idle = 1;

  constructor(init: ParticleInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** Whether it's emitting (a one-shot stops after `duration`; its particles may still be alive). */
  get isPlaying(): boolean {
    return this._playing;
  }

  /** At most this many particles are alive: those spawned less than `lifetime[1]` seconds ago, up to `maxParticles`. */
  get particleCount(): number {
    this.prune();
    let n = 0;
    for (const [, count] of this._batches) n += count;
    return Math.min(n, this.capacity);
  }

  /** The buffer size the renderer allocates. */
  get capacity(): number {
    return Math.max(1, Math.min(MAX_PARTICLES, Math.floor(Number.isFinite(this.maxParticles) ? this.maxParticles : 1)));
  }

  /** Starts a cycle: the burst, then `rate` per second. Playing again restarts it. */
  play(): void {
    this._playing = true;
    this._cycle = 0;
    this._carry = 0;
    this._idle = 0;
    this.spawn(Math.max(0, Math.floor(this.burst)));
  }

  /** Stops emitting. The particles alive live out their lives, unless `clear` takes them away too. */
  stop(clear = false): void {
    this._playing = false;
    if (clear) this.clear();
  }

  /** Emits `count` particles at once, playing or not. */
  emit(count: number): void {
    this.spawn(Math.max(0, Math.floor(count)));
  }

  /** Takes every particle away at once. */
  clear(): void {
    this._clear = true;
    this._batches.length = 0;
  }

  /** Advances the emitter by `dt` seconds (`updateParticles()` calls it). */
  _advance(dt: number): void {
    dt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    let spawn = 0, burst = 0;
    if (this._playing && dt > 0) {
      const duration = Math.max(0.05, Number.isFinite(this.duration) ? this.duration : 1);
      // The quality tier spawns fewer particles (bursts too: see spawn()).
      const rate = Math.max(0, Number.isFinite(this.rate) ? this.rate : 0) * quality.settings.particleScale;
      for (let left = dt; left > 0 && this._playing; ) {
        const step = Math.min(left, duration - this._cycle);
        this._carry += rate * step;
        this._cycle += step;
        left -= step;
        if (this._cycle >= duration - 1e-9) {
          if (this.looping) {
            this._cycle = 0;
            burst += scaled(Math.max(0, Math.floor(this.burst)));
          } else this._playing = false;
        }
      }
      const n = Math.floor(this._carry);
      this._carry -= n;
      spawn += n;
    }
    this._clock += dt;
    if (spawn + burst > 0) this._batches.push([this._clock, spawn + burst]);
    this.queue(dt, spawn, burst);
  }

  /** Takes the steps queued since the renderer last ran (and whether to clear first). */
  _takeSteps(): { steps: ParticleStep[]; clear: boolean } {
    const out = { steps: this._steps, clear: this._clear };
    this._steps = [];
    this._clear = false;
    return out;
  }

  clone(): ParticleSystem {
    const p = new ParticleSystem({
      playOnStart: this.playOnStart, looping: this.looping, duration: this.duration, rate: this.rate, burst: this.burst,
      maxParticles: this.maxParticles, lifetime: [...this.lifetime], speed: [...this.speed], size: [...this.size],
      endSize: this.endSize, rotation: [...this.rotation], spin: [...this.spin], color: [...this.color],
      color2: [...this.color2], endColor: [...this.endColor], intensity: this.intensity, gravity: this.gravity,
      drag: this.drag, noise: this.noise, noiseScale: this.noiseScale, shape: this.shape, radius: this.radius,
      angle: this.angle, box: [...this.box], stretch: this.stretch, blend: this.blend, texture: this.texture, space: this.space,
    });
    p.enabled = this.enabled;
    return p;
  }

  private spawn(count: number): void {
    count = scaled(count);
    if (count <= 0) return;
    this._batches.push([this._clock, count]);
    this.queue(0, 0, count);
  }

  private queue(dt: number, spawn: number, burst: number): void {
    const s = this._steps;
    const last = s[s.length - 1];
    // A burst without time joins the step before it (it happened at its end); a step after a burst carries it.
    if (last && (last.dt === 0 || dt === 0)) {
      last.dt += dt;
      last.spawn += spawn;
      last.burst += burst;
    } else if (dt > 0 || spawn > 0 || burst > 0) s.push({ dt, spawn, burst });
    // Nobody is drawing (a hidden view, a headless run): keep the last couple of seconds, so a screenshot taken then
    // looks as if it had been simulated all along.
    let total = 0;
    for (const x of s) total += x.dt;
    while (s.length > 1 && (s.length > MAX_PENDING_STEPS || total - s[0].dt >= MAX_PENDING_SECONDS)) total -= s.shift()!.dt;
  }

  private prune(): void {
    const life = Math.max(0, Number.isFinite(this.lifetime[1]) ? this.lifetime[1] : 0, this.lifetime[0] || 0);
    const b = this._batches;
    let i = 0;
    while (i < b.length && this._clock - b[i][0] >= life) i++;
    if (i) b.splice(0, i);
  }
}

let lastLive = new Set<ParticleSystem>();

/**
 * Advances every live particle system by `dt` (game time while the scene runs; the editor passes real time and gets
 * a preview). `Engine.step` calls it every frame; `messier run` too.
 */
export function updateParticles(scene: Scene, dt: number): void {
  const live = new Set(scene.query(ParticleSystem));
  for (const p of lastLive) if (!live.has(p)) p._autoplayed = false;
  lastLive = live;
  for (const p of live) {
    if (scene.running) {
      if (p.playOnStart && !p._autoplayed) {
        p._autoplayed = true;
        p.play();
      }
    } else if (!p._playing) {
      // The editor previews every system: a one-shot plays again a moment after its particles are gone.
      p._idle += dt;
      if (p._idle > 0.5 && p.particleCount === 0) p.play();
    }
    p._advance(dt);
  }
}

/** A burst at the quality tier's particle scale: never scaled away entirely (a single spark stays one). */
function scaled(count: number): number {
  return count > 0 ? Math.max(1, Math.round(count * quality.settings.particleScale)) : 0;
}
