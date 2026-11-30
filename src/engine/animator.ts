// The Animator component: plays clips on an object and the objects under it, blends them, and sequences them with a
// state machine.
//
// Every frame each layer holds one or more *playbacks* (a state and its clock). Normally there is one; a crossfade adds
// the new one at weight 0 and moves weight onto it over its duration, so crossfading again mid-fade just adds another
// (the older ones keep their share and fade out together). A playback's clock is normalized time (0…1 over the state),
// so a blend tree's clips, whatever their lengths, stay in step.
//
// The pose is built per property (position, rotation or scale of each animated object, a *slot*): the base layer
// starts from the rest pose (each object's transform when the animator first bound it) and blends its playbacks in by
// weight; where they don't add up to 1 (fading in, or a clip that doesn't animate that property), the rest pose fills
// in. Each layer above blends over what's below by its weight, only for the objects its mask contains: an override
// layer like the base one (with what's below in place of the rest pose), an additive layer by adding each clip's
// change from its first frame. Properties no playing clip animates are left alone, so scripts can move them.
//
// Animators advance only while the scene runs, after the behaviours' update and before their lateUpdate (a script
// can set parameters or start a clip in update and adjust the pose in lateUpdate). Outside Play the objects keep their
// own transforms: the pose the model was saved or imported in.

import { sampleChannel, type AnimatedProperty, type AnimationClip } from './animation';
import { Component } from './component';
import { isObject, type Json } from './data';
import type { Scene } from './scene';
import { Transform } from './transform';

export const ANIMATOR_PARAMETER_TYPES = ['float', 'int', 'bool', 'trigger'] as const;
export type AnimatorParameterType = (typeof ANIMATOR_PARAMETER_TYPES)[number];

/** A value the state machine's conditions, blend trees and speeds read; scripts set it (setFloat, setTrigger…). */
export interface AnimatorParameter {
  name: string;
  type: AnimatorParameterType;
  /** The value before anything sets it (0 or false when omitted). */
  default?: number | boolean;
}

/** One clip of a blend tree, at the parameter value where it plays alone. */
export interface BlendMotion {
  clip: string;
  threshold: number;
}

export interface AnimatorState {
  name: string;
  /** The clip it plays, by name. */
  clip?: string;
  /**
   * Or a 1D blend tree, which takes the clip's place: the clips on either side of the parameter's value, weighted by
   * how close it is to each threshold (clamped to the ends).
   */
  blend?: { parameter: string; motions: BlendMotion[] };
  /** Playback speed (1 when omitted), times the animator's speed. */
  speed?: number;
  /** A float parameter that multiplies the speed. */
  speedParameter?: string;
  /** Starts over at the end (the default); otherwise it holds its last pose. */
  loop?: boolean;
}

export const CONDITION_MODES = ['if', 'ifNot', 'greater', 'less', 'equals', 'notEquals'] as const;
export type ConditionMode = (typeof CONDITION_MODES)[number];

/** `if` / `ifNot`: the bool or trigger is set or not; the others compare a number parameter with `value`. */
export interface AnimatorCondition {
  parameter: string;
  mode: ConditionMode;
  value?: number;
}

export interface AnimatorTransition {
  /** The state it leaves, or '*' for any state (but never into the state that's already playing). */
  from: string;
  to: string;
  /** Crossfade time in seconds (0.25 when omitted; 0 cuts). */
  duration?: number;
  /**
   * When `from` may leave: once its normalized time reaches this (1 is its end; looping states pass it every loop).
   * Omitted: whenever the conditions hold, so a transition needs conditions, an exit time or both.
   */
  exitTime?: number;
  /** All must hold. Triggers they test are reset when it fires. */
  conditions?: AnimatorCondition[];
}

export const LAYER_BLENDINGS = ['override', 'additive'] as const;
export type LayerBlending = (typeof LAYER_BLENDINGS)[number];

export interface AnimatorLayer {
  name: string;
  /** How much it covers the layers below, 0…1 (1 when omitted). The base layer (the first) always covers fully. */
  weight?: number;
  /** Additive layers add each clip's change from its first frame onto the layers below. */
  blending?: LayerBlending;
  /** Paths from the animator's object; each includes everything under it. Empty or omitted: every object. */
  mask?: string[];
  /** The state it starts in (the first when omitted). */
  defaultState?: string;
  states: AnimatorState[];
  transitions?: AnimatorTransition[];
}

/** Fields saved with a scene (the clips are saved as refs, the parameters and layers as they are). */
export const ANIMATOR_FIELDS = ['clip', 'speed', 'loop', 'playOnStart'] as const;

type AnimatorInit = Partial<Pick<Animator, (typeof ANIMATOR_FIELDS)[number] | 'clips' | 'parameters' | 'layers'>>;

/** What a layer is playing: stateInfo()'s answer. */
export interface AnimatorStateInfo {
  name: string;
  /** Seconds into the state (within the current loop). */
  time: number;
  /** Loops completed plus the fraction of this one. */
  normalizedTime: number;
  /** Seconds the state lasts (a blend tree's: its clips' lengths, weighted). */
  duration: number;
}

interface Playback {
  state: AnimatorState;
  /** Played by clip name (play('Walk') with no state of that name): loops by the animator's `loop`. */
  adhoc: boolean;
  /** Normalized time within the current loop, and the loops completed. */
  n: number;
  cycles: number;
  weight: number;
  /** Its weight when the current crossfade began. */
  from: number;
  finished: boolean;
}

interface LayerRuntime {
  playbacks: Playback[];
  fade: number;
  fadeDuration: number;
}

interface Motion {
  clip: AnimationClip;
  weight: number;
}

// Floats per slot in the pose buffers: position, rotation, scale.
const SLOT = 10;
const OFFSET: Record<AnimatedProperty, number> = { position: 0, rotation: 3, scale: 7 };
const PROP: Record<AnimatedProperty, number> = { position: 0, rotation: 1, scale: 2 };
const WIDTH = [3, 4, 3];
const START = [0, 3, 7];
const MAX_PLAYBACKS = 8;

/**
 * Plays animation clips on its object and the objects under it. Clips only play while the scene runs (Play in the
 * editor, or a built game). Imported models with animations get one on their root, with every clip of the file.
 *
 * Without `layers` it plays one clip at a time (`play`, `crossFade`). With layers, each runs a state machine: states
 * play clips or blend trees, and transitions move between them as the `parameters` change.
 */
export class Animator extends Component {
  clips: AnimationClip[] = [];
  /** The clip playOnStart plays when the base layer has no states, by name ('' or a missing name: the first). */
  clip = '';
  /** Playback speed: 2 is twice as fast, negative plays backwards, 0 holds the pose. */
  speed = 1;
  /** Whether clips played by name (not states) start over at the end; otherwise they hold their last pose and stop. */
  loop = true;
  /**
   * Whenever the animator becomes live in a running scene (when Play starts, or when its object is activated):
   * every layer enters its default state, or without states the base layer plays `clip`.
   */
  playOnStart = true;
  parameters: AnimatorParameter[] = [];
  /** The first is the base layer. */
  layers: AnimatorLayer[] = [];

  _autoplayed = false;
  private _layers: LayerRuntime[] = [];
  private readonly _values = new Map<string, number | boolean>();
  // Names set with setTrigger() (declared or not): transitions reset them when they fire.
  private readonly _triggers = new Set<string>();
  // Each clip's slot per channel (-1: its path doesn't resolve), and the hierarchy version they were bound at (any
  // reparenting binds again).
  private readonly _bindings = new Map<AnimationClip, Int32Array>();
  private _version = -1;
  private _slots: Transform[] = [];
  private _slotPaths: string[] = [];
  private readonly _slotIndex = new Map<Transform, number>();
  // The rest pose, per object: its transform when first bound.
  private readonly _rest = new WeakMap<Transform, Float32Array>();
  private _pose = new Float32Array(0);
  private _acc = new Float32Array(0);
  private _wsum = new Float32Array(0);
  private _touched = new Uint8Array(0);
  private _covered = new Uint8Array(0);

  constructor(init: AnimatorInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** The clip the base layer is playing (or last played; a blend tree's heaviest), or null. */
  get current(): AnimationClip | null {
    const p = this._top(0);
    if (!p) return null;
    let best: Motion | null = null;
    for (const m of this._motions(p)) if (!best || m.weight > best.weight) best = m;
    return best?.clip ?? null;
  }

  /** The base layer is playing something that hasn't reached its end. */
  get isPlaying(): boolean {
    const p = this._top(0);
    return !!p && !p.finished;
  }

  /** Seconds into the base layer's state. Setting it seeks: the pose follows at the next update. */
  get time(): number {
    const p = this._top(0);
    return p ? p.n * this._duration(p) : 0;
  }
  set time(t: number) {
    const p = this._top(0);
    if (p) this._seek(p, t);
  }

  /** A clip of this animator by name, or null. */
  getClip(name: string): AnimationClip | null {
    return this.clips.find((c) => c.name === name) ?? null;
  }

  /**
   * Plays a state of the layer, or a clip by name, from `time` seconds, cutting from whatever played. With no name: the
   * layer's default state, or for a base layer without states `clip` (or the first clip). Returns false, changing
   * nothing, when there's nothing of that name.
   */
  play(name?: string, time = 0, layer = 0): boolean {
    return this._enter(name, layer, 0, time);
  }

  /** Like play(), but blends from what the layer is playing into it over `duration` seconds. */
  crossFade(name: string, duration = 0.25, layer = 0): boolean {
    return this._enter(name, layer, duration, 0);
  }

  /** Stops every layer; the objects keep the pose they're in. */
  stop(): void {
    this._layers = [];
  }

  /** What a layer plays now (the state it's fading into, during a crossfade), or null. */
  stateInfo(layer = 0): AnimatorStateInfo | null {
    const p = this._top(layer);
    if (!p) return null;
    const duration = this._duration(p);
    return { name: p.state.name, time: p.n * duration, normalizedTime: p.cycles + p.n, duration };
  }

  /** The index of a layer by name, or -1. */
  layerIndex(name: string): number {
    return this.layers.findIndex((l) => l.name === name);
  }

  setFloat(name: string, value: number): void {
    this._values.set(name, value);
  }
  setInt(name: string, value: number): void {
    this._values.set(name, Math.trunc(value));
  }
  setBool(name: string, value: boolean): void {
    this._values.set(name, value);
  }
  /** Sets a trigger: it stays set until a transition that tests it fires, or resetTrigger(). */
  setTrigger(name: string): void {
    this._triggers.add(name);
    this._values.set(name, true);
  }
  resetTrigger(name: string): void {
    this._values.set(name, false);
  }
  getFloat(name: string): number {
    return Number(this._value(name));
  }
  getInt(name: string): number {
    return Math.trunc(Number(this._value(name)));
  }
  getBool(name: string): boolean {
    return !!this._value(name);
  }

  /** Poses the objects as the layers have them now. */
  sample(): void {
    if (!this.attached) return;
    this._bindAll();
    this._evaluate();
  }

  /** Copies the parameters and layers too, so a copy's state machine can change on its own. */
  clone(): Animator {
    const a = super.clone() as Animator;
    a.parameters = copyJson(this.parameters);
    a.layers = copyJson(this.layers);
    return a;
  }

  _sync(): void {
    super._sync();
    if (!this._registeredIn) this._autoplayed = false;
  }

  /** playOnStart: every layer with states enters its default state; a base layer without them plays `clip`. */
  _start(): boolean {
    this._layers = [];
    let any = false;
    const count = Math.max(1, this.layers.length);
    for (let i = 0; i < count; i++) {
      const def = this.layers[i];
      if (def?.states.length || i === 0) any = this._enter(undefined, i, 0, 0) || any;
    }
    return any;
  }

  /** Moves every layer's playheads and crossfades on by `dt` seconds (times speed), takes transitions and applies the pose. */
  _advance(dt: number): void {
    if (!this._layers.some((l) => l?.playbacks.length)) return;
    let active = false;
    for (let i = 0; i < this._layers.length; i++) {
      const rt = this._layers[i];
      if (!rt?.playbacks.length) continue;
      const top = rt.playbacks[rt.playbacks.length - 1];
      // A finished crossfade's sources stayed one frame at weight 0, posing what only they animate back to the rest pose.
      if (!rt.fadeDuration && rt.playbacks.length > 1) rt.playbacks = [top];
      const before = top.cycles + top.n;
      for (const p of rt.playbacks) {
        if (!p.finished) active = true;
        this._step(p, dt);
      }
      if (rt.fadeDuration > 0) {
        active = true;
        rt.fade += dt * Math.abs(this.speed);
        const f = Math.min(1, rt.fade / rt.fadeDuration);
        for (const p of rt.playbacks) p.weight = p === top ? f : p.from * (1 - f);
        if (f >= 1) rt.fadeDuration = 0;
      }
      if (this._transition(i, top, before)) active = true;
    }
    if (active) this.sample();
  }

  // ---- states and playbacks

  private _top(layer: number): Playback | null {
    const ps = this._layers[layer]?.playbacks;
    return ps?.length ? ps[ps.length - 1] : null;
  }

  private _enter(name: string | undefined, layer: number, duration: number, time: number): boolean {
    if (!Number.isInteger(layer) || layer < 0 || layer >= Math.max(1, this.layers.length)) return false;
    const def = this.layers[layer];
    let state: AnimatorState | null = null;
    let adhoc = false;
    if (name === undefined && def?.states.length) {
      state = def.states.find((s) => s.name === def.defaultState) ?? def.states[0];
    } else if (name !== undefined) {
      state = def?.states.find((s) => s.name === name) ?? null;
    }
    if (!state) {
      const c = name === undefined ? (this.getClip(this.clip) ?? this.clips[0]) : this.getClip(name);
      if (!c) return false;
      state = { name: c.name, clip: c.name };
      adhoc = true;
    }
    const p: Playback = { state, adhoc, n: 0, cycles: 0, weight: 1, from: 0, finished: false };
    this._seek(p, time);
    const rt = (this._layers[layer] ??= { playbacks: [], fade: 0, fadeDuration: 0 });
    if (duration > 0 && rt.playbacks.length) {
      // Fully faded-out playbacks contribute nothing; past a few, the faintest go.
      rt.playbacks = rt.playbacks.filter((q) => q.weight > 1e-4).slice(-(MAX_PLAYBACKS - 1));
      for (const q of rt.playbacks) q.from = q.weight;
      p.weight = 0;
      rt.playbacks.push(p);
      rt.fade = 0;
      rt.fadeDuration = duration;
    } else {
      rt.playbacks = [p];
      rt.fadeDuration = 0;
    }
    return true;
  }

  private _loops(p: Playback): boolean {
    return p.adhoc ? this.loop : p.state.loop ?? true;
  }

  private _seek(p: Playback, seconds: number): void {
    const d = this._duration(p);
    const u = d > 0 ? seconds / d : 0;
    if (this._loops(p)) {
      p.cycles = Math.floor(u);
      p.n = u - p.cycles;
    } else {
      p.cycles = 0;
      p.n = Math.min(1, Math.max(0, u));
    }
    p.finished = false;
  }

  private _step(p: Playback, dt: number): void {
    // Played to its end, it stays there (even if `loop` is turned on afterwards) until something plays or seeks.
    if (p.finished) return;
    const s = p.state;
    const speed = this.speed * (s.speed ?? 1) * (s.speedParameter ? this.getFloat(s.speedParameter) : 1);
    const d = this._duration(p);
    // A clip of one key lasts 0 seconds: its clock runs at a second a loop, so exit times still come.
    const dn = (dt * speed) / (d > 0 ? d : 1);
    if (this._loops(p)) {
      const u = p.n + dn;
      const whole = Math.floor(u);
      p.cycles += whole;
      p.n = u - whole;
    } else {
      const n = Math.min(1, Math.max(0, p.n + dn));
      p.n = n;
      // Played to its end: hold that pose.
      if ((dn > 0 && n === 1) || (dn < 0 && n === 0)) p.finished = true;
    }
  }

  /** The clips a playback poses with and their weights (a blend tree's add up to 1; missing clips are left out). */
  private _motions(p: Playback): Motion[] {
    const s = p.state;
    const out: Motion[] = [];
    if (s.blend?.motions.length) {
      const ms = s.blend.motions.filter((m) => this.getClip(m.clip)).sort((a, b) => a.threshold - b.threshold);
      if (!ms.length) return out;
      const x = this.getFloat(s.blend.parameter);
      const last = ms.length - 1;
      if (x <= ms[0].threshold) out.push({ clip: this.getClip(ms[0].clip)!, weight: 1 });
      else if (x >= ms[last].threshold) out.push({ clip: this.getClip(ms[last].clip)!, weight: 1 });
      else {
        let i = 0;
        while (x > ms[i + 1].threshold) i++;
        const a = ms[i], b = ms[i + 1];
        const t = (x - a.threshold) / (b.threshold - a.threshold);
        if (t < 1) out.push({ clip: this.getClip(a.clip)!, weight: 1 - t });
        if (t > 0) out.push({ clip: this.getClip(b.clip)!, weight: t });
      }
      return out;
    }
    const c = s.clip !== undefined ? this.getClip(s.clip) : null;
    if (c) out.push({ clip: c, weight: 1 });
    return out;
  }

  private _duration(p: Playback): number {
    let d = 0;
    for (const m of this._motions(p)) d += m.clip.duration * m.weight;
    return d;
  }

  private _value(name: string): number | boolean {
    const v = this._values.get(name);
    if (v !== undefined) return v;
    return this.parameters.find((p) => p.name === name)?.default ?? 0;
  }

  // ---- transitions

  /** Takes the first transition of the layer that may fire now; true when one did. */
  private _transition(layer: number, top: Playback, before: number): boolean {
    const def = this.layers[layer];
    if (!def?.transitions?.length) return false;
    const name = top.state.name;
    const after = top.cycles + top.n;
    const loops = this._loops(top);
    for (const t of def.transitions) {
      if (t.from === '*' ? t.to === name : t.from !== name) continue;
      const conditions = t.conditions ?? [];
      if (t.exitTime === undefined && !conditions.length) continue;
      if (t.exitTime !== undefined && !exitReached(t.exitTime, before, after, loops)) continue;
      if (!conditions.every((c) => this._holds(c))) continue;
      if (!def.states.some((s) => s.name === t.to)) continue;
      for (const c of conditions) {
        const trigger = this._triggers.has(c.parameter) || this.parameters.some((p) => p.name === c.parameter && p.type === 'trigger');
        if (trigger) this._values.set(c.parameter, false);
      }
      return this._enter(t.to, layer, Math.max(0, t.duration ?? 0.25), 0);
    }
    return false;
  }

  private _holds(c: AnimatorCondition): boolean {
    const v = this._value(c.parameter);
    const x = c.value ?? 0;
    switch (c.mode) {
      case 'if': return !!v;
      case 'ifNot': return !v;
      case 'greater': return Number(v) > x;
      case 'less': return Number(v) < x;
      case 'equals': return Number(v) === x;
      case 'notEquals': return Number(v) !== x;
    }
    return false;
  }

  // ---- the pose

  /** Binds every clip that any layer plays (again after reparenting: paths may now lead elsewhere). */
  private _bindAll(): void {
    if (this._version !== Transform._hierarchyVersion) {
      this._version = Transform._hierarchyVersion;
      this._bindings.clear();
      this._slots = [];
      this._slotPaths = [];
      this._slotIndex.clear();
    }
    for (const rt of this._layers) {
      if (!rt) continue;
      for (const p of rt.playbacks) for (const m of this._motions(p)) this._bind(m.clip);
    }
    const n = this._slots.length;
    if (this._pose.length !== n * SLOT) {
      this._pose = new Float32Array(n * SLOT);
      this._acc = new Float32Array(n * SLOT);
      this._wsum = new Float32Array(n * 3);
      this._touched = new Uint8Array(n * 3);
      this._covered = new Uint8Array(n * 3);
    }
  }

  private _bind(clip: AnimationClip): Int32Array {
    let b = this._bindings.get(clip);
    if (b) return b;
    const targets = clip.bind(this.gameObject);
    b = new Int32Array(targets.length);
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (!t) {
        b[i] = -1;
        continue;
      }
      let s = this._slotIndex.get(t);
      if (s === undefined) {
        s = this._slots.length;
        this._slots.push(t);
        this._slotPaths.push(clip.channels[i].path);
        this._slotIndex.set(t, s);
        if (!this._rest.has(t)) this._rest.set(t, new Float32Array([...t.position, ...t.rotation, ...t.scale]));
      }
      b[i] = s;
    }
    this._bindings.set(clip, b);
    return b;
  }

  private _evaluate(): void {
    const slots = this._slots, n = slots.length;
    const pose = this._pose, acc = this._acc, wsum = this._wsum, touched = this._touched, covered = this._covered;
    for (let s = 0; s < n; s++) pose.set(this._rest.get(slots[s])!, s * SLOT);
    touched.fill(0);
    for (let i = 0; i < this._layers.length; i++) {
      const rt = this._layers[i];
      if (!rt?.playbacks.length) continue;
      const def = this.layers[i];
      const weight = i === 0 ? 1 : Math.min(1, Math.max(0, def?.weight ?? 1));
      if (!(weight > 0)) continue;
      const additive = i > 0 && def?.blending === 'additive';
      acc.fill(0);
      wsum.fill(0);
      covered.fill(0);
      for (const p of rt.playbacks) {
        const loops = this._loops(p);
        for (const m of this._motions(p)) {
          // Weight 0 (fading in or just faded out) still covers what it animates: the layers below show there.
          const w = Math.max(0, p.weight * m.weight);
          const clip = m.clip;
          const time = clip.duration * (loops ? p.n : Math.min(1, Math.max(0, p.n)));
          const binding = this._bind(clip);
          for (let j = 0; j < clip.channels.length; j++) {
            const s = binding[j];
            if (s < 0) continue;
            const c = clip.channels[j];
            const k = PROP[c.property], off = s * SLOT + OFFSET[c.property];
            covered[s * 3 + k] = 1;
            if (!(w > 0)) continue;
            const v = sampleChannel(c, time, value);
            if (additive) {
              // The change from the clip's first frame: a difference, or for rotations q · q0⁻¹.
              const v0 = sampleChannel(c, 0, first);
              if (k === 1) {
                rotationDelta(v, v0);
                if (v[3] < 0) negate4(v);
              } else for (let e = 0; e < 3; e++) v[e] -= v0[e];
            } else if (k === 1) {
              // Same hemisphere as what's summed so far (or what it blends over), so the sum doesn't cancel.
              const ref = wsum[s * 3 + 1] > 0 ? acc : pose;
              if (v[0] * ref[off] + v[1] * ref[off + 1] + v[2] * ref[off + 2] + v[3] * ref[off + 3] < 0) negate4(v);
            }
            for (let e = 0; e < WIDTH[k]; e++) acc[off + e] += w * v[e];
            wsum[s * 3 + k] += w;
          }
        }
      }
      const mask = def?.mask?.length ? def.mask : null;
      for (let s = 0; s < n; s++) {
        if (mask && !inMask(this._slotPaths[s], mask)) continue;
        for (let k = 0; k < 3; k++) {
          if (!covered[s * 3 + k]) continue;
          const a = wsum[s * 3 + k];
          touched[s * 3 + k] = 1;
          const off = s * SLOT + START[k], width = WIDTH[k];
          if (additive) {
            if (k === 1) {
              // The summed delta, topped up with the identity where weights don't reach 1, then scaled by the layer weight.
              for (let e = 0; e < 4; e++) value[e] = acc[off + e];
              value[3] += Math.max(0, 1 - a);
              normalize4(value);
              if (weight < 1) nlerpFromIdentity(value, weight);
              applyRotation(pose, off, value);
            } else for (let e = 0; e < width; e++) pose[off + e] += weight * acc[off + e];
            continue;
          }
          // Where the weights don't reach 1, what's below fills in.
          const rest = Math.max(0, 1 - a);
          for (let e = 0; e < width; e++) value[e] = acc[off + e] + rest * pose[off + e];
          if (k === 1) normalize4(value);
          if (weight >= 1) for (let e = 0; e < width; e++) pose[off + e] = value[e];
          else if (k === 1) nlerpInto(pose, off, value, weight);
          else for (let e = 0; e < width; e++) pose[off + e] += (value[e] - pose[off + e]) * weight;
        }
      }
    }
    for (let s = 0; s < n; s++) {
      const t = slots[s], o = s * SLOT;
      if (touched[s * 3]) t.position = [pose[o], pose[o + 1], pose[o + 2]];
      if (touched[s * 3 + 1]) t.rotation = [pose[o + 3], pose[o + 4], pose[o + 5], pose[o + 6]];
      if (touched[s * 3 + 2]) t.scale = [pose[o + 7], pose[o + 8], pose[o + 9]];
    }
  }
}

const value = [0, 0, 0, 0];
const first = [0, 0, 0, 0];

function exitReached(exit: number, before: number, after: number, loops: boolean): boolean {
  if (after < exit) return false;
  if (!loops) return true;
  // Looping: the first time past it, then each time the loop passes the same point again.
  const f = exit - Math.floor(exit);
  return before < exit || Math.floor(before - f) < Math.floor(after - f);
}

function inMask(path: string, mask: readonly string[]): boolean {
  for (const m of mask) if (m === '' || path === m || path.startsWith(`${m}/`)) return true;
  return false;
}

function negate4(q: number[]): void {
  for (let e = 0; e < 4; e++) q[e] = -q[e];
}

function normalize4(q: number[]): void {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  for (let e = 0; e < 4; e++) q[e] /= l;
}

/** q ← q · q0⁻¹ (q0 a unit quaternion). */
function rotationDelta(q: number[], q0: number[]): void {
  const [ax, ay, az, aw] = q;
  const bx = -q0[0], by = -q0[1], bz = -q0[2], bw = q0[3];
  q[0] = aw * bx + ax * bw + ay * bz - az * by;
  q[1] = aw * by - ax * bz + ay * bw + az * bx;
  q[2] = aw * bz + ax * by - ay * bx + az * bw;
  q[3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** pose's rotation at `off` ← d · it. */
function applyRotation(pose: Float32Array, off: number, d: number[]): void {
  const [ax, ay, az, aw] = d;
  const bx = pose[off], by = pose[off + 1], bz = pose[off + 2], bw = pose[off + 3];
  pose[off] = aw * bx + ax * bw + ay * bz - az * by;
  pose[off + 1] = aw * by - ax * bz + ay * bw + az * bx;
  pose[off + 2] = aw * bz + ax * by - ay * bx + az * bw;
  pose[off + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** q ← normalize(identity · (1 − t) + q · t), q already in the identity's hemisphere. */
function nlerpFromIdentity(q: number[], t: number): void {
  for (let e = 0; e < 3; e++) q[e] *= t;
  q[3] = q[3] * t + (1 - t);
  normalize4(q);
}

/** pose's rotation at `off` ← nlerp(it, q, t), the short way round. */
function nlerpInto(pose: Float32Array, off: number, q: number[], t: number): void {
  const dot = pose[off] * q[0] + pose[off + 1] * q[1] + pose[off + 2] * q[2] + pose[off + 3] * q[3];
  const sign = dot < 0 ? -1 : 1;
  for (let e = 0; e < 4; e++) value2[e] = pose[off + e] + (sign * q[e] - pose[off + e]) * t;
  normalize4(value2);
  for (let e = 0; e < 4; e++) pose[off + e] = value2[e];
}

const value2 = [0, 0, 0, 0];

const copyJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * Updates the animators of `scene` by `dt` seconds while it runs: starts `playOnStart` animators that just became
 * live, then advances every live one.
 */
export function updateAnimators(scene: Scene, dt: number): void {
  if (!scene.running) return;
  for (const a of scene.query(Animator)) {
    if (a.playOnStart && !a._autoplayed) {
      a._autoplayed = true;
      if (a._start()) {
        // Its first pose this frame, from the start.
        a.sample();
        continue;
      }
    }
    a._advance(dt);
  }
}

// ---- reading saved data (and the inspector's JSON): unknown keys are dropped, bad entries skipped with a warning

const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function readAnimatorParameters(raw: unknown, warn: (message: string) => void): AnimatorParameter[] {
  if (!Array.isArray(raw)) return [];
  const out: AnimatorParameter[] = [];
  for (const p of raw) {
    if (!isObject(p) || !str(p.name) || !ANIMATOR_PARAMETER_TYPES.includes(p.type as AnimatorParameterType)) {
      warn('animator: a parameter needs a name and a type (float, int, bool or trigger)');
      continue;
    }
    const param: AnimatorParameter = { name: p.name, type: p.type as AnimatorParameterType };
    if (num(p.default) || typeof p.default === 'boolean') param.default = p.default;
    out.push(param);
  }
  return out;
}

export function readAnimatorLayers(raw: unknown, warn: (message: string) => void): AnimatorLayer[] {
  if (!Array.isArray(raw)) return [];
  const out: AnimatorLayer[] = [];
  for (const l of raw) {
    if (!isObject(l)) continue;
    // Keys in the order the interface lists them, so a saved layer reads back as it was written.
    const layer = { name: str(l.name) ? l.name : `Layer ${out.length}` } as AnimatorLayer;
    if (num(l.weight)) layer.weight = l.weight;
    if (LAYER_BLENDINGS.includes(l.blending as LayerBlending)) layer.blending = l.blending as LayerBlending;
    if (Array.isArray(l.mask)) layer.mask = l.mask.filter(str);
    if (str(l.defaultState)) layer.defaultState = l.defaultState;
    layer.states = [];
    if (Array.isArray(l.states)) {
      for (const s of l.states) {
        const state = isObject(s) ? readState(s) : null;
        if (state) layer.states.push(state);
        else warn(`animator: a state of layer "${layer.name}" has no name`);
      }
    }
    if (Array.isArray(l.transitions)) {
      layer.transitions = [];
      for (const t of l.transitions) {
        const tr = isObject(t) ? readTransition(t) : null;
        if (tr) layer.transitions.push(tr);
        else warn(`animator: a transition of layer "${layer.name}" needs from and to`);
      }
    }
    out.push(layer);
  }
  return out;
}

function readState(s: Json): AnimatorState | null {
  if (!str(s.name)) return null;
  const state: AnimatorState = { name: s.name };
  if (str(s.clip)) state.clip = s.clip;
  if (isObject(s.blend) && str(s.blend.parameter) && Array.isArray(s.blend.motions)) {
    const motions = s.blend.motions.filter((m): m is Json => isObject(m) && str(m.clip) && num(m.threshold));
    state.blend = { parameter: s.blend.parameter, motions: motions.map((m) => ({ clip: m.clip as string, threshold: m.threshold as number })) };
  }
  if (num(s.speed)) state.speed = s.speed;
  if (str(s.speedParameter)) state.speedParameter = s.speedParameter;
  if (typeof s.loop === 'boolean') state.loop = s.loop;
  return state;
}

function readTransition(t: Json): AnimatorTransition | null {
  if (!str(t.from) || !str(t.to)) return null;
  const tr: AnimatorTransition = { from: t.from, to: t.to };
  if (num(t.duration)) tr.duration = t.duration;
  if (num(t.exitTime)) tr.exitTime = t.exitTime;
  if (Array.isArray(t.conditions)) {
    tr.conditions = [];
    for (const c of t.conditions) {
      if (!isObject(c) || !str(c.parameter) || !CONDITION_MODES.includes(c.mode as ConditionMode)) continue;
      const cond: AnimatorCondition = { parameter: c.parameter, mode: c.mode as ConditionMode };
      if (num(c.value)) cond.value = c.value;
      tr.conditions.push(cond);
    }
  }
  return tr;
}
