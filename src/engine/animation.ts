// Keyframe animation: clips (from glTF files or .anim assets) and how they're sampled.
//
// A clip is a list of channels, each animating one property of one object, found by its path from the animator's
// object (skin.ts's resolvePath), so a copy of a hierarchy plays on its own objects. A property is the object's
// position, rotation or scale, or a field of one of its components (animatedFields.ts). Values between keys follow
// glTF: linear (rotations by slerp), step, or cubic Hermite splines with in and out tangents. A clip also carries
// labels (named times to jump to) and events (names the animator emits as its playhead passes them).
//
// The Animator component that plays, blends and sequences clips is in animator.ts.

import { isTransformProperty } from './animatedFields';
import { quat, type Quat } from './math';
import type { ResourceRef } from './mesh';
import type { GameObject } from './scene';
import { resolvePath } from './skin';
import type { Transform } from './transform';

export type AnimatedProperty = 'position' | 'rotation' | 'scale';
export type Interpolation = 'linear' | 'step' | 'cubic';

export interface AnimationChannel {
  /** Path from the animator's object to the animated one ('' is the animator's own object). */
  path: string;
  /**
   * 'position', 'rotation' or 'scale' (an AnimatedProperty), or a field: 'active', '<component>.<field>' such as
   * 'light.intensity' or 'material.baseColor', or '<behaviour or script name>.<parameter>' (see animatedFields.ts).
   */
  property: string;
  interpolation: Interpolation;
  /** Key times in seconds, ascending. */
  times: Float32Array;
  /**
   * The values per key: 3 for position and scale, 4 for rotations, a field's width for fields. Cubic keys hold an
   * in-tangent, the value and an out-tangent, in that order.
   */
  values: Float32Array;
}

/** A named time in a clip, for gotoAndPlay() / gotoAndStop(). */
export interface AnimationLabel {
  name: string;
  time: number;
}

/** A name the animator emits (and calls as a method of its object's behaviours) when its playhead passes `time`. */
export interface AnimationEvent {
  time: number;
  name: string;
  arg?: number | string;
}

export interface AnimationClipOptions {
  labels?: AnimationLabel[];
  events?: AnimationEvent[];
  frameRate?: number;
}

const WIDTH: Record<AnimatedProperty, number> = { position: 3, rotation: 4, scale: 3 };

/** Floats per key value of a channel. */
export function channelWidth(c: AnimationChannel): number {
  if (isTransformProperty(c.property)) return WIDTH[c.property];
  const keys = c.times.length * (c.interpolation === 'cubic' ? 3 : 1);
  return keys ? Math.max(1, Math.floor(c.values.length / keys)) : 1;
}

export class AnimationClip {
  readonly name: string;
  readonly channels: AnimationChannel[];
  /** Sorted by time. */
  readonly labels: AnimationLabel[];
  /** Sorted by time. */
  readonly events: AnimationEvent[];
  /** Frames per second the timeline editor shows and snaps to; playback isn't tied to it. */
  readonly frameRate: number;
  /** Seconds: the last key of any channel, or the last label or event if one comes later. */
  readonly duration: number;
  /** The n-th animation of an imported model (see tagAssetResources), an .anim asset (index 0), or null when built at runtime. */
  ref: ResourceRef | null = null;

  constructor(name: string, channels: AnimationChannel[], options: AnimationClipOptions = {}) {
    this.name = name;
    this.channels = channels;
    this.labels = [...(options.labels ?? [])].sort((a, b) => a.time - b.time);
    this.events = [...(options.events ?? [])].sort((a, b) => a.time - b.time);
    this.frameRate = options.frameRate && options.frameRate > 0 ? options.frameRate : 30;
    let d = 0;
    for (const c of channels) if (c.times.length) d = Math.max(d, c.times[c.times.length - 1]);
    for (const m of this.labels) d = Math.max(d, m.time);
    for (const e of this.events) d = Math.max(d, e.time);
    this.duration = d;
  }

  /** A label's time, or null. */
  labelTime(name: string): number | null {
    return this.labels.find((l) => l.name === name)?.time ?? null;
  }

  /** The transform each transform channel animates, from `root`; null where a path doesn't resolve (and for fields). */
  bind(root: GameObject): (Transform | null)[] {
    return this.channels.map((c) => (isTransformProperty(c.property) ? (resolvePath(root, c.path)?.transform ?? null) : null));
  }

  /** Poses `targets` (from bind()) as the clip has them at `time` (seconds, clamped to the clip). Transforms only. */
  sample(time: number, targets: readonly (Transform | null)[]): void {
    for (let i = 0; i < this.channels.length; i++) {
      const t = targets[i];
      if (!t) continue;
      const c = this.channels[i];
      const v = sampleChannel(c, time, scratch);
      if (c.property === 'rotation') t.rotation = [v[0], v[1], v[2], v[3]];
      else if (c.property === 'position') t.position = [v[0], v[1], v[2]];
      else t.scale = [v[0], v[1], v[2]];
    }
  }
}

const scratch = [0, 0, 0, 0];

/** The value of `channel` at `time` (clamped to its keys), written into `out` (which must hold channelWidth() values). */
export function sampleChannel(channel: AnimationChannel, time: number, out: number[] = [0, 0, 0, 0]): number[] {
  const { times, values, interpolation, property } = channel;
  const n = channelWidth(channel);
  const cubic = interpolation === 'cubic';
  // Where key k's value starts: cubic keys store [in-tangent, value, out-tangent].
  const at = (k: number) => (cubic ? (k * 3 + 1) * n : k * n);
  const last = times.length - 1;
  if (last < 0) return out;
  if (time <= times[0] || last === 0) return copy(values, at(0), n, out);
  if (time >= times[last]) return copy(values, at(last), n, out);
  // The last key at or before `time`.
  let lo = 0, hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= time) lo = mid;
    else hi = mid;
  }
  const dt = times[hi] - times[lo];
  const s = dt > 0 ? (time - times[lo]) / dt : 0;
  if (interpolation === 'step') return copy(values, at(lo), n, out);
  if (cubic) {
    // Hermite basis; tangents are per second, so scale them by the key interval.
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = (s3 - 2 * s2 + s) * dt, h01 = -2 * s3 + 3 * s2, h11 = (s3 - s2) * dt;
    const p0 = at(lo), m0 = p0 + n, p1 = at(hi), m1 = p1 - n;
    for (let k = 0; k < n; k++) out[k] = h00 * values[p0 + k] + h10 * values[m0 + k] + h01 * values[p1 + k] + h11 * values[m1 + k];
    if (property === 'rotation') normalize4(out);
    return out;
  }
  const a = at(lo), b = at(hi);
  if (property === 'rotation') {
    const q = quat.slerp(slice4(values, a), slice4(values, b), s);
    for (let k = 0; k < 4; k++) out[k] = q[k];
    return out;
  }
  for (let k = 0; k < n; k++) out[k] = values[a + k] + (values[b + k] - values[a + k]) * s;
  return out;
}

function copy(values: Float32Array, from: number, n: number, out: number[]): number[] {
  for (let k = 0; k < n; k++) out[k] = values[from + k];
  return out;
}

const slice4 = (v: Float32Array, i: number): Quat => [v[i], v[i + 1], v[i + 2], v[i + 3]];

function normalize4(q: number[]): void {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  for (let k = 0; k < 4; k++) q[k] /= l;
}
