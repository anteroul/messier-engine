import { Component } from './component';
import { vec3, type Vec3 } from './math';
import type { GameObject } from './scene';

// A character controller moves an upright capsule by what a script asks for, stopped and slid along by what it hits,
// instead of being simulated: it doesn't fall, bounce or tip over unless the script makes it. The scene's
// PhysicsWorld keeps a kinematic body for it (Rapier's KinematicCharacterController does the moving), so rigid bodies
// collide with it, triggers notice it, and it can push dynamic bodies.

/** Settings saved with a scene. Keep in sync with clone(). */
export const CHARACTER_FIELDS = [
  'center', 'radius', 'height', 'stepHeight', 'slopeLimit', 'snapToGround', 'skinWidth', 'pushBodies', 'mass', 'layer', 'collidesWith',
] as const;

type CharacterOptions = Partial<Pick<CharacterController, (typeof CHARACTER_FIELDS)[number]>>;

/** Something the controller ran into during its last move(). */
export interface ControllerHit {
  gameObject: GameObject;
  /** Contact point and the surface's normal there (pointing toward the character), in world space. */
  point: Vec3;
  normal: Vec3;
}

/**
 * Moves its object as a capsule that stands along world Y:
 *
 * ```ts
 * update(dt: number) {
 *   const cc = this.object.getComponent(CharacterController)!;
 *   this.vy = cc.isGrounded ? 0 : this.vy - 9.81 * dt;
 *   cc.move([input.axis('horizontal') * 4 * dt, this.vy * dt, -input.axis('vertical') * 4 * dt]);
 * }
 * ```
 *
 * It climbs steps up to `stepHeight` and slopes up to `slopeLimit` degrees, slides along walls, and with
 * `snapToGround` stays on the ground going down steps and slopes. The object's rotation doesn't turn the capsule.
 */
export class CharacterController extends Component {
  /** The capsule's center from the object's position (scaled with the object). */
  center: Vec3 = [0, 0, 0];
  radius = 0.4;
  /** Height along Y, caps included. */
  height = 1.8;
  /** The tallest step it walks up (0: none). */
  stepHeight = 0.3;
  /** The steepest slope it walks up, in degrees. Steeper ones stop it like walls. */
  slopeLimit = 45;
  /** How far down it sticks to the ground when moving (0: it leaves the ground at every step's edge). */
  snapToGround = 0.2;
  /** The gap it keeps from what it touches. */
  skinWidth = 0.02;
  /** Whether it pushes dynamic bodies it walks into. */
  pushBodies = true;
  /** Its mass for pushing (kg). */
  mass = 70;
  /** Collision layer, 0–15, and the layers it collides with (as a RigidBody's). */
  layer = 0;
  collidesWith = 0xffff;

  /** Whether it stood on the ground at the end of its last move. A move that goes up (a jump) leaves the ground. */
  isGrounded = false;
  /** Its velocity over the last physics step (m/s). */
  velocity: Vec3 = [0, 0, 0];
  /** What its last move() ran into. */
  hits: ControllerHit[] = [];
  /** Triggers don't block it; this reads like a RigidBody's for collision and trigger events. */
  readonly isTrigger = false;

  constructor(opts: CharacterOptions = {}) {
    super();
    Object.assign(this, opts);
  }

  /**
   * Moves by `delta` (world space), sliding along whatever is in the way, and returns how far it really moved. Only
   * collides while the scene runs (Play); otherwise it moves the object straight there.
   */
  move(delta: Readonly<Vec3>): Vec3 {
    const scene = this.attached ? this.gameObject.scene : null;
    if (scene?.running) return scene.physics.moveCharacter(scene, this, delta);
    if (this.attached) this.gameObject.setWorldPosition(vec3.add(this.gameObject.worldPosition(), delta));
    return vec3.clone(delta);
  }

  clone(): CharacterController {
    const c = new CharacterController({
      center: vec3.clone(this.center),
      radius: this.radius,
      height: this.height,
      stepHeight: this.stepHeight,
      slopeLimit: this.slopeLimit,
      snapToGround: this.snapToGround,
      skinWidth: this.skinWidth,
      pushBodies: this.pushBodies,
      mass: this.mass,
      layer: this.layer,
      collidesWith: this.collidesWith,
    });
    c.enabled = this.enabled;
    return c;
  }
}
