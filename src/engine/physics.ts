import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Component } from './component';
import { mat4, quat, vec3, type Quat, type Vec3 } from './math';
import type { Mesh } from './mesh';
import type { GameObject, Scene } from './scene';

// Rigid body dynamics on Rapier (rapier.rs, WebAssembly): box and sphere colliders, friction, restitution and
// sleeping. The RigidBody component is the API; each scene's PhysicsWorld keeps a Rapier world that mirrors the live
// bodies and is synced every fixed step: poses are read from the GameObject transforms (a pose changed outside the
// simulation teleports the body) and written back, so gizmo edits and behaviours (for kinematic bodies) act on the
// simulation directly. Rapier is loaded once, asynchronously (initPhysics()).

export type BodyType = 'dynamic' | 'static' | 'kinematic';
export type ColliderShape = 'box' | 'sphere';
export const BODY_TYPES: readonly BodyType[] = ['dynamic', 'static', 'kinematic'];
export const COLLIDER_SHAPES: readonly ColliderShape[] = ['box', 'sphere'];

/** Flat meshes (planes) get a slab this thick (half extent) below the surface so things can rest on them. */
const FLAT_HALF_EXTENT = 0.1;

type RigidBodyOptions = Partial<
  Pick<RigidBody, 'shape' | 'center' | 'halfExtents' | 'radius' | 'mass' | 'friction' | 'restitution' | 'linearDamping' | 'angularDamping' | 'useGravity' | 'velocity' | 'angularVelocity'>
>;

/**
 * Physics component. `dynamic` bodies are moved by the simulation, `static`
 * ones never move, and `kinematic` ones are moved by you (transform edits or
 * behaviours) and push dynamic bodies with the velocity derived from that motion.
 */
/** Settings saved with a scene (velocities are the initial ones set before Play). Keep in sync with clone(). */
export const RIGID_BODY_FIELDS = [
  'type', 'shape', 'center', 'halfExtents', 'radius', 'mass', 'friction', 'restitution',
  'linearDamping', 'angularDamping', 'useGravity', 'velocity', 'angularVelocity',
] as const;

export class RigidBody extends Component {
  type: BodyType;
  shape: ColliderShape = 'box';
  /** Collider center in the object's local space (scaled with the object). */
  center: Vec3 = [0, 0, 0];
  /** Box half extents in local space. */
  halfExtents: Vec3 = [0.5, 0.5, 0.5];
  /** Sphere radius in local space (scaled by the largest world scale axis). */
  radius = 0.5;
  /** kg. Only used by dynamic bodies. */
  mass = 1;
  friction = 0.5;
  restitution = 0.1;
  linearDamping = 0.05;
  angularDamping = 0.1;
  useGravity = true;
  /** World-space m/s. Set before Play for an initial velocity; updated live while simulating. */
  velocity: Vec3 = [0, 0, 0];
  /** World-space rad/s. */
  angularVelocity: Vec3 = [0, 0, 0];
  sleeping = false;

  /** World-space force and torque accumulated until the next step. */
  force: Vec3 = [0, 0, 0];
  torque: Vec3 = [0, 0, 0];
  /** Pose seen by the last step. A mismatch means something else moved the object. */
  lastPosition: Vec3 | null = null;
  lastRotation: Quat | null = null;

  constructor(type: BodyType = 'dynamic', opts: RigidBodyOptions = {}) {
    super();
    this.type = type;
    Object.assign(this, opts);
  }

  addForce(f: Readonly<Vec3>): void {
    this.force = vec3.add(this.force, f);
    this.wake();
  }

  addTorque(t: Readonly<Vec3>): void {
    this.torque = vec3.add(this.torque, t);
    this.wake();
  }

  /** Instant velocity change of `j / mass` (N·s), applied at the center of mass. */
  addImpulse(j: Readonly<Vec3>): void {
    if (this.type !== 'dynamic') return;
    this.velocity = vec3.addScaled(this.velocity, j, 1 / Math.max(this.mass, 1e-3));
    this.wake();
  }

  wake(): void {
    this.sleeping = false;
  }

  /** Clears runtime state (sleep, accumulated forces, pose tracking). Velocities are kept. */
  resetState(): void {
    this.wake();
    this.force = [0, 0, 0];
    this.torque = [0, 0, 0];
    this.lastPosition = null;
    this.lastRotation = null;
  }

  clone(): RigidBody {
    const rb = new RigidBody(this.type, {
      shape: this.shape,
      center: vec3.clone(this.center),
      halfExtents: vec3.clone(this.halfExtents),
      radius: this.radius,
      mass: this.mass,
      friction: this.friction,
      restitution: this.restitution,
      linearDamping: this.linearDamping,
      angularDamping: this.angularDamping,
      useGravity: this.useGravity,
      velocity: vec3.clone(this.velocity),
      angularVelocity: vec3.clone(this.angularVelocity),
    });
    rb.enabled = this.enabled;
    return rb;
  }
}

/** Sizes the collider to the mesh's local bounds (unit box / sphere without a mesh). */
export function fitCollider(body: RigidBody, mesh: Mesh | null): void {
  if (!mesh) {
    body.center = [0, 0, 0];
    body.halfExtents = [0.5, 0.5, 0.5];
    body.radius = 0.5;
    return;
  }
  const c = vec3.lerp(mesh.boundsMin, mesh.boundsMax, 0.5);
  const h = vec3.scale(vec3.sub(mesh.boundsMax, mesh.boundsMin), 0.5);
  body.radius = Math.max(h[0], h[1], h[2], 1e-3);
  for (let k = 0; k < 3; k++) {
    if (h[k] >= 1e-3) continue;
    // A plane: thicken it into a slab. Below the surface for Y (floors), symmetric otherwise.
    if (k === 1) c[1] -= FLAT_HALF_EXTENT - h[1];
    h[k] = FLAT_HALF_EXTENT;
  }
  body.center = c;
  body.halfExtents = h;
}

/** True when the mesh is flat along some axis, i.e. better suited to a static body. */
export function isFlatMesh(mesh: Mesh | null): boolean {
  if (!mesh) return false;
  const d = vec3.sub(mesh.boundsMax, mesh.boundsMin);
  return Math.min(d[0], d[1], d[2]) < 2e-3;
}

/** A collider resolved to world space. `center` is also the center of mass. */
export interface WorldCollider {
  shape: ColliderShape;
  center: Vec3;
  axes: [Vec3, Vec3, Vec3];
  half: Vec3;
  radius: number;
}

interface Pose {
  position: Vec3;
  rotation: Quat;
  scale: Vec3;
}

function readPose(obj: GameObject): Pose {
  const local = obj.transform;
  // Top-level objects (parent = the never-transformed scene root) skip the float32 matrices for precision.
  if (!obj.parent?.parent) return { position: vec3.clone(local.position), rotation: quat.normalize(local.rotation), scale: absVec(local.scale) };
  const parentWorld = obj.parent.computeWorldMatrix();
  const { s } = mat4.decompose(mat4.multiply(parentWorld, local.localMatrix));
  return { position: vec3.transformPoint(parentWorld, local.position), rotation: obj.worldRotation(), scale: absVec(s) };
}

function buildCollider(rb: RigidBody, pose: Pose): WorldCollider {
  const q = pose.rotation, s = pose.scale;
  return {
    shape: rb.shape,
    center: vec3.add(pose.position, quat.rotateVec3(q, vec3.mul(rb.center, s))),
    axes: [quat.rotateVec3(q, [1, 0, 0]), quat.rotateVec3(q, [0, 1, 0]), quat.rotateVec3(q, [0, 0, 1])],
    half: vec3.max(vec3.mul(rb.halfExtents, s), [1e-4, 1e-4, 1e-4]),
    radius: Math.max(rb.radius * Math.max(s[0], s[1], s[2]), 1e-4),
  };
}

/** The object's collider in world space, or null without a rigid body. Uses fresh (not cached) transforms. */
export function worldCollider(obj: GameObject): WorldCollider | null {
  return obj.rigidBody ? buildCollider(obj.rigidBody, readPose(obj)) : null;
}

/** World-space corners of a box collider, ordered like boxCorners(). */
export function colliderCorners(c: WorldCollider): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < 8; i++) {
    let p = c.center;
    p = vec3.addScaled(p, c.axes[0], i & 4 ? c.half[0] : -c.half[0]);
    p = vec3.addScaled(p, c.axes[1], i & 2 ? c.half[1] : -c.half[1]);
    p = vec3.addScaled(p, c.axes[2], i & 1 ? c.half[2] : -c.half[2]);
    out.push(p);
  }
  return out;
}


// ---------------------------------------------------------------------------
// Simulation: a Rapier world mirrors the scene's live rigid bodies.

/**
 * Loads the physics engine (Rapier's WebAssembly). `Engine.create()` awaits it; code that steps scenes with rigid
 * bodies without an Engine (tests, tools) must await it first. Safe to call more than once.
 */
export function initPhysics(): Promise<void> {
  return (rapierInit ??= RAPIER.init().then(() => {
    rapierReady = true;
  }));
}

let rapierInit: Promise<void> | null = null;
let rapierReady = false;

/** What the world holds for one RigidBody. */
interface BodyLink {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  type: BodyType;
  /** The collider's settings and world scale it was built with; a change rebuilds it. */
  shapeKey: string;
  /** The velocities last written to the component, to tell a script's change from the simulation's. */
  v: Vec3;
  w: Vec3;
}

const ZERO: Vec3 = [0, 0, 0];

export class PhysicsWorld {
  gravity: Vec3 = [0, -9.81, 0];
  /** Solver iterations per step. More = stiffer stacks and joints. */
  iterations = 4;
  /** Contact pairs touching after the last step (for stats). */
  contactCount = 0;

  private _world: RAPIER.World | null = null;
  private readonly _links = new Map<RigidBody, BodyLink>();

  /** Starts over from the scene's transforms (Play, or a scene becoming active): every body is rebuilt, awake. */
  reset(scene: Scene): void {
    this.dispose();
    scene.traverse((o) => o.rigidBody?.resetState());
  }

  /** Frees the simulation (it holds WebAssembly memory). The next step builds it again. */
  dispose(): void {
    this._world?.free();
    this._world = null;
    this._links.clear();
    this.contactCount = 0;
  }

  /** Advances the simulation by one fixed step of `h` seconds (Scene.fixedUpdate calls it). */
  step(scene: Scene, h: number): void {
    const live = scene.query(RigidBody);
    if (!live.length && !this._world) return;
    if (!rapierReady) throw new Error('Physics is not loaded: await initPhysics() before stepping a scene with rigid bodies');
    const world = (this._world ??= new RAPIER.World(vec(this.gravity)));
    world.gravity = vec(this.gravity);
    world.timestep = h;
    world.numSolverIterations = Math.max(1, Math.round(this.iterations));

    // Bodies that left the scene (destroyed, hidden, component removed) leave the world; Rapier wakes what they touched.
    const seen = new Set<RigidBody>(live);
    for (const [rb, link] of this._links) {
      if (seen.has(rb)) continue;
      world.removeRigidBody(link.body);
      this._links.delete(rb);
    }
    let sceneryMoved = false;
    for (const rb of live) sceneryMoved = this.sync(world, rb, h) || sceneryMoved;
    // Moving a static body doesn't wake what rests on it in Rapier; wake everything, as anything may have lost support.
    if (sceneryMoved) for (const link of this._links.values()) if (link.type === 'dynamic') link.body.wakeUp();

    world.step();

    let pairs = 0;
    for (const [rb, link] of this._links) {
      const body = link.body;
      if (link.type === 'dynamic' && !body.isSleeping()) {
        const t = body.translation(), r = body.rotation();
        const position: Vec3 = [t.x, t.y, t.z];
        const rotation: Quat = [r.x, r.y, r.z, r.w];
        rb.gameObject.setWorldPosition(position);
        rb.gameObject.setWorldRotation(rotation);
        rb.lastPosition = position;
        rb.lastRotation = rotation;
      }
      if (link.type !== 'static') {
        const v = body.linvel(), w = body.angvel();
        link.v = rb.velocity = [v.x, v.y, v.z];
        link.w = rb.angularVelocity = [w.x, w.y, w.z];
      }
      rb.sleeping = link.type === 'dynamic' && body.isSleeping();
      world.contactPairsWith(link.collider, () => pairs++);
    }
    this.contactCount = pairs / 2;
  }

  /** Brings one body up to date with its component and transform. True when a static body was moved. */
  private sync(world: RAPIER.World, rb: RigidBody, h: number): boolean {
    const pose = readPose(rb.gameObject);
    let link = this._links.get(rb);
    if (link && link.type !== rb.type) {
      world.removeRigidBody(link.body);
      this._links.delete(rb);
      link = undefined;
    }
    const last = rb.lastPosition && rb.lastRotation ? { p: rb.lastPosition, q: rb.lastRotation } : null;
    const moved = !!last && (vec3.distance(pose.position, last.p) > 1e-4 || 1 - Math.abs(quatDot(pose.rotation, last.q)) > 1e-7);
    let sceneryMoved = false;

    if (!link) {
      const desc = rb.type === 'dynamic' ? RAPIER.RigidBodyDesc.dynamic() : rb.type === 'kinematic' ? RAPIER.RigidBodyDesc.kinematicPositionBased() : RAPIER.RigidBodyDesc.fixed();
      desc.setTranslation(pose.position[0], pose.position[1], pose.position[2]).setRotation(rot(pose.rotation));
      if (rb.type === 'dynamic') {
        desc.setLinvel(rb.velocity[0], rb.velocity[1], rb.velocity[2]).setAngvel(vec(rb.angularVelocity));
        // A body that comes back (shown again, or its type changed) still sleeps if it slept.
        if (rb.sleeping) desc.setSleeping(true);
      }
      const body = world.createRigidBody(desc);
      link = { body, collider: null!, type: rb.type, shapeKey: '', v: vec3.clone(rb.velocity), w: vec3.clone(rb.angularVelocity) };
      this._links.set(rb, link);
    } else if (rb.type === 'dynamic') {
      if (moved || !last) {
        link.body.setTranslation(vec(pose.position), true);
        link.body.setRotation(rot(pose.rotation), true);
        rb.wake();
      }
      if (moved) {
        // Moved by the gizmo, the inspector or a script: restart from rest. (After resetState() it keeps the velocity.)
        rb.velocity = [0, 0, 0];
        rb.angularVelocity = [0, 0, 0];
      }
    } else if (rb.type === 'kinematic') {
      link.body.setNextKinematicTranslation(vec(pose.position));
      link.body.setNextKinematicRotation(rot(pose.rotation));
    } else if (moved || !last) {
      link.body.setTranslation(vec(pose.position), false);
      link.body.setRotation(rot(pose.rotation), false);
      sceneryMoved = moved;
    }
    const body = link.body;

    // The collider follows the component's settings and the object's world scale. A parented object's scale comes out
    // of float32 matrices and wobbles as it turns, so it's rounded: rebuilding the collider would drop its contacts.
    const s = pose.scale.map((x) => Number(x.toPrecision(5))) as Vec3;
    const key = [rb.shape, ...rb.center, ...rb.halfExtents, rb.radius, ...s, rb.mass, rb.friction, rb.restitution].join();
    if (key !== link.shapeKey) {
      if (link.collider) world.removeCollider(link.collider, true);
      const col = rb.shape === 'sphere'
        ? RAPIER.ColliderDesc.ball(Math.max(rb.radius * Math.max(s[0], s[1], s[2]), 1e-4))
        : RAPIER.ColliderDesc.cuboid(...(vec3.max(vec3.mul(rb.halfExtents, s), [1e-4, 1e-4, 1e-4]) as Vec3));
      col.setTranslation(rb.center[0] * s[0], rb.center[1] * s[1], rb.center[2] * s[2]);
      col.setMass(Math.max(rb.mass, 1e-3));
      col.setFriction(Math.max(0, rb.friction));
      col.setRestitution(Math.max(0, rb.restitution));
      col.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
      link.collider = world.createCollider(col, body);
      link.shapeKey = key;
    }

    if (rb.type === 'dynamic') {
      body.setLinearDamping(Math.max(0, rb.linearDamping));
      body.setAngularDamping(Math.max(0, rb.angularDamping));
      body.setGravityScale(rb.useGravity ? 1 : 0, false);
      // Velocities a script or the inspector set (addImpulse included) since the last step.
      if (!vec3.equals(rb.velocity, link.v)) body.setLinvel(vec(rb.velocity), true);
      if (!vec3.equals(rb.angularVelocity, link.w)) body.setAngvel(vec(rb.angularVelocity), true);
      if (!vec3.equals(rb.force, ZERO)) body.applyImpulse(vec(vec3.scale(rb.force, h)), true);
      if (!vec3.equals(rb.torque, ZERO)) body.applyTorqueImpulse(vec(vec3.scale(rb.torque, h)), true);
      if (!rb.sleeping && body.isSleeping()) body.wakeUp();
    }
    rb.force = [0, 0, 0];
    rb.torque = [0, 0, 0];
    if (rb.type !== 'dynamic') {
      rb.lastPosition = pose.position;
      rb.lastRotation = pose.rotation;
    }
    return sceneryMoved;
  }
}

function vec(v: Readonly<Vec3>): RAPIER.Vector {
  return { x: v[0], y: v[1], z: v[2] };
}

function rot(q: Readonly<Quat>): RAPIER.Rotation {
  return { x: q[0], y: q[1], z: q[2], w: q[3] };
}

function quatDot(a: Readonly<Quat>, b: Readonly<Quat>): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

function absVec(v: Readonly<Vec3>): Vec3 {
  return [Math.abs(v[0]), Math.abs(v[1]), Math.abs(v[2])];
}
