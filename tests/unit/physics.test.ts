import { check, eq, near, throws } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { createCube, createPlane } from '@root/src/engine/primitives.ts';
import { RigidBody, fitCollider, initPhysics, type BodyType } from '@root/src/engine/physics.ts';
import { vec3 } from '@root/src/engine/math.ts';

// How the scene and the Rapier world stay in sync: loading, teleports, script velocities, kinematic pushes, bodies
// leaving and coming back, settings changes, scaled parents, and freeing the world. (tests/render checks resting
// contacts, stacking, bouncing and sleeping.)

function world() {
  const scene = new Scene();
  const body = (name: string, pos: [number, number, number], type: BodyType = 'dynamic', parent: GameObject = scene.root) => {
    const o = parent.add(new GameObject(name));
    o.mesh = name === 'Floor' ? createPlane(40, 1) : createCube(1);
    o.transform.position = pos;
    o.rigidBody = new RigidBody(type);
    fitCollider(o.rigidBody, o.mesh);
    return o;
  };
  const floor = body('Floor', [0, 0, 0], 'static');
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) scene.update(1 / 60, 0, true);
  };
  return { scene, body, floor, run };
}

{
  const { scene, body } = world();
  body('Box', [0, 2, 0]);
  throws('stepping bodies before Rapier is loaded explains what to do', () => scene.update(1 / 60, 0, true), /initPhysics/);
  scene.setRunning(false);
}
await initPhysics();
check('initPhysics() can be called again', (await initPhysics()) === undefined);

{
  const { scene, body, run } = world();
  const box = body('Box', [0, 2, 0]);
  run(2);
  // Rapier's contact solver lets a flat landing slide a few centimeters.
  near('a box falls onto the floor and rests', box.transform.position, [0, 0.5, 0], 0.05);
  check('…and falls asleep', box.rigidBody!.sleeping);
  check('contacts are counted', scene.physics.contactCount === 1, `${scene.physics.contactCount}`);

  // A script moves it: a teleport, restarting from rest.
  box.rigidBody!.velocity = [5, 0, 0];
  box.transform.position = [3, 3, 0];
  run(1 / 60);
  check('moving the object teleports the body and drops its velocity', Math.abs(box.transform.position[0] - 3) < 1e-3 && box.rigidBody!.velocity[0] === 0 && !box.rigidBody!.sleeping);
  run(2);
  near('it falls from there', box.transform.position, [3, 0.5, 0], 0.02);

  // resetState() forgets the pose: a new pose with a velocity (a projectile reused from a pool).
  box.transform.position = [0, 3, 0];
  box.rigidBody!.resetState();
  box.rigidBody!.velocity = [4, 0, 0];
  run(1 / 60);
  check('after resetState() a move keeps the velocity set with it', box.transform.position[0] > 0.05 && box.rigidBody!.velocity[0] > 3.5, `${box.transform.position} v=${box.rigidBody!.velocity}`);

  // Velocity, impulses and forces from scripts reach a sleeping body.
  run(3);
  check('asleep again', box.rigidBody!.sleeping);
  box.rigidBody!.addImpulse([0, 0, 3]);
  run(1 / 60);
  check('addImpulse wakes it and moves it (impulse / mass)', box.rigidBody!.velocity[2] > 2.5 && !box.rigidBody!.sleeping, `${box.rigidBody!.velocity}`);
  run(3);
  box.rigidBody!.useGravity = false;
  box.rigidBody!.addForce([0, 30, 0]);
  run(1 / 60);
  check('addForce applies for one step', box.rigidBody!.velocity[1] > 0.4, `${box.rigidBody!.velocity}`);
  run(0.5);
  check('without gravity it keeps rising', box.transform.position[1] > 0.7, `${box.transform.position}`);
  scene.setRunning(false);
}

// A kinematic body moved by a script pushes dynamic ones.
{
  const { scene, body, run } = world();
  const box = body('Box', [0, 0.5, 0]);
  const paddle = body('Paddle', [-2, 0.5, 0], 'kinematic');
  run(1);
  check('the box rests', box.rigidBody!.sleeping);
  for (let i = 0; i < 60; i++) {
    paddle.transform.position = [-2 + (i + 1) * (2 / 60), 0.5, 0];
    run(1 / 60);
  }
  check('a kinematic body pushes it', box.transform.position[0] > 0.5, `${box.transform.position}`);
  check('and has the velocity of its motion', Math.abs(paddle.rigidBody!.velocity[0] - 2) < 0.1, `${paddle.rigidBody!.velocity}`);
  scene.setRunning(false);
}

// Bodies that leave the scene leave the world, and what they held up wakes.
{
  const { scene, body, run } = world();
  const base = body('Base', [0, 0.5, 0]);
  const top = body('Top', [0, 1.5, 0]);
  run(2);
  check('a stack of two sleeps', base.rigidBody!.sleeping && top.rigidBody!.sleeping);
  base.setActive(false);
  run(1);
  near('hiding the bottom box drops the top one', top.transform.position, [0, 0.5, 0], 0.02);
  base.transform.position = [3, 0.5, 0];
  base.setActive(true);
  run(1 / 60);
  near('shown again, it comes back where its object is', base.transform.position, [3, 0.5, 0], 0.01);
  GameObject.destroy(top);
  run(1 / 60);
  // The settings: a bigger box lifts itself out of the floor; a static one stops moving.
  base.rigidBody!.halfExtents = [1, 1, 1];
  run(1);
  near('changing the collider rebuilds it', base.transform.position[1], 1, 0.03);
  base.rigidBody!.type = 'static';
  base.transform.position = [3, 4, 0];
  run(1);
  near('changing the type rebuilds the body', base.transform.position, [3, 4, 0]);
  scene.setRunning(false);
}

// A static body moved by a script wakes what rested on it.
{
  const { scene, body, floor, run } = world();
  const box = body('Box', [0, 0.5, 0]);
  run(2);
  check('resting', box.rigidBody!.sleeping);
  floor.transform.position = [0, -1, 0];
  run(1);
  near('moving the floor wakes the box, which falls onto it', box.transform.position[1], -0.5, 0.02);
  scene.setRunning(false);
}

// Under a scaled, turned parent, bodies use their world pose and scale and still settle.
{
  const { scene, body, run } = world();
  const group = scene.add(new GameObject('Group'));
  group.transform.position = [5, 0, 0];
  group.transform.scale = [2, 2, 2];
  group.transform.setEulerDeg(0, 30, 0);
  const box = body('Box', [0, 1, 0], 'dynamic', group);
  run(3);
  near('the collider is scaled with the parent', box.transform.worldPosition, [5, 1, 0], 0.03);
  check('and it sleeps (no collider rebuilds from float noise in the scale)', box.rigidBody!.sleeping);
  scene.setRunning(false);
  eq('stopping the scene frees the world', [scene.physics.contactCount], [0]);
  check('and the next run builds it again', (run(1 / 60), vec3.length(box.rigidBody!.velocity) < 1));
  scene.setRunning(false);
}
