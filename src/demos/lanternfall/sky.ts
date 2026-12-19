import type { HdrImage } from '../../engine/loaders/hdr';
import { seeded } from '../arcade/shared';

// Lanternfall's night sky: an HDR panorama (assets/sky/Night.hdr) with the dusk gradient the gradient sky used, a few
// thousand seeded stars and a moon far brighter than white, so it glows (bloom) and lights the valley a little
// (image-based lighting) where the moon light's shadows don't reach. The moon light points away from it (MOON_DIR).

export const SKY_WIDTH = 2048;
export const SKY_HEIGHT = 1024;
/** Toward the moon (unit): the moon light shines the other way. */
export const MOON_DIR: [number, number, number] = normalize([-0.35, 0.55, 0.75]);

const TOP = [0.004, 0.006, 0.02], HORIZON = [0.03, 0.035, 0.07], GROUND = [0.01, 0.01, 0.012];
/** The moon's disc: its angular radius and radiance (linear; white is 1). */
const MOON_RADIUS = (1.1 * Math.PI) / 180;
const MOON = [26, 27, 30];

function normalize(v: number[]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The direction of texel (x, y)'s center, as the sky shader maps panoramas (u along atan2(x, −z), v down from +y). */
export function texelDirection(x: number, y: number): [number, number, number] {
  const phi = ((x + 0.5) / SKY_WIDTH - 0.5) * 2 * Math.PI, theta = ((y + 0.5) / SKY_HEIGHT) * Math.PI;
  return [Math.sin(theta) * Math.sin(phi), Math.cos(theta), -Math.sin(theta) * Math.cos(phi)];
}

/** The panorama, deterministically. */
export function nightPanorama(): HdrImage {
  const w = SKY_WIDTH, h = SKY_HEIGHT;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = texelDirection(x, y);
      // The gradient sky's own formula (skyRadiance() in common.wgsl), so the change of sky keeps the night's colors.
      const up = mix(HORIZON, TOP, Math.pow(Math.max(0, d[1]), 0.5));
      const down = mix(HORIZON, GROUND, Math.pow(Math.max(0, -d[1]), 0.35));
      const c = mix(down, up, smoothstep(-0.015, 0.015, d[1]));
      // The moon's halo: a tight glow and a wide, faint one.
      const angle = Math.acos(Math.min(1, d[0] * MOON_DIR[0] + d[1] * MOON_DIR[1] + d[2] * MOON_DIR[2]));
      const halo = 0.5 * Math.exp(-angle / 0.03) + 0.025 * Math.exp(-angle / 0.35);
      const disc = smoothstep(MOON_RADIUS, MOON_RADIUS * 0.85, angle);
      const o = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) data[o + k] = c[k] + halo * [0.55, 0.65, 1][k] + disc * MOON[k];
      data[o + 3] = 1;
    }
  }
  // Stars: single texels above the horizon, fewer and fainter low down, none in the moon's glare.
  const random = seeded(23);
  for (let n = 0; n < 6000; n++) {
    const x = Math.floor(random() * w), y = Math.floor(random() * h * 0.5);
    const d = texelDirection(x, y);
    const glare = d[0] * MOON_DIR[0] + d[1] * MOON_DIR[1] + d[2] * MOON_DIR[2];
    if (d[1] < 0.05 || glare > Math.cos(0.25)) continue;
    // Mostly faint: a texel covers a few pixels on screen, so a bright one reads as a blob rather than a point.
    const b = 0.006 + 0.2 * random() ** 8;
    const tint = random();
    const o = (y * w + x) * 4;
    data[o] += b * (0.85 + 0.25 * tint);
    data[o + 1] += b * 0.95;
    data[o + 2] += b * (1.15 - 0.25 * tint);
  }
  return { width: w, height: h, data };
}
