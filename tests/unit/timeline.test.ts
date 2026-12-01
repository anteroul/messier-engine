import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { AnimationClip, type AnimationChannel, type AnimationEvent } from '@root/src/engine/animation.ts';
import { Animator } from '@root/src/engine/animator.ts';
import { Behaviour, Rotator } from '@root/src/engine/behaviours.ts';
import { Light } from '@root/src/engine/light.ts';
import { Shape2D } from '@root/src/engine/shapes2d.ts';
import { encodeAnimationClip, readAnimationClip } from '@root/src/engine/animFile.ts';
import { Project } from '@root/src/engine/project.ts';
import { MemoryFolder, assetKind, listFiles, loadProjectFolder, writeProjectFolder } from '@root/src/engine/projectFolder.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { throws } from './harness';

// Timeline features of clips and the Animator: field channels, labels, events, goto / pause and editor previews.

const ch = (path: string, property: string, times: number[], values: number[], interpolation: AnimationChannel['interpolation'] = 'linear'): AnimationChannel => ({
  path, property, interpolation, times: new Float32Array(times), values: new Float32Array(values),
});

class Listener extends Behaviour {
  static readonly typeName = 'Listener';
  heard: string[] = [];
  boom(arg?: number | string): void {
    this.heard.push(`boom:${arg}`);
  }
  explode(): void {
    throw new Error('kaboom');
  }
}

function rig(clips: AnimationClip[], init: ConstructorParameters<typeof Animator>[0] = {}) {
  const scene = new Scene();
  const root = scene.add(new GameObject('Rig'));
  const lamp = root.add(new GameObject('Lamp'));
  const light = lamp.addComponent(Light);
  light.intensity = 2;
  const badge = root.add(new GameObject('Badge'));
  const shape = badge.addComponent(Shape2D, { fillColor: [1, 1, 1, 1] });
  const spinner = root.add(new GameObject('Spinner'));
  const rotator = spinner.addComponent(Rotator);
  const listener = root.addComponent(Listener);
  const animator = root.addComponent(Animator, { clips, ...init });
  const names: string[] = [];
  animator.animationEvent.connect((name) => names.push(name));
  const step = (dt: number) => scene.update(dt, 0, true);
  return { scene, root, lamp, light, badge, shape, spinner, rotator, listener, animator, names, step };
}

// ---- field channels
{
  const fade = new AnimationClip('Fade', [
    ch('Lamp', 'light.intensity', [0, 1], [0, 10]),
    ch('Badge', 'shape2d.fillColor', [0, 1], [1, 0, 0, 1, 0, 0, 1, 1]),
    ch('Badge', 'active', [0, 0.5], [1, 0], 'step'),
    ch('Spinner', 'Rotator.speedY', [0, 1], [0, 90]),
    ch('Lamp', 'light.color', [0, 1], [0, 0, 0, 1]), // 2 values per key for a 3-value field: left out
    ch('Lamp', 'light.type', [0, 1], [0, 1]), // not a number field: left out
  ]);
  const { light, badge, shape, rotator, animator: a, step } = rig([fade], { loop: false });
  const color = shape.fillColor;
  step(0);
  step(0.25);
  near('a number field follows its keys', light.intensity, 2.5);
  near('an array field is written in place', color, [0.75, 0, 0.25, 1]);
  check('the same array object', shape.fillColor === color);
  near('a script parameter', rotator.speedY, 22.5);
  check('active holds until its next key', badge.activeSelf);
  eq('mismatched and non-number channels leave their fields alone', [light.color, light.type], [[1, 1, 1], 'point']);
  step(0.5);
  check('then steps', !badge.activeSelf);
  a.crossFade('Fade', 0);
  a.stop();
}

// Blending fields over their value when first bound.
{
  const up = new AnimationClip('Up', [ch('Lamp', 'light.intensity', [0, 1], [10, 10])]);
  const idle = new AnimationClip('Idle', [ch('Spinner', 'position', [0, 1], [0, 0, 0, 0, 0, 0])]);
  const { light, animator: a, step } = rig([idle, up]);
  step(0);
  near('a field no clip animates keeps its value', light.intensity, 2);
  a.crossFade('Up', 1);
  step(0.5);
  near('fading in blends from the value when bound', light.intensity, 6);
  a.crossFade('Idle', 1);
  step(1);
  near('fading out returns to it', light.intensity, 2);
}

// ---- labels, goto, pause
{
  const ramp = new AnimationClip('Ramp', [ch('Lamp', 'light.intensity', [0, 2], [0, 20])], {
    labels: [{ name: 'end', time: 2 }, { name: 'middle', time: 1 }],
  });
  const other = new AnimationClip('Other', [ch('Lamp', 'light.intensity', [0, 1], [100, 100])]);
  const { light, animator: a, step } = rig([ramp, other], { loop: false });
  eq('labels are sorted', ramp.labels.map((l) => l.name), ['middle', 'end']);
  step(0);
  check('gotoAndStop() to a label', a.gotoAndStop('middle'));
  step(0.5);
  near('holds there', [light.intensity, a.time], [10, 1]);
  check('paused', a.paused && !a.isPlaying);
  a.resume();
  step(0.5);
  near('resume() plays on', light.intensity, 15);
  check('a missing label changes nothing', !a.gotoAndPlay('nope') && Math.abs(a.time - 1.5) < 1e-6);
  check('nor a missing label in another clip', !a.gotoAndPlay('middle', 'Other') && a.current?.name === 'Ramp');
  a.gotoAndPlay(0.5);
  step(0.25);
  near('gotoAndPlay() to a time', light.intensity, 7.5);
  a.pause();
  step(1);
  near('pause() holds', light.intensity, 7.5);
  a.gotoAndStop(0, 'Other');
  step(0.1);
  near('gotoAndStop() in another clip', light.intensity, 100);
  a.play('Ramp');
  check('play() unpauses', !a.paused);
}

// ---- events
{
  const events: AnimationEvent[] = [
    { time: 0, name: 'start' },
    { time: 0.5, name: 'boom', arg: 7 },
    { time: 1, name: 'end' },
  ];
  const loop = new AnimationClip('Loop', [ch('Lamp', 'light.intensity', [0, 1], [0, 1])], { events });
  const { animator: a, listener, names, step } = rig([loop]);
  step(0); // playOnStart poses the first frame
  step(0.25);
  eq('an event at the start fires on the first step', names, ['start']);
  step(0.25);
  eq('one the playhead lands on fires', names, ['start', 'boom']);
  eq('and calls the method of its name with the argument', listener.heard, ['boom:7']);
  names.length = 0;
  step(0.5);
  eq('a loop wrap fires the end, then the start of the next loop', names, ['end', 'start']);
  names.length = 0;
  step(2);
  eq('a long step fires every event it passes, in order', names, ['boom', 'end', 'start', 'boom', 'end', 'start']);
  names.length = 0;
  // At a loop boundary now, whose end and start already fired.
  a.speed = -1;
  step(1);
  eq('backwards they fire in reverse, once each', names, ['boom', 'start']);
  a.speed = 1;
  names.length = 0;
  a.gotoAndPlay(0.75);
  step(0);
  eq('a jump fires none of what it skipped', names, []);
  a.time = 0.5;
  step(0.1);
  eq('seeking onto an event fires it as play resumes from there', names, ['boom']);
}

{
  const once = new AnimationClip('Once', [ch('Lamp', 'light.intensity', [0, 1], [0, 1])], {
    events: [{ time: 0.5, name: 'explode' }, { time: 0.6, name: 'boom' }, { time: 0.7, name: 'destroy' }],
  });
  const { listener, animator: a, step } = rig([once], { loop: false });
  const finished: string[] = [];
  a.finished.connect((state, layer) => finished.push(`${state}@${layer}`));
  const errors: string[] = [];
  listener.gameObject.scene!.behaviourError.connect((_b, _err, hook) => errors.push(hook));
  step(0);
  step(0.55);
  eq('a handler that throws pauses its behaviour', [errors, listener.failed], [['explode'], true]);
  step(0.1);
  eq('which then gets no events', listener.heard, []);
  step(1);
  eq('finished fires when a state that doesn\'t loop ends', finished, ['Once@0']);
  step(1);
  eq('once', finished.length, 1);
  check('an event never calls a method Behaviour itself has', !listener.isDestroyed && listener.attached);
}

// ---- preview (the editor, without running the scene)
{
  const ramp = new AnimationClip('Ramp', [ch('Lamp', 'light.intensity', [0, 1], [0, 10]), ch('Lamp', 'position', [0, 1], [0, 0, 0, 4, 0, 0])], {
    events: [{ time: 0.5, name: 'boom' }],
  });
  const { lamp, light, listener, animator: a } = rig([ramp], { playOnStart: false });
  lamp.transform.position = [1, 2, 3];
  check('preview() poses without running', a.preview('Ramp', 0.5) && a.previewing);
  near('the field', light.intensity, 5);
  near('the transform', lamp.transform.position, [2, 0, 0]);
  a.preview('Ramp', 1);
  near('scrubbing', light.intensity, 10);
  eq('no events', listener.heard, []);
  a.endPreview();
  near('endPreview() restores fields', light.intensity, 2);
  near('and transforms', lamp.transform.position, [1, 2, 3]);
  // An edit made after a preview is what the next preview starts from.
  light.intensity = 3;
  const edited = new AnimationClip('Edited', [ch('Lamp', 'position', [0, 1], [0, 0, 0, 0, 0, 0])]);
  a.preview(edited, 0);
  a.endPreview();
  near('a clip that isn\'t the animator\'s previews too, and later edits stick', light.intensity, 3);
  check('not previewing', !a.previewing);
}

// ---- .anim files
{
  const clip = new AnimationClip('Door', [
    ch('Hinge', 'rotation', [0, 1], [0, 0, 0, 1, 0, 0.7071068, 0, 0.7071068]),
    ch('Lamp', 'light.intensity', [0, 0.1, 1], [0, 1, 0.3], 'step'),
  ], { labels: [{ name: 'open', time: 1 }], events: [{ time: 1, name: 'opened', arg: 'left' }], frameRate: 24 });
  const text = encodeAnimationClip(clip);
  const oneLine = text.includes('"times": [0, 0.1, 1]') && text.includes('"values": [0, 1, 0.3]');
  check('number lists stay on one line', oneLine, oneLine ? '' : text);
  const back = readAnimationClip(text, 'fallback');
  eq('round trip', JSON.parse(encodeAnimationClip(back)), JSON.parse(text));
  eq('name, frame rate, labels and events', [back.name, back.frameRate, back.labels, back.events], ['Door', 24, [{ name: 'open', time: 1 }], [{ time: 1, name: 'opened', arg: 'left' }]]);

  const warnings: string[] = [];
  const bad = readAnimationClip(JSON.stringify({
    format: 'messier-animation', version: 1,
    channels: [
      { path: 'A', property: 'position', times: [0, 1], values: [1, 2, 3] },
      { path: 'A', property: 'light.intensity', times: [1, 0], values: [1, 2] },
      { path: 'A', property: 'light.intensity', interpolation: 'cubic', times: [0], values: [0, 5, 0] },
      'nope',
    ],
    labels: [{ name: 'x' }],
    events: [{ time: 0 }],
  }), 'Fallback', (w) => warnings.push(w));
  eq('what doesn\'t make sense is skipped with warnings', [bad.name, bad.channels.length, warnings.length], ['Fallback', 1, 5]);
  throws('a newer version is refused', () => readAnimationClip('{"format":"messier-animation","version":2}', 'x'), /newer Messier/);
  throws('so is another document', () => readAnimationClip('{"format":"messier-scene","version":1}', 'x'), /Not a Messier animation/);
  eq('.anim files are animation assets', assetKind('assets/anim/Door.anim'), 'animation');
}

// An animator using an .anim asset, saved to a project folder and loaded back.
{
  const clip = new AnimationClip('Pulse', [ch('Lamp', 'light.intensity', [0, 1], [0, 8])], { events: [{ time: 0.5, name: 'boom' }] });
  const bytes = new TextEncoder().encode(encodeAnimationClip(clip));
  const p = new Project();
  p.name = 'Anim';
  p.assets = [{ id: 'pulse', name: 'Pulse', path: 'anim/Pulse.anim', files: [{ name: 'Pulse.anim', bytes }] }];
  const { scene, root, listener, animator } = rig([], { playOnStart: true });
  root.detachComponent(listener); // test-only, so not a type scenes can save
  const asset = readAnimationClip(bytes, 'Pulse');
  asset.ref = { asset: 'pulse', index: 0 };
  animator.clips = [asset];
  p.scenes = [{ id: 's', name: 'Main', data: serializeScene(scene) }];
  p.startScene = 's';
  const io = new MemoryFolder();
  await writeProjectFolder(io, p);
  check('the clip is a file of its own', (await listFiles(io)).includes('assets/anim/Pulse.anim'));
  const { project, resources, warnings } = await loadProjectFolder(io);
  await resources.prepare(project.scenes[0].data, warnings);
  const loaded = new Scene();
  applySceneData(loaded, project.scenes[0].data, resources, warnings);
  eq('loads without warnings', warnings, []);
  const a = loaded.root.find('Rig')!.getComponent(Animator)!;
  eq('the animator gets the clip back', [a.clips.map((c) => c.name), a.clips[0].ref], [['Pulse'], { asset: 'pulse', index: 0 }]);
  const heard: string[] = [];
  a.animationEvent.connect((n) => heard.push(n));
  loaded.update(0, 0, true);
  loaded.update(0.5, 0, true);
  near('and plays it', loaded.root.find('Rig/Lamp')!.light!.intensity, 4);
  eq('with its events', heard, ['boom']);
}
