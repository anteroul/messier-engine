// .anim assets: an AnimationClip made in the editor, saved as JSON (assets/**/*.anim, one clip per file).
//
// { "format": "messier-animation", "version": 1, "name": "Door", "frameRate": 30,
//   "channels": [{ "path": "Hinge", "property": "rotation", "interpolation": "linear", "times": [0, 1], "values": [...] }],
//   "labels": [{ "name": "open", "time": 1 }], "events": [{ "time": 1, "name": "opened" }] }
//
// The file has its own version (not SCENE_VERSION): it isn't a scene, and it changes on its own schedule. Reading
// skips what doesn't make sense (with a warning) instead of failing, like scenes do.

import { AnimationClip, type AnimationChannel, type AnimationEvent, type AnimationLabel, type Interpolation } from './animation';
import { isTransformProperty } from './animatedFields';
import { isObject, type Json } from './data';

export const ANIM_EXTENSION = '.anim';
export const ANIM_FORMAT = 'messier-animation';
export const ANIM_VERSION = 1;

export const isAnimFile = (name: string) => name.toLowerCase().endsWith(ANIM_EXTENSION);

const INTERPOLATIONS: readonly Interpolation[] = ['linear', 'step', 'cubic'];
const TRANSFORM_WIDTH = { position: 3, rotation: 4, scale: 3 } as const;

/** The file text of a clip. Number lists stay on one line, so a diff shows which keys changed. */
export function encodeAnimationClip(clip: AnimationClip): string {
  const doc = {
    format: ANIM_FORMAT,
    version: ANIM_VERSION,
    name: clip.name,
    frameRate: clip.frameRate,
    channels: clip.channels.map((c) => ({
      path: c.path,
      property: c.property,
      interpolation: c.interpolation,
      times: Array.from(c.times, round),
      values: Array.from(c.values, round),
    })),
    labels: clip.labels.map((l) => ({ name: l.name, time: round(l.time) })),
    events: clip.events.map((e) => ({ time: round(e.time), name: e.name, ...(e.arg !== undefined ? { arg: e.arg } : {}) })),
  };
  return `${JSON.stringify(doc, null, 2).replace(/\[([^[\]{}"]*)\]/g, oneLine)}\n`;
}

/** Puts an array of numbers on one line (`[1, 2.5, -3]`); other arrays stay as they are. */
function oneLine(whole: string, inner: string): string {
  const items = inner.split(',').map((s) => s.trim());
  return items.every((s) => s !== '' && Number.isFinite(Number(s))) ? `[${items.join(', ')}]` : whole;
}

/** The shortest decimal that reads back as the same float32 (0.1, not 0.10000000149011612). */
function round(x: number): number {
  const f = Math.fround(x);
  for (let p = 1; p < 9; p++) {
    const d = Number(f.toPrecision(p));
    if (Math.fround(d) === f) return d;
  }
  return f;
}

/**
 * The clip in an .anim file's bytes or text. `name` is used when the file has none (its file name, say). Throws when
 * it isn't an .anim file or was saved by a newer Messier; channels, labels and events that don't make sense are
 * skipped with a warning.
 */
export function readAnimationClip(data: Uint8Array | string, name: string, warn: (message: string) => void = () => {}): AnimationClip {
  const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('Not a Messier animation (invalid JSON)');
  }
  if (!isObject(doc) || doc.format !== ANIM_FORMAT) throw new Error('Not a Messier animation');
  const v = doc.version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error('Animation has no version');
  if (v > ANIM_VERSION) throw new Error(`Animation was saved by a newer Messier (format ${v}; this version reads up to ${ANIM_VERSION})`);
  const clipName = typeof doc.name === 'string' && doc.name ? doc.name : name;
  const channels: AnimationChannel[] = [];
  if (Array.isArray(doc.channels)) {
    doc.channels.forEach((c, i) => {
      const ch = isObject(c) ? readChannel(c) : `channel ${i} isn't an object`;
      if (typeof ch === 'string') warn(`${clipName}: ${ch}`);
      else channels.push(ch);
    });
  }
  const labels: AnimationLabel[] = [];
  for (const l of Array.isArray(doc.labels) ? doc.labels : []) {
    if (isObject(l) && typeof l.name === 'string' && num(l.time)) labels.push({ name: l.name, time: l.time });
    else warn(`${clipName}: a label needs a name and a time`);
  }
  const events: AnimationEvent[] = [];
  for (const e of Array.isArray(doc.events) ? doc.events : []) {
    if (!isObject(e) || typeof e.name !== 'string' || !e.name || !num(e.time)) {
      warn(`${clipName}: an event needs a name and a time`);
      continue;
    }
    const ev: AnimationEvent = { time: e.time, name: e.name };
    if (num(e.arg) || typeof e.arg === 'string') ev.arg = e.arg;
    events.push(ev);
  }
  return new AnimationClip(clipName, channels, { labels, events, frameRate: num(doc.frameRate) ? doc.frameRate : undefined });
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A channel, or why it can't be one. */
function readChannel(c: Json): AnimationChannel | string {
  const where = typeof c.property === 'string' ? `${c.path || '(root)'} ${c.property}` : 'a channel';
  if (typeof c.path !== 'string' || typeof c.property !== 'string' || !c.property) return `${where} needs a path and a property`;
  const interpolation = INTERPOLATIONS.includes(c.interpolation as Interpolation) ? (c.interpolation as Interpolation) : 'linear';
  if (!Array.isArray(c.times) || !Array.isArray(c.values) || !c.times.every(num) || !c.values.every(num)) return `${where} needs number lists of times and values`;
  const times = c.times as number[], values = c.values as number[];
  if (!times.length) return `${where} has no keys`;
  for (let i = 1; i < times.length; i++) if (times[i] < times[i - 1]) return `${where}: key times must go up`;
  const perKey = values.length / (times.length * (interpolation === 'cubic' ? 3 : 1));
  const width = isTransformProperty(c.property) ? TRANSFORM_WIDTH[c.property] : perKey;
  if (perKey !== width || !Number.isInteger(width) || width < 1 || width > 4) return `${where}: ${values.length} values don't fit ${times.length} keys`;
  return { path: c.path, property: c.property, interpolation, times: new Float32Array(times), values: new Float32Array(values) };
}
