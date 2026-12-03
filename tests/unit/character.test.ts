import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Behaviour } from '@root/src/engine/behaviours.ts';
import { createCube, createPlane } from '@root/src/engine/primitives.ts';
import { RigidBody, fitCollider, initPhysics, type BodyType } from '@root/src/engine/physics.ts';
import { CharacterController } from '@root/src/engine/characterController.ts';
import { vec3, type Vec3 } from '@root/src/engine/math.ts';

// The character controller: falling and landing, walls, steps, slopes, pushing, triggers; and physics ray casts.

await initPhysics();

/** Walks the character in `dir` at `speed` with gravity, as a game script would. */
class Walker extends Behaviour {
  dir: Vec3 = [0, 0, 0];
  speed = 3;
  vy = 0;
  triggers: string[] = [];
  update(dt: number): void {
    const cc = this.gameObject.getComponent(CharacterController)!;
    this.vy = cc.isGrounded ? -0.5 : this.vy - 9.81 * dt;
    cc.move(vec3.add(vec3.scale(this.dir, this.speed * dt), [0, this.vy * dt, 0]));
  }
  onTriggerEnter(other: GameObject): void {
    this.triggers.push(other.name);
  }
}

function world() {
  const scene = new Scene();
  const solid = (name: string, pos: Vec3, size: Vec3, type: BodyType = 'static', rotZ = 0) => {
    const o = scene.add(new GameObject(name));
    o.mesh = name === 'Floor' ? createPlane(1, 1) : createCube(1);
    o.transform.position = pos;
    o.transform.scale = size;
    if (rotZ) o.transform.setEulerDeg(0, 0, rotZ);
    o.rigidBody = new RigidBody(type);
    fitCollider(o.rigidBody, o.mesh);
    return o;
  };
  solid('Floor', [0, 0, 0], [60, 1, 60]);
  const character = (pos: Vec3) => {
    const o = scene.add(new GameObject('Hero'));
    o.transform.position = pos;
    const cc = o.attachComponent(new CharacterController({ center: [0, 0.9, 0], radius: 0.4, height: 1.8 }));
    const walker = o.attachComponent(new Walker());
    return { o, cc, walker };
  };
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) scene.update(1 / 60, 0, true);
  };
  return { scene, solid, character, run };
}

// Falling, landing, walking into a wall and sliding along it.
{
  const { scene, solid, character, run } = world();
  const { o, cc, walker } = character([0, 2, 0]);
  run(1);
  check('a character falls and lands on the floor', Math.abs(o.transform.position[1]) < 0.05 && cc.isGrounded, `${o.transform.position} grounded=${cc.isGrounded}`);
  solid('Wall', [3, 1, 0], [1, 2, 10]);
  walker.dir = [1, 0, 0];
  run(2);
  near('it stops at a wall (its radius from the face)', o.transform.position[0], 2.5 - 0.4, 0.05);
  check('and stays on the ground', cc.isGrounded && Math.abs(o.transform.position[1]) < 0.05);
  check('the move reports the wall it hit', cc.hits.some((h) => h.gameObject.name === 'Wall' && h.normal[0] < -0.9), JSON.stringify(cc.hits.map((h) => [h.gameObject.name, h.normal])));
  walker.dir = vec3.normalize([1, 0, 1]);
  const z = o.transform.position[2];
  run(1);
  check('walking diagonally into it slides along it', o.transform.position[2] - z > 1.5 && o.transform.position[0] < 2.2, `${o.transform.position}`);
  near('velocity is its speed along the wall', cc.velocity[2], 3 * Math.SQRT1_2, 0.2);
  scene.setRunning(false);
}

// Steps and slopes.
{
  const { scene, solid, character, run } = world();
  solid('Low step', [2, 0.125, 0], [1, 0.25, 4]);
  solid('High step', [2, 0.3, 6], [1, 0.6, 4]);
  const low = character([0, 0, 0]);
  low.walker.dir = [1, 0, 0];
  const high = character([0, 0, 6]);
  high.walker.dir = [1, 0, 0];
  run(0.6); // onto the top of the low step (x 1.5–2.5)
  check('it walks up a step lower than stepHeight', low.o.transform.position[0] > 1.5 && Math.abs(low.o.transform.position[1] - 0.25) < 0.05, `${low.o.transform.position}`);
  run(0.9);
  check('but not one higher', high.o.transform.position[0] < 1.2 && high.o.transform.position[1] < 0.05, `${high.o.transform.position}`);
  scene.setRunning(false);
}
{
  const { scene, solid, character, run } = world();
  // Thin ramps tilted about Z, rising toward +x from x = 1.
  const ramp = (z: number, deg: number) => {
    const len = 6, rad = (deg * Math.PI) / 180;
    solid(`Ramp ${deg}`, [1 + (Math.cos(rad) * len) / 2, (Math.sin(rad) * len) / 2 - 0.05, z], [len, 0.1, 3], 'static', deg);
  };
  ramp(0, 25);
  ramp(6, 60);
  const gentle = character([0, 0, 0]);
  gentle.walker.dir = [1, 0, 0];
  const steep = character([0, 0, 6]);
  steep.walker.dir = [1, 0, 0];
  run(2);
  check('it walks up a slope under slopeLimit', gentle.o.transform.position[1] > 1.5 && gentle.cc.isGrounded, `${gentle.o.transform.position}`);
  check('and not up a steeper one', steep.o.transform.position[1] < 0.6, `${steep.o.transform.position}`);
  scene.setRunning(false);
}

// Pushing bodies, triggers, teleports.
{
  const { scene, solid, character, run } = world();
  const crate = solid('Crate', [2, 0.5, 0], [1, 1, 1], 'dynamic');
  const pad = solid('Pad', [0, 0.5, 4], [2, 1, 2]);
  pad.rigidBody!.isTrigger = true;
  const { o, cc, walker } = character([0, 0, 0]);
  walker.dir = [1, 0, 0];
  run(2);
  check('it pushes a dynamic body it walks into', crate.transform.position[0] > 3, `${crate.transform.position}`);
  o.transform.position = [0, 0, 0];
  walker.dir = [0, 0, 1];
  run(1.5);
  eq('it sets off a trigger it walks into', walker.triggers, ['Pad']);
  check('without being stopped by it (it walks into the pad, z 3–5)', o.transform.position[2] > 3.5, `${o.transform.position}`);

  walker.dir = [0, 0, 0];
  o.transform.position = [-5, 0, -5];
  run(2 / 60);
  check('setting its position teleports it', vec3.distance(o.transform.position, [-5, 0, -5]) < 0.05 && cc.isGrounded, `${o.transform.position}`);
  // Set from inside the physics step (a trigger event), then moved in the same frame: the move starts from there.
  class Respawner extends Behaviour {
    onTriggerEnter(other: GameObject): void {
      if (other.name === 'Pit') this.gameObject.transform.position = [-5, 0, 5];
    }
  }
  o.attachComponent(new Respawner());
  const pit = solid('Pit', [10, 0.5, 10], [2, 1, 2]);
  pit.rigidBody!.isTrigger = true;
  o.transform.position = [10, 0, 10];
  run(3 / 60);
  check('a teleport from a trigger event survives the same frame\'s move()', vec3.distance(o.transform.position, [-5, 0, 5]) < 0.1, `${o.transform.position}`);
  o.transform.position = [-5, 0, -5];
  run(2 / 60);

  // Ray casts see bodies and characters, skip triggers, and take a mask and an object to ignore.
  const down = scene.physics.raycast([-5, 5, -5], [0, -1, 0]);
  check('a ray down hits the character first', down?.gameObject === o && down.rigidBody === null && Math.abs(down.point[1] - 1.8) < 0.05, JSON.stringify(down && [down.gameObject.name, down.point]));
  const floor = scene.physics.raycast([-5, 5, -5], [0, -1, 0], { ignore: o });
  check('ignoring it, the floor', floor?.gameObject.name === 'Floor' && Math.abs(floor.distance - 5) < 1e-3 && floor.normal[1] > 0.99, JSON.stringify(floor && [floor.gameObject.name, floor.distance, floor.normal]));
  const throughPad = scene.physics.raycast([0, 5, 4], [0, -1, 0]);
  eq('triggers are skipped', throughPad?.gameObject.name, 'Floor');
  crate.rigidBody!.layer = 4;
  const crateRay = (mask?: number) => scene.physics.raycast(vec3.add(crate.transform.position, [0, 5, 0]), [0, -1, 0], { mask })?.gameObject.name;
  run(1 / 60);
  eq('the mask picks the layers', [crateRay(), crateRay(~(1 << 4) & 0xffff)], ['Crate', 'Floor']);
  check('maxDistance limits it', scene.physics.raycast([-5, 5, -5], [0, -1, 0], { maxDistance: 2 }) === null);
  scene.setRunning(false);
  check('no world, no hits', scene.physics.raycast([0, 5, 0], [0, -1, 0]) === null);
}

// Jumping at a high frame rate: the first frame of a jump moves only a few centimeters, which Rapier still counts as
// grounded; a move that goes up must leave the ground, or the script lands it at once.
for (const hz of [60, 144, 240]) {
  const { scene, character } = world();
  class Jumper extends Behaviour {
    jumpNow = false;
    vy = 0;
    update(dt: number): void {
      const cc = this.gameObject.getComponent(CharacterController)!;
      if (cc.isGrounded) this.vy = this.jumpNow ? 5 : -1;
      else this.vy -= 16 * dt;
      this.jumpNow = false;
      cc.move([0, this.vy * dt, 0]);
    }
  }
  const { o } = character([0, 0, 0]);
  o.getComponent(Walker)!.enabled = false;
  const jumper = o.attachComponent(new Jumper());
  const step = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * hz); i++) scene.update(1 / hz, 0, true);
  };
  step(0.5);
  jumper.jumpNow = true;
  let top = 0;
  for (let i = 0; i < hz; i++) {
    step(1 / hz);
    top = Math.max(top, o.transform.position[1]);
  }
  check(`a jump at ${hz} Hz leaves the ground`, top > 0.6, `top ${top.toFixed(3)}`);
  check(`…and lands again`, o.getComponent(CharacterController)!.isGrounded && Math.abs(o.transform.position[1]) < 0.05, `${o.transform.position}`);
  scene.setRunning(false);
}

// Standing still, pressing down a little every frame as a script does to stay grounded, it neither sinks into the
// floor nor hovers: on a thin slab or a thick block, at any frame rate, placed on the floor or dropped onto it.
{
  const bad: string[] = [];
  for (const thick of [false, true]) for (const hz of [30, 60, 144, 240]) for (const start of [0, 0.03, 0.5]) {
    const scene = new Scene();
    const floor = scene.add(new GameObject('Floor'));
    floor.mesh = thick ? createCube(1) : createPlane(1, 1);
    floor.transform.position = thick ? [0, -2, 0] : [0, 0, 0];
    floor.transform.scale = thick ? [60, 4, 60] : [60, 1, 60];
    floor.rigidBody = new RigidBody('static');
    fitCollider(floor.rigidBody, floor.mesh);
    const o = scene.add(new GameObject('Stander'));
    o.transform.position = [0, start, 0];
    const cc = o.attachComponent(new CharacterController({ center: [0, 0.9, 0], radius: 0.4, height: 1.8 }));
    let low = 1, high = -1;
    for (let i = 0; i < hz * 3; i++) {
      scene.update(1 / hz, 0, true);
      cc.move([0, (cc.isGrounded ? -1 : -3) / hz, 0]);
      if (i > hz) {
        low = Math.min(low, o.transform.position[1]);
        high = Math.max(high, o.transform.position[1]);
      }
    }
    if (low < -0.002 || high > 0.03) bad.push(`${thick ? 'block' : 'slab'} ${hz} Hz from ${start}: ${low.toFixed(3)}…${high.toFixed(3)}`);
    scene.setRunning(false);
  }
  eq('a standing character keeps its feet on the floor', bad, []);
}

// Outside Play it just moves the object.
{
  const scene = new Scene();
  const o = scene.add(new GameObject('Hero'));
  const cc = o.attachComponent(new CharacterController());
  const moved = cc.move([1, 2, 3]);
  check('in edit mode move() moves the object straight', vec3.equals(o.transform.position, [1, 2, 3]) && vec3.equals(moved, [1, 2, 3]));
}
