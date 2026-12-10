// Tools for animation clips (src/engine/animation.ts) and the animators that play them. Clips agents make are .anim
// assets, the same files the editor's timeline makes and edits: one clip each, under assets/. Every edit builds a new
// clip from an EditClip (clipEditing.ts) and hands it to the host, which writes the file and swaps the clip into the
// animators using it (and, in the editor, makes the call one undo step). Models' own clips are read-only: copying one
// into an .anim (create_animation_clip with copy) makes it editable, as the timeline's "Make editable" does.
import { AnimationClip, channelWidth, type AnimationChannel, type AnimationEvent, type AnimationLabel, type Interpolation } from '../engine/animation';
import { animatableProperties, bindField, isTransformProperty, propertyWidth } from '../engine/animatedFields';
import { Animator } from '../engine/animator';
import { quat } from '../engine/math';
import type { GameObject, Scene } from '../engine/scene';
import { resolvePath } from '../engine/skin';
import { findChannel, fromEdit, removeKeys, setInterpolation, setKey, toEdit, type EditClip } from './clipEditing';
import { findObject, objectRef, round } from './describe';
import { array, boolean, number, object, string } from './schema';
import { fail, findAsset } from './lookup';
import type { AgentTool, AssetInfo, ToolContext, ToolOutput } from './tools';

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });

const INTERPOLATIONS: readonly Interpolation[] = ['linear', 'step', 'cubic'];
/** Keys get_animation_clip lists before it asks for a narrower request. */
const MAX_KEYS = 2000;

const CLIP = string('An .anim asset: its path under assets/ (Walk.anim), name or id');
const OBJECT = string("The object with the Animator: its path from the top level ('Player/Body') or '#id'");
const PATH = string("The animated object's path from the animator's object ('' = the animator's object itself; 'Arm/Hand' = a descendant)");
const PROPERTY = string(
  "position, rotation or scale (local); active; morphWeights; '<component>.<field>' such as light.intensity, material.baseColor or " +
    "camera.fovDeg; or '<behaviour or script>.<parameter>' such as Rotator.speedY",
);
const VALUE = array(number(), 'The value: 3 numbers for position and scale, rotation as Euler degrees XYZ (3) or a quaternion x, y, z, w (4), 1 for numbers and active (0/1), a color 3 or 4', 1, 4);

function target(ctx: ToolContext, ref: unknown): GameObject {
  const found = findObject(ctx.host.scene, String(ref));
  return typeof found === 'string' ? fail(found) : found;
}

/** An .anim asset and its loaded clip. */
function animAsset(ctx: ToolContext, key: unknown): { asset: AssetInfo; clip: AnimationClip } {
  const asset = findAsset(ctx.host, String(key), ['animation']);
  const clip = ctx.host.animation(asset.id, 0) ?? fail(`${asset.path ?? asset.name} didn't load (see check_project)`);
  return { asset, clip };
}

/** The animators in the scene that play the asset's clip. */
function users(ctx: ToolContext, assetId: string): Animator[] {
  const out: Animator[] = [];
  ctx.host.scene.traverse((o) => {
    for (const a of o.getComponents(Animator)) if (a.clips.some((c) => c.ref && 'asset' in c.ref && c.ref.asset === assetId)) out.push(a);
  });
  return out;
}

const assetLabel = (a: AssetInfo) => a.path ?? a.name;

// ---- describing

interface KeyOut {
  time: number;
  value: number[];
  in?: number[];
  out?: number[];
}

/** A channel's keys as the tools take them: rotations as Euler degrees (a cubic key's tangents stay quaternion units). */
function keysOf(c: AnimationChannel): KeyOut[] {
  const n = channelWidth(c);
  const cubic = c.interpolation === 'cubic';
  const r = (v: Iterable<number>) => Array.from(v, (x) => round(x));
  return Array.from(c.times, (t, k) => {
    const at = (cubic ? k * 3 + 1 : k) * n;
    const v = c.values.subarray(at, at + n);
    const key: KeyOut = { time: round(t), value: c.property === 'rotation' ? r(eulerDeg(v)) : r(v) };
    if (cubic) {
      key.in = r(c.values.subarray(at - n, at));
      key.out = r(c.values.subarray(at + n, at + 2 * n));
    }
    return key;
  });
}

/**
 * A rotation key as Euler degrees XYZ (quat.fromEulerDeg's inverse), in double precision and with the middle angle
 * from atan2, so a stored 90° reads back as 90 and not 89.98 (asin of a float32 near 1).
 */
function eulerDeg(q: ArrayLike<number>): [number, number, number] {
  const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
  const m11 = 1 - 2 * (y * y + z * z), m12 = 2 * (x * y - z * w), m13 = 2 * (x * z + y * w);
  const m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - x * w);
  const m32 = 2 * (y * z + x * w), m33 = 1 - 2 * (x * x + y * y);
  const cy = Math.hypot(m11, m12);
  const deg = 180 / Math.PI;
  if (cy < 1e-6) return [Math.atan2(m32, m22) * deg, Math.atan2(m13, cy) * deg, 0];
  return [Math.atan2(-m23, m33) * deg, Math.atan2(m13, cy) * deg, Math.atan2(-m12, m11) * deg];
}

function describeClip(clip: AnimationClip, source: Record<string, unknown>, filter: { path?: string; property?: string }): Record<string, unknown> {
  const channels = clip.channels.filter((c) => (filter.path === undefined || c.path === filter.path) && (filter.property === undefined || c.property === filter.property));
  const total = channels.reduce((n, c) => n + c.times.length, 0);
  const withKeys = total <= MAX_KEYS;
  return {
    name: clip.name,
    ...source,
    frameRate: clip.frameRate,
    duration: round(clip.duration),
    channels: channels.map((c) => ({
      path: c.path,
      property: c.property,
      interpolation: c.interpolation,
      ...(withKeys ? { keys: keysOf(c) } : { keyCount: c.times.length, from: round(c.times[0] ?? 0), to: round(c.times.at(-1) ?? 0) }),
    })),
    ...(withKeys ? {} : { note: `${total} keys: pass path or property to see them` }),
    labels: clip.labels.map((l) => ({ name: l.name, time: round(l.time) })),
    events: clip.events.map((e) => ({ time: round(e.time), name: e.name, ...(e.arg !== undefined ? { arg: e.arg } : {}) })),
  };
}

const getAnimationClip: AgentTool = {
  name: 'get_animation_clip',
  description:
    "An animation clip's channels (which object, which property), their keys, its labels and events. Name an .anim asset with clip, or an " +
    "object with an Animator (and the clip's name, default its first) to read one of a model's own clips. Rotations are given as Euler " +
    'degrees XYZ. Long clips list only their channels unless you pass path or property.',
  input: object({
    clip: CLIP,
    object: OBJECT,
    name: string("With object: the clip's name on its animator (default: the one it plays first)"),
    path: string('Only the channels of this path'),
    property: string('Only the channels of this property'),
  }),
  mutates: false,
  scoped: true,
  run(input, ctx) {
    const filter = { path: input.path as string | undefined, property: input.property as string | undefined };
    if (typeof input.clip === 'string') {
      const { asset, clip } = animAsset(ctx, input.clip);
      const usedBy = users(ctx, asset.id).map((a) => objectRef(a.gameObject));
      return json(describeClip(clip, { asset: assetLabel(asset), editable: true, ...(usedBy.length ? { usedBy } : {}) }, filter));
    }
    if (typeof input.object !== 'string') return fail('Pass clip (an .anim asset) or object (with an Animator)');
    const obj = target(ctx, input.object);
    const animator = obj.getComponent(Animator) ?? fail(`${objectRef(obj)} has no Animator`);
    const name = typeof input.name === 'string' && input.name ? input.name : null;
    const clip = (name ? animator.getClip(name) : (animator.getClip(animator.clip) ?? animator.clips[0])) ?? fail(
      `${objectRef(obj)}'s animator has ${animator.clips.length ? `no clip "${name}". Its clips: ${animator.clips.map((c) => c.name).join(', ')}` : 'no clips'}`,
    );
    const ref = clip.ref;
    const asset = ref && 'asset' in ref ? ctx.host.assets().find((a) => a.id === ref.asset) : undefined;
    const editable = asset?.kind === 'animation';
    return json(describeClip(clip, { ...(asset ? { asset: assetLabel(asset) } : {}), editable, ...(editable ? {} : { note: "a model's clip: create_animation_clip with copy makes an editable copy" }) }, filter));
  },
};

// ---- animators

/** Adds `clip` to the object's animator (one with the clip's name is replaced), making the Animator when there is none. */
function addToAnimator(ctx: ToolContext, obj: GameObject, clip: AnimationClip, playFirst: boolean): Animator {
  let animator = obj.getComponent(Animator);
  if (!animator) {
    animator = new Animator({ playOnStart: true });
    ctx.changes.attach(obj, animator);
  }
  ctx.changes.set(animator, 'clips', [...animator.clips.filter((c) => c.name !== clip.name), clip]);
  if (playFirst) ctx.changes.set(animator, 'clip', clip.name);
  return animator;
}

/** Where the animator's state machine names a clip. */
function clipUses(animator: Animator, name: string): string[] {
  const out: string[] = [];
  for (const layer of animator.layers) {
    for (const s of layer.states) {
      if (s.clip === name || s.blend?.motions.some((m) => m.clip === name)) out.push(`state "${s.name}"${animator.layers.length > 1 ? ` (layer ${layer.name})` : ''}`);
    }
  }
  return out;
}

const addAnimatorClip: AgentTool = {
  name: 'add_animator_clip',
  description:
    "Adds an .anim clip to an object's Animator (made when the object has none, playing on start), so it can play it: scripts call " +
    "animator.play('Name') or crossFade, states name it, and the first clip (or the one set as play first) plays on start. A clip with the " +
    'same name is replaced. Channel paths in the clip are from this object.',
  input: object({ object: OBJECT, clip: CLIP, playFirst: boolean('Make it the clip the animator plays on start') }, ['object', 'clip']),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const obj = target(ctx, input.object);
    const { asset, clip } = animAsset(ctx, input.clip);
    const animator = addToAnimator(ctx, obj, clip, input.playFirst === true);
    const missing = clip.channels.filter((c) => !resolvePath(obj, c.path)).map((c) => c.path || '(root)');
    return json({
      object: objectRef(obj),
      clips: animator.clips.map((c) => c.name),
      added: assetLabel(asset),
      ...(missing.length ? { warning: `paths not found under ${objectRef(obj)}: ${[...new Set(missing)].join(', ')}` } : {}),
    });
  },
};

const removeAnimatorClip: AgentTool = {
  name: 'remove_animator_clip',
  description: "Takes a clip off an object's Animator, by its name. The clip's .anim asset stays in the project.",
  input: object({ object: OBJECT, name: string("The clip's name on the animator") }, ['object', 'name']),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const obj = target(ctx, input.object);
    const animator = obj.getComponent(Animator) ?? fail(`${objectRef(obj)} has no Animator`);
    const name = String(input.name);
    if (!animator.getClip(name)) return fail(`${objectRef(obj)}'s animator has no clip "${name}". Its clips: ${animator.clips.map((c) => c.name).join(', ') || 'none'}`);
    ctx.changes.set(animator, 'clips', animator.clips.filter((c) => c.name !== name));
    if (animator.clip === name) ctx.changes.set(animator, 'clip', '');
    const uses = clipUses(animator, name);
    return json({
      object: objectRef(obj),
      clips: animator.clips.map((c) => c.name),
      ...(uses.length ? { warning: `still named by ${uses.join(', ')}: those states play nothing until it's back` } : {}),
    });
  },
};

// ---- making and editing clips

const createAnimationClip: AgentTool = {
  name: 'create_animation_clip',
  description:
    'Makes a new animation clip, saved as an .anim asset (assets/<name>.anim), that set_animation_keys fills. With object, it goes on ' +
    "that object's Animator (made when missing), and channel paths are from that object. With copy, the clip named name on the object's " +
    "animator (a model's own, read-only clip) is copied into the asset and used in its place, so it can be edited.",
  input: object(
    {
      name: string('The clip name (also its file name), e.g. Open, Walk, Pulse'),
      object: OBJECT,
      copy: boolean("Copy the object's animator clip of this name instead of starting empty"),
      frameRate: number('Frames per second the timeline shows and snaps to (default 30; playback is not tied to it)', 1, 240),
      playFirst: boolean('With object: make it the clip the animator plays on start'),
    },
    ['name'],
  ),
  mutates: true,
  scoped: true,
  async run(input, ctx) {
    const name = String(input.name).trim();
    if (!name) return fail('name is empty');
    const obj = typeof input.object === 'string' ? target(ctx, input.object) : null;
    let clip: AnimationClip;
    if (input.copy === true) {
      if (!obj) return fail('copy needs object: the object whose animator has the clip');
      const animator = obj.getComponent(Animator) ?? fail(`${objectRef(obj)} has no Animator`);
      const source = animator.getClip(name) ?? fail(`${objectRef(obj)}'s animator has no clip "${name}". Its clips: ${animator.clips.map((c) => c.name).join(', ') || 'none'}`);
      clip = new AnimationClip(name, source.channels.map((c) => ({ ...c, times: c.times.slice(), values: c.values.slice() })), {
        labels: source.labels, events: source.events, frameRate: typeof input.frameRate === 'number' ? input.frameRate : source.frameRate,
      });
    } else {
      if (obj?.getComponent(Animator)?.getClip(name)) return fail(`${objectRef(obj)}'s animator already has a clip "${name}"`);
      clip = new AnimationClip(name, [], { frameRate: typeof input.frameRate === 'number' ? input.frameRate : 30 });
    }
    const asset = await ctx.host.createAnimation(clip, ctx.changes);
    const animator = obj ? addToAnimator(ctx, obj, clip, input.playFirst === true) : null;
    return json({
      created: assetLabel(asset),
      name,
      ...(clip.channels.length ? { channels: clip.channels.length, duration: round(clip.duration) } : {}),
      ...(obj && animator ? { object: objectRef(obj), clips: animator.clips.map((c) => c.name) } : {}),
    });
  },
};

/** What a key's value must be for `property` at `path`, checked against an animator using the clip when there is one. */
function expectWidth(ctx: ToolContext, assetId: string, e: EditClip, path: string, property: string): { width: number | null; stepped: boolean; note?: string } {
  const animators = users(ctx, assetId);
  const existing = e.channels[findChannel(e, path, property)];
  if (!animators.length) {
    const width = isTransformProperty(property) ? (property === 'rotation' ? 4 : 3) : (existing?.width ?? null);
    return { width, stepped: property === 'active', note: "no animator in this scene plays the clip, so the path and property weren't checked" };
  }
  const root = animators[0].gameObject;
  const obj = resolvePath(root, path) ?? fail(`There's no "${path}" under ${objectRef(root)}, the object whose animator plays the clip. Paths are from it: ${childPaths(root)}`);
  const width = propertyWidth(obj, property);
  if (!width) return fail(`${objectRef(obj)} can't animate "${property}". It can: ${animatableProperties(obj).join(', ')}`);
  return { width, stepped: property === 'active' || !!bindField(obj, property)?.stepped };
}

/** A few paths under `root`, for error messages. */
function childPaths(root: GameObject): string {
  const out: string[] = ["'' (itself)"];
  const walk = (o: GameObject, prefix: string) => {
    for (const c of o.children) {
      if (out.length >= 20) return;
      const p = prefix ? `${prefix}/${c.name}` : c.name;
      out.push(p);
      walk(c, p);
    }
  };
  walk(root, '');
  return out.join(', ');
}

/** The value as the channel stores it: Euler degrees become a quaternion for rotations. */
function storedValue(property: string, value: number[], width: number | null): number[] {
  if (property === 'rotation' && value.length === 3) return [...quat.fromEulerDeg(value[0], value[1], value[2])];
  if (width !== null && value.length !== width) {
    return fail(`${property} takes ${width} number${width > 1 ? 's' : ''} per key${property === 'rotation' ? ' (or 3 Euler degrees)' : ''}, not ${value.length}`);
  }
  return value;
}

/** Writes the edited clip back to its asset; returns the new clip. */
function commit(ctx: ToolContext, asset: AssetInfo, e: EditClip): AnimationClip {
  const next = fromEdit(e);
  ctx.host.writeAnimation(asset.id, next, ctx.changes);
  return next;
}

const KEY = object(
  {
    time: number('Seconds from the start of the clip', 0),
    value: VALUE,
    in: array(number(), 'Cubic only: the in-tangent, per second (default 0; quaternion units for rotations)', 1, 4),
    out: array(number(), 'Cubic only: the out-tangent, per second (default 0)', 1, 4),
  },
  ['time', 'value'],
);

const setAnimationKeys: AgentTool = {
  name: 'set_animation_keys',
  description:
    "Keys one property of one object in an .anim clip: each key sets the value at a time, replacing a key at about the same time; the " +
    "channel is made on the first key. Between keys values follow the interpolation: linear (rotations take the shortest way), step " +
    '(holds until the next key: the default for active and on/off fields), or cubic (smooth, with tangents). Use replace to drop the ' +
    "property's other keys first. A clip that loops should end on the value it starts with.",
  input: object(
    {
      clip: CLIP,
      path: PATH,
      property: PROPERTY,
      keys: array(KEY, 'The keys', 1, 1000),
      interpolation: string('How values change between keys (default linear, or step for active)', INTERPOLATIONS),
      replace: boolean("Remove the property's existing keys first"),
    },
    ['clip', 'path', 'property', 'keys'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const { asset, clip } = animAsset(ctx, input.clip);
    const path = String(input.path).trim().replace(/^\/+|\/+$/g, '');
    const property = String(input.property).trim();
    const e = toEdit(clip);
    const { width, stepped, note } = expectWidth(ctx, asset.id, e, path, property);
    const keys = input.keys as { time: number; value: number[]; in?: number[]; out?: number[] }[];
    const values = keys.map((k) => storedValue(property, k.value, width));
    const w = width ?? values[0].length;
    if (values.some((v) => v.length !== w)) return fail(`every key of ${property} needs ${w} numbers`);
    let ci = findChannel(e, path, property);
    if (ci >= 0 && e.channels[ci].width !== w) return fail(`${path || '(root)'} ${property} has ${e.channels[ci].width} numbers per key, not ${w}`);
    if (ci >= 0 && input.replace === true) {
      e.channels[ci].times = [];
      e.channels[ci].values = [];
    }
    keys.forEach((k, i) => {
      ci = setKey(e, path, property, k.time, values[i], stepped).channel;
    });
    const c = e.channels[ci];
    const interpolation = input.interpolation as Interpolation | undefined;
    if (interpolation) setInterpolation(e, ci, interpolation);
    if (c.interpolation === 'cubic') {
      for (const k of keys) {
        if (!k.in && !k.out) continue;
        const at = c.times.indexOf(c.times.reduce((best, t) => (Math.abs(t - k.time) < Math.abs(best - k.time) ? t : best), c.times[0]));
        for (const [side, tangent] of [[0, k.in], [2, k.out]] as const) {
          if (!tangent) continue;
          if (tangent.length !== c.width) return fail(`${property} tangents take ${c.width} numbers`);
          for (let j = 0; j < c.width; j++) c.values[(at * 3 + side) * c.width + j] = tangent[j];
        }
      }
    } else if (keys.some((k) => k.in || k.out)) return fail('in and out tangents are for cubic interpolation only');
    const next = commit(ctx, asset, e);
    return json({
      clip: assetLabel(asset),
      channel: { path, property, interpolation: c.interpolation, keys: c.times.length },
      duration: round(next.duration),
      ...(note ? { note } : {}),
    });
  },
};

const removeAnimationKeys: AgentTool = {
  name: 'remove_animation_keys',
  description: "Removes keys of one property of one object from an .anim clip: the ones at the given times, or (without times) the whole channel.",
  input: object(
    { clip: CLIP, path: PATH, property: PROPERTY, times: array(number('Seconds', 0), 'The keys to remove, by time (default: all of them)', 1, 1000) },
    ['clip', 'path', 'property'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const { asset, clip } = animAsset(ctx, input.clip);
    const path = String(input.path).trim().replace(/^\/+|\/+$/g, '');
    const property = String(input.property).trim();
    const e = toEdit(clip);
    const ci = findChannel(e, path, property);
    if (ci < 0) {
      const have = e.channels.map((c) => `${c.path || "''"} ${c.property}`);
      return fail(`${asset.path ?? asset.name} doesn't animate ${path || "''"} ${property}. It animates: ${have.join(', ') || 'nothing yet'}`);
    }
    const c = e.channels[ci];
    const times = input.times as number[] | undefined;
    const keys = times
      ? times.map((t) => {
          const k = c.times.findIndex((x) => Math.abs(x - t) * e.frameRate < 0.5);
          return k >= 0 ? k : fail(`no key of ${property} at ${t} s. Its keys: ${c.times.map((x) => round(x)).join(', ')}`);
        })
      : c.times.map((_t, k) => k);
    removeKeys(e, keys.map((key) => ({ channel: ci, key })));
    const next = commit(ctx, asset, e);
    return json({ clip: assetLabel(asset), removed: keys.length, channelLeft: findChannel(e, path, property) >= 0, duration: round(next.duration) });
  },
};

const setAnimationClip: AgentTool = {
  name: 'set_animation_clip',
  description:
    "Changes an .anim clip's frame rate, labels and events. Labels name times scripts jump to (animator.gotoAndPlay('open')). Events " +
    "call a method of that name on the animator object's scripts when the playhead passes them (opened(arg) { … }), and animator.event " +
    'fires too. labels and events each replace the whole list.',
  input: object(
    {
      clip: CLIP,
      frameRate: number('Frames per second the timeline shows and snaps to', 1, 240),
      labels: array(object({ name: string('The label'), time: number('Seconds', 0) }, ['name', 'time']), 'Every label of the clip'),
      events: array(
        object({ time: number('Seconds', 0), name: string('The method name it calls'), arg: string('Passed to the method: a number when it reads as one, otherwise text') }, ['time', 'name']),
        'Every event of the clip',
      ),
    },
    ['clip'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const { asset, clip } = animAsset(ctx, input.clip);
    const e = toEdit(clip);
    if (typeof input.frameRate === 'number') e.frameRate = input.frameRate;
    if (Array.isArray(input.labels)) {
      const labels = input.labels as AnimationLabel[];
      const dup = labels.find((l, i) => labels.findIndex((x) => x.name === l.name) !== i);
      if (dup) return fail(`two labels are named "${dup.name}"`);
      e.labels = labels.map((l) => ({ name: l.name, time: l.time }));
    }
    if (Array.isArray(input.events)) {
      e.events = (input.events as { time: number; name: string; arg?: string }[]).map((x) => {
        if (!x.name.trim()) return fail('an event needs a name');
        const ev: AnimationEvent = { time: x.time, name: x.name.trim() };
        if (x.arg !== undefined) ev.arg = x.arg.trim() !== '' && Number.isFinite(Number(x.arg)) ? Number(x.arg) : x.arg;
        return ev;
      });
    }
    const next = commit(ctx, asset, e);
    return json({ clip: assetLabel(asset), frameRate: next.frameRate, duration: round(next.duration), labels: next.labels.length, events: next.events.length });
  },
};

export const ANIMATION_TOOLS: readonly AgentTool[] = [
  getAnimationClip, createAnimationClip, setAnimationKeys, removeAnimationKeys, setAnimationClip, addAnimatorClip, removeAnimatorClip,
];

/** For the screenshot tools: an input that poses an animator at a time of one of its clips. */
export const POSE_INPUT = object(
  {
    object: OBJECT,
    clip: string("The clip's name on its animator (default: the one it plays first)"),
    time: number('Seconds into the clip', 0),
  },
  ['object', 'time'],
  'Pose an animator as one of its clips has it at a time, for the picture only (the scene is left as it was)',
);

/**
 * Poses the animator `pose` names (POSE_INPUT's value) and returns what puts it back, or a message saying why it can't.
 */
export function applyPose(scene: Scene, pose: { object: string; clip?: string; time: number }): (() => void) | string {
  const found = findObject(scene, pose.object);
  if (typeof found === 'string') return found;
  const animator = found.getComponent(Animator);
  if (!animator) return `${objectRef(found)} has no Animator`;
  const clip = pose.clip ? animator.getClip(pose.clip) : (animator.getClip(animator.clip) ?? animator.clips[0]);
  if (!clip) return `${objectRef(found)}'s animator has no clip${pose.clip ? ` "${pose.clip}"` : 's'}. Its clips: ${animator.clips.map((c) => c.name).join(', ') || 'none'}`;
  if (!animator.preview(clip, pose.time)) return `${objectRef(found)}'s animator can't preview ${clip.name}`;
  return () => animator.endPreview();
}
