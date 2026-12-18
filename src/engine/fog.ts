import type { Vec3 } from './math';

/** Fields saved with a scene. Keep in sync with copyFrom(). */
export const FOG_FIELDS = ['density', 'color', 'start', 'heightFalloff', 'height', 'sky'] as const;

/**
 * The scene's fog: light from surfaces fades into `color` with distance, so far slopes read as far. Applied by each
 * shader as it draws (meshes, terrain, foliage, particles, the sky), so blended surfaces fade by their own distance.
 * `density` 0 turns it off.
 */
export class Fog {
  /** How thick the fog is: the fraction of light lost per meter, roughly (exponential). 0 turns fog off. */
  density = 0;
  /** What it fades into (linear, lit by nothing: it's tone mapped like a light). */
  color: Vec3 = [0.5, 0.6, 0.7];
  /** Meters from the camera before fog begins. */
  start = 0;
  /** How fast it thins with height, per meter above `height`: 0 is the same everywhere, 0.05 lies in valleys. */
  heightFalloff = 0;
  /** Where the fog is as thick as `density` (with a height falloff, thicker below and thinner above). */
  height = 0;
  /** 0…1: how much of the fog covers the sky (gradient and image skies; a flat-color background isn't fogged). */
  sky = 1;

  copyFrom(o: Fog): this {
    this.density = o.density;
    this.color = [...o.color];
    this.start = o.start;
    this.heightFalloff = o.heightFalloff;
    this.height = o.height;
    this.sky = o.sky;
    return this;
  }

  /**
   * How much of a surface's light the fog replaces (0…1) for a point `distance` meters from a camera at height
   * `cameraY`, seen along a unit direction whose y is `dirY`. The CPU twin of `fogFactor()` in common.wgsl.
   */
  amount(cameraY: number, dirY: number, distance: number): number {
    if (this.density <= 0 || distance <= this.start) return 0;
    const s0 = Math.max(0, this.start), k = this.heightFalloff * dirY;
    const base = this.density * Math.exp(Math.min(80, -this.heightFalloff * (cameraY - this.height)));
    const depth = Math.abs(k) < 1e-5 ? base * (distance - s0) : (base * (Math.exp(Math.min(80, -k * s0)) - Math.exp(Math.min(80, -k * distance)))) / k;
    return 1 - Math.exp(-Math.max(0, depth));
  }
}
