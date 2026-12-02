import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { quat } from '@root/src/engine/math.ts';
import { AnimationClip, type AnimationChannel } from '@root/src/engine/animation.ts';
import { Animator } from '@root/src/engine/animator.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';

// Root motion: the root bone's movement across the ground moves the animator's object, loops and blends included,
// while the bone keeps its place there and its height still animates.

const ch = (path: string, times: number[], values: number[]): AnimationChannel => ({
  path, property: 'position', interpolation: 'linear', times: new Float32Array(times), values: new Float32Array(values),
});
// Hips walk 2 forward (+z) a second, bobbing: up at the middle. `scale` multiplies the values (bones under a scaled armature).
const walk = (name = 'Walk', path = 'Armature/Hips', scale = 1, distance = 2) =>
  new AnimationClip(name, [ch(path, [0, 0.5, 1], [0, 1, 0, 0, 1.2, distance / 2, 0, 1, distance].map((v) => v * scale))]);

function rig(init: ConstructorParameters<typeof Animator>[0], armatureScale = 1) {
  const scene = new Scene();
  const root = scene.add(new GameObject('Walker'));
  const armature = root.add(new GameObject('Armature'));
  armature.transform.scale = [armatureScale, armatureScale, armatureScale];
  const hips = armature.add(new GameObject('Hips'));
  hips.transform.position = [0, armatureScale === 1 ? 1 : 100, 0];
  const animator = root.addComponent(Animator, init);
  const step = (dt: number) => scene.update(dt, 0, true);
  return { scene, root, hips, animator, step };
}

{
  const { root, hips, animator: a, step } = rig({ clips: [walk()], rootMotion: true });
  eq('the root bone is picked: the shallowest object a clip moves', a.rootBonePath, 'Armature/Hips');
  step(0);
  step(0.25);
  near('the object moves forward', root.transform.position, [0, 0, 0.5]);
  near('the bone keeps its place across the ground, and bobs', hips.transform.position, [0, 1.1, 0]);
  near('rootMotionDelta is the last step', a.rootMotionDelta, [0, 0, 0.5]);
  step(1);
  near('through a loop it keeps going (no jump back)', root.transform.position, [0, 0, 2.5]);
  near('and the bone stays put', [hips.transform.position[0], hips.transform.position[2]], [0, 0]);
  step(3.25);
  near('across several loops in one step too', root.transform.position, [0, 0, 9]);

  // Turned, it walks where it faces.
  root.transform.rotation = quat.fromAxisAngle([0, 1, 0], Math.PI / 2);
  step(0.5);
  near('turned 90°, it walks along x', root.transform.position, [1, 0, 9]);
  root.transform.rotation = quat.identity();

  a.speed = -1;
  step(0.5);
  near('backwards, it walks back', root.transform.position, [1, 0, 8]);
  a.speed = 1;

  a.rootMotion = false;
  const at = [...root.transform.position];
  step(0.25);
  check('off, the object stays and the bone moves', root.transform.position.every((v, i) => v === at[i]) && Math.abs(hips.transform.position[2] - 1.5) < 1e-5,
    JSON.stringify(hips.transform.position));
}

// A scaled armature (glTF exports in centimeters): the bone's units go through its parent.
{
  const { root, hips, step } = rig({ clips: [walk('Walk', 'Armature/Hips', 100)], rootMotion: true }, 0.01);
  step(0);
  step(0.5);
  near('the motion is measured in the object\'s space', root.transform.position, [0, 0, 1]);
  near('and the bone kept in its parent\'s', [hips.transform.position[0], hips.transform.position[2]], [0, 0]);
}

// Blends move the object by their weights; a clip that doesn't loop stops moving at its end.
{
  const fast = walk('Run', 'Armature/Hips', 1, 6);
  const { root, animator: a, step } = rig({ clips: [walk(), fast], rootMotion: true, loop: false });
  step(0);
  step(0.5);
  near('a clip that doesn\'t loop moves the object', root.transform.position, [0, 0, 1]);
  step(2);
  near('until its end', root.transform.position, [0, 0, 2]);
  a.play('Walk');
  a.loop = true;
  a.layers = [{ name: 'Base', states: [{ name: 'Move', blend: { parameter: 'speed', motions: [{ clip: 'Walk', threshold: 0 }, { clip: 'Run', threshold: 1 }] } }] }];
  a.parameters = [{ name: 'speed', type: 'float', default: 0.5 }];
  a.play('Move');
  const before = root.transform.position[2];
  step(0.5);
  near('a blend tree moves it by its clips\' weights', root.transform.position[2] - before, 2);
}

// The editor's previews show the clip as it is; the setting is saved.
{
  const { scene, hips, animator: a } = rig({ clips: [walk()], rootMotion: true, rootBone: 'Armature/Hips' });
  a.preview('Walk', 0.5);
  near('a preview moves the bone', hips.transform.position, [0, 1.2, 1]);
  a.endPreview();
  const back = new Scene();
  applySceneData(back, serializeScene(scene), { mesh: () => null, texture: () => null, animation: () => null });
  const loaded = back.findByName('Walker')!.getComponent(Animator)!;
  eq('rootMotion and rootBone are saved', [loaded.rootMotion, loaded.rootBone], [true, 'Armature/Hips']);
}
