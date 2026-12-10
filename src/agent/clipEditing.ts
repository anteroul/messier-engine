// Edits to an animation clip, for the editor's timeline panel and the agents' animation tools (animationTools.ts).
// AnimationClip is immutable (typed arrays, a duration fixed at construction), so an edit works on an EditClip (plain
// arrays), and the caller builds a new clip and .anim text from it. No DOM here: tests/unit/clip-editing.test.ts runs
// these under Node.

import { AnimationClip, channelWidth, type AnimationEvent, type AnimationLabel, type Interpolation } from '../engine/animation';

export interface EditChannel {
  path: string;
  property: string;
  interpolation: Interpolation;
  times: number[];
  /** Per key: `width` values, or for cubic channels in-tangent, value and out-tangent. */
  values: number[];
  width: number;
}

export interface EditClip {
  name: string;
  frameRate: number;
  channels: EditChannel[];
  labels: AnimationLabel[];
  events: AnimationEvent[];
}

/** A key: its channel's index and its own. */
export interface KeyRef {
  channel: number;
  key: number;
}

export function toEdit(clip: AnimationClip): EditClip {
  return {
    name: clip.name,
    frameRate: clip.frameRate,
    channels: clip.channels.map((c) => ({
      path: c.path, property: c.property, interpolation: c.interpolation, times: Array.from(c.times), values: Array.from(c.values), width: channelWidth(c),
    })),
    labels: clip.labels.map((l) => ({ ...l })),
    events: clip.events.map((e) => ({ ...e })),
  };
}

export function fromEdit(e: EditClip): AnimationClip {
  const channels = e.channels
    .filter((c) => c.times.length)
    .map((c) => ({ path: c.path, property: c.property, interpolation: c.interpolation, times: new Float32Array(c.times), values: new Float32Array(c.values) }));
  return new AnimationClip(e.name, channels, { labels: e.labels.map((l) => ({ ...l })), events: e.events.map((x) => ({ ...x })), frameRate: e.frameRate });
}

/** `t` on the clip's frame grid. */
export const snapTime = (t: number, frameRate: number) => Math.max(0, Math.round(t * frameRate) / frameRate);

/** Keys closer than this many frames are the same key. */
const SAME_KEY = 0.25;

const valuesPerKey = (c: EditChannel) => c.width * (c.interpolation === 'cubic' ? 3 : 1);

/** A key's value (not its tangents). */
export function keyValue(c: EditChannel, key: number): number[] {
  const n = valuesPerKey(c), off = key * n + (c.interpolation === 'cubic' ? c.width : 0);
  return c.values.slice(off, off + c.width);
}

/** The channel of an object's property, or -1. */
export const findChannel = (e: EditClip, path: string, property: string) => e.channels.findIndex((c) => c.path === path && c.property === property);

/**
 * Sets the key of `path`'s `property` at `time` to `value` (replacing a key within a quarter frame of it), creating the
 * channel when there's none: rotations and numbers interpolate linearly, `active` and booleans step (`stepped`).
 * Returns the key's ref.
 */
export function setKey(e: EditClip, path: string, property: string, time: number, value: readonly number[], stepped = false): KeyRef {
  let ci = findChannel(e, path, property);
  if (ci < 0) {
    ci = e.channels.length;
    e.channels.push({ path, property, interpolation: stepped ? 'step' : 'linear', times: [], values: [], width: value.length });
  }
  const c = e.channels[ci];
  const n = valuesPerKey(c);
  const cubic = c.interpolation === 'cubic';
  const keyValues = cubic ? [...zeros(c.width), ...value.slice(0, c.width), ...zeros(c.width)] : value.slice(0, c.width);
  const near = c.times.findIndex((t) => Math.abs(t - time) * e.frameRate < SAME_KEY);
  if (near >= 0) {
    // A cubic key keeps its tangents.
    const off = near * n + (cubic ? c.width : 0);
    for (let i = 0; i < c.width; i++) c.values[off + i] = value[i];
    return { channel: ci, key: near };
  }
  let at = c.times.findIndex((t) => t > time);
  if (at < 0) at = c.times.length;
  c.times.splice(at, 0, time);
  c.values.splice(at * n, 0, ...keyValues);
  return { channel: ci, key: at };
}

/** Removes keys; channels left without keys go. */
export function removeKeys(e: EditClip, refs: readonly KeyRef[]): void {
  const byChannel = groupByChannel(refs);
  for (const [ci, keys] of byChannel) {
    const c = e.channels[ci];
    if (!c) continue;
    const n = valuesPerKey(c);
    for (const k of [...keys].sort((a, b) => b - a)) {
      if (k >= c.times.length) continue;
      c.times.splice(k, 1);
      c.values.splice(k * n, n);
    }
  }
  e.channels = e.channels.filter((c) => c.times.length);
}

/**
 * Moves keys by `dt` seconds (not before 0). A moved key landing on one that stays replaces it. Returns the moved keys'
 * new refs (channels that lose every key are kept until the end, so refs stay valid; empty ones are dropped last).
 */
export function moveKeys(e: EditClip, refs: readonly KeyRef[], dt: number): KeyRef[] {
  const out: KeyRef[] = [];
  for (const [ci, keys] of groupByChannel(refs)) {
    const c = e.channels[ci];
    if (!c) continue;
    const n = valuesPerKey(c);
    const moving = new Set(keys);
    const entries = c.times.map((t, k) => ({ t: moving.has(k) ? Math.max(0, t + dt) : t, v: c.values.slice(k * n, k * n + n), moved: moving.has(k) }));
    // Stayers that a moved key lands on are dropped.
    const kept = entries.filter((x) => x.moved || !entries.some((m) => m.moved && Math.abs(m.t - x.t) * e.frameRate < SAME_KEY));
    kept.sort((a, b) => a.t - b.t || Number(a.moved) - Number(b.moved));
    c.times = kept.map((x) => x.t);
    c.values = kept.flatMap((x) => x.v);
    kept.forEach((x, k) => x.moved && out.push({ channel: ci, key: k }));
  }
  return out;
}

/** Changes a channel's interpolation; turning cubic adds flat tangents, leaving it drops them. */
export function setInterpolation(e: EditClip, channel: number, interpolation: Interpolation): void {
  const c = e.channels[channel];
  if (!c || c.interpolation === interpolation) return;
  const values: number[] = [];
  for (let k = 0; k < c.times.length; k++) {
    const v = keyValue(c, k);
    if (interpolation === 'cubic') values.push(...zeros(c.width), ...v, ...zeros(c.width));
    else values.push(...v);
  }
  c.values = values;
  c.interpolation = interpolation;
}

/** The time of a key. */
export const keyTime = (e: EditClip, ref: KeyRef) => e.channels[ref.channel]?.times[ref.key] ?? 0;

/** A copied key: where it goes, its time after the earliest copied key, and its values (with tangents when cubic). */
export interface CopiedKey {
  path: string;
  property: string;
  interpolation: Interpolation;
  width: number;
  time: number;
  values: number[];
}

/** Copies keys, their times made relative to the earliest, so they can be pasted at another time or into another clip. */
export function copyKeys(e: EditClip, refs: readonly KeyRef[]): CopiedKey[] {
  const out: CopiedKey[] = [];
  for (const [ci, keys] of groupByChannel(refs)) {
    const c = e.channels[ci];
    if (!c) continue;
    const n = valuesPerKey(c);
    for (const k of keys) {
      if (k >= c.times.length) continue;
      out.push({ path: c.path, property: c.property, interpolation: c.interpolation, width: c.width, time: c.times[k], values: c.values.slice(k * n, k * n + n) });
    }
  }
  const start = Math.min(...out.map((k) => k.time));
  for (const k of out) k.time -= start;
  return out;
}

/**
 * Pastes copied keys with the earliest at `time`, onto the same objects' properties (keys there are replaced). A
 * property without a channel gets one with the copied interpolation; an existing channel keeps its own, so its keys
 * take only the copied values (tangents only between cubic channels). Keys whose width doesn't match the channel's are
 * left out. Returns the pasted keys' refs.
 */
export function pasteKeys(e: EditClip, keys: readonly CopiedKey[], time: number): KeyRef[] {
  const placed: [number, number][] = [];
  for (const k of keys) {
    const t = snapTime(time + k.time, e.frameRate);
    let ci = findChannel(e, k.path, k.property);
    if (ci < 0) {
      ci = e.channels.length;
      e.channels.push({ path: k.path, property: k.property, interpolation: k.interpolation, times: [], values: [], width: k.width });
    }
    const c = e.channels[ci];
    if (c.width !== k.width) continue;
    const from = k.interpolation === 'cubic' ? k.width : 0;
    const value = k.values.slice(from, from + k.width);
    const keyValues = c.interpolation !== 'cubic' ? value : k.interpolation === 'cubic' ? k.values : [...zeros(c.width), ...value, ...zeros(c.width)];
    const n = valuesPerKey(c);
    const near = c.times.findIndex((x) => Math.abs(x - t) * e.frameRate < SAME_KEY);
    if (near >= 0) {
      c.times.splice(near, 1);
      c.values.splice(near * n, n);
    }
    let at = c.times.findIndex((x) => x > t);
    if (at < 0) at = c.times.length;
    c.times.splice(at, 0, t);
    c.values.splice(at * n, 0, ...keyValues);
    placed.push([ci, t]);
  }
  // Key indices shift as later keys go in, so find each key by its time at the end.
  const out: KeyRef[] = [];
  for (const [ci, t] of placed) {
    const c = e.channels[ci];
    const key = c ? c.times.indexOf(t) : -1;
    if (key >= 0 && !out.some((r) => r.channel === ci && r.key === key)) out.push({ channel: ci, key });
  }
  return out;
}

function groupByChannel(refs: readonly KeyRef[]): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (const r of refs) {
    const list = m.get(r.channel) ?? [];
    if (!list.includes(r.key)) list.push(r.key);
    m.set(r.channel, list);
  }
  return m;
}

const zeros = (n: number) => new Array<number>(n).fill(0);
