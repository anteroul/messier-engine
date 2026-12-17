// What a clip channel can animate besides an object's position, rotation and scale: `active`, `morphWeights` (a value
// per morph target of the object's mesh, morph.ts), the saved fields of the built-in components ('light.intensity', 'material.baseColor', 'shape2d.fillColor'…) and the number parameters of
// behaviours and scripts ('<typeName>.<param>', e.g. 'Rotator.speedY').
//
// Only fields a scene saves can be animated (the *_FIELDS lists), and only numbers, booleans and number arrays (colors
// and vectors). That keeps every animated value one the inspector shows and the serializer knows.

import { AUDIO_SOURCE_FIELDS, AudioSource } from './audioSource';
import { JOINT_FIELDS, Joint } from './joint';
import { CHARACTER_FIELDS, CharacterController } from './characterController';
import { WATER_FIELDS, WaterVolume } from './water';
import { PARTICLE_FIELDS, ParticleSystem } from './particles';
import { STREAMER_FIELDS, SceneStreamer } from './streaming';
import { NAV_AGENT_FIELDS, NAV_OBSTACLE_FIELDS, NavMeshAgent, NavMeshObstacle } from './navigation';
import { Behaviour } from './behaviours';
import { CAMERA_FIELDS } from './camera';
import { LIGHT_FIELDS } from './light';
import { MeshRenderer } from './meshRenderer';
import { MATERIAL_FIELDS } from './material';
import { RIGID_BODY_FIELDS } from './physics';
import type { GameObject } from './scene';
import { IMAGE2D_FIELDS, Image2D, SHAPE2D_FIELDS, Shape2D, TEXT2D_FIELDS, Text2D } from './shapes2d';
import {
  BUTTON_FIELDS, Button, DROPDOWN_FIELDS, Dropdown, LAYOUT2D_FIELDS, Layout2D, PROGRESS_FIELDS, ProgressBar, SLIDER_FIELDS, STICK_FIELDS, Slider,
  TEXT_FIELD_FIELDS, TextField, TOGGLE_FIELDS, Toggle, VirtualStick,
} from './gameUI';
import { MASK2D_FIELDS, Mask2D } from './mask2d';

/** A resolved field: where it lives and how to read and write it as numbers (at most 4: arrays longer than that aren't fields). */
export interface FieldBinding {
  /** The object holding the value (a component, a material, the GameObject for `active`); identifies the field with `key`. */
  readonly holder: object;
  readonly key: string;
  /** Floats per value: 1 for numbers and booleans, the length for arrays. */
  readonly width: number;
  /** Booleans: sampled and blended as 0 / 1, written as value ≥ 0.5. */
  readonly stepped: boolean;
  read(out: Float32Array, offset: number): void;
  write(values: ArrayLike<number>, offset: number): void;
}

type Holder = (o: GameObject) => object | null;

const COMPONENTS: Record<string, { holder: Holder; fields: readonly string[] }> = {
  material: { holder: (o) => o.material, fields: MATERIAL_FIELDS },
  light: { holder: (o) => o.light, fields: LIGHT_FIELDS },
  camera: { holder: (o) => o.camera, fields: CAMERA_FIELDS },
  rigidBody: { holder: (o) => o.rigidBody, fields: RIGID_BODY_FIELDS },
  joint: { holder: (o) => o.getComponent(Joint), fields: JOINT_FIELDS },
  characterController: { holder: (o) => o.getComponent(CharacterController), fields: CHARACTER_FIELDS },
  waterVolume: { holder: (o) => o.getComponent(WaterVolume), fields: WATER_FIELDS },
  particles: { holder: (o) => o.getComponent(ParticleSystem), fields: PARTICLE_FIELDS },
  shape2d: { holder: (o) => o.getComponent(Shape2D), fields: SHAPE2D_FIELDS },
  image2d: { holder: (o) => o.getComponent(Image2D), fields: IMAGE2D_FIELDS },
  text2d: { holder: (o) => o.getComponent(Text2D), fields: TEXT2D_FIELDS },
  button: { holder: (o) => o.getComponent(Button), fields: BUTTON_FIELDS },
  toggle: { holder: (o) => o.getComponent(Toggle), fields: TOGGLE_FIELDS },
  slider: { holder: (o) => o.getComponent(Slider), fields: SLIDER_FIELDS },
  virtualStick: { holder: (o) => o.getComponent(VirtualStick), fields: STICK_FIELDS },
  progressBar: { holder: (o) => o.getComponent(ProgressBar), fields: PROGRESS_FIELDS },
  textField: { holder: (o) => o.getComponent(TextField), fields: TEXT_FIELD_FIELDS },
  dropdown: { holder: (o) => o.getComponent(Dropdown), fields: DROPDOWN_FIELDS },
  layout2d: { holder: (o) => o.getComponent(Layout2D), fields: LAYOUT2D_FIELDS },
  mask2d: { holder: (o) => o.getComponent(Mask2D), fields: MASK2D_FIELDS },
  sceneStreamer: { holder: (o) => o.getComponent(SceneStreamer), fields: STREAMER_FIELDS },
  navMeshAgent: { holder: (o) => o.getComponent(NavMeshAgent), fields: NAV_AGENT_FIELDS },
  navMeshObstacle: { holder: (o) => o.getComponent(NavMeshObstacle), fields: NAV_OBSTACLE_FIELDS },
  audioSource: { holder: (o) => o.getComponent(AudioSource), fields: AUDIO_SOURCE_FIELDS },
};

export const TRANSFORM_PROPERTIES = ['position', 'rotation', 'scale'] as const;

/** Whether a channel property is one of the transform's (sampled with their fixed widths, rotations by slerp). */
export const isTransformProperty = (p: string): p is (typeof TRANSFORM_PROPERTIES)[number] =>
  p === 'position' || p === 'rotation' || p === 'scale';

/**
 * The field `property` names on `obj`, or null when it has no such component or field, or the field isn't a number,
 * a boolean or an array of numbers. Transform properties aren't fields (the animator handles them itself).
 */
export function bindField(obj: GameObject, property: string): FieldBinding | null {
  if (property === 'active') {
    return {
      holder: obj, key: 'active', width: 1, stepped: true,
      read: (out, i) => void (out[i] = obj.activeSelf ? 1 : 0),
      write: (v, i) => void (obj.activeSelf = v[i] >= 0.5),
    };
  }
  if (property === 'morphWeights') {
    const r = obj.getComponent(MeshRenderer);
    const width = r?.syncMorphWeights().length ?? 0;
    if (!r || !width) return null;
    // Written in place (the inspector holds the array). The mesh may change under a bound channel: stop at its size.
    return {
      holder: r, key: 'morphWeights', width, stepped: false,
      read: (out, i) => {
        for (let e = 0; e < width; e++) out[i + e] = r.morphWeights[e] ?? 0;
      },
      write: (v, i) => {
        const a = r.morphWeights;
        for (let e = 0; e < width && e < a.length; e++) a[e] = v[i + e];
      },
    };
  }
  const dot = property.indexOf('.');
  if (dot <= 0) return null;
  const component = property.slice(0, dot), key = property.slice(dot + 1);
  const known = COMPONENTS[component];
  if (known) {
    const holder = known.fields.includes(key) ? known.holder(obj) : null;
    return holder ? valueBinding(holder as Record<string, unknown>, key) : null;
  }
  // A behaviour or script by its type name: its number parameters.
  for (const b of obj.getComponents(Behaviour)) {
    if (b.typeName !== component || !b.paramNames().includes(key)) continue;
    return {
      holder: b, key, width: 1, stepped: false,
      read: (out, i) => void (out[i] = b.getParam(key) ?? 0),
      write: (v, i) => b.setParam(key, v[i]),
    };
  }
  return null;
}

function valueBinding(holder: Record<string, unknown>, key: string): FieldBinding | null {
  const v = holder[key];
  if (typeof v === 'number') {
    return { holder, key, width: 1, stepped: false, read: (out, i) => void (out[i] = holder[key] as number), write: (x, i) => void (holder[key] = x[i]) };
  }
  if (typeof v === 'boolean') {
    return {
      holder, key, width: 1, stepped: true,
      read: (out, i) => void (out[i] = holder[key] ? 1 : 0),
      write: (x, i) => void (holder[key] = x[i] >= 0.5),
    };
  }
  if (Array.isArray(v) && v.length && v.length <= 4 && v.every((e) => typeof e === 'number')) {
    const width = v.length;
    // Written in place, so whoever holds the array (the inspector, a script) sees the live value.
    return {
      holder, key, width, stepped: false,
      read: (out, i) => {
        const a = holder[key] as number[];
        for (let e = 0; e < width; e++) out[i + e] = a[e] ?? 0;
      },
      write: (x, i) => {
        const a = holder[key] as number[];
        for (let e = 0; e < width && e < a.length; e++) a[e] = x[i + e];
      },
    };
  }
  return null;
}

/**
 * Every property a channel could animate on `obj`: its transform's, `active`, then its components' fields and its
 * behaviours' parameters, in inspector order. For the timeline editor's property picker and record mode.
 */
export function animatableProperties(obj: GameObject): string[] {
  const out: string[] = [...TRANSFORM_PROPERTIES, 'active'];
  if (bindField(obj, 'morphWeights')) out.push('morphWeights');
  for (const [component, { holder, fields }] of Object.entries(COMPONENTS)) {
    if (!holder(obj)) continue;
    for (const f of fields) if (bindField(obj, `${component}.${f}`)) out.push(`${component}.${f}`);
  }
  for (const b of obj.getComponents(Behaviour)) for (const p of b.paramNames()) out.push(`${b.typeName}.${p}`);
  return out;
}

/** Floats per value of a property on `obj`, or 0 when it can't be animated there. */
export function propertyWidth(obj: GameObject, property: string): number {
  if (property === 'rotation') return 4;
  if (isTransformProperty(property)) return 3;
  return bindField(obj, property)?.width ?? 0;
}

/** Reads a property's current value into `out` (as a channel would key it); false when `obj` has no such property. */
export function readProperty(obj: GameObject, property: string, out: number[]): boolean {
  const t = obj.transform;
  const v = property === 'position' ? t.position : property === 'rotation' ? t.rotation : property === 'scale' ? t.scale : null;
  if (v) {
    out.length = v.length;
    for (let i = 0; i < v.length; i++) out[i] = v[i];
    return true;
  }
  const b = bindField(obj, property);
  if (!b) return false;
  const tmp = new Float32Array(b.width);
  b.read(tmp, 0);
  out.length = b.width;
  for (let i = 0; i < b.width; i++) out[i] = tmp[i];
  return true;
}

/** Sets a property from its keyed values; false when `obj` has no such property. */
export function writeProperty(obj: GameObject, property: string, values: readonly number[]): boolean {
  const t = obj.transform;
  if (property === 'position') t.position = [values[0], values[1], values[2]];
  else if (property === 'rotation') t.rotation = [values[0], values[1], values[2], values[3]];
  else if (property === 'scale') t.scale = [values[0], values[1], values[2]];
  else {
    const b = bindField(obj, property);
    if (!b) return false;
    b.write(values, 0);
  }
  return true;
}
