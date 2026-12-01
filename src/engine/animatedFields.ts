// What a clip channel can animate besides an object's position, rotation and scale: `active`, the saved fields of the
// built-in components ('light.intensity', 'material.baseColor', 'shape2d.fillColor'…) and the number parameters of
// behaviours and scripts ('<typeName>.<param>', e.g. 'Rotator.speedY').
//
// Only fields a scene saves can be animated (the *_FIELDS lists), and only numbers, booleans and number arrays (colors
// and vectors). That keeps every animated value one the inspector shows and the serializer knows.

import { AUDIO_SOURCE_FIELDS, AudioSource } from './audioSource';
import { Behaviour } from './behaviours';
import { CAMERA_FIELDS } from './camera';
import { LIGHT_FIELDS } from './light';
import { MATERIAL_FIELDS } from './material';
import { RIGID_BODY_FIELDS } from './physics';
import type { GameObject } from './scene';
import { SHAPE2D_FIELDS, Shape2D, TEXT2D_FIELDS, Text2D } from './shapes2d';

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
  shape2d: { holder: (o) => o.getComponent(Shape2D), fields: SHAPE2D_FIELDS },
  text2d: { holder: (o) => o.getComponent(Text2D), fields: TEXT2D_FIELDS },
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
