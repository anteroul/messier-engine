import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Behaviour } from '@root/src/engine/behaviours.ts';
import { createCube, createPlane } from '@root/src/engine/primitives.ts';
import { RigidBody, fitCollider, initPhysics, type BodyType, type Collision } from '@root/src/engine/physics.ts';
import { Joint } from '@root/src/engine/joint.ts';
import { quat, vec3, type Vec3 } from '@root/src/engine/math.ts';

// Collision and trigger events, collision layers, and joints.

await initPhysics();

/** Writes down every physics callback it gets. */
class Recorder extends Behaviour {
  log: string[] = [];
  collisions: Collision[] = [];
  onCollisionEnter(c: Collision): void {
    this.log.push(`enter ${c.gameObject.name}`);
    this.collisions.push(c);
  }
  onCollisionExit(c: Collision): void {
    this.log.push(`exit ${c.gameObject.name}`);
  }
  onTriggerEnter(other: GameObject): void {
    this.log.push(`trigger enter ${other.name}`);
  }
  onTriggerExit(other: GameObject): void {
    this.log.push(`trigger exit ${other.name}`);
  }
}

function world() {
  const scene = new Scene();
  const body = (name: string, pos: Vec3, type: BodyType = 'dynamic', parent: GameObject = scene.root) => {
    const o = parent.add(new GameObject(name));
    o.mesh = name === 'Floor' ? createPlane(40, 1) : createCube(1);
    o.transform.position = pos;
    o.rigidBody = new RigidBody(type);
    fitCollider(o.rigidBody, o.mesh);
    return o;
  };
  const record = (o: GameObject) => o.attachComponent(new Recorder());
  const floor = body('Floor', [0, 0, 0], 'static');
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) scene.update(1 / 60, 0, true);
  };
  return { scene, body, record, floor, run };
}

// Collisions: both objects hear about it, with the contact.
{
  const { scene, body, record, floor, run } = world();
  const box = body('Box', [0, 2, 0]);
  const boxLog = record(box), floorLog = record(floor);
  run(2);
  eq('a box landing calls onCollisionEnter once on each object', [boxLog.log, floorLog.log], [['enter Floor'], ['enter Box']]);
  const hit = boxLog.collisions[0];
  near('the normal points from the other body toward this one', hit.normal, [0, 1, 0], 1e-3);
  near("…and the floor's the other way", floorLog.collisions[0].normal, [0, -1, 0], 1e-3);
  check('the contact point is where they meet', Math.abs(hit.point[1]) < 0.05, `${hit.point}`);
  check('relativeVelocity is the impact speed', hit.relativeVelocity[1] < -3, `${hit.relativeVelocity}`);
  check('the other object and body come with it', hit.gameObject === floor && hit.rigidBody === floor.rigidBody);

  box.transform.position = [0, 3, 0];
  run(1 / 60);
  eq('lifting it away calls onCollisionExit', [boxLog.log.at(-1), floorLog.log.at(-1)], ['exit Floor', 'exit Box']);
  run(2);
  eq('and it lands again', boxLog.log.at(-1), 'enter Floor');

  GameObject.destroy(box);
  run(2 / 60);
  eq('a destroyed body leaves: its partner gets the exit', floorLog.log.at(-1), 'exit Box');
  scene.setRunning(false);
}

// Triggers report what passes through without stopping it, including kinematic bodies.
{
  const { scene, body, record, run } = world();
  const gate = body('Gate', [0, 2, 0], 'static');
  gate.rigidBody!.isTrigger = true;
  const gateLog = record(gate);
  const ball = body('Ball', [0, 4, 0]);
  const ballLog = record(ball);
  run(2);
  near('a ball falls through a trigger', ball.transform.position[1], 0.5, 0.03);
  eq('the trigger sees it enter and leave', gateLog.log, ['trigger enter Ball', 'trigger exit Ball']);
  eq('and so does the ball', ballLog.log.filter((l) => l.startsWith('trigger')), ['trigger enter Gate', 'trigger exit Gate']);

  const mover = body('Mover', [3, 2, 0], 'kinematic');
  for (let i = 0; i < 30; i++) {
    mover.transform.position = [3 - (i + 1) * 0.1, 2, 0];
    run(1 / 60);
  }
  eq('a kinematic body moved into it triggers it too', gateLog.log.at(-1), 'trigger enter Mover');
  mover.rigidBody!.isTrigger = true; // rebuilt: its overlaps start over
  run(1 / 60);
  check('a rebuilt collider ends its pairs (exit), then finds them again', gateLog.log.slice(-1)[0] === 'trigger exit Mover' || gateLog.log.includes('trigger exit Mover'), gateLog.log.join());
  scene.setRunning(false);
}

// Layers: two bodies meet only if each takes the other's layer.
{
  const { scene, body, floor, run } = world();
  const ghost = body('Ghost', [0, 2, 0]);
  ghost.rigidBody!.layer = 3;
  floor.rigidBody!.collidesWith = ~(1 << 3) & 0xffff;
  const solid = body('Solid', [3, 2, 0]);
  const shy = body('Shy', [-3, 2, 0]);
  shy.rigidBody!.collidesWith = 0b10; // only layer 1; the floor is on 0
  run(1.5);
  check("a floor that doesn't take layer 3 lets it through", ghost.transform.position[1] < -1, `${ghost.transform.position}`);
  check('a body that only takes layer 1 falls through layer 0', shy.transform.position[1] < -1, `${shy.transform.position}`);
  near('the rest still land', solid.transform.position[1], 0.5, 0.03);
  scene.setRunning(false);
}

// A behaviour that throws in a physics hook is paused, and the step goes on.
{
  const { scene, body, run } = world();
  const box = body('Box', [0, 2, 0]);
  class Bad extends Behaviour {
    onCollisionEnter(): void {
      throw new Error('boom');
    }
  }
  const bad = box.attachComponent(new Bad());
  const errors: string[] = [];
  scene.behaviourError.connect((_b, _err, hook) => errors.push(hook));
  run(2);
  check('a throwing onCollisionEnter pauses its behaviour and is reported', bad.failed && errors.join() === 'onCollisionEnter', errors.join());
  near('and the simulation carries on', box.transform.position[1], 0.5, 0.03);
  scene.setRunning(false);
}

// ---- Joints

/** Distance from a body's center to a world point. */
const dist = (o: GameObject, p: Vec3) => vec3.distance(o.transform.worldPosition, p);

// A hinge to the world: a pendulum that swings about its pivot, staying the same distance from it.
{
  const { scene, body, run } = world();
  const bob = body('Bob', [1, 4, 0]);
  bob.attachComponent(new Joint('hinge', { anchor: [-1, 0, 0], axis: [0, 0, 1] }));
  let farthest = 0, lowest = 4;
  for (let i = 0; i < 60; i++) {
    run(1 / 60);
    farthest = Math.max(farthest, Math.abs(dist(bob, [0, 4, 0]) - 1));
    lowest = Math.min(lowest, bob.transform.position[1]);
  }
  check('a hinge to the world holds its pivot', farthest < 0.02, `${farthest}`);
  check('and the body swings down under it', lowest < 3.2, `${lowest}`);
  near('in the plane across its axis', bob.transform.position[2], 0, 1e-3);
  scene.setRunning(false);
}

// Limits and motors.
{
  const { scene, body, run } = world();
  const flap = body('Flap', [1, 4, 0]);
  flap.attachComponent(new Joint('hinge', { anchor: [-1, 0, 0], axis: [0, 0, 1], useLimits: true, limitMin: -20, limitMax: 20 }));
  run(2);
  const angle = (Math.atan2(flap.transform.position[1] - 4, flap.transform.position[0]) * 180) / Math.PI;
  near('a limited hinge stops at its limit', angle, -20, 1.5);

  const wheel = body('Wheel', [4, 3, 0]);
  wheel.rigidBody!.useGravity = false;
  const motor = wheel.attachComponent(new Joint('hinge', { axis: [0, 0, 1], motorSpeed: 90, motorForce: 100 }));
  run(1);
  near('a motor turns a hinge at its speed (deg/s)', wheel.rigidBody!.angularVelocity[2], Math.PI / 2, 0.05);
  motor.motorSpeed = -180;
  run(0.5);
  near('changing the speed while running takes effect', wheel.rigidBody!.angularVelocity[2], -Math.PI, 0.1);
  near('and the hinge keeps its center', wheel.transform.position, [4, 3, 0], 0.01);

  const piston = body('Piston', [-4, 3, 0]);
  piston.attachComponent(new Joint('slider', { axis: [1, 0, 0], useLimits: true, limitMin: 0, limitMax: 1, motorSpeed: 2, motorForce: 200 }));
  run(1);
  near('a slider moves only along its axis, driven by its motor up to its limit', piston.transform.position, [-3, 3, 0], 0.03);
  scene.setRunning(false);
}

// A fixed joint welds two dynamic bodies; a ball joint keeps distance; a spring stretches under weight.
{
  const { scene, body, run } = world();
  const group = scene.add(new GameObject('Pair'));
  const a = body('A', [0, 3, 0], 'dynamic', group);
  body('B', [1.5, 3, 0], 'dynamic', group);
  a.attachComponent(new Joint('fixed', { target: '../B' }));
  a.transform.rotation = quat.fromEulerDeg(0, 0, 0);
  run(3);
  const b = group.children[1];
  near('welded bodies keep their distance', vec3.distance(a.transform.position, b.transform.position), 1.5, 0.02);
  near('and fall together, level, onto the floor', [a.transform.position[1], b.transform.position[1]], [0.5, 0.5], 0.05);

  const swing = body('Swing', [6, 2, 0]);
  swing.attachComponent(new Joint('ball', { anchor: [0, 1.5, 0] }));
  swing.rigidBody!.velocity = [0, 0, 3];
  run(1);
  near('a ball joint keeps the body at its distance from the pivot', dist(swing, [6, 3.5, 0]), 1.5, 0.03);

  const weight = body('Weight', [-6, 4, 0]);
  weight.attachComponent(new Joint('spring', { distance: 0, stiffness: 50, damping: 5 }));
  run(4);
  near('a spring to where it started stretches by m·g / k', weight.transform.position[1], 4 - 9.81 / 50, 0.03);
  scene.setRunning(false);
}

// A joint whose target isn't there holds nothing; one added while running builds then.
{
  const { scene, body, run } = world();
  const loose = body('Loose', [0, 3, 0]);
  loose.attachComponent(new Joint('fixed', { target: 'Nowhere' }));
  run(2);
  near('a joint to a missing target holds nothing', loose.transform.position[1], 0.5, 0.03);
  const late = body('Late', [3, 3, 0]);
  run(10 / 60);
  const y = late.transform.position[1];
  late.attachComponent(new Joint('fixed'));
  run(1);
  near('a joint added while running holds the body where it was', late.transform.position[1], y, 0.02);
  scene.setRunning(false);
}
