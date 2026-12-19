import { AnimationClip, quat, type AnimationChannel, type Interpolation } from '../../engine';

// The Aquarium's own clips, saved as .anim assets (assets/animations/), which the editor's timeline opens like any
// other. The tentacle's and the blob's clips come from their glTF files; these animate the creatures built from
// primitives, and they're written here as keyframes, the way the timeline's record mode would leave them.

const TAU = Math.PI * 2;

function channel(path: string, property: string, times: number[], values: number[], interpolation: Interpolation = 'linear'): AnimationChannel {
  return { path, property, interpolation, times: new Float32Array(times), values: new Float32Array(values) };
}

/** `n + 1` evenly spaced keys over `duration`, each `f(phase)` with phase 0…1: a loop when f(0) = f(1). */
function sampled(path: string, property: string, duration: number, n: number, f: (phase: number) => readonly number[]): AnimationChannel {
  const times: number[] = [], values: number[] = [];
  for (let k = 0; k <= n; k++) {
    times.push((k / n) * duration);
    values.push(...f(k / n));
  }
  return channel(path, property, times, values);
}

/** Cubic keys with flat tangents: each key eases in and out, so a few keys make a smooth stroke. */
function eased(path: string, property: string, times: number[], keys: readonly (readonly number[])[]): AnimationChannel {
  const values: number[] = [];
  for (const v of keys) values.push(...v.map(() => 0), ...v, ...v.map(() => 0));
  return channel(path, property, times, values, 'cubic');
}

const yaw = (deg: number) => quat.fromEulerDeg(0, deg, 0);
const roll = (deg: number) => quat.fromEulerDeg(0, 0, deg);
const pitch = (deg: number) => quat.fromEulerDeg(deg, 0, 0);

/**
 * The fish rig every bony fish shares (tetras and angelfish): `Rig` (moved by root motion), `Rig/Tail`, `Rig/Fin L`
 * and `Rig/Fin R`. Clips bind by path, so one set of clips swims every body built on it.
 */
export function fishSwim(): AnimationClip {
  // A body length or so per beat: the rig travels 0.8 forward (+Z), which root motion hands to the fish.
  return new AnimationClip('Fish Swim', [
    sampled('Rig', 'position', 1, 8, (p) => [0, 0.015 * Math.sin(p * TAU), 0.8 * p]),
    sampled('Rig', 'rotation', 1, 8, (p) => yaw(5 * Math.sin(p * TAU))),
    sampled('Rig/Tail', 'rotation', 1, 8, (p) => yaw(-25 * Math.sin(p * TAU + 0.6))),
  ], { labels: [{ name: 'beat', time: 0 }] });
}

export function fishDart(): AnimationClip {
  // Twice the beats and three and a half times the distance per second.
  return new AnimationClip('Fish Dart', [
    sampled('Rig', 'position', 0.5, 8, (p) => [0, 0, 1.4 * p]),
    sampled('Rig', 'rotation', 0.5, 8, (p) => yaw(8 * Math.sin(p * TAU))),
    sampled('Rig/Tail', 'rotation', 0.5, 8, (p) => yaw(-38 * Math.sin(p * TAU + 0.6))),
  ]);
}

/** Pectoral fins sculling, for an additive layer: only the change from the first key counts. */
export function fishFlutter(): AnimationClip {
  return new AnimationClip('Fish Flutter', [
    sampled('Rig/Fin L', 'rotation', 0.6, 8, (p) => yaw(30 * Math.sin(p * TAU))),
    sampled('Rig/Fin R', 'rotation', 0.6, 8, (p) => yaw(-30 * Math.sin(p * TAU))),
  ]);
}

/** The manta's wing beat: cubic keys at the top and bottom of the stroke, and a glide forward for root motion. */
export function mantaGlide(): AnimationClip {
  return new AnimationClip('Manta Glide', [
    eased('Rig/Wing L', 'rotation', [0, 1.2, 2.4], [roll(-30), roll(24), roll(-30)]),
    eased('Rig/Wing R', 'rotation', [0, 1.2, 2.4], [roll(30), roll(-24), roll(30)]),
    // It rises a little on each downstroke.
    sampled('Rig', 'position', 2.4, 8, (p) => [0, 0.12 * Math.sin(p * TAU + 1.2), 3.6 * p]),
    sampled('Rig/Tail', 'rotation', 2.4, 8, (p) => yaw(10 * Math.sin(p * TAU))),
  ], { labels: [{ name: 'upstroke', time: 0 }, { name: 'downstroke', time: 1.2 }] });
}

/** The squid at rest: fins rippling, the mantle breathing. */
export function squidHover(): AnimationClip {
  return new AnimationClip('Squid Hover', [
    sampled('Mantle', 'scale', 2, 8, (p) => [0.42 * (1 + 0.04 * Math.sin(p * TAU)), 0.42 * (1 + 0.04 * Math.sin(p * TAU)), 1.3]),
    sampled('Fin L', 'rotation', 2, 8, (p) => roll(15 * Math.sin(p * TAU))),
    sampled('Fin R', 'rotation', 2, 8, (p) => roll(-15 * Math.sin(p * TAU))),
  ]);
}

/**
 * A jet: the mantle squeezes, the fins fold, and at the squeeze the `thrust` event fires, which the Squid script
 * answers by pushing the squid forward and curling its arms.
 */
export function squidJet(): AnimationClip {
  const t = [0, 0.25, 0.6, 1.2];
  return new AnimationClip('Squid Jet', [
    channel('Mantle', 'scale', t, [0.42, 0.42, 1.3, 0.32, 0.32, 1.38, 0.47, 0.47, 1.26, 0.42, 0.42, 1.3]),
    channel('Fin L', 'rotation', t, [...roll(0), ...roll(-40), ...roll(10), ...roll(0)]),
    channel('Fin R', 'rotation', t, [...roll(0), ...roll(40), ...roll(-10), ...roll(0)]),
  ], { labels: [{ name: 'squeeze', time: 0 }, { name: 'glide', time: 0.6 }], events: [{ time: 0.25, name: 'thrust' }] });
}

/**
 * The pufferfish puffing up: its body swells and the blob's morph targets turn from a wobble into spikes, held for
 * two seconds. Each primitive of the mesh (the body and the belt) has its own weights, so both are keyed.
 */
export function pufferPuff(): AnimationClip {
  const t = [0, 0.35, 2.4, 3];
  const weights = [0.25, 0, 0, 1, 0, 1, 0.25, 0];
  return new AnimationClip('Puff', [
    channel('Body', 'scale', t, [1, 1, 1, 1.45, 1.45, 1.45, 1.45, 1.45, 1.45, 1, 1, 1]),
    channel('Body/Body [0]', 'morphWeights', t, weights),
    channel('Body/Body [1]', 'morphWeights', t, weights),
  ], { labels: [{ name: 'inflate', time: 0 }, { name: 'deflate', time: 2.4 }] });
}

/**
 * A jellyfish's beat: the bell squashes (a morph target), its glow brightens (a field channel on its light), and the
 * `pulse` event lifts it.
 */
export function jellyPulse(): AnimationClip {
  const t = [0, 0.35, 1.2, 2.4];
  const weights = [0, 0, 0.9, 0, 0, 0, 0, 0];
  return new AnimationClip('Jelly Pulse', [
    channel('Body/Body [0]', 'morphWeights', t, weights),
    channel('Body/Body [1]', 'morphWeights', t, weights),
    channel('Glow', 'light.intensity', t, [3, 12, 4, 3]),
  ], { labels: [{ name: 'contract', time: 0 }, { name: 'drift', time: 1.2 }], events: [{ time: 0.35, name: 'pulse' }] });
}

/**
 * The treasure chest: the lid swings open on cubic keys, an `active` channel shows the bubble burst while it's open,
 * the gold's light comes up (a field channel), and `opened` tells the Chest script, which startles the tetras.
 */
export function chestOpen(): AnimationClip {
  return new AnimationClip('Chest Open', [
    eased('Lid Pivot', 'rotation', [0, 1.2, 4.4, 5.4], [pitch(0), pitch(-75), pitch(-75), pitch(0)]),
    channel('Burst', 'active', [0, 0.9, 4], [0, 1, 0], 'step'),
    channel('Treasure Light', 'light.intensity', [0, 1.2, 4.4, 5.4], [0, 30, 30, 0]),
  ], { labels: [{ name: 'open', time: 0 }, { name: 'close', time: 4.4 }], events: [{ time: 1, name: 'opened' }] });
}

/** Every clip the project keeps as an .anim asset, with its fixed asset id. */
export function aquariumClips(): { id: string; clip: AnimationClip }[] {
  return [
    { id: 'fish-swim', clip: fishSwim() },
    { id: 'fish-dart', clip: fishDart() },
    { id: 'fish-flutter', clip: fishFlutter() },
    { id: 'manta-glide', clip: mantaGlide() },
    { id: 'squid-hover', clip: squidHover() },
    { id: 'squid-jet', clip: squidJet() },
    { id: 'puffer-puff', clip: pufferPuff() },
    { id: 'jelly-pulse', clip: jellyPulse() },
    { id: 'chest-open', clip: chestOpen() },
  ];
}
