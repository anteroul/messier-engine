import { Component } from './component';
import { quat, type Quat } from './math';
import type { GameObject } from './scene';
import { Transform } from './transform';

// Tweens and timers: animation and delays in code, on game time (paused with the game) or unscaled time. Both can
// belong to an owner, a behaviour or an object: they wait while it isn't live (switched off, its object inactive, a
// behaviour paused by an error) and are dropped when it's destroyed or its scene stops. Behaviours get them as
// `this.tween()`, `this.after()` and `this.every()`. Both are thenables, so a script can `await this.after(1)`; a
// dropped one never resolves, so code awaiting it stops with its owner, as a coroutine would. `updateTweens()`
// advances them every frame while the scene runs, after the behaviours' update and before the animators.

export type EaseFn = (t: number) => number;

const bounceOut = (t: number): number => {
  const n = 7.5625, d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75;
  if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375;
  return n * (t -= 2.625 / d) * t + 0.984375;
};

/** Easing curves, 0 → 1 over 0 → 1: how a tween speeds up and slows down. */
export const EASINGS = {
  linear: (t: number) => t,
  easeIn: (t: number) => t * t * t,
  easeOut: (t: number) => 1 - (1 - t) ** 3,
  easeInOut: (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  sineInOut: (t: number) => -(Math.cos(Math.PI * t) - 1) / 2,
  /** Overshoots a little and settles back: pops. */
  backOut: (t: number) => 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2,
  /** Springs past the end and wobbles to rest. */
  elasticOut: (t: number) => (t === 0 || t === 1 ? t : 2 ** (-10 * t) * Math.sin(((t * 10 - 0.75) * 2 * Math.PI) / 3) + 1),
  /** Bounces like a dropped ball. */
  bounceOut,
} satisfies Record<string, EaseFn>;

export type EaseName = keyof typeof EASINGS;

/** What tweens and timers belong to: they wait while it isn't live and are dropped when it's destroyed. */
export type TimeOwner = Component | GameObject;

export interface TweenOptions {
  /** How it speeds up and slows down (default `easeInOut`). */
  ease?: EaseName | EaseFn;
  /** Seconds before it starts. */
  delay?: number;
  /** Times it plays again after the first; -1: forever. */
  repeat?: number;
  /** Repeats go back and forth instead of starting over. */
  yoyo?: boolean;
  /** Runs on unscaled time: it keeps going while the game is paused (Time.timeScale 0), as a pause menu does. */
  unscaled?: boolean;
  /** What it belongs to (default: the target's object, when the target is a transform or a component). */
  owner?: TimeOwner | null;
}

export interface TimerOptions {
  /** Counts unscaled time: it keeps going while the game is paused (Time.timeScale 0). */
  unscaled?: boolean;
  /** What it belongs to (default: nothing, so only cancel() ends it). */
  owner?: TimeOwner | null;
}

type Value = number | readonly number[];

/** A Behaviour, seen without importing it (behaviours.ts imports this file). */
interface Failing {
  _failed?: boolean;
  _fail?(err: unknown, hook: string): void;
}

const never = new Promise<never>(() => {});

/**
 * A property animation made by `tween()`: numbers, and lists of numbers (vectors, colors), move from where they are
 * when it starts to where they're asked to go; a transform's `rotation` turns the short way (slerp). `await` it: true
 * when it played to its end, false when it was stopped. `stop()`, `pause()` and `resume()` it.
 */
export class Tween implements PromiseLike<boolean> {
  readonly target: object;
  readonly duration: number;
  readonly unscaled: boolean;
  readonly owner: TimeOwner | null;
  private readonly to: Record<string, Value>;
  private from: Record<string, Value> | null = null;
  private readonly ease: EaseFn;
  private delay: number;
  private repeats: number;
  private readonly yoyo: boolean;
  private forward = true;
  private elapsed = 0;
  private paused = false;
  private done = false;
  private dropped = false;
  /** Whether it played to its end, once it's done. */
  private result = false;
  private resolve: ((finished: boolean) => void) | null = null;
  private promise: Promise<boolean> | null = null;

  constructor(target: object, to: Record<string, Value>, seconds: number, options: TweenOptions = {}) {
    this.target = target;
    this.to = to;
    this.duration = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const e = options.ease ?? 'easeInOut';
    this.ease = typeof e === 'function' ? e : (EASINGS[e] ?? EASINGS.easeInOut);
    this.delay = Math.max(0, Number.isFinite(options.delay) ? options.delay! : 0);
    const repeat = options.repeat ?? 0;
    this.repeats = repeat < 0 ? -1 : Math.floor(Number.isFinite(repeat) ? repeat : 0);
    this.yoyo = !!options.yoyo;
    this.unscaled = !!options.unscaled;
    this.owner = options.owner !== undefined ? options.owner : defaultOwner(target);
  }

  /** Whether it's still going (possibly paused or waiting out its delay). */
  get isPlaying(): boolean {
    return !this.done;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  /** Ends it where it is, or with `complete` where it would have ended. Code awaiting it gets `complete`. */
  stop(complete = false): void {
    if (this.done) return;
    if (complete) {
      this.start();
      this.apply(this.endsForward() ? 1 : 0);
    }
    this.finish(complete);
  }

  then<A = boolean, B = never>(
    onFulfilled?: ((finished: boolean) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    this.promise ??= this.dropped ? never : this.done ? Promise.resolve(this.result) : new Promise<boolean>((r) => (this.resolve = r));
    return this.promise.then(onFulfilled, onRejected);
  }

  /** Advances by `dt` seconds. Returns false once it's over. */
  _advance(dt: number): boolean {
    if (this.done) return false;
    if (this.paused) return true;
    if (this.delay > 0) {
      this.delay -= dt;
      if (this.delay > 0) return true;
      dt = -this.delay;
      this.delay = 0;
    }
    this.start();
    if (this.duration <= 0) {
      this.apply(this.endsForward() ? 1 : 0);
      this.finish(true);
      return false;
    }
    this.elapsed += dt;
    while (this.elapsed >= this.duration) {
      if (this.repeats === 0) {
        this.apply(this.forward ? 1 : 0);
        this.finish(true);
        return false;
      }
      // Every run that ended in this frame at once (a long frame, a short tween).
      let runs = Math.floor(this.elapsed / this.duration);
      if (this.repeats > 0) runs = Math.min(runs, this.repeats);
      this.elapsed -= runs * this.duration;
      if (this.repeats > 0) this.repeats -= runs;
      if (this.yoyo && runs % 2 === 1) this.forward = !this.forward;
    }
    const t = this.elapsed / this.duration;
    this.apply(this.forward ? t : 1 - t);
    return true;
  }

  /** Ends it without resolving: code awaiting it doesn't go on (its owner is gone, or it threw). */
  _drop(): void {
    this.done = this.dropped = true;
    this.resolve = null;
  }

  /** The direction of its last run, which is where it ends. */
  private endsForward(): boolean {
    return this.yoyo && this.repeats > 0 && this.repeats % 2 === 1 ? !this.forward : this.forward;
  }

  /** Remembers where the properties start, the first time it runs. */
  private start(): void {
    if (this.from) return;
    const from: Record<string, Value> = {};
    const t = this.target as Record<string, unknown>;
    for (const key of Object.keys(this.to)) {
      const v = t[key];
      from[key] = Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v as ArrayLike<number>) : typeof v === 'number' ? v : 0;
    }
    this.from = from;
  }

  /** Sets the properties `k` of the way (0: start, 1: end), eased. Lists are written in place, then assigned back. */
  private apply(k: number): void {
    const e = this.ease(Math.min(1, Math.max(0, k)));
    const t = this.target as Record<string, unknown>;
    for (const [key, to] of Object.entries(this.to)) {
      const from = this.from![key];
      if (typeof to === 'number') {
        t[key] = typeof from === 'number' ? from + (to - from) * e : to;
        continue;
      }
      const a = typeof from === 'number' ? [] : from;
      const value =
        this.target instanceof Transform && key === 'rotation' && to.length === 4 && a.length === 4
          ? quat.slerp(a as unknown as Quat, to as unknown as Quat, e)
          : to.map((v, i) => (typeof a[i] === 'number' ? a[i] + (v - a[i]) * e : v));
      const current = t[key];
      if ((Array.isArray(current) || ArrayBuffer.isView(current)) && (current as ArrayLike<number>).length === value.length) {
        const list = current as unknown as number[];
        for (let i = 0; i < value.length; i++) list[i] = value[i];
        t[key] = current;
      } else {
        t[key] = Array.from(value);
      }
    }
  }

  private finish(complete: boolean): void {
    this.done = true;
    this.result = complete;
    this.resolve?.(complete);
    this.resolve = null;
  }
}

/**
 * A call made later by `after()` (once) or `every()` (again and again). `await` it to wait until it first fires;
 * `cancel()` it, and it never fires again (code awaiting it doesn't go on).
 */
export class Timer implements PromiseLike<void> {
  /** Seconds until it fires next. */
  remaining: number;
  /** How many times it has fired. */
  fired = 0;
  private done = false;
  private resolve: (() => void) | null = null;
  private promise: Promise<void> | null = null;

  constructor(
    /** Seconds between firings. */
    readonly interval: number,
    private readonly callback: (() => unknown) | null,
    /** Fires every `interval` (every()), not once (after()). */
    readonly repeating: boolean,
    readonly unscaled: boolean,
    readonly owner: TimeOwner | null,
  ) {
    this.remaining = interval;
  }

  /** Whether it will still fire. */
  get isPending(): boolean {
    return !this.done;
  }

  cancel(): void {
    this._drop();
  }

  then<A = void, B = never>(onFulfilled?: (() => A | PromiseLike<A>) | null, onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<A | B> {
    this.promise ??= this.fired > 0 ? Promise.resolve() : this.done ? never : new Promise<void>((r) => (this.resolve = r));
    return this.promise.then(onFulfilled, onRejected);
  }

  /** Advances by `dt` seconds, firing as often as it came due. Returns false once it's over. */
  _advance(dt: number): boolean {
    if (this.done) return false;
    this.remaining -= dt;
    // A repeating timer fires once per interval that passed, but only a few times in one frame.
    for (let n = 0; this.remaining <= 1e-9 && n < 8; n++) {
      this.fired++;
      if (!this.repeating) this.done = true;
      const result: unknown = this.callback?.();
      if (result instanceof Promise) result.catch((err: unknown) => report(this.owner, err, this.repeating ? 'every' : 'after'));
      this.resolve?.();
      this.resolve = null;
      if (this.done) return false;
      this.remaining += this.interval;
    }
    if (this.remaining <= 0) this.remaining = this.interval;
    return true;
  }

  _drop(): void {
    this.done = true;
    this.resolve = null;
  }
}

function defaultOwner(target: object): TimeOwner | null {
  if (target instanceof Transform) return target.gameObject;
  if (target instanceof Component) return target.attached ? target.gameObject : null;
  return null;
}

/**
 * Live: enabled (a component; a behaviour not paused by an error) and active in a running scene. Not in a scene yet:
 * waiting. Destroyed, taken off its object, or in a scene that stopped (another scene loaded, Play stopped): gone.
 */
function ownerState(owner: TimeOwner | null): 'live' | 'waiting' | 'gone' {
  if (!owner) return 'live';
  if (owner.isDestroyed) return 'gone';
  let object: GameObject;
  if (owner instanceof Component) {
    if (!owner.attached) return 'gone';
    object = owner.gameObject;
  } else {
    object = owner;
  }
  const scene = object.scene;
  if (!scene) return 'waiting';
  if (!scene.running) return 'gone';
  const live = owner instanceof Component ? owner.isActiveAndEnabled && !(owner as Failing)._failed : object.activeInHierarchy;
  return live ? 'live' : 'waiting';
}

/** Reports an error thrown by a tween or a timer's callback: to its behaviour (which pauses, as after any error in its code), or the console. */
function report(owner: TimeOwner | null, err: unknown, what: string): void {
  const b = owner as (TimeOwner & Failing) | null;
  if (b && typeof b._fail === 'function') b._fail(err, what);
  else console.error(`${what}() threw:`, err);
}

const tweens: Tween[] = [];
const timers: Timer[] = [];
/** Bumped by clearTweens(), so an update that a callback cleared stops there. */
let generation = 0;

/**
 * Animates properties of `target` to the values in `to` over `seconds`, from where they are when it starts:
 * `tween(door.transform, { position: [0, 3, 0] }, 1)`, `tween(light, { intensity: 0 }, 0.5, { ease: 'easeOut' })`.
 */
export function tween(target: object, to: Record<string, Value>, seconds: number, options: TweenOptions = {}): Tween {
  const t = new Tween(target, to, seconds, options);
  tweens.push(t);
  return t;
}

/** Calls `fn` (if given) once after `seconds`. `await after(1)` waits a second of game time. */
export function after(seconds: number, fn?: () => unknown, options: TimerOptions = {}): Timer {
  const t = new Timer(Math.max(0, Number.isFinite(seconds) ? seconds : 0), fn ?? null, false, !!options.unscaled, options.owner ?? null);
  timers.push(t);
  return t;
}

/** Calls `fn` every `seconds` (the first time after `seconds`) until it's cancelled. */
export function every(seconds: number, fn: () => unknown, options: TimerOptions = {}): Timer {
  const t = new Timer(Math.max(1e-3, Number.isFinite(seconds) ? seconds : 1), fn, true, !!options.unscaled, options.owner ?? null);
  timers.push(t);
  return t;
}

/** How many tweens and timers are going (for debugging and tests). */
export function activeTweens(): { tweens: number; timers: number } {
  return { tweens: tweens.length, timers: timers.length };
}

/**
 * Advances every tween and timer: `dt` game seconds (scaled), `unscaledDt` real ones. Ones whose owner isn't live
 * wait; ones whose owner is gone are dropped. `Engine.step` calls it while playing, after the behaviours' update.
 */
export function updateTweens(dt: number, unscaledDt: number): void {
  const gen = generation;
  if (advanceAll(tweens, dt, unscaledDt, gen)) advanceAll(timers, dt, unscaledDt, gen);
}

/** Advances a list and compacts it in place. Ones added meanwhile (a callback starting another) wait for the next frame. */
function advanceAll(list: (Tween | Timer)[], dt: number, unscaledDt: number, gen: number): boolean {
  const n = list.length;
  let j = 0;
  for (let i = 0; i < n; i++) {
    const x = list[i];
    const state = ownerState(x.owner);
    let keep = false;
    if (state === 'gone') {
      x._drop();
    } else if (state === 'waiting') {
      keep = x instanceof Tween ? x.isPlaying : x.isPending;
    } else {
      try {
        keep = x._advance(x.unscaled ? unscaledDt : dt);
      } catch (err) {
        x._drop();
        report(x.owner, err, x instanceof Tween ? 'tween' : x.repeating ? 'every' : 'after');
      }
    }
    // A callback stopped everything (clearTweens): the list is new.
    if (generation !== gen) return false;
    if (keep) list[j++] = x;
  }
  list.splice(j, n - j);
  return true;
}

/** Drops every tween and timer, without resolving them (Play stopping, a run ending). */
export function clearTweens(): void {
  generation++;
  const all = [...tweens, ...timers];
  tweens.length = timers.length = 0;
  for (const x of all) x._drop();
}
