import { Component } from './component';
import { vec3, type Vec3 } from './math';

// Water for rigid bodies: every physics step, the scene's PhysicsWorld pushes dynamic bodies inside a WaterVolume's
// box up by the water they displace (buoyancy) and slows them (drag), toward the volume's `flow`. Each body is split
// into eight parts that float on their own, so it settles the way it floats best: a raft or a boat rights itself.

/** Settings saved with a scene. Keep in sync with clone(). */
export const WATER_FIELDS = ['center', 'halfExtents', 'density', 'linearDrag', 'angularDrag', 'flow'] as const;

type WaterOptions = Partial<Pick<WaterVolume, (typeof WATER_FIELDS)[number]>>;

/**
 * A box of water, in the object's local space (scaled and moved with it; the surface is the box's top, so keep it
 * level). A body floats when its mass is less than `density` times its volume: with the default 2, a 1 kg unit cube
 * floats half under.
 */
export class WaterVolume extends Component {
  center: Vec3 = [0, 0, 0];
  halfExtents: Vec3 = [0.5, 0.5, 0.5];
  /** Mass per cubic unit (kg/m³ in meters). Real water is 1000: give bodies real masses to use that. */
  density = 2;
  /** How fast moving through it slows a body, per second (by how much of it is under). */
  linearDrag = 3;
  angularDrag = 2;
  /** The current: drag pulls bodies toward this velocity (m/s). */
  flow: Vec3 = [0, 0, 0];

  constructor(opts: WaterOptions = {}) {
    super();
    Object.assign(this, opts);
  }

  clone(): WaterVolume {
    const w = new WaterVolume({
      center: vec3.clone(this.center),
      halfExtents: vec3.clone(this.halfExtents),
      density: this.density,
      linearDrag: this.linearDrag,
      angularDrag: this.angularDrag,
      flow: vec3.clone(this.flow),
    });
    w.enabled = this.enabled;
    return w;
  }
}
