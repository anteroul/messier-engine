import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { createCube, createPlane } from '@root/src/engine/primitives.ts';
import { RigidBody } from '@root/src/engine/physics.ts';
import { quat, vec3, type Vec3 } from '@root/src/engine/math.ts';
import { NavMeshAgent, NavMeshObstacle, NavMeshSurface, updateNavigation } from '@root/src/engine/navigation.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';

// Navigation in scenes: surfaces baking from the scene's objects, agents walking, avoiding and arriving, obstacles,
// the play copy reusing a bake, saving.

const DT = 1 / 60;
const run = (scene: Scene, seconds: number, each?: () => void) => {
  for (let t = 0; t < seconds; t += DT) {
    updateNavigation(scene, DT);
    each?.();
  }
};
const horizontal = (a: Readonly<Vec3>, b: Readonly<Vec3>) => Math.hypot(a[0] - b[0], a[2] - b[2]);

/** A 20 m floor (a scaled plane) with a wall across the middle and a gap at x 3–5. */
function level(): Scene {
  const scene = new Scene();
  const floor = scene.add(new GameObject('Floor'));
  floor.mesh = createPlane(10);
  floor.transform.scale = [2, 1, 2];
  const wall = (name: string, x0: number, x1: number) => {
    const w = scene.add(new GameObject(name));
    w.mesh = createCube(1);
    w.transform.position = [(x0 + x1) / 2, 1, 0];
    w.transform.scale = [x1 - x0, 2, 0.4];
  };
  wall('Wall A', -10, 3);
  wall('Wall B', 5, 10);
  scene.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface());
  return scene;
}

function agentAt(scene: Scene, name: string, at: Vec3, init: ConstructorParameters<typeof NavMeshAgent>[0] = {}): NavMeshAgent {
  const o = scene.add(new GameObject(name));
  o.transform.position = at;
  return o.attachComponent(new NavMeshAgent(init));
}

// ---- an agent walks round the wall to its destination
{
  const scene = level();
  const agent = agentAt(scene, 'Walker', [0, 0, -6]);
  scene.setRunning(true);
  let arrivals = 0;
  agent.arrived.connect(() => arrivals++);
  check('it plans a path (baking on the spot)', agent.setDestination([0, 0, 6]) && agent.pathStatus === 'complete' && agent.hasPath);
  const surface = scene.findByName('Navigation')!.getComponent(NavMeshSurface)!;
  check('the surface baked from the floor and the walls', !!surface.data && surface.data.stats.islands === 1, JSON.stringify(surface.data?.stats));
  const corners = agent.path.slice(1, -1);
  check('round the end of the wall', corners.length > 0 && corners.every((p) => p[0] > 3.2 && p[0] < 4), JSON.stringify(agent.path));
  let closestToWall = Infinity;
  let maxSpeed = 0;
  run(scene, 8, () => {
    const p = agent.gameObject.worldPosition();
    if (p[0] < 3 || p[0] > 5) closestToWall = Math.min(closestToWall, Math.abs(p[2]) - 0.2);
    maxSpeed = Math.max(maxSpeed, Math.hypot(agent.velocity[0], agent.velocity[2]));
  });
  const end = agent.gameObject.worldPosition();
  check('it gets there', horizontal(end, [0, 0, 6]) <= 0.11 && Math.abs(end[1]) < 1e-3, JSON.stringify(end));
  eq('arrives once, and stops', [arrivals, agent.hasPath, Math.hypot(...agent.velocity) < 0.05], [1, false, true]);
  check('never closer to a wall than its radius', closestToWall >= 0.39, String(closestToWall));
  near('at its speed', maxSpeed, 3.5, 0.05);
  const forward = quat.rotateVec3(agent.gameObject.worldRotation(), [0, 0, -1]);
  const lastLeg = vec3.normalize(vec3.sub([0, 0, 6], corners[corners.length - 1]));
  check('facing the way it went, along its last leg (local −Z)', vec3.dot(forward, lastLeg) > 0.995, JSON.stringify([forward, lastLeg]));
  check('remainingDistance after arriving', agent.remainingDistance === 0);
}

// ---- options: baseOffset, updatePosition off, stopping distance, an unreachable destination, teleports
{
  const scene = level();
  const lifted = agentAt(scene, 'Lifted', [-4, 1, -6], { baseOffset: 1 });
  const ghost = agentAt(scene, 'Ghost', [4, 0, -6], { updatePosition: false, updateRotation: false });
  const early = agentAt(scene, 'Early', [-7, 0, -6], { stoppingDistance: 2 });
  scene.setRunning(true);
  lifted.setDestination([-4, 0, -2]);
  ghost.setDestination([4, 0, 6]);
  early.setDestination([-7, 0, -2]);
  run(scene, 5);
  near('baseOffset: the object stays that far above the navmesh', lifted.gameObject.worldPosition(), [-4, 1, -2], 0.12);
  check('updatePosition off: the object stays, the agent goes on', vec3.distance(ghost.gameObject.worldPosition(), [4, 0, -6]) < 1e-6 && horizontal(ghost.nextPosition, [4, 0, 6]) < 0.15, JSON.stringify(ghost.nextPosition));
  near('it stops stoppingDistance short', horizontal(early.gameObject.worldPosition(), [-7, 0, -2]), 2, 0.12);
  check('a destination off the navmesh is refused', !early.setDestination([0, 30, 0]) && !early.hasPath);
  early.gameObject.transform.position = [-7, 0, 7];
  run(scene, 0.1);
  check('moved by something else, it carries on from there', horizontal(early.nextPosition, [-7, 0, 7]) < 0.05);
  check('warp puts it somewhere at once', early.warp([6, 0, 6]) && vec3.distance(early.gameObject.worldPosition(), [6, 0, 6]) < 1e-3);
}

// ---- two agents meeting head on pass each other
{
  const scene = new Scene();
  const floor = scene.add(new GameObject('Floor'));
  floor.mesh = createPlane(10);
  floor.transform.scale = [2, 1, 2];
  scene.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface());
  const a = agentAt(scene, 'A', [0, 0, -6]);
  const b = agentAt(scene, 'B', [0, 0, 6]);
  scene.setRunning(true);
  a.setDestination([0, 0, 6]);
  b.setDestination([0, 0, -6]);
  let closest = Infinity;
  run(scene, 10, () => (closest = Math.min(closest, horizontal(a.gameObject.worldPosition(), b.gameObject.worldPosition()))));
  check('they keep apart', closest >= 0.75, String(closest));
  check('and both get there', horizontal(a.gameObject.worldPosition(), [0, 0, 6]) < 0.2 && horizontal(b.gameObject.worldPosition(), [0, 0, -6]) < 0.2);

  // An obstacle that doesn't carve is steered round.
  const post = scene.add(new GameObject('Post'));
  post.transform.position = [0, 0, 0];
  post.attachComponent(new NavMeshObstacle({ shape: 'cylinder', size: [1.2, 2, 1.2], carve: false }));
  a.setDestination([0, 0, -6]);
  let nearest = Infinity;
  run(scene, 8, () => (nearest = Math.min(nearest, horizontal(a.gameObject.worldPosition(), [0, 0, 0]))));
  check('an obstacle that doesn\'t carve is walked round', nearest >= 0.95 && horizontal(a.gameObject.worldPosition(), [0, 0, -6]) < 0.2, String(nearest));
}

// ---- obstacles that carve: cut out, and cut again when they move
{
  const scene = new Scene();
  const floor = scene.add(new GameObject('Floor'));
  floor.mesh = createPlane(10);
  floor.transform.scale = [2, 1, 2];
  const surface = scene.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface());
  const crate = scene.add(new GameObject('Crate'));
  crate.mesh = createCube(1);
  crate.transform.position = [0, 0.5, 0];
  crate.transform.scale = [6, 1, 1];
  crate.attachComponent(new NavMeshObstacle());
  scene.setRunning(true);
  const nav = scene.navigation;
  const around = nav.findPath([0, 0, -4], [0, 0, 4])!;
  check('a carved crate is walked round', !around.partial && around.length > 8.5, JSON.stringify(around));
  let changes = 0;
  surface.changed.connect(() => changes++);
  const agent = agentAt(scene, 'Agent', [0, 0, -4]);
  agent.setDestination([0, 0, 4]);
  crate.transform.position = [0, 0.5, 6];
  run(scene, 0.5);
  check('moving it carves again (once it has moved)', changes === 1 && nav.samplePosition([0, 0, 0], 0.1) !== null, String(changes));
  run(scene, 4);
  check('and agents replan: straight through now', horizontal(agent.gameObject.worldPosition(), [0, 0, 4]) < 0.15);
}

// ---- what a surface bakes from
{
  const scene = new Scene();
  const floor = scene.add(new GameObject('Floor'));
  floor.mesh = createPlane(10);
  floor.transform.scale = [-1, 1, 1]; // mirrored: its floor still faces up
  const surface = scene.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface());
  check('a mirrored floor is still walkable', !!surface.bake() && surface.data!.stats.area > 50);

  const box = scene.add(new GameObject('Pushable'));
  box.mesh = createCube(1);
  box.transform.position = [0, 0.5, 0];
  box.transform.scale = [3, 1, 3];
  box.attachComponent(new RigidBody('dynamic'));
  const agentObj = scene.add(new GameObject('Agent'));
  agentObj.mesh = createCube(1);
  agentObj.transform.position = [3, 0.5, 3];
  agentObj.attachComponent(new NavMeshAgent());
  surface.bake();
  check('moving bodies and agents aren\'t baked in', scene.navigation.samplePosition([0, 0, 0], 0.05) !== null && scene.navigation.samplePosition([3, 0, 3], 0.05) !== null);
  box.rigidBody!.type = 'static';
  check('a static body is (its top too small to stand on, its floor gone)', surface.isStale && !!surface.bake() && scene.navigation.samplePosition([0, 0, 0], 0.05) === null);

  // Colliders: the shapes of static bodies, not meshes.
  const colliders = new Scene();
  const ground = colliders.add(new GameObject('Ground'));
  ground.attachComponent(new RigidBody('static', { halfExtents: [8, 0.5, 8] }));
  ground.transform.position = [0, -0.5, 0];
  const decor = colliders.add(new GameObject('Decor'));
  decor.mesh = createCube(1);
  decor.transform.scale = [4, 4, 4];
  const s2 = colliders.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface({ geometry: 'colliders' }));
  s2.bake();
  check('colliders: a static box is a floor, a mesh without a body is nothing', !!s2.data && colliders.navigation.samplePosition([0, 0, 0], 0.05) !== null, JSON.stringify(s2.data?.stats));
  near('its top is the floor', colliders.navigation.samplePosition([0, 0.3, 0], 1)![1], 0, 1e-4);
  const ball = colliders.add(new GameObject('Ball'));
  ball.attachComponent(new RigidBody('static', { shape: 'sphere', radius: 1 }));
  ball.transform.position = [4, 0, 4];
  s2.bake();
  check('a sphere collider is solid', colliders.navigation.samplePosition([4, 0, 4], 0.3) === null);

  // Children only.
  const parts = new Scene();
  const levelRoot = parts.add(new GameObject('Level'));
  const tile = new GameObject('Tile');
  tile.mesh = createPlane(4);
  levelRoot.add(tile);
  const other = parts.add(new GameObject('Elsewhere'));
  other.mesh = createPlane(4);
  other.transform.position = [20, 0, 0];
  const only = levelRoot.attachComponent(new NavMeshSurface({ include: 'children' }));
  only.bake();
  check('include children: only what\'s under it', parts.navigation.samplePosition([0, 0, 0], 0.1) !== null && parts.navigation.samplePosition([20, 0, 0], 3) === null);
}

// ---- queries, agent types, the play copy reusing the bake, saving
{
  const scene = level();
  const big = scene.add(new GameObject('Big Navigation')).attachComponent(new NavMeshSurface({ agentType: 'big', agentRadius: 1.2 }));
  const nav = scene.navigation;
  const small = nav.findPath([0, 0, -5], [0, 0, 5])!;
  const large = nav.findPath([0, 0, -5], [0, 0, 5], { agentType: 'big' })!;
  check('each agent type has its own navmesh: the gap is too narrow for a big one', !small.partial && large.partial, JSON.stringify(large));
  check('samplePosition snaps to the floor', vec3.distance(nav.samplePosition([1, 0.5, -3])!, [1, 0, -3]) < 1e-6);
  const hit = nav.raycast([0, 0, -5], [0, 0, 5])!;
  check('raycast stops at the wall', hit.hit && hit.point[2] < -0.5);
  const p = nav.randomPoint({ near: [0, 0, -5], radius: 3 })!;
  check('randomPoint near a point', !!p && horizontal(p, [0, 0, -5]) <= 3.2);

  const surface = scene.findByName('Navigation')!.getComponent(NavMeshSurface)!;
  surface.bake();
  const baked = surface.data;
  const copy = scene.clone();
  copy.setRunning(true);
  const copied = copy.findByName('Navigation')!.getComponent(NavMeshSurface)!;
  check('a play copy of an unchanged scene keeps the bake', copied._ready() === baked);
  copy.findByName('Wall A')!.transform.position = [-3.5, 1, 2];
  const copy2 = scene.clone();
  copy2.findByName('Wall A')!.transform.position = [-3.5, 1, 2];
  copy2.setRunning(true);
  const copied2 = copy2.findByName('Navigation')!.getComponent(NavMeshSurface)!;
  check('one where something moved bakes again', copied2._ready() !== baked && copied2.data !== null);

  const data = serializeScene(scene);
  const nd = data.objects.find((o) => o.name === 'Big Navigation')!;
  eq('a surface is saved with its settings', (nd.navMeshSurface as Record<string, unknown>).agentRadius, 1.2);
  const agentScene = new Scene();
  const ag = agentScene.add(new GameObject('Guard'));
  ag.attachComponent(new NavMeshAgent({ speed: 5, avoidancePriority: 10 }));
  ag.attachComponent(new NavMeshObstacle({ shape: 'cylinder', size: [2, 1, 2], carve: false }));
  const saved = serializeScene(agentScene);
  const back = new Scene();
  applySceneData(back, saved, { mesh: () => null, texture: () => null });
  const guard = back.findByName('Guard')!;
  eq('agents and obstacles load back', [guard.getComponent(NavMeshAgent)?.speed, guard.getComponent(NavMeshAgent)?.avoidancePriority, guard.getComponent(NavMeshObstacle)?.shape, guard.getComponent(NavMeshObstacle)?.carve], [5, 10, 'cylinder', false]);
  const broken = new Scene();
  applySceneData(broken, { ...saved, objects: [{ ...saved.objects[0], navMeshObstacle: { shape: 'blob' } }] }, { mesh: () => null, texture: () => null });
  eq('an unknown obstacle shape loads as a box', broken.findByName('Guard')!.getComponent(NavMeshObstacle)!.shape, 'box');
  void big;
}
