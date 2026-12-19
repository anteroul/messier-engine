import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Behaviour } from './behaviours';
import { CharacterController, type ControllerHit } from './characterController';
import { Component } from './component';
import { Joint } from './joint';
import { resolvePath } from './skin';
import { WaterVolume } from './water';
import { Terrain } from './terrain';
import { mat4, quat, vec3, type Quat, type Vec3 } from './math';
import { VERTEX_STRIDE_FLOATS, type Mesh } from './mesh';
import type { GameObject, Scene } from './scene';

// Rigid body dynamics on Rapier (rapier.rs, WebAssembly): box, sphere, capsule, convex hull and triangle mesh colliders,
// friction, restitution and sleeping, triggers and collision layers, collision and trigger events for behaviours,
// joints (joint.ts), character controllers (characterController.ts), ray casts, continuous collision detection and
// buoyancy (water.ts). The RigidBody component is the API; each scene's PhysicsWorld keeps a Rapier world that mirrors the live
// bodies and is synced every fixed step: poses are read from the GameObject transforms (a pose changed outside the
// simulation teleports the body) and written back, so gizmo edits and behaviours (for kinematic bodies) act on the
// simulation directly. Rapier is loaded once, asynchronously (initPhysics()).

export type BodyType = 'dynamic' | 'static' | 'kinematic';
export type ColliderShape = 'box' | 'sphere' | 'capsule' | 'convex' | 'mesh' | 'terrain';
export const BODY_TYPES: readonly BodyType[] = ['dynamic', 'static', 'kinematic'];
export const COLLIDER_SHAPES: readonly ColliderShape[] = ['box', 'sphere', 'capsule', 'convex', 'mesh', 'terrain'];
/** Shapes made from the object's mesh (its MeshRenderer's) rather than from the body's own sizes. */
export const MESH_SHAPES: readonly ColliderShape[] = ['convex', 'mesh'];

/** Collision layers: a body is on one of these and collides with the layers in its mask (both ways). */
export const LAYER_COUNT = 16;
export const ALL_LAYERS = (1 << LAYER_COUNT) - 1;

/** What a behaviour's `onCollisionEnter` / `onCollisionExit` gets: the other body and how they met. */
export interface Collision {
  /** The other object. */
  gameObject: GameObject;
  /** Its rigid body, or null for a character controller. */
  rigidBody: RigidBody | null;
  /** A contact point in world space (on enter; the other body's position on exit). */
  point: Vec3;
  /** Unit normal at the contact, pointing from the other body toward this one (zero on exit). */
  normal: Vec3;
  /** This body's velocity minus the other's, at the time (m/s). */
  relativeVelocity: Vec3;
}

/** What `PhysicsWorld.raycast()` hit. */
export interface PhysicsHit {
  gameObject: GameObject;
  /** Its rigid body, or null for a character controller. */
  rigidBody: RigidBody | null;
  point: Vec3;
  /** The surface's normal at the point. */
  normal: Vec3;
  distance: number;
}

export interface PhysicsRaycastOptions {
  /** How far to look (default: no limit). */
  maxDistance?: number;
  /** Layers to hit (default: all). */
  mask?: number;
  /** Skip this object's colliders (and its descendants'): a character looking down from inside itself. */
  ignore?: GameObject | null;
}

/** Flat meshes (planes) get a slab this thick (half extent) below the surface so things can rest on them. */
const FLAT_HALF_EXTENT = 0.1;

type RigidBodyOptions = Partial<
  Pick<RigidBody, 'shape' | 'center' | 'halfExtents' | 'radius' | 'height' | 'isTrigger' | 'layer' | 'collidesWith' | 'ccd' | 'mass' | 'friction' | 'restitution' | 'linearDamping' | 'angularDamping' | 'useGravity' | 'velocity' | 'angularVelocity'>
>;

/**
 * Physics component. `dynamic` bodies are moved by the simulation, `static`
 * ones never move, and `kinematic` ones are moved by you (transform edits or
 * behaviours) and push dynamic bodies with the velocity derived from that motion.
 */
/** Settings saved with a scene (velocities are the initial ones set before Play). Keep in sync with clone(). */
export const RIGID_BODY_FIELDS = [
  'type', 'shape', 'center', 'halfExtents', 'radius', 'height', 'isTrigger', 'layer', 'collidesWith', 'mass', 'friction', 'restitution',
  'linearDamping', 'angularDamping', 'useGravity', 'velocity', 'angularVelocity', 'ccd',
] as const;

export class RigidBody extends Component {
  type: BodyType;
  shape: ColliderShape = 'box';
  /** Collider center in the object's local space (scaled with the object). */
  center: Vec3 = [0, 0, 0];
  /** Box half extents in local space. */
  halfExtents: Vec3 = [0.5, 0.5, 0.5];
  /**
   * Sphere radius (scaled by the largest world scale axis) or capsule radius (by the larger of x and z), in local
   * space.
   */
  radius = 0.5;
  /** Capsule height along local Y, caps included (scaled by the world Y scale). */
  height = 2;
  /**
   * A trigger doesn't push anything: it reports what enters and leaves it (`onTriggerEnter` / `onTriggerExit` on both
   * objects' behaviours). Usually static or kinematic: a dynamic trigger falls through everything.
   */
  isTrigger = false;
  /** Collision layer, 0–15. */
  layer = 0;
  /** Bit mask of the layers this body collides with (and triggers on). Two bodies meet only if each takes the other's. */
  collidesWith = ALL_LAYERS;
  /**
   * Continuous collision detection: a fast dynamic body sweeps its path each step instead of jumping, so it can't pass
   * through thin walls. Costs a little; for bullets, balls and anything else small and fast.
   */
  ccd = false;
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
      height: this.height,
      isTrigger: this.isTrigger,
      layer: this.layer,
      collidesWith: this.collidesWith,
      ccd: this.ccd,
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

/**
 * Sizes the collider to the mesh's local bounds (unit box / sphere / capsule without a mesh). The sphere's radius
 * reaches the bounds' largest extent, the capsule's the larger of x and z, and the capsule spans the full height.
 */
export function fitCollider(body: RigidBody, mesh: Mesh | null): void {
  if (!mesh) {
    body.center = [0, 0, 0];
    body.halfExtents = [0.5, 0.5, 0.5];
    body.radius = 0.5;
    body.height = body.shape === 'capsule' ? 2 : 1;
    return;
  }
  const c = vec3.lerp(mesh.boundsMin, mesh.boundsMax, 0.5);
  const h = vec3.scale(vec3.sub(mesh.boundsMax, mesh.boundsMin), 0.5);
  body.radius = body.shape === 'capsule' ? Math.max(h[0], h[2], 1e-3) : Math.max(h[0], h[1], h[2], 1e-3);
  body.height = Math.max(h[1] * 2, body.radius * 2);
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

/**
 * A collider resolved to world space. `center` is also the center of mass. Convex and mesh colliders are described by
 * their mesh's bounds (`half`), which is what the editor outlines.
 */
export interface WorldCollider {
  shape: ColliderShape;
  center: Vec3;
  axes: [Vec3, Vec3, Vec3];
  half: Vec3;
  radius: number;
  /** Capsules: half the length of the segment between the caps' centers (along axes[1]). */
  halfHeight: number;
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

/** Capsule radius and half segment length after scaling (the segment never goes negative). */
function capsuleSize(rb: { radius: number; height: number }, s: Readonly<Vec3>): { radius: number; halfHeight: number } {
  const radius = Math.max(rb.radius * Math.max(s[0], s[2]), 1e-4);
  return { radius, halfHeight: Math.max(0, (rb.height * s[1]) / 2 - radius) };
}

function buildCollider(rb: RigidBody, pose: Pose, mesh: Mesh | null): WorldCollider {
  const q = pose.rotation, s = pose.scale;
  const fromMesh = MESH_SHAPES.includes(rb.shape);
  const local = fromMesh && mesh ? vec3.lerp(mesh.boundsMin, mesh.boundsMax, 0.5) : rb.center;
  const half = fromMesh && mesh ? vec3.scale(vec3.sub(mesh.boundsMax, mesh.boundsMin), 0.5) : rb.halfExtents;
  const capsule = capsuleSize(rb, s);
  return {
    shape: rb.shape,
    center: vec3.add(pose.position, quat.rotateVec3(q, vec3.mul(local, s))),
    axes: [quat.rotateVec3(q, [1, 0, 0]), quat.rotateVec3(q, [0, 1, 0]), quat.rotateVec3(q, [0, 0, 1])],
    half: vec3.max(vec3.mul(half, s), [1e-4, 1e-4, 1e-4]),
    radius: rb.shape === 'capsule' ? capsule.radius : Math.max(rb.radius * Math.max(s[0], s[1], s[2]), 1e-4),
    halfHeight: capsule.halfHeight,
  };
}

/** The object's collider in world space, or null without a rigid body. Uses fresh (not cached) transforms. */
export function worldCollider(obj: GameObject): WorldCollider | null {
  return obj.rigidBody ? buildCollider(obj.rigidBody, readPose(obj), obj.mesh) : null;
}

/** How far a character's capsule sits above its center (see syncCharacters). */
function characterLift(cc: CharacterController): number {
  return Math.max(1e-3, cc.skinWidth);
}

/** A character controller's capsule in world space (it stands along world Y, whatever the object's rotation). */
export function characterCollider(obj: GameObject): WorldCollider | null {
  const cc = obj.getComponent(CharacterController);
  if (!cc) return null;
  const pose = readPose(obj);
  const { radius, halfHeight } = capsuleSize(cc, pose.scale);
  return {
    shape: 'capsule',
    center: vec3.add(pose.position, vec3.add(vec3.mul(cc.center, pose.scale), [0, characterLift(cc), 0])),
    axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    half: [radius, halfHeight + radius, radius],
    radius,
    halfHeight,
  };
}

/**
 * Lines that outline a world collider, for editor overlays: a box's edges (also the bounds of convex and mesh
 * colliders), a sphere's three great circles, a capsule's caps and sides. Each entry is an open polyline.
 */
export function colliderWireframe(c: WorldCollider, segments = 32): Vec3[][] {
  const [ax, ay, az] = c.axes;
  if (c.shape === 'sphere' || c.shape === 'capsule') {
    const h = c.shape === 'capsule' ? c.halfHeight : 0;
    const top = vec3.addScaled(c.center, ay, h), bottom = vec3.addScaled(c.center, ay, -h);
    // `u`/`v` span a circle's plane; `from`..`to` are fractions of a turn.
    const arc = (center: Vec3, u: Vec3, v: Vec3, from: number, to: number) => {
      const n = Math.max(2, Math.ceil(segments * (to - from)));
      return Array.from({ length: n + 1 }, (_, i) => {
        const t = (from + ((to - from) * i) / n) * Math.PI * 2;
        return vec3.add(center, vec3.add(vec3.scale(u, Math.cos(t) * c.radius), vec3.scale(v, Math.sin(t) * c.radius)));
      });
    };
    if (h === 0) return [arc(c.center, ax, ay, 0, 1), arc(c.center, ay, az, 0, 1), arc(c.center, az, ax, 0, 1)];
    const lines = [arc(top, ax, az, 0, 1), arc(bottom, ax, az, 0, 1), arc(top, ax, ay, 0, 0.5), arc(top, az, ay, 0, 0.5), arc(bottom, ax, ay, 0.5, 1), arc(bottom, az, ay, 0.5, 1)];
    for (const side of [ax, vec3.scale(ax, -1), az, vec3.scale(az, -1)]) lines.push([vec3.addScaled(top, side, c.radius), vec3.addScaled(bottom, side, c.radius)]);
    return lines;
  }
  const p = colliderCorners(c);
  // Corner i has bit 4 for +x, 2 for +y, 1 for +z: edges join corners that differ in one bit.
  const lines: Vec3[][] = [];
  for (let i = 0; i < 8; i++) for (const bit of [1, 2, 4]) if (!(i & bit)) lines.push([p[i], p[i | bit]]);
  return lines;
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
    rapierReady = !physicsMissing();
  }));
}

/**
 * Whether this runtime was built without physics (a game none of whose scenes or scripts use it: the player bundle's
 * Rapier is then a stub, physicsStub.ts).
 */
const STUB_MARKER = 'missing';

export function physicsMissing(): boolean {
  // Read through a variable: the real package has no such export, and bundlers warn about a static one.
  return (RAPIER as unknown as Record<string, unknown>)[STUB_MARKER] === true;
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
  ccd: boolean;
}

/** What the world holds for one Joint. */
interface JointLink {
  joint: RAPIER.ImpulseJoint;
  /** The world anchor's fixed body, for joints to the world. */
  anchorBody: RAPIER.RigidBody | null;
  /** What the joint was built from (type, bodies, anchors…); a change rebuilds it. Limits and motor update in place. */
  key: string;
  limits: string;
  motor: string;
}

/** What takes part in contacts: a rigid body or a character controller (which reads like a non-trigger body). */
type Body = RigidBody | CharacterController;

/** What the world holds for one CharacterController: a kinematic body moved by Rapier's character controller. */
interface CharacterLink {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider | null;
  controller: RAPIER.KinematicCharacterController;
  /** The capsule's settings and world scale it was built with; the controller's settings. A change rebuilds or updates. */
  shapeKey: string;
  settings: string;
  /** Where the last step left it, for its velocity. */
  last: Vec3;
}

/** Two bodies touching or overlapping, between their enter and exit events. */
interface Pair {
  a: Body;
  b: Body;
  /** Their objects, kept: a body that left may be detached by the time its partner hears of it. */
  objA: GameObject;
  objB: GameObject;
  trigger: boolean;
}

interface PhysicsEvent {
  enter: boolean;
  pair: Pair;
  /** Only this side is told (the other left the simulation). */
  only: Body | null;
  /** a's velocity minus b's going into the step (collision enters); otherwise taken when dispatched. */
  velocity?: Vec3;
  /** For a collision enter: the contact (normal from b toward a). */
  point: Vec3 | null;
  normal: Vec3 | null;
}

const ZERO: Vec3 = [0, 0, 0];

export class PhysicsWorld {
  gravity: Vec3 = [0, -9.81, 0];
  /** Solver iterations per step. More = stiffer stacks and joints. */
  iterations = 4;
  /** Contact pairs touching after the last step (for stats). */
  contactCount = 0;

  private _world: RAPIER.World | null = null;
  private _events: RAPIER.EventQueue | null = null;
  /** Whether the world has taken a step: Rapier's scene queries (character moves, ray casts) see colliders after one. */
  private _stepped = false;
  private readonly _links = new Map<RigidBody, BodyLink>();
  private readonly _joints = new Map<Joint, JointLink>();
  private readonly _characters = new Map<CharacterController, CharacterLink>();
  /** Collider handle → its body, to read Rapier's events and query results. */
  private readonly _byCollider = new Map<number, Body>();
  /** Touching / overlapping pairs by `pairKey()`. */
  private readonly _pairs = new Map<string, Pair>();
  private readonly _pending: PhysicsEvent[] = [];

  /** Starts over from the scene's transforms (Play, or a scene becoming active): every body is rebuilt, awake. */
  reset(scene: Scene): void {
    this.dispose();
    scene.traverse((o) => o.rigidBody?.resetState());
  }

  /** Frees the simulation (it holds WebAssembly memory). The next step builds it again. */
  dispose(): void {
    for (const link of this._characters.values()) this._world?.removeCharacterController(link.controller);
    this._world?.free();
    this._events?.free();
    this._world = null;
    this._events = null;
    this._stepped = false;
    this._links.clear();
    this._joints.clear();
    this._characters.clear();
    this._byCollider.clear();
    this._pairs.clear();
    this._pending.length = 0;
    this.contactCount = 0;
  }

  /** Advances the simulation by one fixed step of `h` seconds (Scene.fixedUpdate calls it). */
  step(scene: Scene, h: number): void {
    const world = this.prepare(scene, h);
    if (!world) return;
    const events = this._events!;
    // Velocities going into the step, for the impact speed of the collisions it finds.
    const before = new Map<Body, Vec3>();
    for (const [rb, link] of this._links) if (link.type !== 'static') before.set(rb, vec3.clone(rb.velocity));
    for (const cc of this._characters.keys()) before.set(cc, vec3.clone(cc.velocity));
    this.applyWater(scene, h);

    world.step(events);
    this._stepped = true;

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
    for (const [cc, link] of this._characters) {
      const t = link.body.translation();
      const position: Vec3 = [t.x, t.y, t.z];
      cc.velocity = vec3.scale(vec3.sub(position, link.last), 1 / h);
      link.last = position;
    }

    events.drainCollisionEvents((h1, h2, started) => {
      const a = this._byCollider.get(h1), b = this._byCollider.get(h2);
      if (!a || !b) return;
      const key = pairKey(a, b);
      const known = this._pairs.get(key);
      if (started) {
        if (known) return;
        const pair: Pair = { a, b, objA: a.gameObject, objB: b.gameObject, trigger: a.isTrigger || b.isTrigger };
        this._pairs.set(key, pair);
        let point: Vec3 | null = null, normal: Vec3 | null = null;
        if (!pair.trigger) {
          world.contactPair(this.colliderOf(a)!, this.colliderOf(b)!, (m, flipped) => {
            if (normal) return;
            // Rapier's normal points from the first collider toward the second.
            const n = m.normal();
            normal = flipped ? [n.x, n.y, n.z] : [-n.x, -n.y, -n.z];
            const p = m.numSolverContacts() > 0 ? m.solverContactPoint(0) : null;
            if (p) point = [p.x, p.y, p.z];
          });
        }
        this._pending.push({ enter: true, pair, only: null, point, normal, velocity: vec3.sub(before.get(a) ?? ZERO, before.get(b) ?? ZERO) });
      } else if (known) {
        this._pairs.delete(key);
        this._pending.push({ enter: false, pair: known, only: null, point: null, normal: null });
      }
    });
    this.dispatch();
  }

  /**
   * Brings the Rapier world up to date with the scene (bodies, characters, joints) without stepping it; null when
   * there's nothing to simulate. `h` is the coming step (0: none, from moveCharacter(); forces wait for the step).
   */
  private prepare(scene: Scene, h: number): RAPIER.World | null {
    const live = scene.query(RigidBody);
    const characters = scene.query(CharacterController);
    if (!live.length && !characters.length && !this._world) return null;
    if (!rapierReady) {
      throw new Error(physicsMissing() ? 'Physics isn\'t included in this build: set Build Settings → Physics to "Always" to include it' : 'Physics is not loaded: await initPhysics() before stepping a scene with rigid bodies');
    }
    const world = (this._world ??= new RAPIER.World(vec(this.gravity)));
    this._events ??= new RAPIER.EventQueue(true);
    world.gravity = vec(this.gravity);
    if (h > 0) world.timestep = h;
    world.numSolverIterations = Math.max(1, Math.round(this.iterations));

    // Bodies that left the scene (destroyed, hidden, component removed) leave the world; Rapier wakes what they touched
    // and removes their joints. What they touched gets its exit events.
    const seen = new Set<RigidBody>(live);
    for (const [rb, link] of this._links) {
      if (seen.has(rb)) continue;
      this.forget(rb, link.collider?.handle ?? null, false);
      world.removeRigidBody(link.body);
      this._links.delete(rb);
    }
    let sceneryMoved = false;
    for (const rb of live) sceneryMoved = this.sync(world, rb, h) || sceneryMoved;
    // Moving a static body doesn't wake what rests on it in Rapier; wake everything, as anything may have lost support.
    if (sceneryMoved) for (const link of this._links.values()) if (link.type === 'dynamic') link.body.wakeUp();
    this.syncCharacters(world, characters);
    this.syncJoints(world, scene);
    return world;
  }

  /**
   * Buoyancy and drag from the scene's water volumes, as impulses for the coming step. Each dynamic body is split into
   * 2×2×2 parts of its collider's box; each part is pushed up by the water it displaces, at its own center, so the
   * body also turns toward floating level. Sleeping bodies are left alone: they're at rest.
   */
  private applyWater(scene: Scene, h: number): void {
    const volumes = scene.query(WaterVolume);
    const g = vec3.length(this.gravity);
    if (!volumes.length || g < 1e-6) return;
    const up = vec3.scale(this.gravity, -1 / g);
    const waters = volumes.map((w) => ({ w, ...waterBounds(w) }));
    for (const [rb, link] of this._links) {
      const body = link.body;
      if (link.type !== 'dynamic' || body.isSleeping()) continue;
      const c = buildCollider(rb, readPose(rb.gameObject), rb.gameObject.mesh);
      const { half, volume } = floatShape(c);
      // Half the vertical extent of one part (a quarter of the body's).
      const cell = (Math.abs(c.axes[0][1]) * half[0] + Math.abs(c.axes[1][1]) * half[1] + Math.abs(c.axes[2][1]) * half[2]) / 2;
      const lv = body.linvel(), av = body.angvel();
      const v: Vec3 = [lv.x, lv.y, lv.z], w: Vec3 = [av.x, av.y, av.z]; // (angular drag is applied once, below)
      let under = 0;
      for (let i = 0; i < 8; i++) {
        let p = c.center;
        for (let k = 0; k < 3; k++) p = vec3.addScaled(p, c.axes[k], (i & (1 << k) ? 0.5 : -0.5) * half[k]);
        for (const water of waters) {
          if (p[0] < water.min[0] || p[0] > water.max[0] || p[2] < water.min[2] || p[2] > water.max[2]) continue;
          const f = Math.min(1, Math.max(0, (water.max[1] - (p[1] - cell)) / (2 * cell))) * Math.min(1, Math.max(0, (p[1] + cell - water.min[1]) / (2 * cell)));
          if (f <= 0) continue;
          under += f / 8;
          const lift = vec3.scale(up, water.w.density * g * (volume / 8) * f * h);
          // The part's velocity through the water (the body's at that point, less the current).
          const through = vec3.sub(vec3.add(v, vec3.cross(w, vec3.sub(p, c.center))), water.w.flow);
          const drag = vec3.scale(through, -(rb.mass / 8) * f * Math.min(1, Math.max(0, water.w.linearDrag) * h));
          body.applyImpulseAtPoint(vec(vec3.add(lift, drag)), vec(p), true);
          break;
        }
      }
      if (under > 0) {
        const k = Math.min(1, Math.max(0, ...waters.map((x) => x.w.angularDrag)) * under * h);
        const now = body.angvel();
        body.setAngvel({ x: now.x * (1 - k), y: now.y * (1 - k), z: now.z * (1 - k) }, true);
      }
    }
  }

  /** The collider a body has in the world. */
  private colliderOf(b: Body): RAPIER.Collider | null {
    return (b instanceof RigidBody ? this._links.get(b)?.collider : this._characters.get(b)?.collider) ?? null;
  }

  /**
   * Moves a character controller by `delta`, sliding along what it hits (CharacterController.move() calls it), and
   * returns the movement made. Its body and the object move at once, so later moves and queries this frame see it.
   */
  moveCharacter(scene: Scene, cc: CharacterController, delta: Readonly<Vec3>): Vec3 {
    if (rapierReady && (!this._world || !this._characters.has(cc))) this.prepare(scene, 0);
    const link = this._characters.get(cc);
    if (!this._world || !link?.collider) {
      cc.gameObject.setWorldPosition(vec3.add(cc.gameObject.worldPosition(), delta));
      return vec3.clone(delta);
    }
    // Before the first step the controller can't see any collider yet (Rapier fills its broad phase in a step), so a
    // character moved now would pass into the floor. It waits: at a high frame rate, a frame or three into Play.
    if (!this._stepped) return [0, 0, 0];
    // Moved since the body last was (a respawn from a trigger event, earlier this frame): start from there.
    const placed = readPose(cc.gameObject).position;
    const was = link.body.translation();
    if (vec3.distance(placed, [was.x, was.y, was.z]) > 1e-4) {
      link.body.setTranslation(vec(placed), true);
      link.body.setNextKinematicTranslation(vec(placed));
      link.last = vec3.clone(placed);
      this._world.propagateModifiedBodyPositionsToColliders();
    }
    const ctl = link.controller;
    const world = this._world;
    const groups = collisionGroups(cc);
    const hits: ControllerHit[] = [];
    /** Moves the body by what the controller allows of `d`; returns that movement. */
    const step = (d: Readonly<Vec3>): Vec3 => {
      ctl.computeColliderMovement(link.collider!, vec(d), RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups);
      const m = ctl.computedMovement(), t = link.body.translation();
      const p = { x: t.x + m.x, y: t.y + m.y, z: t.z + m.z };
      link.body.setTranslation(p, true);
      link.body.setNextKinematicTranslation(p);
      world.propagateModifiedBodyPositionsToColliders();
      for (let i = 0; i < ctl.numComputedCollisions(); i++) {
        const c = ctl.computedCollision(i);
        const other = c?.collider ? this._byCollider.get(c.collider.handle) : undefined;
        if (c && other) hits.push({ gameObject: other.gameObject, point: [c.witness1.x, c.witness1.y, c.witness1.z], normal: [c.normal1.x, c.normal1.y, c.normal1.z] });
      }
      return [m.x, m.y, m.z];
    };
    const wasGrounded = cc.isGrounded;
    // A move up (a jump) leaves the ground, whatever Rapier says: it counts ground within a small distance as under the
    // character, so the first few centimeters of a jump (one frame's worth at 120 Hz and up) would still be "grounded".
    const rising = delta[1] > 1e-6;
    const moved = step(delta);
    cc.isGrounded = !rising && ctl.computedGrounded();
    // Snapping to the ground, done here rather than by Rapier's (which can push the capsule into the ground, and it
    // then sinks): having left the ground without going up (down a step or a slope), a move straight down of up to
    // snapToGround finds it, and is kept only if it does.
    if (wasGrounded && !cc.isGrounded && !rising && cc.snapToGround > 0) {
      const before = link.body.translation();
      // A probe, not a push: what it brushes (a floating raft) mustn't be shoved down.
      if (cc.pushBodies) ctl.setApplyImpulsesToDynamicBodies(false);
      const down = step([0, -cc.snapToGround, 0]);
      if (cc.pushBodies) ctl.setApplyImpulsesToDynamicBodies(true);
      if (ctl.computedGrounded()) {
        cc.isGrounded = true;
        moved[1] += down[1];
      } else {
        link.body.setTranslation(before, true);
        link.body.setNextKinematicTranslation(before);
        world.propagateModifiedBodyPositionsToColliders();
      }
    }
    cc.hits = hits;
    const t = link.body.translation();
    cc.gameObject.setWorldPosition([t.x, t.y, t.z]);
    return moved;
  }

  /**
   * The first collider along a ray from `origin` in `direction` (triggers don't count), or null. Only while the
   * simulation runs (Play); it sees bodies where the last physics step (or character move) left them.
   */
  raycast(origin: Readonly<Vec3>, direction: Readonly<Vec3>, options: PhysicsRaycastOptions = {}): PhysicsHit | null {
    const world = this._world;
    if (!world || vec3.length(direction) < 1e-9) return null;
    const dir = vec3.normalize(direction);
    const ignore = options.ignore ?? null;
    const skip = ignore
      ? (c: RAPIER.Collider) => {
          for (let o: GameObject | null = this._byCollider.get(c.handle)?.gameObject ?? null; o; o = o.parent) if (o === ignore) return false;
          return true;
        }
      : undefined;
    const groups = ((ALL_LAYERS << 16) | ((options.mask ?? ALL_LAYERS) & ALL_LAYERS)) >>> 0;
    const ray = new RAPIER.Ray(vec(origin), vec(dir));
    const hit = world.castRayAndGetNormal(ray, options.maxDistance ?? 1e9, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups, undefined, undefined, skip);
    const body = hit ? this._byCollider.get(hit.collider.handle) : undefined;
    if (!hit || !body) return null;
    return {
      gameObject: body.gameObject,
      rigidBody: body instanceof RigidBody ? body : null,
      point: vec3.addScaled(origin, dir, hit.timeOfImpact),
      normal: [hit.normal.x, hit.normal.y, hit.normal.z],
      distance: hit.timeOfImpact,
    };
  }

  /** Builds, moves and drops the kinematic bodies of the scene's live character controllers. */
  private syncCharacters(world: RAPIER.World, live: readonly CharacterController[]): void {
    const seen = new Set(live);
    for (const [cc, link] of this._characters) {
      if (seen.has(cc)) continue;
      this.forget(cc, link.collider?.handle ?? null, false);
      world.removeCharacterController(link.controller);
      world.removeRigidBody(link.body);
      this._characters.delete(cc);
    }
    for (const cc of live) {
      const pose = readPose(cc.gameObject);
      let link = this._characters.get(cc);
      if (!link) {
        const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(pose.position[0], pose.position[1], pose.position[2]));
        link = { body, collider: null, controller: world.createCharacterController(cc.skinWidth), shapeKey: '', settings: '', last: vec3.clone(pose.position) };
        this._characters.set(cc, link);
      } else {
        // Moved by something other than move() (the inspector, a script setting the position): a teleport.
        const t = link.body.translation();
        if (vec3.distance(pose.position, [t.x, t.y, t.z]) > 1e-4) {
          link.body.setTranslation(vec(pose.position), true);
          link.body.setNextKinematicTranslation(vec(pose.position));
          link.last = vec3.clone(pose.position);
        }
      }
      const s = pose.scale.map((x) => Number(x.toPrecision(5))) as Vec3;
      const shapeKey = [...cc.center, cc.radius, cc.height, cc.skinWidth, ...s, cc.layer, cc.collidesWith].join();
      if (shapeKey !== link.shapeKey) {
        if (link.collider) {
          this.forget(cc, link.collider.handle, true);
          world.removeCollider(link.collider, true);
        }
        const { radius, halfHeight } = capsuleSize(cc, s);
        // Raised by the skin width, the gap the controller keeps below it: a character placed with its feet on the
        // floor then starts just clear of it (Rapier's controller lets a capsule that starts touching sink in), and
        // rests with its feet on the ground.
        const lift = characterLift(cc);
        const desc = RAPIER.ColliderDesc.capsule(halfHeight, radius).setTranslation(cc.center[0] * s[0], cc.center[1] * s[1] + lift, cc.center[2] * s[2]);
        desc.setCollisionGroups(collisionGroups(cc));
        desc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
        link.collider = world.createCollider(desc, link.body);
        link.shapeKey = shapeKey;
        this._byCollider.set(link.collider.handle, cc);
        world.propagateModifiedBodyPositionsToColliders();
      }
      const settings = [cc.skinWidth, cc.stepHeight, cc.slopeLimit, cc.pushBodies, cc.mass, cc.radius].join();
      if (settings !== link.settings) {
        const ctl = link.controller;
        ctl.setOffset(Math.max(1e-3, cc.skinWidth));
        ctl.setSlideEnabled(true);
        if (cc.stepHeight > 0) ctl.enableAutostep(cc.stepHeight, Math.max(0.05, cc.radius * 0.5), false);
        else ctl.disableAutostep();
        const slope = Math.min(89, Math.max(0, cc.slopeLimit)) * DEG2RAD;
        ctl.setMaxSlopeClimbAngle(slope);
        ctl.setMinSlopeSlideAngle(slope);
        // Snapping to the ground is moveCharacter's own.
        ctl.disableSnapToGround();
        ctl.setApplyImpulsesToDynamicBodies(cc.pushBodies);
        ctl.setCharacterMass(Math.max(1e-3, cc.mass));
        link.settings = settings;
      }
    }
  }

  /** Calls the behaviours' collision and trigger hooks for this step's events, on both objects of each pair. */
  private dispatch(): void {
    const list = this._pending.splice(0);
    for (const e of list) {
      const { a, b, objA, objB, trigger } = e.pair;
      for (const [self, other, selfObj, otherObj, flip] of [[a, b, objA, objB, false], [b, a, objB, objA, true]] as const) {
        if (e.only && e.only !== self) continue;
        if (trigger) {
          notify(selfObj, e.enter ? 'onTriggerEnter' : 'onTriggerExit', otherObj);
          continue;
        }
        const collision: Collision = {
          gameObject: otherObj,
          rigidBody: other instanceof RigidBody ? other : null,
          point: e.point ? vec3.clone(e.point) : otherObj.worldPosition(),
          normal: e.normal ? (flip ? vec3.scale(e.normal, -1) : vec3.clone(e.normal)) : [0, 0, 0],
          relativeVelocity: e.velocity ? (flip ? vec3.scale(e.velocity, -1) : vec3.clone(e.velocity)) : vec3.sub(self.velocity, other.velocity),
        };
        notify(selfObj, e.enter ? 'onCollisionEnter' : 'onCollisionExit', collision);
      }
    }
  }

  /**
   * Builds, rebuilds and drops the Rapier joints of the scene's live Joints. A joint needs its own body and, unless it
   * connects to the world, its target's body in the simulation; otherwise it waits (and holds nothing).
   */
  private syncJoints(world: RAPIER.World, scene: Scene): void {
    const live = new Set(scene.query(Joint));
    for (const [j, link] of this._joints) if (!live.has(j)) this.dropJoint(world, j, link);
    for (const j of live) {
      const a = j.gameObject.rigidBody;
      const la = a ? this._links.get(a) : undefined;
      const target = j.target ? resolvePath(j.gameObject, j.target) : null;
      const b = target?.rigidBody ?? null;
      const lb = b && b !== a ? this._links.get(b) : undefined;
      let link = this._joints.get(j);
      if (!la || (j.target && !lb)) {
        if (link) this.dropJoint(world, j, link);
        continue;
      }
      const scale = readPose(j.gameObject).scale.map((x) => Number(x.toPrecision(5)));
      const key = [
        j.type, la.body.handle, lb ? lb.body.handle : 'world', ...j.anchor, ...j.axis, ...scale,
        j.useLimits, j.distance, j.stiffness, j.damping, j.collideConnected,
      ].join();
      // A body rebuilt (its type changed) takes its joints with it in Rapier.
      if (link && (link.key !== key || !link.joint.isValid())) {
        this.dropJoint(world, j, link);
        link = undefined;
      }
      if (!link) {
        link = buildJoint(world, j, la.body, lb?.body ?? null, scale as Vec3);
        link.key = key;
        this._joints.set(j, link);
      }
      if (j.type === 'hinge' || j.type === 'slider') {
        const unit = link.joint as RAPIER.UnitImpulseJoint;
        const limits = j.useLimits ? [j.limitMin, j.limitMax].join() : '';
        if (limits !== link.limits) {
          if (j.useLimits) unit.setLimits(...jointLimits(j));
          link.limits = limits;
        }
        const motor = j.motorForce > 0 ? [j.motorSpeed, j.motorForce].join() : OFF;
        if (motor !== link.motor) {
          // Rapier measures the other body against this one: a positive speed turns this body the other way.
          // A motor with no force cap holds its joint at the speed even at 0, so an unused one gets a cap of 0.
          unit.configureMotorVelocity(j.motorForce > 0 ? -j.motorSpeed * (j.type === 'hinge' ? DEG2RAD : 1) : 0, j.motorForce > 0 ? MOTOR_GAIN : 0);
          unit.setMotorMaxForce(Math.max(0, j.motorForce));
          link.motor = motor;
          a!.wake();
          la.body.wakeUp();
        }
      }
    }
  }

  private dropJoint(world: RAPIER.World, j: Joint, link: JointLink): void {
    if (link.joint.isValid()) world.removeImpulseJoint(link.joint, true);
    if (link.anchorBody) world.removeRigidBody(link.anchorBody);
    this._joints.delete(j);
  }

  /**
   * Ends a body's pairs, as exits for the bodies still there (and for it too when it's still in the scene: a rebuilt
   * collider starts its contacts over). Drops its collider's handle.
   */
  private forget(rb: Body, handle: number | null, selfToo: boolean): void {
    if (handle !== null) this._byCollider.delete(handle);
    for (const [key, pair] of this._pairs) {
      if (pair.a !== rb && pair.b !== rb) continue;
      this._pairs.delete(key);
      // A body that left (gone, inactive, no rigid body) isn't told; its partner is.
      this._pending.push({ enter: false, pair, only: selfToo ? null : pair.a === rb ? pair.b : pair.a, point: null, normal: null });
    }
  }
  /** Brings one body up to date with its component and transform. True when a static body was moved. */
  private sync(world: RAPIER.World, rb: RigidBody, h: number): boolean {
    const pose = readPose(rb.gameObject);
    let link = this._links.get(rb);
    if (link && link.type !== rb.type) {
      this.forget(rb, link.collider?.handle ?? null, true);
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
      link = { body, collider: null!, type: rb.type, shapeKey: '', v: vec3.clone(rb.velocity), w: vec3.clone(rb.angularVelocity), ccd: false };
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
    const mesh = MESH_SHAPES.includes(rb.shape) ? rb.gameObject.mesh : null;
    const key = [
      rb.shape, rb.type, ...rb.center, ...rb.halfExtents, rb.radius, rb.height, ...s, rb.mass, rb.friction, rb.restitution,
      rb.isTrigger, rb.layer, rb.collidesWith, mesh ? meshKey(mesh) : '', rb.shape === 'terrain' ? terrainKey(rb.gameObject.getComponent(Terrain)) : '',
    ].join();
    if (key !== link.shapeKey) {
      if (link.collider) {
        this.forget(rb, link.collider.handle, true);
        world.removeCollider(link.collider, true);
      }
      const col = colliderDesc(rb, s, mesh);
      col.setSensor(rb.isTrigger);
      col.setCollisionGroups(collisionGroups(rb));
      col.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      // Triggers also notice kinematic and static bodies (moving platforms, character controllers, scenery).
      if (rb.isTrigger) col.setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL);
      col.setMass(Math.max(rb.mass, 1e-3));
      col.setFriction(Math.max(0, rb.friction));
      col.setRestitution(Math.max(0, rb.restitution));
      col.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
      link.collider = world.createCollider(col, body);
      link.shapeKey = key;
      this._byCollider.set(link.collider.handle, rb);
    }

    if (rb.type === 'dynamic') {
      if (link.ccd !== rb.ccd) body.enableCcd((link.ccd = rb.ccd));
      body.setLinearDamping(Math.max(0, rb.linearDamping));
      body.setAngularDamping(Math.max(0, rb.angularDamping));
      body.setGravityScale(rb.useGravity ? 1 : 0, false);
      // Velocities a script or the inspector set (addImpulse included) since the last step.
      if (!vec3.equals(rb.velocity, link.v)) body.setLinvel(vec(rb.velocity), true);
      if (!vec3.equals(rb.angularVelocity, link.w)) body.setAngvel(vec(rb.angularVelocity), true);
      if (h > 0 && !vec3.equals(rb.force, ZERO)) body.applyImpulse(vec(vec3.scale(rb.force, h)), true);
      if (h > 0 && !vec3.equals(rb.torque, ZERO)) body.applyTorqueImpulse(vec(vec3.scale(rb.torque, h)), true);
      if (!rb.sleeping && body.isSleeping()) body.wakeUp();
    }
    // Forces last one step; without one (h = 0, a character moved first) they wait for it.
    if (h > 0) {
      rb.force = [0, 0, 0];
      rb.torque = [0, 0, 0];
    }
    if (rb.type !== 'dynamic') {
      rb.lastPosition = pose.position;
      rb.lastRotation = pose.rotation;
    }
    return sceneryMoved;
  }
}

/**
 * The Rapier shape for a body: its own box, sphere or capsule (offset by `center`), or its mesh's convex hull or
 * triangles, scaled. A moving body's `mesh` collider is its convex hull: triangle meshes have no inside, so they can't
 * give a body mass or keep things out of it. Without a usable mesh, the bounds' box stands in.
 */
function colliderDesc(rb: RigidBody, s: Readonly<Vec3>, mesh: Mesh | null): RAPIER.ColliderDesc {
  if (rb.shape === 'terrain') {
    const t = rb.gameObject.getComponent(Terrain);
    const d = t?.data;
    // Without terrain data, a thin box stands in.
    if (!t || !d) return RAPIER.ColliderDesc.cuboid(0.5 * s[0], 1e-3, 0.5 * s[2]);
    // Rapier's heightfield: rows along z and columns along x, stored column by column, centered like the Terrain.
    const n = d.resolution, heights = new Float32Array((n + 1) * (n + 1));
    for (let x = 0; x <= n; x++) for (let z = 0; z <= n; z++) heights[x * (n + 1) + z] = d.heights[z * (n + 1) + x];
    return RAPIER.ColliderDesc.heightfield(n, n, heights, { x: t.size * s[0], y: s[1], z: t.size * s[2] });
  }
  if (MESH_SHAPES.includes(rb.shape)) {
    const points = mesh ? scaledPositions(mesh, s) : null;
    let desc: RAPIER.ColliderDesc | null = null;
    if (points && mesh && rb.shape === 'mesh' && rb.type !== 'dynamic') desc = RAPIER.ColliderDesc.trimesh(points, new Uint32Array(mesh.indices));
    else if (points) desc = RAPIER.ColliderDesc.convexHull(points);
    if (desc) return desc;
    // No mesh, or a flat one (no hull): a box around it.
    const c = mesh ? vec3.lerp(mesh.boundsMin, mesh.boundsMax, 0.5) : [0, 0, 0];
    const h = mesh ? vec3.scale(vec3.sub(mesh.boundsMax, mesh.boundsMin), 0.5) : [0.5, 0.5, 0.5];
    return RAPIER.ColliderDesc.cuboid(...(vec3.max(vec3.mul(h as Vec3, s), [1e-3, 1e-3, 1e-3]) as Vec3)).setTranslation(c[0] * s[0], c[1] * s[1], c[2] * s[2]);
  }
  let desc: RAPIER.ColliderDesc;
  if (rb.shape === 'sphere') desc = RAPIER.ColliderDesc.ball(Math.max(rb.radius * Math.max(s[0], s[1], s[2]), 1e-4));
  else if (rb.shape === 'capsule') {
    const { radius, halfHeight } = capsuleSize(rb, s);
    desc = RAPIER.ColliderDesc.capsule(halfHeight, radius);
  } else desc = RAPIER.ColliderDesc.cuboid(...(vec3.max(vec3.mul(rb.halfExtents, s), [1e-4, 1e-4, 1e-4]) as Vec3));
  return desc.setTranslation(rb.center[0] * s[0], rb.center[1] * s[1], rb.center[2] * s[2]);
}

const DEG2RAD = Math.PI / 180;
/** How hard a joint motor pushes toward its speed (Rapier's velocity factor); `motorForce` caps it. */
const MOTOR_GAIN = 1e4;
/** A JointLink's `motor` while the motor is off (Rapier's default). */
const OFF = 'off';

/**
 * A hinge's (radians) or slider's limits in Rapier's terms: Rapier measures the other body against this one, so the
 * range is mirrored.
 */
function jointLimits(j: Joint): [number, number] {
  const k = j.type === 'hinge' ? DEG2RAD : 1;
  return [-Math.max(j.limitMin, j.limitMax) * k, -Math.min(j.limitMin, j.limitMax) * k];
}

/**
 * Makes the Rapier joint for `j` between body `a` (its own) and `b` (its target's, or a fixed anchor body for the
 * world), anchored where the bodies are now: the anchor's world point and this body's turn relative to the other's are
 * what the joint keeps.
 */
function buildJoint(world: RAPIER.World, j: Joint, a: RAPIER.RigidBody, b: RAPIER.RigidBody | null, scale: Readonly<Vec3>): JointLink {
  const pa = a.translation(), ra = a.rotation();
  const posA: Vec3 = [pa.x, pa.y, pa.z], rotA: Quat = [ra.x, ra.y, ra.z, ra.w];
  const anchor1 = vec3.mul(j.anchor, scale);
  const point = vec3.add(posA, quat.rotateVec3(rotA, anchor1));
  let anchorBody: RAPIER.RigidBody | null = null;
  if (!b) {
    // The world: a fixed body at the anchor, turned like this body, so a slider's axis lines up.
    anchorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(point[0], point[1], point[2]).setRotation(rot(rotA)));
    b = anchorBody;
  }
  const pb = b.translation(), rb = b.rotation();
  const rotB: Quat = [rb.x, rb.y, rb.z, rb.w];
  const invB = quat.invert(rotB);
  const anchor2 = quat.rotateVec3(invB, vec3.sub(point, [pb.x, pb.y, pb.z]));
  const axis1 = vec3.length(j.axis) > 1e-6 ? vec3.normalize(j.axis) : ([1, 0, 0] as Vec3);
  const relative = quat.multiply(invB, rotA);
  let data: RAPIER.JointData;
  switch (j.type) {
    case 'fixed':
      data = RAPIER.JointData.fixed(vec(anchor1), rot([0, 0, 0, 1]), vec(anchor2), rot(relative));
      break;
    case 'ball':
      data = RAPIER.JointData.spherical(vec(anchor1), vec(anchor2));
      break;
    case 'slider':
      data = RAPIER.JointData.prismatic(vec(anchor1), vec(anchor2), vec(axis1));
      break;
    case 'spring':
      data = RAPIER.JointData.spring(Math.max(0, j.distance), Math.max(0, j.stiffness), Math.max(0, j.damping), vec(anchor1), vec(anchor2));
      break;
    default:
      data = RAPIER.JointData.revoluteWithAxes(vec(anchor1), vec(anchor2), vec(axis1), vec(quat.rotateVec3(relative, axis1)));
  }
  const joint = world.createImpulseJoint(data, a, b, true);
  joint.setContactsEnabled(j.collideConnected);
  // Limits and the motor are set by syncJoints() (setLimits() works for every joint type; JointData's limits don't).
  return { joint, anchorBody, key: '', limits: '', motor: OFF };
}

/** A water volume's box in world space (an axis-aligned box around it: keep volumes level). */
function waterBounds(w: WaterVolume): { min: Vec3; max: Vec3 } {
  const m = w.gameObject.computeWorldMatrix();
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const local: Vec3 = [0, 1, 2].map((k) => w.center[k] + (i & (1 << k) ? 1 : -1) * w.halfExtents[k]) as Vec3;
    const p = vec3.transformPoint(m, local);
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], p[k]);
      max[k] = Math.max(max[k], p[k]);
    }
  }
  return { min, max };
}

/** The box a collider floats as (its parts are eighths of it) and the volume it displaces when all under. */
function floatShape(c: WorldCollider): { half: Vec3; volume: number } {
  if (c.shape === 'sphere') return { half: [c.radius, c.radius, c.radius], volume: (4 / 3) * Math.PI * c.radius ** 3 };
  if (c.shape === 'capsule') {
    return { half: [c.radius, c.halfHeight + c.radius, c.radius], volume: Math.PI * c.radius ** 2 * (2 * c.halfHeight + (4 / 3) * c.radius) };
  }
  const box = 8 * c.half[0] * c.half[1] * c.half[2];
  // A hull or a mesh fills part of its bounds; about half for typical shapes.
  return { half: c.half, volume: c.shape === 'box' ? box : box * 0.5 };
}

/** Rapier's interaction groups for a body: its layer's bit (high 16 bits) and the layers it takes (low 16). */
function collisionGroups(rb: { layer: number; collidesWith: number }): number {
  const layer = Math.min(LAYER_COUNT - 1, Math.max(0, Math.round(rb.layer)));
  return (((1 << layer) << 16) | (rb.collidesWith & ALL_LAYERS)) >>> 0;
}

/** Calls a physics hook on the object's live behaviours; one that throws is paused, as with any hook. */
function notify<K extends 'onCollisionEnter' | 'onCollisionExit' | 'onTriggerEnter' | 'onTriggerExit'>(
  obj: GameObject,
  hook: K,
  arg: Parameters<Behaviour[K]>[0],
): void {
  for (const b of obj.getComponents(Behaviour)) {
    if (!b.isActiveAndEnabled || b._failed) continue;
    try {
      const result: unknown = (b[hook] as (a: typeof arg) => unknown)(arg);
      if (result instanceof Promise) result.catch((err: unknown) => b._fail(err, hook));
    } catch (err) {
      b._fail(err, hook);
    }
  }
}

const bodyIds = new WeakMap<Body, number>();
let nextBodyId = 1;
/** The same key for (a, b) and (b, a). */
function pairKey(a: Body, b: Body): string {
  let ia = bodyIds.get(a), ib = bodyIds.get(b);
  if (ia === undefined) bodyIds.set(a, (ia = nextBodyId++));
  if (ib === undefined) bodyIds.set(b, (ib = nextBodyId++));
  return ia < ib ? `${ia}:${ib}` : `${ib}:${ia}`;
}

/** The mesh's vertex positions times `s`, packed xyz. */
function scaledPositions(mesh: Mesh, s: Readonly<Vec3>): Float32Array | null {
  const n = mesh.vertices.length / VERTEX_STRIDE_FLOATS;
  if (n < 1) return null;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = mesh.vertices[i * VERTEX_STRIDE_FLOATS + k] * s[k];
  return out;
}

/** Identifies a mesh's current geometry for the collider cache: the mesh itself, and its size (edited meshes). */
const meshIds = new WeakMap<Mesh, number>();
let nextMeshId = 1;
/** Identifies a terrain's current heights for the collider cache: the data, its edits, the terrain's size. */
const terrainIds = new WeakMap<object, number>();
function terrainKey(t: Terrain | null): string {
  if (!t?.data) return 'none';
  let id = terrainIds.get(t.data);
  if (id === undefined) terrainIds.set(t.data, (id = nextMeshId++));
  return `${id}:${t.data.version}:${t.size}`;
}

function meshKey(mesh: Mesh): string {
  let id = meshIds.get(mesh);
  if (id === undefined) meshIds.set(mesh, (id = nextMeshId++));
  return `${id}:${mesh.vertices.length}:${mesh.indices.length}`;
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
