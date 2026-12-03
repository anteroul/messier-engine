import { check, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { createCube, createSphere } from '@root/src/engine/primitives.ts';
import { RigidBody, fitCollider, initPhysics, type BodyType } from '@root/src/engine/physics.ts';
import { WaterVolume } from '@root/src/engine/water.ts';
import { quat, type Vec3 } from '@root/src/engine/math.ts';

// Buoyancy and drag in water volumes, and continuous collision detection.

await initPhysics();

function world() {
  const scene = new Scene();
  const body = (name: string, pos: Vec3, type: BodyType = 'dynamic', mesh = createCube(1)) => {
    const o = scene.add(new GameObject(name));
    o.mesh = mesh;
    o.transform.position = pos;
    o.rigidBody = new RigidBody(type);
    fitCollider(o.rigidBody, o.mesh);
    if (mesh.name === 'Sphere') o.rigidBody.shape = 'sphere';
    return o;
  };
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) scene.update(1 / 60, 0, true);
  };
  return { scene, body, run };
}

/** A pool: water from y = -10 to 0, 40 wide, on its own object. */
function pool(scene: Scene, opts: Partial<WaterVolume> = {}) {
  const o = scene.add(new GameObject('Pool'));
  o.transform.position = [0, -5, 0];
  o.transform.scale = [40, 10, 40];
  return o.attachComponent(new WaterVolume(opts));
}

{
  const { scene, body, run } = world();
  pool(scene);
  const cork = body('Cork', [0, 1, 0]);
  const stone = body('Stone', [4, 1, 0]);
  stone.rigidBody!.mass = 3;
  const ball = body('Ball', [-4, 1, 0], 'dynamic', createSphere(0.5));
  ball.rigidBody!.mass = 0.3;
  // A raft (wide and flat) floats flat; a uniform cube half under would float tilted, as real ones do.
  const tipped = body('Tipped', [8, 0, 0]);
  tipped.transform.scale = [2, 0.4, 2];
  tipped.rigidBody!.mass = 0.8;
  tipped.transform.rotation = quat.fromEulerDeg(0, 0, 35);
  run(6);
  near('a 1 kg unit cube in water of density 2 floats half under', cork.transform.position[1], 0, 0.05);
  check('a 3 kg one sinks', stone.transform.position[1] < -5, `${stone.transform.position}`);
  check('a light sphere floats', ball.transform.position[1] > -0.3 && ball.transform.position[1] < 0.4, `${ball.transform.position}`);
  const up = quat.rotateVec3(tipped.transform.rotation, [0, 1, 0]);
  check('a tipped raft rights itself', up[1] > 0.99, `${up}`);
  run(4);
  check('it settles (a centimeter of bob is left)', Math.abs(cork.rigidBody!.velocity[1]) < 0.1 && Math.abs(cork.transform.position[1]) < 0.03, `${cork.rigidBody!.velocity}`);
  scene.setRunning(false);
}

{
  const { scene, body, run } = world();
  const water = pool(scene, { flow: [1, 0, 0] });
  const raft = body('Raft', [0, 0, 0]);
  run(4);
  near('a current carries a floating body along at its speed', raft.rigidBody!.velocity[0], 1, 0.1);
  water.flow = [0, 0, 0];
  water.linearDrag = 4;
  run(2);
  check('drag stops it once the current does', Math.abs(raft.rigidBody!.velocity[0]) < 0.05, `${raft.rigidBody!.velocity}`);

  // Falling in: drag and buoyancy brake it, so a cube dropped from high doesn't go deep.
  const dropped = body('Dropped', [10, 10, 0]);
  let lowest = 10;
  for (let i = 0; i < 180; i++) {
    run(1 / 60);
    lowest = Math.min(lowest, dropped.transform.position[1]);
  }
  check('a body dropped in plunges, then comes back up', lowest < -0.5 && lowest > -4 && Math.abs(dropped.transform.position[1]) < 0.2, `lowest ${lowest}, now ${dropped.transform.position[1]}`);
  const outside = body('Outside', [30, 1, 0]);
  run(1);
  check('outside the volume nothing floats', outside.transform.position[1] < -3, `${outside.transform.position}`);
  scene.setRunning(false);
}

// A small, fast ball and a thin wall. Rapier's speculative contacts already stop most straight-line tunneling, so this
// checks CCD bodies collide as they should, not that others tunnel.
{
  const shoot = (ccd: boolean) => {
    const { scene, body, run } = world();
    const wall = body('Wall', [5, 0, 0], 'static');
    wall.transform.scale = [0.05, 4, 4];
    const ball = body('Bullet', [0, 0, 0], 'dynamic', createSphere(0.5));
    ball.transform.scale = [0.1, 0.1, 0.1];
    ball.rigidBody!.useGravity = false;
    ball.rigidBody!.ccd = ccd;
    ball.rigidBody!.velocity = [290, 0, 0]; // 4.83 m a step: one step before the wall, the next past it
    run(0.5);
    const x = ball.transform.position[0];
    scene.setRunning(false);
    return x;
  };
  const withCcd = shoot(true);
  check('with CCD a very fast small ball stops at a thin wall', withCcd < 5, `${withCcd}`);
}
