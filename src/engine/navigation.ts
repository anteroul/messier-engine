import { CharacterController } from './characterController';
import { Component } from './component';
import { quat, vec3, type Mat4, type Vec3 } from './math';
import { VERTEX_STRIDE_FLOATS, type Mesh } from './mesh';
import { MeshRenderer } from './meshRenderer';
import { bakeNavMesh, NAV_DEFAULTS, type CarveShape, type NavHit, type NavLocation, type NavMeshData, type NavMeshSettings, type NavPath } from './navmesh';
import { worldCollider } from './physics';
import type { GameObject, Scene } from './scene';
import { Signal } from './signal';
import { WaterVolume } from './water';
import { Terrain } from './terrain';

// Navigation in scenes: a NavMeshSurface bakes the walkable area from the scene's geometry (navmesh.ts), NavMeshAgents
// find paths over it and walk them, steering round one another, and NavMeshObstacles are cut out of it (or steered
// round). The bake happens when it's first needed while the scene runs (or the editor shows it), from what stands
// still: meshes (or static colliders) of active objects, except agents, characters, moving bodies and obstacles. A
// surface keeps a signature of those inputs, so a play copy reuses the editor's bake when nothing changed.
// `updateNavigation()` runs every frame while playing, after the tweens: carving, then every agent's steering.

export type NavGeometry = 'meshes' | 'colliders';
export type NavInclude = 'scene' | 'children';
export type NavObstacleShape = 'box' | 'cylinder';
export type NavPathStatus = 'none' | 'complete' | 'partial';

export const NAV_GEOMETRIES: readonly NavGeometry[] = ['meshes', 'colliders'];
export const NAV_INCLUDES: readonly NavInclude[] = ['scene', 'children'];
export const NAV_OBSTACLE_SHAPES: readonly NavObstacleShape[] = ['box', 'cylinder'];

/** Fields saved with a scene. */
export const NAV_SURFACE_FIELDS = [
  'agentType', 'agentRadius', 'agentHeight', 'maxSlope', 'stepHeight', 'cellSize', 'cellHeight', 'minIslandArea', 'geometry', 'include',
] as const;
export const NAV_AGENT_FIELDS = [
  'agentType', 'speed', 'acceleration', 'angularSpeed', 'stoppingDistance', 'autoBraking', 'updatePosition', 'updateRotation', 'avoidance',
  'avoidancePriority', 'baseOffset',
] as const;
export const NAV_OBSTACLE_FIELDS = ['shape', 'center', 'size', 'carve'] as const;

/** How far from the navmesh a destination (or a query's point) may be and still be found on it (meters). */
const SEARCH_DISTANCE = 2;
/** Seconds ahead agents look for collisions with one another. */
const AVOID_HORIZON = 2;
/** Least time between two carves of one surface (carving redoes its whole walkable area). */
const CARVE_INTERVAL = 0.25;

/**
 * Bakes the walkable area for one kind of agent from the scene's geometry: floors no steeper than `maxSlope`, with
 * `agentHeight` of headroom, joined by steps up to `stepHeight`, kept `agentRadius` from walls and edges. Agents and
 * queries of the same `agentType` use it. It's baked when first needed while the scene runs, or by `bake()`; it
 * doesn't follow the scene afterwards (bake again after building a level from code), except for obstacles that carve.
 */
export class NavMeshSurface extends Component {
  /** Agents (and queries) of this type walk on it. */
  agentType = '';
  agentRadius = NAV_DEFAULTS.agentRadius;
  agentHeight = NAV_DEFAULTS.agentHeight;
  /** Steepest walkable slope (degrees). */
  maxSlope = NAV_DEFAULTS.maxSlope;
  stepHeight = NAV_DEFAULTS.stepHeight;
  /** Voxel width the scene is measured in (meters): smaller follows the geometry closer and bakes slower. */
  cellSize = NAV_DEFAULTS.cellSize;
  cellHeight = NAV_DEFAULTS.cellHeight;
  /** Walkable areas smaller than this (square meters) are dropped: tops of props, gaps between them. */
  minIslandArea = NAV_DEFAULTS.minIslandArea;
  /** What it bakes from: render meshes, or the shapes of static rigid bodies. */
  geometry: NavGeometry = 'meshes';
  /** Everything in the scene, or only this object and what's under it. */
  include: NavInclude = 'scene';
  /** Emitted after it's baked, or carved anew. */
  readonly changed = new Signal<[]>();

  _data: NavMeshData | null = null;
  /** The inputs `_data` was baked from ('' before a bake). */
  _signature = '';
  /** Compared with the scene once since the scene started running. */
  _checked = false;
  /** The carving obstacles `_data` was cut with, and how long since a carve. */
  _carveKey = '';
  _sinceCarve = Infinity;

  constructor(init: Partial<Pick<NavMeshSurface, (typeof NAV_SURFACE_FIELDS)[number]>> = {}) {
    super();
    Object.assign(this, init);
  }

  /** The baked navmesh, or null before it's baked (or when there's nothing to walk on). */
  get data(): NavMeshData | null {
    return this._data;
  }

  /** Whether it has been baked (its data may still be null: nothing to walk on). */
  get baked(): boolean {
    return this._signature !== '';
  }

  /** Whether the scene's geometry, its obstacles or the settings changed since the bake. */
  get isStale(): boolean {
    return !this._signature || inputSignature(this) !== this._signature;
  }

  /** Bakes it now from the scene. Returns the navmesh (null: nothing to walk on). */
  bake(): NavMeshData | null {
    const inputs = gatherInputs(this);
    this._data = bakeNavMesh(inputs.triangles, this.settings(), inputs.obstacles);
    this._signature = inputs.signature;
    this._carveKey = carveKey(inputs.obstacles);
    this._sinceCarve = 0;
    this._checked = this.running;
    emitSafely(this.changed);
    return this._data;
  }

  /** The bake settings, as navmesh.ts takes them. */
  settings(): NavMeshSettings {
    return {
      agentRadius: this.agentRadius,
      agentHeight: this.agentHeight,
      maxSlope: this.maxSlope,
      stepHeight: this.stepHeight,
      cellSize: this.cellSize,
      cellHeight: this.cellHeight,
      minIslandArea: this.minIslandArea,
    };
  }

  /** A copy shares the bake: a play copy of an unchanged scene doesn't bake again. */
  clone(): NavMeshSurface {
    const c = super.clone() as NavMeshSurface;
    c._data = this._data;
    c._signature = this._signature;
    c._carveKey = this._carveKey;
    return c;
  }

  /** The navmesh, baked if it isn't, or if the scene changed (checked every time outside Play, once in Play). */
  _ready(): NavMeshData | null {
    const running = this.running;
    if (!running || !this._checked) {
      this._checked = running;
      if (this.isStale) this.bake();
    }
    return this._data;
  }

  private get running(): boolean {
    return this.attached && !!this.gameObject.scene?.running;
  }
}

/**
 * A shape agents can't walk through: cut out of the navmesh (`carve`; cut again when it moves) or, without carving,
 * steered round by agents (cheaper, for things that keep moving). Upright: a box, or a cylinder of diameter `size[0]`
 * and height `size[1]`, at `center`, in the object's space.
 */
export class NavMeshObstacle extends Component {
  shape: NavObstacleShape = 'box';
  center: Vec3 = [0, 0, 0];
  size: Vec3 = [1, 1, 1];
  carve = true;

  constructor(init: Partial<Pick<NavMeshObstacle, (typeof NAV_OBSTACLE_FIELDS)[number]>> = {}) {
    super();
    Object.assign(this, init);
  }

  /** The obstacle in world space. */
  worldShape(): CarveShape {
    const m = this.gameObject.computeWorldMatrix();
    const center = vec3.transformPoint(m, this.center);
    const sx = Math.hypot(m[0], m[1], m[2]), sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
    const axis = (i: number, s: number): Vec3 => (s > 1e-9 ? [m[i] / s, m[i + 1] / s, m[i + 2] / s] : [i === 0 ? 1 : 0, i === 4 ? 1 : 0, i === 8 ? 1 : 0]);
    const size = this.size.map((v) => Math.abs(v)) as Vec3;
    if (this.shape === 'cylinder') {
      return { shape: 'cylinder', center, axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], half: [0, (size[1] * sy) / 2, 0], radius: (size[0] / 2) * Math.max(sx, sz) };
    }
    return { shape: 'box', center, axes: [axis(0, sx), axis(4, sy), axis(8, sz)], half: [(size[0] * sx) / 2, (size[1] * sy) / 2, (size[2] * sz) / 2], radius: 0 };
  }
}

/**
 * Walks its object over the navmesh: `setDestination(point)` finds a path and it follows it, speeding up and slowing
 * down, turning its local −Z toward where it's going, and steering round other agents and obstacles. It stands on the
 * navmesh `baseOffset` below its object's position.
 */
export class NavMeshAgent extends Component {
  /** It walks on the surface of this type. */
  agentType = '';
  /** Top speed (meters per second). */
  speed = 3.5;
  /** How fast it speeds up and slows down (meters per second²). */
  acceleration = 8;
  /** How fast it turns (degrees per second). */
  angularSpeed = 360;
  /** It stops this far before its destination. */
  stoppingDistance = 0.1;
  /** It slows down to stop at its destination (off: it arrives at speed, for waypoints). */
  autoBraking = true;
  /** It moves its object (off: read `nextPosition` and move it yourself). */
  updatePosition = true;
  /** It turns its object to face where it's going. */
  updateRotation = true;
  /** It steers round other agents and obstacles that don't carve. */
  avoidance = true;
  /** Lower numbers matter more: others give way to it (0–99). */
  avoidancePriority = 50;
  /** How far above the navmesh its object's position is. */
  baseOffset = 0;
  /** Emitted when it reaches its destination. */
  readonly arrived = new Signal<[]>();

  _surface: NavMeshSurface | null = null;
  _data: NavMeshData | null = null;
  _loc: NavLocation | null = null;
  _vel: Vec3 = [0, 0, 0];
  _desired: Vec3 = [0, 0, 0];
  _next: Vec3 = [0, 0, 0];
  _dest: Vec3 | null = null;
  _path: Vec3[] = [];
  _corner = 1;
  _status: NavPathStatus = 'none';
  _stopped = false;
  _replan = false;
  _arrive = false;
  /** Where it last put its object, to notice the object being moved by something else. */
  _written: Vec3 | null = null;

  constructor(init: Partial<Pick<NavMeshAgent, (typeof NAV_AGENT_FIELDS)[number]>> = {}) {
    super();
    Object.assign(this, init);
  }

  /**
   * Heads for `point`. False when it can't be placed on the navmesh, or the point isn't near it. A point it can't
   * reach gives a partial path, as near as it gets (`pathStatus`).
   */
  setDestination(point: Readonly<Vec3>): boolean {
    this._dest = vec3.clone(point as Vec3);
    return this._plan();
  }

  /** Where it's heading, or null. */
  get destination(): Vec3 | null {
    return this._dest ? vec3.clone(this._dest) : null;
  }

  /** Whether it has a path to follow (it doesn't once it has arrived). */
  get hasPath(): boolean {
    return this._path.length > 0;
  }

  /** The corners still ahead, ending at the destination (or as near as it gets). */
  get path(): Vec3[] {
    if (!this._path.length) return [];
    return [this.nextPosition, ...this._path.slice(this._corner).map((p) => vec3.clone(p))];
  }

  /** Whether the last path reached the destination ('complete') or only got near ('partial'). */
  get pathStatus(): NavPathStatus {
    return this._status;
  }

  /** Distance left along its path (0 without one). */
  get remainingDistance(): number {
    if (!this._path.length || !this._loc) return 0;
    let d = horizontal(this._loc.point, this._path[this._corner]);
    for (let i = this._corner + 1; i < this._path.length; i++) d += vec3.distance(this._path[i - 1], this._path[i]);
    return d;
  }

  /** Its velocity (meters per second). */
  get velocity(): Vec3 {
    return vec3.clone(this._vel);
  }

  /** The velocity it would like, toward the next corner, before steering round others. */
  get desiredVelocity(): Vec3 {
    return vec3.clone(this._desired);
  }

  /**
   * Where it stands on the navmesh. With `updatePosition` off its object stays where scripts put it: move the object
   * toward this, or set this to where the object went (it's found on the navmesh; the velocity is kept).
   */
  get nextPosition(): Vec3 {
    return this._loc ? vec3.clone(this._loc.point) : vec3.sub(this.gameObject.worldPosition(), [0, this.baseOffset, 0]);
  }
  set nextPosition(p: Vec3) {
    if (!this._attach()) return;
    const loc = this._data!.locate(p, SEARCH_DISTANCE);
    if (loc) this._loc = loc;
  }

  /** Whether it's standing on a navmesh. */
  get isOnNavMesh(): boolean {
    return !!this._loc;
  }

  /** Stopped agents keep their path and stand still (slowing down first). */
  get isStopped(): boolean {
    return this._stopped;
  }
  set isStopped(v: boolean) {
    this._stopped = !!v;
  }

  /** Forgets its destination and path. */
  resetPath(): void {
    this._dest = null;
    this._path = [];
    this._status = 'none';
    this._replan = false;
    this._arrive = false;
  }

  /** Puts it at a point on the navmesh at once (false when the point isn't near it). Its path is planned again. */
  warp(point: Readonly<Vec3>): boolean {
    if (!this._attach()) return false;
    const loc = this._data!.locate(point, SEARCH_DISTANCE);
    if (!loc) return false;
    this._loc = loc;
    this._vel = [0, 0, 0];
    this._place();
    if (this._dest) this._plan();
    return true;
  }

  /** Plans the path to `_dest` from where it stands. */
  _plan(): boolean {
    this._path = [];
    this._status = 'none';
    this._arrive = false;
    if (!this._dest) return false;
    if (!this._attach()) {
      // Not on a navmesh yet: try again every frame.
      this._replan = true;
      return false;
    }
    this._replan = false;
    const dest = this._data!.locate(this._dest, SEARCH_DISTANCE);
    if (!dest) return false;
    const path = this._data!.pathBetween(this._loc!, dest);
    this._path = path.points;
    this._corner = Math.min(1, path.points.length - 1);
    this._status = path.partial ? 'partial' : 'complete';
    return true;
  }

  /** Finds its surface and its place on it; with `updatePosition`, an object moved by something else takes it along. */
  _attach(): boolean {
    if (!this.attached) return false;
    const obj = this.gameObject;
    const scene = obj.scene;
    if (!scene) return false;
    const at = obj.worldPosition();
    const moved = this.updatePosition ? !this._written || vec3.distance(at, this._written) > 1e-4 : !this._loc;
    const feet: Vec3 = [at[0], at[1] - this.baseOffset, at[2]];
    const surface = surfaceFor(scene, this.agentType, moved || !this._loc ? feet : this._loc.point);
    const data = surface?._ready() ?? null;
    if (!surface || !data) {
      this._surface = this._data = this._loc = null;
      return false;
    }
    // A carve keeps cells numbered the same; a new bake or another surface doesn't.
    const sameCells = !!this._data && this._surface === surface && data.sharesCellsWith(this._data);
    this._surface = surface;
    this._data = data;
    if (moved || !this._loc || !sameCells || !data.isWalkable(this._loc.span)) {
      const loc = data.locate(moved || !this._loc ? feet : this._loc.point, Math.max(1, surface.agentHeight));
      if (!loc) {
        this._loc = null;
        return false;
      }
      if (moved) {
        this._vel = [0, 0, 0];
        this._written = at;
      }
      this._loc = loc;
      if (this._dest && this._path.length) this._replan = true;
    }
    return true;
  }

  /** Moves its object to where it stands (with `updatePosition`). */
  _place(): void {
    if (!this._loc) return;
    const p = this._loc.point;
    this._next = vec3.clone(p);
    if (!this.updatePosition) return;
    const obj = this.gameObject;
    obj.setWorldPosition([p[0], p[1] + this.baseOffset, p[2]]);
    this._written = obj.worldPosition();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What a surface bakes from

const meshIds = new WeakMap<Mesh, number>();
let nextMeshId = 1;
const meshId = (m: Mesh): number => {
  let id = meshIds.get(m);
  if (id === undefined) meshIds.set(m, (id = nextMeshId++));
  return id;
};

/** Visits the objects whose geometry counts, in hierarchy order. */
function forEachInput(surface: NavMeshSurface, fn: (o: GameObject) => void): void {
  if (!surface.attached) return;
  const scene = surface.gameObject.scene;
  if (!scene) return;
  const visit = (o: GameObject) => {
    if (!o.activeInHierarchy) return;
    // Things that move, and what they carry, aren't floors; obstacles stand for themselves.
    if (o.getComponent(NavMeshAgent) || o.getComponent(CharacterController) || o.getComponent(NavMeshObstacle)) return;
    const rb = o.rigidBody;
    if (rb && rb.enabled && rb.type !== 'static') return;
    fn(o);
    for (const c of o.children) visit(c);
  };
  if (surface.include === 'children') visit(surface.gameObject);
  else for (const c of scene.root.children) visit(c);
}

function inputMesh(o: GameObject): Mesh | null {
  const r = o.getComponent(MeshRenderer);
  const mesh = r?.enabled ? r.mesh : null;
  return mesh && !mesh.skin && !o.getComponent(WaterVolume) ? mesh : null;
}

function inputCollider(o: GameObject): boolean {
  const rb = o.rigidBody;
  return !!rb && rb.enabled && rb.type === 'static' && !rb.isTrigger;
}

/** Live obstacles that carve, in the surface's scene. */
function carvers(surface: NavMeshSurface): CarveShape[] {
  const scene = surface.attached ? surface.gameObject.scene : null;
  if (!scene) return [];
  return scene.query(NavMeshObstacle).filter((o) => o.carve).map((o) => o.worldShape());
}

/** A hash of everything a bake depends on (numbers rounded to 0.1 mm). */
function inputSignature(surface: NavMeshSurface): string {
  const h = new Hasher();
  h.str(surface.geometry);
  h.str(surface.include);
  const s = surface.settings();
  for (const k of Object.keys(s) as (keyof NavMeshSettings)[]) h.num(s[k]);
  forEachInput(surface, (o) => {
    // A terrain is ground whichever geometry the surface bakes from: its heights and where it is.
    const terrain = o.getComponent(Terrain);
    if (terrain?.enabled && terrain.data) {
      h.num(meshId(terrain.data as unknown as Mesh));
      h.num(terrain.data.version);
      h.num(terrain.size);
      h.nums(o.computeWorldMatrix());
    }
    if (surface.geometry === 'meshes') {
      const mesh = inputMesh(o);
      if (!mesh) return;
      h.num(meshId(mesh));
      h.nums(o.computeWorldMatrix());
    } else if (inputCollider(o)) {
      const rb = o.rigidBody!;
      h.str(rb.shape);
      h.nums(rb.center);
      h.nums(rb.halfExtents);
      h.num(rb.radius);
      h.num(rb.height);
      h.num(o.mesh ? meshId(o.mesh) : 0);
      h.nums(o.computeWorldMatrix());
    }
  });
  h.str(carveKey(carvers(surface)));
  return h.digest();
}

function gatherInputs(surface: NavMeshSurface): { triangles: number[]; obstacles: CarveShape[]; signature: string } {
  const triangles: number[] = [];
  forEachInput(surface, (o) => {
    const terrain = o.getComponent(Terrain);
    if (terrain?.enabled && terrain.data) for (const r of terrain.surfaceRenderers()) meshTriangles(triangles, r.mesh!, r.transform.worldMatrix);
    if (surface.geometry === 'meshes') {
      const mesh = inputMesh(o);
      if (mesh) meshTriangles(triangles, mesh, o.computeWorldMatrix());
    } else if (inputCollider(o)) {
      colliderTriangles(triangles, o);
    }
  });
  return { triangles, obstacles: carvers(surface), signature: inputSignature(surface) };
}

/** A mesh's triangles in world space (mirrored objects keep their floors facing up). */
function meshTriangles(out: number[], mesh: Mesh, m: Mat4): void {
  const v = mesh.vertices;
  const idx = mesh.indices;
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  const order = det < 0 ? [0, 2, 1] : [0, 1, 2];
  for (let i = 0; i + 2 < idx.length; i += 3) {
    for (const k of order) {
      const o = idx[i + k] * VERTEX_STRIDE_FLOATS;
      const x = v[o], y = v[o + 1], z = v[o + 2];
      out.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
    }
  }
}

/** A static rigid body's collider as triangles, facing out. */
function colliderTriangles(out: number[], o: GameObject): void {
  const c = worldCollider(o);
  if (!c) return;
  if (c.shape === 'mesh' || c.shape === 'convex') {
    if (o.mesh) meshTriangles(out, o.mesh, o.computeWorldMatrix());
    return;
  }
  const [a0, a1, a2] = c.axes;
  const at = (x: number, y: number, z: number, lift: number): Vec3 => [
    c.center[0] + a0[0] * x + a1[0] * (y + lift) + a2[0] * z,
    c.center[1] + a0[1] * x + a1[1] * (y + lift) + a2[1] * z,
    c.center[2] + a0[2] * x + a1[2] * (y + lift) + a2[2] * z,
  ];
  // Rings of points from top to bottom; a capsule's upper half is lifted and its lower half lowered.
  const rings: Vec3[][] = [];
  if (c.shape === 'box') {
    const [hx, hy, hz] = c.half;
    const ring = (y: number) => [at(-hx, y, -hz, 0), at(-hx, y, hz, 0), at(hx, y, hz, 0), at(hx, y, -hz, 0)];
    rings.push([at(0, hy, 0, 0)], ring(hy), ring(-hy), [at(0, -hy, 0, 0)]);
  } else {
    const segments = 12;
    const half = c.shape === 'capsule' ? c.halfHeight : 0;
    const r = c.radius;
    for (let i = 0; i <= 6; i++) {
      const theta = (Math.PI * i) / 6;
      const lift = i < 3 ? half : i > 3 ? -half : 0;
      const ringAt = (l: number) => {
        const ring: Vec3[] = [];
        for (let j = 0; j < segments; j++) {
          const phi = (2 * Math.PI * j) / segments;
          ring.push(at(r * Math.sin(theta) * Math.cos(phi), r * Math.cos(theta), r * Math.sin(theta) * Math.sin(phi), l));
        }
        return i === 0 || i === 6 ? [ring[0]] : ring;
      };
      // The equator twice, lifted and lowered, makes a capsule's cylinder.
      if (i === 3 && half > 0) rings.push(ringAt(half), ringAt(-half));
      else rings.push(ringAt(lift));
    }
  }
  const tri = (p: Vec3, q: Vec3, s: Vec3) => {
    // Facing away from the center (the shapes are convex), so their tops face up.
    const n = vec3.cross(vec3.sub(q, p), vec3.sub(s, p));
    const rel: Vec3 = [(p[0] + q[0] + s[0]) / 3 - c.center[0], (p[1] + q[1] + s[1]) / 3 - c.center[1], (p[2] + q[2] + s[2]) / 3 - c.center[2]];
    if (vec3.dot(n, rel) < 0) out.push(...p, ...s, ...q);
    else out.push(...p, ...q, ...s);
  };
  for (let i = 0; i + 1 < rings.length; i++) {
    const a = rings[i], b = rings[i + 1];
    if (a.length === 1) for (let j = 0; j < b.length; j++) tri(a[0], b[j], b[(j + 1) % b.length]);
    else if (b.length === 1) for (let j = 0; j < a.length; j++) tri(a[j], a[(j + 1) % a.length], b[0]);
    else {
      for (let j = 0; j < a.length; j++) {
        const k = (j + 1) % a.length;
        tri(a[j], b[j], b[k]);
        tri(a[j], b[k], a[k]);
      }
    }
  }
}

function carveKey(shapes: readonly CarveShape[]): string {
  const h = new Hasher();
  for (const s of shapes) {
    h.str(s.shape);
    h.nums(s.center);
    for (const a of s.axes) h.nums(a);
    h.nums(s.half);
    h.num(s.radius);
  }
  return `${shapes.length}:${h.digest()}`;
}

/** Two 32-bit FNV-1a hashes side by side, over strings and numbers rounded to 0.1 mm. */
class Hasher {
  private a = 0x811c9dc5;
  private b = 0x050c5d1f;

  private byte(x: number): void {
    this.a = Math.imul(this.a ^ (x & 0xff), 0x01000193);
    this.b = Math.imul(this.b ^ ((x * 31 + 7) & 0xff), 0x01000193);
  }

  num(v: number): void {
    const n = Number.isFinite(v) ? Math.round(v * 1e4) : 0;
    const lo = n | 0;
    const hi = Math.floor(n / 4294967296) | 0;
    for (const w of [lo, hi]) for (let i = 0; i < 32; i += 8) this.byte(w >>> i);
  }

  nums(vs: ArrayLike<number>): void {
    for (let i = 0; i < vs.length; i++) this.num(vs[i]);
  }

  str(s: string): void {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      this.byte(c);
      this.byte(c >>> 8);
    }
    this.byte(0);
  }

  digest(): string {
    return (this.a >>> 0).toString(16).padStart(8, '0') + (this.b >>> 0).toString(16).padStart(8, '0');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Queries

/** The live surface for agents of a type (the one whose bounds hold `near`, if several), or null. */
function surfaceFor(scene: Scene, agentType: string, near?: Readonly<Vec3>): NavMeshSurface | null {
  let first: NavMeshSurface | null = null;
  for (const s of scene.query(NavMeshSurface)) {
    if (s.agentType !== agentType) continue;
    first ??= s;
    if (!near) break;
    const d = s._ready();
    if (d && near[0] >= d.boundsMin[0] - 1 && near[0] <= d.boundsMax[0] + 1 && near[2] >= d.boundsMin[2] - 1 && near[2] <= d.boundsMax[2] + 1 &&
      near[1] >= d.boundsMin[1] - s.agentHeight && near[1] <= d.boundsMax[1] + s.agentHeight) {
      return s;
    }
  }
  return first;
}

export interface NavQueryOptions {
  /** Use the surface of this agent type (default ''). */
  agentType?: string;
  /** How far from the navmesh the points may be (meters, default 2). */
  maxDistance?: number;
}

/**
 * Path finding and other questions about a scene's navmeshes: `this.scene.navigation`. Each question uses the surface
 * of the agent type asked about (the one around the first point, if there are several), baking it if it isn't.
 */
export class Navigation {
  constructor(private readonly scene: Scene) {}

  /** The baked navmesh of a surface for this agent type, or null. */
  navMesh(agentType = '', near?: Readonly<Vec3>): NavMeshData | null {
    return surfaceFor(this.scene, agentType, near)?._ready() ?? null;
  }

  /** The shortest walkable path from `from` to `to` (partial when `to` can't be reached), or null when either is off the navmesh. */
  findPath(from: Readonly<Vec3>, to: Readonly<Vec3>, options: NavQueryOptions = {}): NavPath | null {
    return this.navMesh(options.agentType, from)?.findPath(from, to, options.maxDistance ?? SEARCH_DISTANCE) ?? null;
  }

  /** The nearest point on the navmesh to `point` within `maxDistance`, or null. */
  samplePosition(point: Readonly<Vec3>, maxDistance = SEARCH_DISTANCE, agentType = ''): Vec3 | null {
    return this.navMesh(agentType, point)?.locate(point, maxDistance)?.point ?? null;
  }

  /** Walks a straight line over the navmesh from `from` toward `to`: whether (and where) it leaves the walkable area. Null when `from` is off it. */
  raycast(from: Readonly<Vec3>, to: Readonly<Vec3>, agentType = ''): NavHit | null {
    const nav = this.navMesh(agentType, from);
    const start = nav?.locate(from, SEARCH_DISTANCE);
    return nav && start ? nav.raycast(start, to) : null;
  }

  /** A random walkable point: anywhere, or within `radius` of `near` and reachable from it. Uses Math.random. */
  randomPoint(options: { near?: Readonly<Vec3>; radius?: number; agentType?: string } = {}): Vec3 | null {
    const nav = this.navMesh(options.agentType, options.near);
    if (!nav) return null;
    if (!options.near) return nav.randomPoint(Math.random);
    const at = nav.locate(options.near, SEARCH_DISTANCE);
    return at ? nav.randomPoint(Math.random, at, options.radius ?? Infinity) : null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The frame

/**
 * Bakes surfaces that need it, carves obstacles that moved and moves every agent. `Engine.step` calls it while
 * playing (and `messier run`), with game time.
 */
export function updateNavigation(scene: Scene, dt: number): void {
  const surfaces = scene.query(NavMeshSurface);
  if (!surfaces.length) return;
  const obstacles = scene.query(NavMeshObstacle);
  for (const s of surfaces) if (s._ready()) recarve(s, dt);
  const agents = scene.query(NavMeshAgent);
  if (!agents.length || !(dt > 0)) return;

  // 1. Where each wants to go.
  const live: NavMeshAgent[] = [];
  for (const a of agents) if (steer(a, dt)) live.push(a);
  // 2. Steering round one another and round obstacles that don't carve.
  const discs = obstacles.filter((o) => !o.carve).map(obstacleDisc);
  const chosen = live.map((a) => (a.avoidance ? avoid(a, live, discs) : a._desired));
  // 3. Moving, within the navmesh.
  for (let i = 0; i < live.length; i++) {
    const a = live[i];
    const v = a._vel;
    const want = chosen[i];
    let dx = want[0] - v[0], dz = want[2] - v[2];
    const dv = Math.hypot(dx, dz);
    const maxDv = Math.max(0, a.acceleration) * dt;
    if (dv > maxDv) {
      dx *= maxDv / dv;
      dz *= maxDv / dv;
    }
    v[0] += dx;
    v[2] += dz;
    const from = a._loc!;
    const to = a._data!.moveAlong(from, [from.point[0] + v[0] * dt, 0, from.point[2] + v[2] * dt]);
    // Into a wall: what didn't happen isn't kept as speed.
    v[0] = (to.point[0] - from.point[0]) / dt;
    v[2] = (to.point[2] - from.point[2]) / dt;
    v[1] = 0;
    a._loc = to;
  }
  // 4. Agents that still overlap push apart.
  separate(live, discs);
  // 5. Objects follow, turn, and arrivals are told.
  for (const a of live) {
    a._place();
    if (a.updateRotation) turn(a, dt);
    if (a._arrive) {
      a._arrive = false;
      emitSafely(a.arrived);
    }
  }
}

/** Places an agent and works out its desired velocity. False when it isn't on a navmesh. */
function steer(a: NavMeshAgent, dt: number): boolean {
  if (!a._attach()) {
    a._vel = [0, 0, 0];
    a._desired = [0, 0, 0];
    return false;
  }
  if (a._replan) a._plan();
  a._desired = [0, 0, 0];
  const path = a._path;
  if (a._stopped || !path.length) return true;
  const pos = a._loc!.point;
  const reach = Math.max(0.1, Math.hypot(a._vel[0], a._vel[2]) * dt * 2);
  while (a._corner < path.length - 1 && horizontal(pos, path[a._corner]) < reach) a._corner++;
  const target = path[a._corner];
  const remaining = a.remainingDistance;
  if (a._corner === path.length - 1 && remaining <= Math.max(a.stoppingDistance, 0.01)) {
    a._path = [];
    a._arrive = true;
    return true;
  }
  const dx = target[0] - pos[0], dz = target[2] - pos[2];
  const d = Math.hypot(dx, dz);
  let speed = Math.max(0, a.speed);
  if (a.autoBraking) speed = Math.min(speed, Math.sqrt(2 * Math.max(0, a.acceleration) * Math.max(0, remaining - a.stoppingDistance)));
  if (d > 1e-9) a._desired = [(dx / d) * speed, 0, (dz / d) * speed];
  return true;
}

interface Disc {
  x: number;
  z: number;
  r: number;
  vx: number;
  vz: number;
  y: number;
  h: number;
  /** An agent (avoidance is shared), or a static obstacle. */
  agent: NavMeshAgent | null;
}

function obstacleDisc(o: NavMeshObstacle): Disc {
  const s = o.worldShape();
  const r = s.shape === 'cylinder' ? s.radius : Math.hypot(s.half[0], s.half[2]);
  return { x: s.center[0], z: s.center[2], r, vx: 0, vz: 0, y: s.center[1] - s.half[1], h: s.half[1] * 2, agent: null };
}

const agentRadius = (a: NavMeshAgent) => a._surface?.agentRadius ?? NAV_DEFAULTS.agentRadius;
const agentHeight = (a: NavMeshAgent) => a._surface?.agentHeight ?? NAV_DEFAULTS.agentHeight;
const agentDisc = (a: NavMeshAgent): Disc => {
  const p = a._loc!.point;
  return { x: p[0], z: p[2], r: agentRadius(a), vx: a._vel[0], vz: a._vel[2], y: p[1], h: agentHeight(a), agent: a };
};

/** Samples velocities round the desired one and picks the one that keeps clear longest without straying (like Detour's). */
function avoid(a: NavMeshAgent, agents: NavMeshAgent[], obstacles: Disc[]): Vec3 {
  const me = agentDisc(a);
  const vmax = Math.max(0, a.speed);
  if (vmax <= 0) return a._desired;
  const range = me.r + vmax * AVOID_HORIZON + 1;
  const near: Disc[] = [];
  for (const b of agents) {
    if (b === a || b._data !== a._data) continue;
    const d = agentDisc(b);
    if (Math.abs(d.y - me.y) < Math.max(d.h, me.h) && Math.hypot(d.x - me.x, d.z - me.z) < range + d.r + Math.hypot(d.vx, d.vz) * AVOID_HORIZON) near.push(d);
  }
  for (const o of obstacles) if (o.y < me.y + me.h && o.y + o.h > me.y && Math.hypot(o.x - me.x, o.z - me.z) < range + o.r) near.push(o);
  if (!near.length) return a._desired;
  near.sort((p, q) => Math.hypot(p.x - me.x, p.z - me.z) - p.r - (Math.hypot(q.x - me.x, q.z - me.z) - q.r));
  near.length = Math.min(near.length, 8);

  const [dvx, , dvz] = a._desired;
  const dLen = Math.hypot(dvx, dvz);
  const base = dLen > 1e-6 ? Math.atan2(dvz, dvx) : Math.atan2(me.vz, me.vx);
  const candidates: [number, number][] = [[dvx, dvz], [0, 0]];
  for (const k of [1, 0.6, 0.3]) {
    for (let i = 0; i < 12; i++) {
      const ang = base + (i * Math.PI * 2) / 12;
      candidates.push([Math.cos(ang) * vmax * k, Math.sin(ang) * vmax * k]);
    }
  }
  let best = candidates[0];
  let bestPenalty = Infinity;
  for (const [vx, vz] of candidates) {
    let penalty = (2 * Math.hypot(vx - dvx, vz - dvz)) / vmax + (0.75 * Math.hypot(vx - me.vx, vz - me.vz)) / vmax;
    // Passing on the right, so two agents meeting head on both turn the same way.
    if (dLen > 1e-6) penalty += 0.2 * Math.max(0, (dvx * vz - dvz * vx) / (dLen * vmax));
    let tmin = AVOID_HORIZON;
    for (const n of near) {
      // Agents share the avoiding, the one that matters less more of it; obstacles don't move.
      let rvx = vx - n.vx, rvz = vz - n.vz;
      if (n.agent && n.agent.avoidance) {
        const share = n.agent.avoidancePriority === a.avoidancePriority ? 0.5 : n.agent.avoidancePriority < a.avoidancePriority ? 0.75 : 0.25;
        rvx = (vx - me.vx) / share + me.vx - n.vx;
        rvz = (vz - me.vz) / share + me.vz - n.vz;
      }
      const t = sweep(n.x - me.x, n.z - me.z, me.r + n.r, rvx, rvz);
      if (t !== null && t < tmin) tmin = t;
    }
    penalty += 2.5 / (0.1 + tmin / AVOID_HORIZON);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = [vx, vz];
    }
  }
  return [best[0], 0, best[1]];
}

/**
 * When a disc at the origin moving at (vx, vz) first touches one at (sx, sz), `r` apart (centers): a time in seconds,
 * or null if it never does. Discs already overlapping count as touching sooner the deeper they are.
 */
function sweep(sx: number, sz: number, r: number, vx: number, vz: number): number | null {
  const a = vx * vx + vz * vz;
  const c = sx * sx + sz * sz - r * r;
  if (a < 1e-9) return c < 0 ? 0 : null;
  const b = vx * sx + vz * sz;
  const d = b * b - a * c;
  if (d < 0) return null;
  const rd = Math.sqrt(d);
  const t0 = (b - rd) / a;
  const t1 = (b + rd) / a;
  if (t0 < 0 && t1 > 0) return -t0 * 0.5;
  return t0 >= 0 ? t0 : null;
}

/** Pushes overlapping agents apart (by priority), and agents out of obstacles that don't carve. */
function separate(agents: NavMeshAgent[], obstacles: Disc[]): void {
  const move = (a: NavMeshAgent, dx: number, dz: number) => {
    const from = a._loc!;
    a._loc = a._data!.moveAlong(from, [from.point[0] + dx, 0, from.point[2] + dz]);
  };
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    if (!a.avoidance) continue;
    for (let j = i + 1; j < agents.length; j++) {
      const b = agents[j];
      if (!b.avoidance || b._data !== a._data) continue;
      const pa = a._loc!.point, pb = b._loc!.point;
      if (Math.abs(pa[1] - pb[1]) > Math.max(agentHeight(a), agentHeight(b))) continue;
      let dx = pa[0] - pb[0], dz = pa[2] - pb[2];
      let d = Math.hypot(dx, dz);
      const overlap = agentRadius(a) + agentRadius(b) - d;
      if (overlap <= 0) continue;
      if (d < 1e-6) {
        dx = 1;
        dz = 0;
        d = 1;
      }
      const shareA = a.avoidancePriority === b.avoidancePriority ? 0.5 : a.avoidancePriority < b.avoidancePriority ? 0.2 : 0.8;
      move(a, (dx / d) * overlap * shareA, (dz / d) * overlap * shareA);
      move(b, (-dx / d) * overlap * (1 - shareA), (-dz / d) * overlap * (1 - shareA));
    }
    for (const o of obstacles) {
      const p = a._loc!.point;
      if (o.y > p[1] + agentHeight(a) || o.y + o.h < p[1]) continue;
      const dx = p[0] - o.x, dz = p[2] - o.z;
      const d = Math.hypot(dx, dz);
      const overlap = agentRadius(a) + o.r - d;
      if (overlap > 0 && d > 1e-6) move(a, (dx / d) * overlap, (dz / d) * overlap);
    }
  }
}

/** Turns an agent's object toward the way it's moving, at its angular speed. */
function turn(a: NavMeshAgent, dt: number): void {
  const [vx, , vz] = a._vel;
  if (Math.hypot(vx, vz) < 0.05) return;
  const obj = a.gameObject;
  const target = quat.lookRotation([vx, 0, vz]);
  const current = obj.worldRotation();
  const dot = Math.min(1, Math.abs(current[0] * target[0] + current[1] * target[1] + current[2] * target[2] + current[3] * target[3]));
  const angle = (2 * Math.acos(dot) * 180) / Math.PI;
  if (angle < 1e-3) return;
  const step = Math.max(0, a.angularSpeed) * dt;
  obj.setWorldRotation(step >= angle ? target : quat.slerp(current, target, step / angle));
}

/** Carves a surface's obstacles again when they've moved (at most every CARVE_INTERVAL), and replans its agents. */
function recarve(surface: NavMeshSurface, dt: number): void {
  surface._sinceCarve += dt;
  if (surface._sinceCarve < CARVE_INTERVAL) return;
  const shapes = carvers(surface);
  const key = carveKey(shapes);
  if (key === surface._carveKey || !surface._data) return;
  surface._data = surface._data.carve(shapes);
  surface._carveKey = key;
  surface._sinceCarve = 0;
  emitSafely(surface.changed);
  const scene = surface.gameObject.scene;
  if (!scene) return;
  for (const a of scene.query(NavMeshAgent)) if (a._surface === surface && a._dest) a._replan = true;
}

function horizontal(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

/** A listener that throws doesn't stop the frame; it's reported. */
function emitSafely(signal: Signal<[]>): void {
  try {
    signal.emit();
  } catch (err) {
    console.error('A navigation listener threw:', err);
  }
}

