import { check, eq, near } from './harness';
import { GameObject } from '@root/src/engine/scene.ts';
import { AnimationClip, sampleChannel } from '@root/src/engine/animation.ts';
import { animatableProperties, propertyWidth, readProperty, writeProperty } from '@root/src/engine/animatedFields.ts';
import { Light } from '@root/src/engine/light.ts';
import { Rotator } from '@root/src/engine/behaviours.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';
import { Shape2D } from '@root/src/engine/shapes2d.ts';
import { createCube } from '@root/src/engine/primitives.ts';
import { copyKeys, fromEdit, keyValue, moveKeys, pasteKeys, removeKeys, setInterpolation, setKey, snapTime, toEdit } from '@root/src/editor/clipEditing.ts';
import { captureOnion, movedShapes } from '@root/src/editor/onionSkin.ts';

// The timeline panel's clip edits, the property helpers record mode uses, and onion skin outlines.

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

// Copy and paste.
{
  const e = empty();
  setKey(e, 'Arm', 'position', 0.2, [1, 2, 3]);
  setKey(e, 'Arm', 'position', 0.5, [4, 5, 6]);
  setKey(e, 'Lamp', 'light.intensity', 0.4, [7]);
  setInterpolation(e, 1, 'cubic');
  e.channels[1].values[0] = 9; // an in-tangent, to see it survive
  const copied = copyKeys(e, [{ channel: 0, key: 1 }, { channel: 1, key: 0 }, { channel: 0, key: 0 }]);
  eq('copied times start at 0', copied.map((k) => [k.property, +k.time.toFixed(4)]), [['position', 0.3], ['position', 0], ['light.intensity', 0.2]]);

  const refs = pasteKeys(e, copied, 1);
  eq('pasting offsets them from the playhead', [times(e, 0), times(e, 1)], [[0.2, 0.5, 1, 1.3], [0.4, 1.2]]);
  eq('returns the pasted keys', refs.sort((a, b) => a.channel - b.channel || a.key - b.key), [{ channel: 0, key: 2 }, { channel: 0, key: 3 }, { channel: 1, key: 1 }]);
  eq('values and cubic tangents come along', [keyValue(e.channels[0], 3), e.channels[1].values.slice(3)], [[4, 5, 6], [9, 7, 0]]);
  pasteKeys(e, copied, 0.5);
  eq('pasting onto keys replaces them', [times(e, 0), keyValue(e.channels[0], 1)], [[0.2, 0.5, 0.8, 1, 1.3], [1, 2, 3]]);

  const other = empty();
  setKey(other, 'Lamp', 'light.intensity', 0, [1]);
  const r2 = pasteKeys(other, copied, 0);
  eq('another clip: an existing channel keeps its interpolation and takes the value', [other.channels[0].interpolation, other.channels[0].values], ['linear', [1, 7]]);
  eq('a missing one is made with the copied interpolation', [other.channels[1].property, other.channels[1].interpolation, times(other, 1)], ['position', 'linear', [0, 0.3]]);
  eq('refs into it', r2.length, 3);
  setKey(other, 'Odd', 'position', 0, [0, 0]); // a channel of another width
  eq('mismatched widths are left out', pasteKeys(other, [{ ...copied[1], path: 'Odd' }], 1), []);
}

// Onion skin outlines.
{
  const root = new GameObject('Rig');
  const badge = root.add(new GameObject('Badge'));
  const shape = badge.addComponent(Shape2D, { width: 2, height: 2 });
  const box = root.add(new GameObject('Box'));
  box.mesh = createCube(2);
  const hidden = root.add(new GameObject('Hidden'));
  hidden.addComponent(Shape2D);
  hidden.activeSelf = false;
  badge.transform.position = [10, 0, 0];

  const now = captureOnion(root, 800, 600);
  eq('a shape per live renderer', now.map((s) => [s.kind, s.source === shape || s.source === box.getComponent(MeshRenderer)]), [['loop', true], ['box', true]]);
  near('2D outlines are in world space', now[0].points.slice(0, 3), [9, -1, 0]);
  near('mesh boxes too', now[1].points.slice(0, 3), [-1, -1, -1]);

  box.transform.position = [0, 3, 0];
  const later = captureOnion(root, 800, 600);
  eq('ghosts keep only what moved', movedShapes(later, now).map((s) => s.kind), ['box']);
  shape.space = 'screen';
  shape.anchor = 'top-left';
  const hud = captureOnion(root, 800, 600)[0];
  check('screen space outlines are in pixels, y down', hud.screen && hud.points.length === 4 * 2 && hud.points[1] === 1, JSON.stringify(hud.points.slice(0, 2)));
}
