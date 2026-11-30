import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { quat, type Quat } from '@root/src/engine/math.ts';
import { AnimationClip, type AnimationChannel } from '@root/src/engine/animation.ts';
import { Animator, readAnimatorLayers, readAnimatorParameters, type AnimatorLayer } from '@root/src/engine/animator.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';

// The Animator's blending, layers and state machine, on a small rig of two objects with hand-made clips.

const rotZ = (deg: number): Quat => quat.fromAxisAngle([0, 0, 1], (deg * Math.PI) / 180);
const sameRotation = (a: Readonly<Quat>, b: Readonly<Quat>) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) > 1 - 1e-5;
const ch = (path: string, property: AnimationChannel['property'], times: number[], values: number[]): AnimationChannel => ({
  path, property, interpolation: 'linear', times: new Float32Array(times), values: new Float32Array(values),
});
const hold = (path: string, property: AnimationChannel['property'], v: number[]) => ch(path, property, [0, 1], [...v, ...v]);

const clips = () => [
  new AnimationClip('Left', [hold('Arm', 'position', [-1, 0, 0])]),
  new AnimationClip('Right', [hold('Arm', 'position', [1, 0, 0])]),
  new AnimationClip('Turn', [hold('Arm', 'rotation', rotZ(90))]),
  new AnimationClip('Legs', [hold('Leg', 'position', [0, 5, 0])]),
  new AnimationClip('Both', [hold('Arm', 'position', [5, 5, 5]), hold('Leg', 'position', [0, 5, 0])]),
  new AnimationClip('Ramp', [ch('Arm', 'position', [0, 1], [0, 0, 0, 10, 0, 0])]),
  new AnimationClip('Ramp2', [ch('Arm', 'position', [0, 2], [0, 0, 0, 20, 0, 0])]),
  new AnimationClip('Nod', [ch('Arm', 'position', [0, 1], [0, 0, 0, 0, 1, 0]), ch('Arm', 'rotation', [0, 1], [...rotZ(0), ...rotZ(90)])]),
  new AnimationClip('RightTurn', [hold('Arm', 'position', [1, 0, 0]), hold('Arm', 'rotation', rotZ(90))]),
];

function rig(init: ConstructorParameters<typeof Animator>[0] = {}) {
  const scene = new Scene();
  const root = scene.add(new GameObject('Rig'));
  const arm = root.add(new GameObject('Arm'));
  const leg = root.add(new GameObject('Leg'));
  arm.transform.position = [0, 2, 0];
  const animator = root.addComponent(Animator, { clips: clips(), ...init });
  const step = (dt: number) => scene.update(dt, 0, true);
  return { scene, root, arm, leg, animator, step };
}

// ---- crossfades
{
  const { arm, leg, animator: a, step } = rig({ playOnStart: false });
  step(0);
  eq('without playOnStart nothing plays', [a.current, arm.transform.position], [null, [0, 2, 0]]);
  a.play('Left');
  step(0.1);
  near('play() cuts straight to a clip', arm.transform.position, [-1, 0, 0]);
  check('crossFade() of a missing clip changes nothing', !a.crossFade('Nope', 1) && a.current?.name === 'Left');
  a.crossFade('Right', 1);
  eq('a crossfade plays its target at once', [a.stateInfo()?.name, a.current?.name], ['Right', 'Right']);
  step(0.5);
  near('halfway it\'s the average', arm.transform.position, [0, 0, 0]);
  step(0.5);
  near('then the target alone', arm.transform.position, [1, 0, 0]);

  // Interrupted: the playbacks fading out keep their share and fade out together.
  a.play('Left');
  a.crossFade('Right', 1);
  step(0.5);
  a.crossFade('Left', 1);
  step(0.5);
  near('crossfading mid-fade blends all three', arm.transform.position[0], -0.25 + 0.25 - 0.5);

  // Into a clip that doesn't move the arm: the arm eases back to its rest pose, then is left alone.
  a.play('Right');
  a.crossFade('Legs', 1);
  step(0.5);
  near('what a clip doesn\'t animate blends toward the rest pose', [...arm.transform.position, ...leg.transform.position], [0.5, 1, 0, 0, 2.5, 0]);
  step(0.5);
  near('all the way', arm.transform.position, [0, 2, 0]);
  arm.transform.position = [9, 9, 9];
  step(0.1);
  eq('and then not touched at all', arm.transform.position, [9, 9, 9]);

  a.play('Turn');
  a.crossFade('Right', 1);
  step(0.5);
  check('rotations blend too', sameRotation(arm.transform.rotation, rotZ(45)));
}

// ---- layers: weight, mask, additive
{
  const layers: AnimatorLayer[] = [
    { name: 'Base', states: [{ name: 'Right', clip: 'Right' }] },
    { name: 'Legs', mask: ['Leg'], states: [{ name: 'Both', clip: 'Both' }] },
  ];
  const { arm, leg, animator: a, step } = rig({ layers });
  step(0);
  eq('every layer enters its first state', [a.stateInfo(0)?.name, a.stateInfo(1)?.name], ['Right', 'Both']);
  near('a mask keeps a layer off the other objects', [...arm.transform.position, ...leg.transform.position], [1, 0, 0, 0, 5, 0]);
  a.layers[1].weight = 0.5;
  step(0.1);
  near('a layer\'s weight blends it over the layers below', leg.transform.position, [0, 2.5, 0]);
  a.layers[1].mask = [];
  step(0.1);
  near('no mask: every object', arm.transform.position, [3, 2.5, 2.5]);
  eq('layers by name', [a.layerIndex('Legs'), a.layerIndex('Arms')], [1, -1]);
  check('play() on a layer that doesn\'t exist fails', !a.play('Both', 0, 2));
}
{
  const layers: AnimatorLayer[] = [
    { name: 'Base', states: [{ name: 'Pose', clip: 'RightTurn' }] },
    { name: 'Nod', blending: 'additive', states: [{ name: 'Nod', clip: 'Nod', loop: false }] },
  ];
  const { arm, animator: a, step } = rig({ layers });
  step(0);
  step(0.5);
  near('an additive layer adds its clip\'s change from its first frame', arm.transform.position, [1, 0.5, 0]);
  check('rotations too, on top of the base', sameRotation(arm.transform.rotation, rotZ(135)));
  a.layers[1].weight = 0.5;
  a.sample();
  near('scaled by its weight', arm.transform.position, [1, 0.25, 0]);
  check('rotations by their angle', sameRotation(arm.transform.rotation, rotZ(112.5)));
}

// ---- the state machine
{
  const layers: AnimatorLayer[] = [{
    name: 'Base',
    states: [
      { name: 'Idle', clip: 'Left' },
      { name: 'Walk', clip: 'Right' },
      { name: 'Jump', clip: 'Ramp', loop: false },
      { name: 'Spin', clip: 'Ramp' },
    ],
    transitions: [
      { from: 'Idle', to: 'Walk', duration: 0, conditions: [{ parameter: 'speed', mode: 'greater', value: 0.5 }] },
      { from: 'Walk', to: 'Idle', duration: 0, conditions: [{ parameter: 'speed', mode: 'less', value: 0.5 }] },
      { from: '*', to: 'Jump', duration: 0, conditions: [{ parameter: 'jump', mode: 'if' }] },
      { from: 'Jump', to: 'Idle', duration: 0, exitTime: 1 },
      { from: '*', to: 'Spin', duration: 0, conditions: [{ parameter: 'spin', mode: 'if' }] },
      { from: 'Spin', to: 'Idle', duration: 0, exitTime: 0.5, conditions: [{ parameter: 'grounded', mode: 'ifNot' }] },
      { from: 'Idle', to: 'Nowhere', duration: 0, conditions: [{ parameter: 'lost', mode: 'if' }] },
      { from: 'Idle', to: 'Walk', duration: 0 },
    ],
  }];
  const parameters = [
    { name: 'speed', type: 'float' as const },
    { name: 'jump', type: 'trigger' as const },
    { name: 'grounded', type: 'bool' as const, default: true },
  ];
  const { arm, animator: a, step } = rig({ layers, parameters });
  step(0);
  step(0.1);
  eq('it starts in the first state; a transition without conditions or an exit time never fires', a.stateInfo()?.name, 'Idle');
  a.setBool('lost', true);
  step(0.1);
  eq('nor one into a state that doesn\'t exist', a.stateInfo()?.name, 'Idle');
  eq('parameters start at their defaults', [a.getFloat('speed'), a.getBool('grounded'), a.getBool('jump'), a.getInt('missing')], [0, true, false, 0]);
  a.setFloat('speed', 1);
  step(0.1);
  eq('a condition that holds moves it on', a.stateInfo()?.name, 'Walk');
  near('and the pose follows', arm.transform.position, [1, 0, 0]);
  a.setTrigger('jump');
  step(0.1);
  eq('triggers fire any-state transitions, and reset when they do', [a.stateInfo()?.name, a.getBool('jump')], ['Jump', false]);
  step(0.5);
  near('the state plays', arm.transform.position, [5, 0, 0]);
  a.setTrigger('jump');
  step(0.1);
  eq('an any-state transition doesn\'t restart the state it leads to (the trigger waits)', [a.stateInfo()?.name, a.getBool('jump')], ['Jump', true]);
  a.resetTrigger('jump');
  step(0.5);
  eq('an exit time of 1 leaves at the end', a.stateInfo()?.name, 'Idle');
  step(0.1);
  eq('where the next one picks up', a.stateInfo()?.name, 'Walk');

  a.setTrigger('spin');
  step(0.1);
  eq('undeclared parameters work too', [a.stateInfo()?.name, a.getBool('spin')], ['Spin', false]);
  step(0.6);
  eq('an exit time waits for its conditions', a.stateInfo()?.name, 'Spin');
  a.setBool('grounded', false);
  step(0.1);
  eq('and isn\'t passed again until the next loop', a.stateInfo()?.name, 'Spin');
  step(0.9);
  eq('looping states pass it every loop', a.stateInfo()?.name, 'Idle');
  step(0.1);
  eq('Idle → Walk', a.stateInfo()?.name, 'Walk');
  a.setFloat('speed', 0);
  step(0.1);
  eq('Walk → Idle', a.stateInfo()?.name, 'Idle');
  eq('play() enters a state by name', [a.play('Spin', 0.25), a.stateInfo()?.name, a.time], [true, 'Spin', 0.25]);
  eq('or a clip with no state of that name', [a.play('Turn'), a.stateInfo()?.name, a.current?.name], [true, 'Turn', 'Turn']);
}

// ---- blend trees, speed parameters
{
  const layers: AnimatorLayer[] = [{
    name: 'Base',
    states: [
      { name: 'Move', blend: { parameter: 'x', motions: [{ clip: 'Right', threshold: 1 }, { clip: 'Left', threshold: 0 }, { clip: 'Missing', threshold: 3 }] } },
      { name: 'Ramps', blend: { parameter: 'x', motions: [{ clip: 'Ramp', threshold: 0 }, { clip: 'Ramp2', threshold: 1 }] } },
      { name: 'Fast', clip: 'Ramp', speedParameter: 'rate', loop: false },
    ],
  }];
  const { arm, animator: a, step } = rig({ layers });
  step(0);
  near('a blend tree at a threshold plays that clip', arm.transform.position, [-1, 0, 0]);
  a.setFloat('x', 0.25);
  step(0.1);
  near('between two, both by how near it is', arm.transform.position[0], -0.5);
  a.setFloat('x', 5);
  step(0.1);
  near('clamped past the ends (missing clips are left out)', arm.transform.position, [1, 0, 0]);
  a.setFloat('x', 0.5);
  a.play('Ramps');
  eq('its duration is its clips\', weighted', a.stateInfo()?.duration, 1.5);
  step(0.75);
  near('its clips keep in step: both halfway', [a.stateInfo()?.normalizedTime ?? 0, arm.transform.position[0]], [0.5, 7.5]);
  a.setFloat('rate', 2);
  a.play('Fast');
  step(0.25);
  near('a speed parameter scales a state\'s speed', arm.transform.position[0], 5);
}

// ---- copies, saved scenes, reading bad data
{
  const layers: AnimatorLayer[] = [{
    name: 'Base', defaultState: 'Walk',
    states: [{ name: 'Idle', clip: 'Left' }, { name: 'Walk', clip: 'Right', speed: 2 }],
    transitions: [{ from: 'Walk', to: 'Idle', conditions: [{ parameter: 'stop', mode: 'if' }] }],
  }];
  const { scene, root, arm, animator: a, step } = rig({ layers, parameters: [{ name: 'stop', type: 'trigger' }] });
  const copy = GameObject.instantiate(root).getComponent(Animator)!;
  check('a copy has its own state machine', copy.layers !== a.layers && copy.layers[0] !== a.layers[0] && copy.layers[0].states[0] !== a.layers[0].states[0]);
  copy.layers[0].weight = 0.3;
  eq('so changing it leaves the original\'s alone', a.layers[0].weight, undefined);
  step(0);
  eq('defaultState picks the first state', a.stateInfo()?.name, 'Walk');
  a.setTrigger('stop');
  step(0.125);
  eq('a transition starts its crossfade', [a.stateInfo()?.name, a.getBool('stop')], ['Idle', false]);
  step(0.125);
  near('transitions crossfade over a quarter second by default', arm.transform.position, [0, 0, 0]);

  a.clips.forEach((c, i) => (c.ref = { asset: 'rig', index: i }));
  const warnings: string[] = [];
  const data = serializeScene(scene, warnings);
  const saved = (data.objects[0] as { animator: { layers: unknown; parameters: unknown } }).animator;
  eq('the state machine is saved as it is', [saved.layers, saved.parameters, warnings], [JSON.parse(JSON.stringify(layers)), [{ name: 'stop', type: 'trigger' }], []]);
  const loaded = new Scene();
  const loadWarnings: string[] = [];
  applySceneData(loaded, JSON.parse(JSON.stringify(data)), { mesh: () => null, texture: () => null, animation: (r: { index: number }) => a.clips[r.index] } as never, loadWarnings);
  const b = loaded.findByName('Rig')!.getComponent(Animator)!;
  eq('and comes back', [b.layers, b.parameters, loadWarnings], [layers, a.parameters, []]);

  const bad: string[] = [];
  const read = readAnimatorLayers([{ states: [{ clip: 'x' }, { name: 'Ok', loop: 'yes', speed: 2 }], transitions: [{ from: 'Ok' }, { from: 'Ok', to: 'Ok', conditions: [{ parameter: 'p', mode: 'sometimes' }] }], weight: 'heavy' }], (m) => bad.push(m));
  eq('bad entries are dropped with a warning, mistyped values ignored', read, [{ name: 'Layer 0', states: [{ name: 'Ok', speed: 2 }], transitions: [{ from: 'Ok', to: 'Ok', conditions: [] }] }]);
  eq('one warning each', bad.length, 2);
  eq('parameters need a known type', readAnimatorParameters([{ name: 'a', type: 'float', default: 2 }, { name: 'b', type: 'vector' }], (m) => bad.push(m)), [{ name: 'a', type: 'float', default: 2 }]);
}
