import type { ScriptList } from '../arcade/shared';

// Waterworks' scripts (source strings, as they'd be written in the Scripts tab). tsc never sees them here:
// tests/unit/waterworks.test.ts type-checks them against the script types and plays the game.

const PLAYER_SCRIPT = `import { AudioSource, CharacterController, Joint, Script, Text2D, input, vec3, type GameObject, type Vec3 } from 'messier';

/**
 * The player: walks (WASD / arrows) and jumps (Space) with a character controller, rides whatever moving body it stands
 * on (the raft), collects cogs, and goes back to the last checkpoint after a fall or a soak. Three cogs raise the exit.
 */
export default class Player extends Script {
  /** Walking speed, m/s. */
  speed = 4.5;
  /** Jump speed, m/s. */
  jump = 5.2;
  gravity = 16;
  /** How fast a knock (a hammer, a cannonball) wears off, per second. */
  knockFade = 4;
  private _vy = 0;
  private _knock: Vec3 = [0, 0, 0];
  private _cogs = 0;
  private _total = 0;
  private _won = false;
  private _respawns = 0;
  private _elapsed = 0;
  private cc: CharacterController | null = null;
  private home: Vec3 = [0, 0, 0];
  private checkpoint: Vec3 = [0, 0, 0];
  private status: Text2D | null = null;
  private message: Text2D | null = null;
  private exit: Joint | null = null;
  private sounds = new Map<string, AudioSource>();

  start(): void {
    this.cc = this.object.getComponent(CharacterController);
    this.home = vec3.clone(this.transform.position);
    this.checkpoint = vec3.clone(this.home);
    this._total = this.scene.findByName('Cogs')?.children.length ?? 0;
    this.status = this.scene.findByName('Status')?.getComponent(Text2D) ?? null;
    this.message = this.scene.findByName('Message')?.getComponent(Text2D) ?? null;
    this.exit = this.scene.findByName('Exit Door')?.getComponent(Joint) ?? null;
    for (const s of this.scene.findByName('Sounds')?.children ?? []) {
      const source = s.getComponent(AudioSource);
      if (source) this.sounds.set(s.name, source);
    }
    this.restart();
  }

  get cogs(): number {
    return this._cogs;
  }

  get won(): boolean {
    return this._won;
  }

  get respawns(): number {
    return this._respawns;
  }

  restart(): void {
    this._cogs = 0;
    this._won = false;
    this._elapsed = 0;
    for (const cog of this.scene.findByName('Cogs')?.children ?? []) cog.setActive(true);
    if (this.exit) this.exit.motorForce = 0;
    this.checkpoint = vec3.clone(this.home);
    this.respawn();
    this.say('Find the three cogs to start the pump and open the exit.');
    this.showStatus();
  }

  /** A shove, from a hammer or a cannonball: horizontal speed that wears off, and a hop. */
  knock(velocity: Vec3): void {
    this._knock = [velocity[0], 0, velocity[2]];
    this._vy = Math.max(this._vy, velocity[1]);
    this.play('Knock');
  }

  update(dt: number): void {
    const cc = this.cc;
    if (!cc) return;
    if (input.pressed('KeyR')) this.restart();
    this._elapsed += dt;
    if (this._elapsed > 5 && this._cogs === 0 && !this._won) this.say('');
    for (const cog of this.scene.findByName('Cogs')?.children ?? []) cog.transform.setEulerDeg(0, this._elapsed * 90, 90);

    // The camera looks along −Z: W walks away from it.
    const x = input.axis('horizontal'), z = -input.axis('vertical');
    const len = Math.hypot(x, z);
    const walk: Vec3 = len > 0 ? [(x / len) * this.speed * dt, 0, (z / len) * this.speed * dt] : [0, 0, 0];
    if (len > 0) this.object.find('Body')?.transform.setEulerDeg(0, (Math.atan2(-x, -z) * 180) / Math.PI, 0);

    // Standing on something that moves (the raft): move with it.
    const carry = this.ride();
    const riding = carry[0] !== 0 || carry[2] !== 0;
    if (cc.isGrounded) {
      // A little down keeps it on the ground; on a raft only a little, or it presses the raft under.
      this._vy = input.pressed('Space') ? this.jump : riding ? -0.1 : -1;
      if (this._vy > 0) this.play('Jump');
    } else this._vy -= this.gravity * dt;

    const knock = vec3.scale(this._knock, dt);
    this._knock = vec3.scale(this._knock, Math.max(0, 1 - this.knockFade * dt));
    cc.move([walk[0] + carry[0] * dt + knock[0], this._vy * dt + carry[1] * dt, walk[2] + carry[2] * dt + knock[2]]);
    if (this.transform.position[1] < -12) this.respawn();
  }

  /** The velocity of the body under the player's feet, when it moves (found with a ray down). */
  private ride(): Vec3 {
    const feet = vec3.add(this.transform.position, [0, 0.2, 0]);
    const hit = this.scene.physics.raycast(feet, [0, -1, 0], { maxDistance: 0.45, ignore: this.object });
    const body = hit?.rigidBody;
    return body && body.type !== 'static' ? [body.velocity[0], Math.min(0, body.velocity[1]), body.velocity[2]] : [0, 0, 0];
  }

  onTriggerEnter(other: GameObject): void {
    const group = other.parent?.name;
    if (group === 'Cogs') this.collect(other);
    else if (group === 'Checkpoints') this.checkpoint = vec3.clone(other.transform.position);
    else if (group === 'Hazards') {
      this.play('Splash');
      this.say(other.name === 'Canal Floor' ? 'Splash! Back to the bank.' : 'Too far down. Try again.');
      this.respawn();
    } else if (other.name === 'Finish' && this._cogs === this._total && !this._won) this.win();
  }

  private collect(cog: GameObject): void {
    cog.setActive(false);
    this._cogs++;
    this.play('Cog');
    if (this._cogs === this._total) {
      this.say('The pump is running: the exit is open!');
      if (this.exit) this.exit.motorForce = 800;
      this.play('Pump');
    } else this.say(this._total - this._cogs + (this._total - this._cogs === 1 ? ' cog to go.' : ' cogs to go.'));
    this.showStatus();
  }

  private win(): void {
    this._won = true;
    const s = Math.floor(this._elapsed);
    this.say('The waterworks run again! ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + '\\nR: play again');
    this.play('Win');
  }

  private respawn(): void {
    this._respawns++;
    this._vy = 0;
    this._knock = [0, 0, 0];
    this.transform.position = vec3.clone(this.checkpoint);
  }

  private play(name: string): void {
    this.sounds.get(name)?.playOneShot();
  }

  private showStatus(): void {
    if (this.status) this.status.text = 'Cogs ' + this._cogs + ' / ' + this._total;
  }

  private say(text: string): void {
    if (this.message) this.message.text = text;
  }
}
`;

const PLATE_SCRIPT = `import { Joint, Material, Script, type GameObject } from 'messier';

/**
 * A pressure plate (a trigger): while anything stands on it, the gate's hinge motors swing its doors open; when it's
 * clear they swing shut. A crate left on it keeps the gate open.
 */
export default class PressurePlate extends Script {
  /** How fast the doors swing, degrees per second. */
  swing = 90;
  /** The most torque the hinge motors use. */
  force = 3000;
  private on = new Set<GameObject>();
  private doors: Joint[] = [];
  private top: GameObject | null = null;
  private lit: Material | null = null;
  private _restY = 0;

  start(): void {
    for (const door of this.scene.findByName('Gate')?.children ?? []) {
      const joint = door.getComponent(Joint);
      if (joint) this.doors.push(joint);
    }
    this.top = this.object.find('Plate Top');
    this.lit = this.top?.material ?? null;
    this._restY = this.top?.transform.position[1] ?? 0;
    this.press();
  }

  get pressed(): boolean {
    return this.on.size > 0;
  }

  onTriggerEnter(other: GameObject): void {
    this.on.add(other);
    this.press();
  }

  onTriggerExit(other: GameObject): void {
    this.on.delete(other);
    this.press();
  }

  private press(): void {
    const down = this.on.size > 0;
    for (const door of this.doors) {
      door.motorSpeed = down ? this.swing : -this.swing;
      door.motorForce = this.force;
    }
    if (this.top) this.top.transform.position[1] = this._restY - (down ? 0.06 : 0);
    if (this.lit) this.lit.emissiveStrength = down ? 2 : 0.3;
  }
}
`;

const RAFT_SCRIPT = `import { Joint, Script, vec3, type GameObject, type Vec3 } from 'messier';

/**
 * Moored at the bank (a spring joint) until the player steps aboard; then it lets go and the current takes it. Left
 * alone away from home, it's brought back and moored again, so the player can always get across.
 */
export default class Raft extends Script {
  /** Seconds away from home, unridden, before it comes back. */
  patience = 5;
  private home: Vec3 = [0, 0, 0];
  private hero: GameObject | null = null;
  private _idle = 0;
  private mooring: Joint | null = null;

  start(): void {
    this.home = vec3.clone(this.transform.position);
    this.hero = this.scene.findByName('Hero');
    this.mooring = this.object.getComponent(Joint);
  }

  update(dt: number): void {
    const p = this.transform.position;
    const h = this.hero?.transform.position;
    const ridden = !!h && Math.abs(h[0] - p[0]) < 1.8 && Math.abs(h[2] - p[2]) < 1.8 && h[1] > p[1] - 0.5;
    const away = vec3.distance(p, this.home) > 2;
    if (ridden && this.mooring) this.mooring.enabled = false;
    this._idle = ridden || !away ? 0 : this._idle + dt;
    if (this._idle > this.patience) {
      // Setting the position teleports the body and stops it; the mooring holds it where it is now.
      this.transform.position = vec3.clone(this.home);
      this.transform.setEulerDeg(0, 0, 0);
      if (this.mooring) this.mooring.enabled = true;
      this._idle = 0;
    }
  }
}
`;

const HAMMER_SCRIPT = `import { Joint, Script, type Collision, type GameObject } from 'messier';

/**
 * A hammer hanging from a hinge, swung to and fro by its motor. Whoever it hits (the player) gets knocked the way it
 * was swinging.
 */
export default class Hammer extends Script {
  /** Seconds per swing there and back. */
  period = 3;
  /** Top speed of the swing, degrees per second (it swings speed × period / 2π degrees each way). */
  speed = 90;
  /** Where in the swing it starts, 0…1. */
  phase = 0;
  /** How hard it knocks, m/s. */
  punch = 7;
  private joint: Joint | null = null;

  start(): void {
    this.joint = this.object.getComponent(Joint);
  }

  update(_dt: number, time: number): void {
    if (this.joint) this.joint.motorSpeed = this.speed * Math.cos((time / this.period + this.phase) * Math.PI * 2);
  }

  onCollisionEnter(c: Collision): void {
    knockPlayer(c.gameObject, [c.normal[0] * -this.punch, 3, c.normal[2] * -this.punch]);
  }
}

/** Knocks the player, if that's who it is. */
function knockPlayer(o: GameObject, velocity: [number, number, number]): void {
  for (const s of o.behaviours) if (s.typeName === 'Player') (s as unknown as { knock(v: [number, number, number]): void }).knock(velocity);
}
`;

const CANNON_SCRIPT = `import { AudioSource, Script, vec3, type Vec3 } from 'messier';

/**
 * Fires cannonballs from its pool (its inactive children under Cannonballs) across the gallery every few seconds.
 * They're small and fast: continuous collision detection keeps them from skipping through the thin gong.
 */
export default class Cannon extends Script {
  /** Seconds between shots. */
  interval = 2.2;
  /** Muzzle speed, m/s. */
  speed = 30;
  /** Seconds a ball lasts. */
  life = 2.5;
  private _timer = 0.6;
  private _next = 0;
  private _shots = 0;
  private fired = new Map<number, number>();
  private muzzle: Vec3 = [0, 0, 0];

  start(): void {
    this.muzzle = vec3.add(this.transform.worldPosition, [-1.2, 0.25, 0]);
  }

  get shots(): number {
    return this._shots;
  }

  update(dt: number): void {
    const balls = this.scene.findByName('Cannonballs')?.children ?? [];
    balls.forEach((ball, i) => {
      if (!ball.activeSelf) return;
      const age = (this.fired.get(i) ?? 0) + dt;
      this.fired.set(i, age);
      if (age > this.life) ball.setActive(false);
    });
    this._timer -= dt;
    if (this._timer > 0 || balls.length === 0) return;
    this._timer = this.interval;
    const ball = balls[this._next % balls.length];
    this._next++;
    this._shots++;
    const body = ball.rigidBody;
    if (!body) return;
    ball.transform.position = vec3.clone(this.muzzle);
    ball.setActive(true);
    // A move made with a velocity: resetState() so the move doesn't stop it.
    body.resetState();
    body.velocity = [-this.speed, 1.5, 0];
    body.angularVelocity = [0, 0, 0];
    this.fired.set(balls.indexOf(ball), 0);
    this.object.getComponent(AudioSource)?.playOneShot();
  }
}
`;

const CANNONBALL_SCRIPT = `import { Script, type Collision } from 'messier';

/** Knocks the player back when it hits them. */
export default class Cannonball extends Script {
  punch = 9;

  onCollisionEnter(c: Collision): void {
    for (const s of c.gameObject.behaviours) {
      if (s.typeName !== 'Player') continue;
      const v = this.object.rigidBody?.velocity ?? [0, 0, 0];
      const speed = Math.hypot(v[0], v[2]) || 1;
      (s as unknown as { knock(v: [number, number, number]): void }).knock([(v[0] / speed) * this.punch, 2.5, (v[2] / speed) * this.punch]);
    }
  }
}
`;

const GONG_SCRIPT = `import { AudioSource, Script, type Collision } from 'messier';

/** Rings when something hits it hard: counts its hits and flashes. */
export default class Gong extends Script {
  /** The impact speed that rings it, m/s. */
  threshold = 4;
  private _hits = 0;
  private _flash = 0;

  get hits(): number {
    return this._hits;
  }

  onCollisionEnter(c: Collision): void {
    if (Math.hypot(...c.relativeVelocity) < this.threshold) return;
    this._hits++;
    this._flash = 1;
    this.object.getComponent(AudioSource)?.playOneShot();
  }

  update(dt: number): void {
    this._flash = Math.max(0, this._flash - dt * 2);
    const m = this.object.material;
    if (m) m.emissiveStrength = 0.1 + this._flash * 2;
  }
}
`;

const CRATE_SCRIPT = `import { AudioSource, Script, type Collision } from 'messier';

/** Thuds when it lands or gets shoved hard. */
export default class Crate extends Script {
  threshold = 2.5;

  onCollisionEnter(c: Collision): void {
    if (Math.hypot(...c.relativeVelocity) > this.threshold) this.object.getComponent(AudioSource)?.playOneShot();
  }
}
`;

const FOLLOW_SCRIPT = `import { Script, vec3, type GameObject, type Vec3 } from 'messier';

/** Keeps the camera above and behind the player, easing after it. */
export default class Follow extends Script {
  height = 7;
  back = 9;
  /** How quickly it catches up: higher is snappier. */
  ease = 4;
  private target: GameObject | null = null;
  private focus: Vec3 = [0, 0, 0];

  start(): void {
    this.target = this.scene.findByName('Hero');
    if (this.target) this.focus = vec3.clone(this.target.transform.position);
    this.place(1);
  }

  lateUpdate(dt: number): void {
    this.place(1 - Math.exp(-this.ease * dt));
  }

  private place(t: number): void {
    if (!this.target) return;
    this.focus = vec3.lerp(this.focus, this.target.transform.position, t);
    this.transform.position = vec3.add(this.focus, [0, this.height, this.back]);
    this.transform.lookAt(vec3.add(this.focus, [0, 1, -2]));
  }
}
`;

export const WATERWORKS_SCRIPTS: ScriptList = [
  ['Player', PLAYER_SCRIPT],
  ['PressurePlate', PLATE_SCRIPT],
  ['Raft', RAFT_SCRIPT],
  ['Hammer', HAMMER_SCRIPT],
  ['Cannon', CANNON_SCRIPT],
  ['Cannonball', CANNONBALL_SCRIPT],
  ['Gong', GONG_SCRIPT],
  ['Crate', CRATE_SCRIPT],
  ['Follow', FOLLOW_SCRIPT],
];
