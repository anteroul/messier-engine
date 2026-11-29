// Keyframe animation of transforms: clips (from glTF files) and the Animator component that plays them.
//
// A clip is a list of channels, each animating one property (position, rotation or scale) of one object, found by its
// path from the animator's object (skin.ts's resolvePath), so a copy of a hierarchy plays on its own objects. Values
// between keys follow glTF: linear (rotations by slerp), step, or cubic Hermite splines with in and out tangents.
//
// Animators advance only while the scene runs, after the behaviours' update and before their lateUpdate (a script
// can start a clip in update and adjust the pose in lateUpdate). Outside Play the objects keep their own transforms:
// the pose the model was saved or imported in.

import { Component } from './component';
import { quat, type Quat } from './math';
import type { ResourceRef } from './mesh';
import type { GameObject, Scene } from './scene';
import { resolvePath } from './skin';
import { Transform } from './transform';

export type AnimatedProperty = 'position' | 'rotation' | 'scale';
export type Interpolation = 'linear' | 'step' | 'cubic';

export interface AnimationChannel {
  /** Path from the animator's object to the animated one ('' is the animator's own object). */
  path: string;
  property: AnimatedProperty;
  interpolation: Interpolation;
  /** Key times in seconds, ascending. */
  times: Float32Array;
  /** 3 values per key (4 for rotations). Cubic keys hold an in-tangent, the value and an out-tangent, in that order. */
  values: Float32Array;
}

const WIDTH: Record<AnimatedProperty, number> = { position: 3, rotation: 4, scale: 3 };

export class AnimationClip {
  readonly name: string;
  readonly channels: AnimationChannel[];
  /** Seconds: the last key of any channel. */
  readonly duration: number;
  /** The n-th animation of an imported model (see tagAssetResources), or null when built at runtime. */
  ref: ResourceRef | null = null;

  constructor(name: string, channels: AnimationChannel[]) {
    this.name = name;
    this.channels = channels;
    let d = 0;
    for (const c of channels) if (c.times.length) d = Math.max(d, c.times[c.times.length - 1]);
    this.duration = d;
  }

  /** The transform each channel animates, from `root`; null where a path doesn't resolve. */
  bind(root: GameObject): (Transform | null)[] {
    return this.channels.map((c) => resolvePath(root, c.path)?.transform ?? null);
  }

  /** Poses `targets` (from bind()) as the clip has them at `time` (seconds, clamped to the clip). */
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

/** The value of `channel` at `time` (clamped to its keys), written into `out`. */
export function sampleChannel(channel: AnimationChannel, time: number, out: number[] = [0, 0, 0, 0]): number[] {
  const { times, values, interpolation, property } = channel;
  const n = WIDTH[property];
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

/** Fields saved with a scene (the clips are saved as refs). */
export const ANIMATOR_FIELDS = ['clip', 'speed', 'loop', 'playOnStart'] as const;

type AnimatorInit = Partial<Pick<Animator, (typeof ANIMATOR_FIELDS)[number] | 'clips'>>;

/**
 * Plays animation clips on its object and the objects under it. Clips only play while the scene runs (Play in the
 * editor, or a built game). Imported models with animations get one on their root, with every clip of the file.
 */
export class Animator extends Component {
  clips: AnimationClip[] = [];
  /** The clip playOnStart plays, by name ('' or a missing name: the first). */
  clip = '';
  /** Playback speed: 2 is twice as fast, negative plays backwards, 0 holds the pose. */
  speed = 1;
  /** Starts over at the end; otherwise the clip holds its last pose and stops. */
  loop = true;
  /** Plays `clip` whenever the animator becomes live in a running scene: when Play starts, or when its object is activated. */
  playOnStart = true;

  _current: AnimationClip | null = null;
  _time = 0;
  _playing = false;
  _autoplayed = false;
  // Each clip's targets, and the hierarchy version they were bound at (any reparenting binds again).
  private readonly _bindings = new Map<AnimationClip, { version: number; targets: (Transform | null)[] }>();

  constructor(init: AnimatorInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** The clip playing (or last played), or null. */
  get current(): AnimationClip | null {
    return this._current;
  }

  get isPlaying(): boolean {
    return this._playing;
  }

  /** Seconds into the current clip. Setting it seeks: the pose follows at the next update. */
  get time(): number {
    return this._time;
  }
  set time(t: number) {
    this._time = t;
  }

  /** A clip of this animator by name, or null. */
  getClip(name: string): AnimationClip | null {
    return this.clips.find((c) => c.name === name) ?? null;
  }

  /**
   * Plays a clip by name (default: `clip`, or the first) from `time` seconds. Returns false, changing nothing, when
   * there is no such clip.
   */
  play(name?: string, time = 0): boolean {
    const c = name === undefined ? (this.getClip(this.clip) ?? this.clips[0]) : this.getClip(name);
    if (!c) return false;
    this._current = c;
    this._time = time;
    this._playing = true;
    return true;
  }

  /** Stops playing; the objects keep the pose they're in. */
  stop(): void {
    this._playing = false;
  }

  /** Poses the objects as the current clip has them at `time`. */
  sample(): void {
    const c = this._current;
    if (!c || !this.attached) return;
    let b = this._bindings.get(c);
    if (!b || b.version !== Transform._hierarchyVersion) {
      b = { version: Transform._hierarchyVersion, targets: c.bind(this.gameObject) };
      this._bindings.set(c, b);
    }
    c.sample(this._time, b.targets);
  }

  /** Moves the playhead by `dt` seconds (times speed) and applies the pose. */
  _advance(dt: number): void {
    const c = this._current;
    if (!this._playing || !c) return;
    const d = c.duration;
    let t = this._time + dt * this.speed;
    if (this.loop && d > 0) {
      t %= d;
      if (t < 0) t += d;
    } else if (t >= d || t <= 0) {
      t = Math.min(d, Math.max(0, t));
      // Played to its end: hold that pose.
      if (this.speed !== 0 && (t === d) === this.speed > 0) this._playing = false;
    }
    this._time = t;
    this.sample();
  }

  _sync(): void {
    super._sync();
    if (!this._registeredIn) this._autoplayed = false;
  }
}

/**
 * Per frame, while `scene` runs: starts `playOnStart` animators that just became live, then advances every live one
 * by `dt` seconds.
 */
export function updateAnimators(scene: Scene, dt: number): void {
  if (!scene.running) return;
  for (const a of scene.query(Animator)) {
    if (a.playOnStart && !a._autoplayed) {
      a._autoplayed = true;
      if (a.play()) {
        // Its first pose this frame, from the start.
        a.sample();
        continue;
      }
    }
    a._advance(dt);
  }
}
