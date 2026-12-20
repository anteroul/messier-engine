import { check, eq } from './harness';
import { QUALITY_PRESETS, QUALITY_TIERS, Quality, quality, readQualityLevel, startingTier } from '@root/src/engine/quality.ts';
import { ParticleSystem, type ParticleStep } from '@root/src/engine/particles.ts';

// Quality tiers: the presets, `auto`'s start by device, and its governor fed scripted frame times.

/** Feeds `seconds` of frames at `fps`. */
function run(q: Quality, fps: number, seconds: number): void {
  for (let t = 0; t < seconds; t += 1 / fps) q.frame(1 / fps);
}

// ---- presets
{
  const ordered = (key: 'renderScale' | 'shadowMapSize' | 'maxLights' | 'lodBias' | 'particleScale') =>
    QUALITY_TIERS.every((t, i) => i === 0 || QUALITY_PRESETS[t][key] >= QUALITY_PRESETS[QUALITY_TIERS[i - 1]][key]);
  check('every setting grows from low to high', (['renderScale', 'shadowMapSize', 'maxLights', 'lodBias', 'particleScale'] as const).every(ordered));
  const high = QUALITY_PRESETS.high;
  check('high is the renderer without tiers', high.renderScale === 1 && high.shadowMapSize === 2048 && high.localShadowMapSize === 1024
    && high.lodBias === 1 && high.particleScale === 1 && high.bloom && high.maxLights === Infinity);
  eq('the engine starts at high', [quality.level, quality.current], ['high', 'high']);
}

// ---- levels and the device
{
  const q = new Quality();
  let changes = 0;
  q.changed.connect(() => changes++);
  q.set('low');
  eq('a tier is used as is', [q.level, q.current, q.settings.renderScale], ['low', 'low', QUALITY_PRESETS.low.renderScale]);
  q.set('nonsense' as never);
  eq('unknown levels are ignored', q.level, 'low');
  run(q, 20, 30);
  eq('a fixed tier ignores the frame rate', q.current, 'low');
  eq('starting tiers', [startingTier({}), startingTier({ mobile: true }), startingTier({ software: true, mobile: true })], ['high', 'medium', 'low']);
  q.setDevice({ mobile: true });
  q.set('auto');
  eq('auto starts at the device\'s tier', q.current, 'medium');
  q.setDevice({ software: true });
  eq('a new device description restarts auto', q.current, 'low');
  eq('changed fires per tier change', changes, 3);
}

// ---- the governor
{
  /** Seconds of frames at `fps` until the tier changes (Infinity: not within `max`). */
  const until = (q: Quality, fps: number, max: number) => {
    const tier = q.current;
    for (let t = 0; t < max; t += 1 / fps) {
      q.frame(1 / fps);
      if (q.current !== tier) return t + 1 / fps;
    }
    return Infinity;
  };
  const q = new Quality();
  q.set('auto');
  eq('full speed at high stays high', until(q, 60, 20), Infinity);
  // A window may have started at full speed: the next one is all slow.
  const down = until(q, 40, 10);
  check('slow frames step down within two windows', down <= 4.05 && q.current === 'medium', `${down} s`);
  const again = until(q, 40, 10);
  check('the second after a change isn\'t judged: the next step comes a window later', Math.abs(again - 3) < 0.05 && q.current === 'low', `${again} s`);
  eq('low is the floor', until(q, 40, 30), Infinity);
  // medium was left once, so it waits 2 × 10 s of full speed (plus a window that may have started slow).
  const up = until(q, 60, 40);
  check('a stretch at full speed tries the tier above, later for a tier that was too slow', up >= 20 && up <= 22.05 && q.current === 'medium', `${up} s`);
  eq('between slow and fast: no change', until(q, 55, 60), Infinity);
  for (let i = 0; i < 400; i++) {
    q.frame(1 / 30);
    q.frame(1); // a hitch every other frame (loading, a hidden tab) starts the window over
  }
  eq('hitches aren\'t a frame rate', q.current, 'medium');
  q.set('auto');
  q.frame(1);
  const fresh = until(q, 40, 10);
  q.set('auto');
  check('setting auto again starts over (and forgets the backoff)', fresh <= 4.05 && q.current === 'high');
}

// ---- particles spawn by the tier's scale; a burst of one stays one
{
  const total = (steps: ParticleStep[]) => steps.reduce((a, s) => [a[0] + s.spawn, a[1] + s.burst], [0, 0]);
  const counts = () => {
    const ps = new ParticleSystem({ rate: 100, burst: 20, duration: 1, looping: false });
    ps.play();
    ps.emit(1);
    for (let i = 0; i < 64; i++) ps._advance(1 / 64);
    return total(ps._takeSteps().steps);
  };
  eq('high spawns everything', counts(), [100, 21]);
  quality.set('low');
  const s = QUALITY_PRESETS.low.particleScale;
  eq('low spawns its share', counts(), [Math.floor(100 * s), Math.round(20 * s) + 1]);
  quality.set('high');
}

// ---- project.json's value
{
  const warnings: string[] = [];
  eq('read: levels, the default for anything else', [readQualityLevel('low', warnings), readQualityLevel(undefined, warnings), readQualityLevel('ultra', warnings)], ['low', 'auto', 'auto']);
  eq('a warning for an unknown level only', warnings.length, 1);
}
