import { check, eq, near } from './harness';
import { GameObject } from '@root/src/engine/scene.ts';
import { AnimationClip, sampleChannel } from '@root/src/engine/animation.ts';
import { animatableProperties, propertyWidth, readProperty, writeProperty } from '@root/src/engine/animatedFields.ts';
import { Light } from '@root/src/engine/light.ts';
import { Rotator } from '@root/src/engine/behaviours.ts';
import { fromEdit, keyValue, moveKeys, removeKeys, setInterpolation, setKey, snapTime, toEdit } from '@root/src/editor/clipEditing.ts';

// The timeline panel's clip edits, and the property helpers record mode uses.

const empty = () => toEdit(new AnimationClip('Clip', [], { frameRate: 10 }));
const times = (e: ReturnType<typeof empty>, ci = 0) => e.channels[ci].times.map((t) => +t.toFixed(4));

{
  const e = empty();
  eq('a first key makes the channel', setKey(e, 'Lamp', 'light.intensity', 0.5, [3]), { channel: 0, key: 0 });
  setKey(e, 'Lamp', 'light.intensity', 0, [1]);
  setKey(e, 'Lamp', 'light.intensity', 1, [5]);
  eq('keys stay in time order', [times(e), e.channels[0].values], [[0, 0.5, 1], [1, 3, 5]]);
  eq('a key within a quarter frame is replaced', [setKey(e, 'Lamp', 'light.intensity', 0.51, [4]), e.channels[0].values], [{ channel: 0, key: 1 }, [1, 4, 5]]);
  setKey(e, '', 'active', 0.2, [0], true);
  eq('booleans step', e.channels[1].interpolation, 'step');

  const clip = fromEdit(e);
  near('the built clip samples', sampleChannel(clip.channels[0], 0.75, [0]).slice(0, 1), [4.5]);
  eq('and its duration follows', clip.duration, 1);

  eq('moving keys returns their new refs', moveKeys(e, [{ channel: 0, key: 0 }], 0.7), [{ channel: 0, key: 1 }]);
  eq('in order', [times(e), e.channels[0].values], [[0.5, 0.7, 1], [4, 1, 5]]);
  moveKeys(e, [{ channel: 0, key: 1 }], 0.3);
  eq('landing on a key replaces it', [times(e), e.channels[0].values], [[0.5, 1], [4, 1]]);
  moveKeys(e, [{ channel: 0, key: 0 }], -5);
  eq('not before 0', times(e), [0, 1]);

  setInterpolation(e, 0, 'cubic');
  eq('cubic adds flat tangents', e.channels[0].values, [0, 4, 0, 0, 1, 0]);
  setKey(e, 'Lamp', 'light.intensity', 0.5, [2]);
  eq('a cubic key gets tangents too', [keyValue(e.channels[0], 1), e.channels[0].values.length], [[2], 9]);
  setInterpolation(e, 0, 'linear');
  eq('and loses them', e.channels[0].values, [4, 2, 1]);

  removeKeys(e, [{ channel: 1, key: 0 }, { channel: 0, key: 2 }]);
  eq('removing the last key of a channel removes it', [e.channels.length, times(e)], [1, [0, 0.5]]);
  eq('snapping', [snapTime(0.123, 10), snapTime(-1, 30)], [0.1, 0]);
}

{
  const lamp = new GameObject('Lamp');
  lamp.addComponent(Light);
  lamp.addComponent(Rotator);
  const props = animatableProperties(lamp);
  check('animatable properties: transform, active, fields, parameters',
    ['position', 'rotation', 'scale', 'active', 'light.intensity', 'light.color', 'light.castShadows', 'Rotator.speedY'].every((p) => props.includes(p)), props.join(' '));
  check('but no strings', !props.includes('light.type'));
  eq('widths', ['rotation', 'light.color', 'light.intensity', 'nope.x'].map((p) => propertyWidth(lamp, p)), [4, 3, 1, 0]);
  const v: number[] = [];
  writeProperty(lamp, 'light.color', [0.5, 0.25, 1]);
  writeProperty(lamp, 'position', [1, 2, 3]);
  eq('read back', [readProperty(lamp, 'light.color', v) && [...v], readProperty(lamp, 'position', v) && [...v], readProperty(lamp, 'nope.x', v)], [[0.5, 0.25, 1], [1, 2, 3], false]);
}
