import { Component } from './component';
import { vec3, type Vec3 } from './math';

// Joints connect an object's rigid body to another body, or to a fixed point in the world. The scene's PhysicsWorld
// builds a Rapier joint for every live Joint whose bodies are in the simulation, anchored where the two bodies are
// when it's built (Play, or a change to the joint's shape), so a joint holds its bodies the way the scene placed them.

export type JointType = 'fixed' | 'hinge' | 'ball' | 'slider' | 'spring';
export const JOINT_TYPES: readonly JointType[] = ['fixed', 'hinge', 'ball', 'slider', 'spring'];

/** Settings saved with a scene. Keep in sync with clone(). */
export const JOINT_FIELDS = [
  'type', 'target', 'anchor', 'axis', 'useLimits', 'limitMin', 'limitMax', 'motorSpeed', 'motorForce',
  'distance', 'stiffness', 'damping', 'collideConnected',
] as const;

type JointOptions = Partial<Pick<Joint, (typeof JOINT_FIELDS)[number]>>;

/**
 * A joint between this object's rigid body and the body of the object at `target` (a path from this object, like
 * `../Door Frame`), or the world when `target` is empty.
 *
 * - `fixed`: welds the two together.
 * - `hinge`: turns about `axis` through `anchor` (a door, a wheel); `limitMin`/`limitMax` in degrees.
 * - `ball`: turns any way about `anchor` (a pendulum, a ragdoll shoulder).
 * - `slider`: moves along `axis` without turning (a piston, an elevator); limits in units. The connected body must
 *   start turned the same way as this one (a slider to the world always can).
 * - `spring`: pulls `anchor` toward the connected body's anchor point until they're `distance` apart.
 *
 * A hinge or slider with a `motorForce` above 0 drives itself toward `motorSpeed` (degrees or units per second).
 */
export class Joint extends Component {
  type: JointType = 'hinge';
  /** Path to the connected object (it needs a rigid body), '' for the world. */
  target = '';
  /** Where the joint is, in this object's local space. */
  anchor: Vec3 = [0, 0, 0];
  /** The hinge's or slider's axis, in this object's local space. */
  axis: Vec3 = [1, 0, 0];
  useLimits = false;
  limitMin = -45;
  limitMax = 45;
  motorSpeed = 0;
  /** The most force (or torque) the motor uses; 0 turns it off. */
  motorForce = 0;
  /** The spring's rest length. */
  distance = 1;
  stiffness = 50;
  damping = 2;
  /** Whether the two connected bodies still collide with each other. */
  collideConnected = false;

  constructor(type: JointType = 'hinge', opts: JointOptions = {}) {
    super();
    this.type = type;
    Object.assign(this, opts);
  }

  clone(): Joint {
    const j = new Joint(this.type, {
      target: this.target,
      anchor: vec3.clone(this.anchor),
      axis: vec3.clone(this.axis),
      useLimits: this.useLimits,
      limitMin: this.limitMin,
      limitMax: this.limitMax,
      motorSpeed: this.motorSpeed,
      motorForce: this.motorForce,
      distance: this.distance,
      stiffness: this.stiffness,
      damping: this.damping,
      collideConnected: this.collideConnected,
    });
    j.enabled = this.enabled;
    return j;
  }
}
