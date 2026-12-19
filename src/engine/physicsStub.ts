// Stands in for Rapier (@dimforge/rapier3d-simd-compat) in builds of games that use no physics: the player bundle
// aliases the package to this file (scripts/player-plugin.mjs), which saves the 4.4 MB of Rapier's inlined
// WebAssembly. physics.ts sees `missing` and reports physics as absent; anything that would actually simulate throws.

const MESSAGE = 'Physics isn\'t included in this build: no scene or script used it. Set Build Settings → Physics to "Always" to include it.';

/** Read by physics.ts: the real package has no such export. */
export const missing = true;

export function init(): Promise<void> {
  return Promise.resolve();
}

const fail = (): never => {
  throw new Error(MESSAGE);
};
/** A stand-in for a class, an enum or a namespace: using it in any way throws. */
const absent = (): unknown => new Proxy(function () {}, { get: fail, apply: fail, construct: fail });

export const ActiveCollisionTypes = absent();
export const ActiveEvents = absent();
export const CoefficientCombineRule = absent();
export const Collider = absent();
export const ColliderDesc = absent();
export const EventQueue = absent();
export const ImpulseJoint = absent();
export const JointData = absent();
export const KinematicCharacterController = absent();
export const QueryFilterFlags = absent();
export const Ray = absent();
export const RigidBody = absent();
export const RigidBodyDesc = absent();
export const Rotation = absent();
export const UnitImpulseJoint = absent();
export const Vector = absent();
export const World = absent();
