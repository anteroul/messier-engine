import type { ScriptList } from '../arcade/shared';

// The Aquarium's scripts (source strings, as they'd be written in the Scripts tab). tsc never sees them:
// tests/unit/aquarium.test.ts plays the scene, which is what catches typos. The animation does the swimming; the
// scripts only decide where to go and when: they steer, set animator parameters and triggers, and answer the clips'
// events (an animator calls the method named after an event on its object's scripts).

/** Shared steering, pasted into each swimmer: forward is local +Z, the pose is yaw, then pitch, then roll. */
const STEER = `
function pose(yaw: number, pitch: number, roll: number): Quat {
  return quat.multiply(quat.fromAxisAngle([0, 1, 0], yaw), quat.multiply(quat.fromAxisAngle([1, 0, 0], pitch), quat.fromAxisAngle([0, 0, 1], roll)));
}

/** The signed angle from a to b, wrapped to -π…π. */
function angleTo(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** Yaw and pitch that point local +Z along dir. */
function heading(dir: Vec3): [number, number] {
  const flat = Math.hypot(dir[0], dir[2]);
  return [Math.atan2(dir[0], dir[2]), -Math.atan2(dir[1], flat)];
}
`;

const FISH_SCRIPT = `import { Animator, Script, clamp, quat, vec3, type GameObject, type Quat, type Vec3 } from 'messier';
${STEER}
/**
 * A schooling fish. Root motion swims it: the Swim / Dart blend tree's clips carry its rig forward, and the animator
 * moves the fish by that much along where it faces. This only steers (toward a point wandering through the tank,
 * apart from its schoolmates, away from anything big) and sets the blend tree's speed parameter: calm, or darting
 * when scared.
 */
export default class Fish extends Script {
  /** Radius (m) of the loop the school wanders around the tank. */
  wanderRadius = 7;
  /** How fast the school's goal goes around that loop (radians per second). */
  wanderSpeed = 0.12;
  /** Where on the loop the goal starts (radians); the school's fish share it. */
  wanderPhase = 0;
  /** Height (m) the school keeps, give or take a meter and a half. */
  height = 4;
  /** Turning speed, radians per second. */
  turnRate = 1.5;
  /** The blend tree's speed when calm (0: Swim alone, 1: Dart alone). */
  calm = 0.15;
  /** How close (m) something big may come before the fish bolts. */
  alarmDistance = 3.5;
  private animator: Animator | null = null;
  private yaw = 0;
  private pitch = 0;
  private roll = 0;
  private fear = 0;
  private age = 0;

  start(): void {
    this.animator = this.object.getComponent(Animator);
    const f = quat.rotateVec3(this.transform.rotation, [0, 0, 1]);
    [this.yaw, this.pitch] = heading(f);
  }

  /** Called by the chest when it bursts open: everyone darts for a few seconds. */
  startle(): void {
    this.fear = 1;
  }

  get scared(): boolean {
    return this.fear > 0.05;
  }

  update(dt: number): void {
    this.age += dt;
    const pos = this.transform.position;
    const a = this.wanderPhase + this.age * this.wanderSpeed;
    const goal: Vec3 = [Math.cos(a) * this.wanderRadius, this.height + 1.5 * Math.sin(a * 2.3), Math.sin(a) * this.wanderRadius * 0.7];
    let dir = vec3.normalize(vec3.sub(goal, pos));

    // Keep apart from schoolmates.
    const mates: readonly GameObject[] = this.object.parent ? this.object.parent.children : [];
    for (const m of mates) {
      if (m === this.object) continue;
      const away = vec3.sub(pos, m.transform.position);
      const d = vec3.length(away);
      if (d > 0.001 && d < 0.7) dir = vec3.addScaled(dir, away, (0.7 - d) / d * 1.5);
    }
    // Flee whatever is big and close.
    for (const big of this.scene.getGroup('big')) {
      const away = vec3.sub(pos, big.transform.worldPosition);
      const d = vec3.length(away);
      if (d < this.alarmDistance) {
        dir = vec3.addScaled(dir, away, 2 / Math.max(d, 0.3));
        this.fear = 1;
      }
    }
    // Stay off the sand and under the surface.
    if (pos[1] < 1.2) dir[1] += 1;
    if (pos[1] > 10) dir[1] -= 1;
    dir = vec3.normalize(dir);

    const [yaw, pitch] = heading(dir);
    const turn = clamp(angleTo(this.yaw, yaw), -this.turnRate * dt, this.turnRate * dt);
    this.yaw += turn;
    this.pitch += clamp(clamp(pitch, -0.6, 0.6) - this.pitch, -this.turnRate * dt, this.turnRate * dt);
    // Bank into turns.
    this.roll += (clamp(-turn / Math.max(dt, 1e-4) * 0.35, -0.6, 0.6) - this.roll) * Math.min(1, dt * 4);
    this.transform.rotation = pose(this.yaw, this.pitch, this.roll);

    this.fear = Math.max(0, this.fear - dt * 0.4);
    this.animator?.setFloat('speed', this.calm + (1 - this.calm) * Math.min(1, this.fear * 1.5));
  }
}
`;

const MANTA_SCRIPT = `import { Script, clamp, quat, vec3, type Quat, type Vec3 } from 'messier';
${STEER}
/**
 * The manta ray. Its Glide clip beats the wings (cubic keys) and carries the rig forward; root motion turns that into
 * the manta's own motion. This steers it around the tank in wide loops at changing heights, banking into the turns.
 */
export default class Manta extends Script {
  /** Radius (m) of its loop around the tank. */
  radius = 9;
  /** Height (m) it cruises at, give or take two meters. */
  height = 7;
  /** Turning speed, radians per second. */
  turnRate = 0.5;
  private yaw = 0;
  private pitch = 0;
  private roll = 0;
  private age = 0;

  start(): void {
    this.object.addToGroup('big');
    const f = quat.rotateVec3(this.transform.rotation, [0, 0, 1]);
    [this.yaw, this.pitch] = heading(f);
  }

  update(dt: number): void {
    this.age += dt;
    const pos = this.transform.position;
    // Head for a point a little ahead on the loop: it circles, drifting in and out with the radius.
    const around = Math.atan2(pos[2], pos[0]) + 0.6;
    const r = this.radius + 2.5 * Math.sin(this.age * 0.11);
    const goal: Vec3 = [Math.cos(around) * r, this.height + 2 * Math.sin(this.age * 0.17), Math.sin(around) * r];
    const [yaw, pitch] = heading(vec3.normalize(vec3.sub(goal, pos)));
    const turn = clamp(angleTo(this.yaw, yaw), -this.turnRate * dt, this.turnRate * dt);
    this.yaw += turn;
    this.pitch += clamp(clamp(pitch, -0.3, 0.3) - this.pitch, -0.3 * dt, 0.3 * dt);
    this.roll += (clamp(-turn / Math.max(dt, 1e-4) * 0.9, -0.5, 0.5) - this.roll) * Math.min(1, dt * 2);
    this.transform.rotation = pose(this.yaw, this.pitch, this.roll);
  }
}
`;

const SQUID_SCRIPT = `import { Animator, Script, clamp, quat, vec3, type GameObject, type Quat, type Vec3 } from 'messier';
${STEER}
/**
 * The squid swims by jets. Every few seconds it sets its animator's 'jet' trigger; the state machine crossfades from
 * Hover into the Jet clip, whose 'thrust' event (at the squeeze) calls thrust() here: the squid shoots forward,
 * mantle first, and every arm's own state machine curls it. Between jets it drifts and turns toward a new spot.
 */
export default class Squid extends Script {
  /** Speed (m/s) a jet gives. */
  jetSpeed = 3.2;
  /** Seconds between jets, give or take a second. */
  jetInterval = 3.5;
  /** How fast the water slows it (per second). */
  drag = 0.9;
  /** Turning speed, radians per second. */
  turnRate = 0.7;
  /** Radius (m) of the region it roams. */
  range = 9;
  private animator: Animator | null = null;
  private arms: Animator[] = [];
  private velocity: Vec3 = [0, 0, 0];
  private goal: Vec3 = [0, 5, 0];
  private timer = 1;
  private yaw = 0;
  private pitch = 0;
  private jets = 0;

  start(): void {
    // Groups aren't saved with the scene: joining one is a script's job.
    this.object.addToGroup('big');
    this.animator = this.object.getComponent(Animator);
    this.object.traverse((o: GameObject) => {
      const a = o !== this.object ? o.getComponent(Animator) : null;
      if (a) this.arms.push(a);
    });
    const f = quat.rotateVec3(this.transform.rotation, [0, 0, 1]);
    [this.yaw, this.pitch] = heading(f);
    this.pickGoal();
  }

  /** Jets so far. */
  get jetCount(): number {
    return this.jets;
  }

  /** The Jet clip's event, at the squeeze. */
  thrust(): void {
    this.jets++;
    const forward = quat.rotateVec3(this.transform.rotation, [0, 0, 1]);
    this.velocity = vec3.addScaled(this.velocity, forward, this.jetSpeed);
    for (const arm of this.arms) arm.setTrigger('jet');
  }

  private pickGoal(): void {
    const a = Math.random() * Math.PI * 2, r = this.range * (0.3 + 0.7 * Math.random());
    this.goal = [Math.cos(a) * r, 2.5 + Math.random() * 6, Math.sin(a) * r];
  }

  update(dt: number): void {
    const pos = this.transform.position;
    if (vec3.distance(pos, this.goal) < 2.5) this.pickGoal();
    const [yaw, pitch] = heading(vec3.normalize(vec3.sub(this.goal, pos)));
    this.yaw += clamp(angleTo(this.yaw, yaw), -this.turnRate * dt, this.turnRate * dt);
    this.pitch += clamp(clamp(pitch, -0.5, 0.5) - this.pitch, -this.turnRate * dt, this.turnRate * dt);
    this.transform.rotation = pose(this.yaw, this.pitch, 0);

    this.timer -= dt;
    if (this.timer <= 0) {
      this.timer = this.jetInterval + (Math.random() * 2 - 1);
      this.animator?.setTrigger('jet');
    }
    this.velocity = vec3.scale(this.velocity, Math.exp(-this.drag * dt));
    const next = vec3.addScaled(pos, this.velocity, dt);
    next[1] = clamp(next[1], 1.5, 10.5);
    this.transform.position = next;
  }
}
`;

const PUFFER_SCRIPT = `import { Animator, Script, vec3 } from 'messier';

/**
 * The pufferfish hovers by its rock. When something big comes close (or now and then, to show off) it sets its
 * animator's 'puff' trigger: the state machine leaves the blob's Wobble clip for Puff, which swells the body and keys
 * the mesh's morph targets into spikes, then crossfades back once Puff ends.
 */
export default class Puffer extends Script {
  /** How close (m) something big may come before it puffs up. */
  alarmDistance = 4;
  /** Seconds it waits between puffs. */
  cooldown = 6;
  /** Seconds it waits, undisturbed, before puffing anyway. */
  showOff = 14;
  private animator: Animator | null = null;
  private home = [0, 0, 0];
  private age = 0;
  private quiet = 0;
  private wait = 0;
  private puffs = 0;

  start(): void {
    this.animator = this.object.getComponent(Animator);
    this.home = [...this.transform.position];
    this.quiet = this.showOff * 0.4;
  }

  /** Puffs so far. */
  get puffCount(): number {
    return this.puffs;
  }

  update(dt: number): void {
    this.age += dt;
    const p = this.transform.position;
    p[0] = this.home[0] + 0.3 * Math.sin(this.age * 0.4);
    p[1] = this.home[1] + 0.2 * Math.sin(this.age * 0.9);
    this.transform.position = p;
    this.transform.setEulerDeg(0, 25 * Math.sin(this.age * 0.25), 0);

    this.wait -= dt;
    this.quiet += dt;
    let threat = false;
    for (const big of this.scene.getGroup('big')) if (vec3.distance(big.transform.worldPosition, p) < this.alarmDistance) threat = true;
    if (this.wait <= 0 && (threat || this.quiet > this.showOff)) {
      this.animator?.setTrigger('puff');
      this.puffs++;
      this.wait = this.cooldown;
      this.quiet = 0;
    }
  }
}
`;

const JELLY_SCRIPT = `import { Script } from 'messier';

/**
 * A jellyfish. Its Pulse clip squashes the bell (morph targets), brightens its glow (a clip channel on the light's
 * intensity) and fires 'pulse', which lifts it here; between beats it sinks and drifts in a slow circle.
 */
export default class Jelly extends Script {
  /** Upward speed (m/s) a beat gives. */
  lift = 0.8;
  /** How fast it sinks between beats (m/s²). */
  sink = 0.3;
  /** It stops beating above this height. */
  ceiling = 10;
  /** Radius (m) of its drift. */
  drift = 1.5;
  private vy = 0;
  private center = [0, 0, 0];
  private age = 0;
  private beats = 0;

  start(): void {
    this.center = [...this.transform.position];
    this.age = Math.random() * 20;
  }

  /** Beats so far. */
  get beatCount(): number {
    return this.beats;
  }

  /** The Pulse clip's event, as the bell squeezes. */
  pulse(): void {
    this.beats++;
    if (this.transform.position[1] < this.ceiling) this.vy += this.lift;
  }

  update(dt: number): void {
    this.age += dt;
    this.vy = (this.vy - this.sink * dt) * Math.exp(-1.2 * dt);
    const p = this.transform.position;
    p[0] = this.center[0] + Math.cos(this.age * 0.08) * this.drift;
    p[2] = this.center[2] + Math.sin(this.age * 0.08) * this.drift;
    p[1] = Math.max(1.5, p[1] + this.vy * dt);
    this.transform.position = p;
    this.transform.setEulerDeg(6 * Math.sin(this.age * 0.5), this.age * 6, 6 * Math.cos(this.age * 0.4));
  }
}
`;

const CHEST_SCRIPT = `import { Animator, Script } from 'messier';

/**
 * The treasure chest opens every so often: play() starts its Chest Open clip (lid, bubble burst, light), and the
 * clip's 'opened' event calls opened(), which startles the tetras into darting.
 */
export default class Chest extends Script {
  /** Seconds between openings. */
  interval = 12;
  /** Seconds before the first. */
  firstDelay = 5;
  private animator: Animator | null = null;
  private timer = 0;
  private openings = 0;

  start(): void {
    this.animator = this.object.getComponent(Animator);
    this.timer = this.firstDelay;
  }

  /** Times it has opened. */
  get openCount(): number {
    return this.openings;
  }

  /** The clip's event, as the lid swings up. */
  opened(): void {
    this.openings++;
    for (const fish of this.find('Tetras')?.children ?? []) {
      for (const b of fish.behaviours) (b as unknown as { startle?: () => void }).startle?.();
    }
  }

  update(dt: number): void {
    this.timer -= dt;
    if (this.timer <= 0) {
      this.timer = this.interval;
      this.animator?.play('Chest Open');
    }
  }
}
`;

const BUBBLES_SCRIPT = `import { Script } from 'messier';

/** Bubbles rising from this object, wobbling as they go; each starts again at the bottom when it reaches the top. */
export default class Bubbles extends Script {
  /** Rising speed, m/s. */
  speed = 1.2;
  /** How high (m) they rise before starting over. */
  height = 9;
  private age = 0;

  onEnable(): void {
    // Shown again (the chest's burst): start from the bottom, spread out.
    const n = this.object.children.length;
    this.object.children.forEach((b, i) => {
      b.transform.position = [0, (i / n) * this.height * 0.3, 0];
    });
  }

  update(dt: number): void {
    this.age += dt;
    this.object.children.forEach((b, i) => {
      const p = b.transform.position;
      p[1] += this.speed * (0.8 + 0.4 * ((i * 7) % 5) / 5) * dt;
      if (p[1] > this.height) p[1] -= this.height;
      p[0] = 0.12 * Math.sin(this.age * 3 + i * 1.7) * (0.3 + p[1] * 0.1);
      p[2] = 0.12 * Math.cos(this.age * 2.5 + i * 2.3) * (0.3 + p[1] * 0.1);
      b.transform.position = p;
    });
  }
}
`;

const RANDOM_PHASE_SCRIPT = `import { Animator, Script } from 'messier';

/** Starts the object's animator somewhere into its clip, so copies of the same thing (kelp, arms) don't move in step. */
export default class RandomPhase extends Script {
  start(): void {
    const a = this.object.getComponent(Animator);
    const clip = a?.getClip(a.clip) ?? a?.clips[0];
    if (a && clip) a.play(undefined, Math.random() * clip.duration);
  }
}
`;

const TOUR_SCRIPT = `import { Script, Text2D, input, quat, vec3, type GameObject, type Vec3 } from 'messier';

interface Stop {
  name: string;
  /** An object's name, or (prefixed with #) one whose children's middle to look at; '' for the whole tank. */
  target: string;
  distance: number;
  caption: string;
}

const STOPS: Stop[] = [
  { name: 'The reef', target: '', distance: 17, caption: 'Every creature here is animated by the engine: skinned glTF meshes, morph targets, blend trees, layers, state machines, root motion and timeline clips with events.' },
  { name: 'Squid', target: 'Squid', distance: 6, caption: 'Skinned glTF tentacles (tentacle.glb). A jet trigger moves the state machine from Hover to Jet; the clip fires a thrust event at the squeeze, and each arm crossfades into a curl.' },
  { name: 'Neon tetras', target: '#Tetras', distance: 6, caption: 'A Swim / Dart blend tree driven by a speed parameter, with root motion moving each fish and an additive layer sculling the fins. The scripts only steer.' },
  { name: 'Angelfish', target: '#Angelfish', distance: 6, caption: 'The same .anim clips as the tetras on another body: clips bind by path, so one rig swims many species.' },
  { name: 'Manta ray', target: 'Manta Ray', distance: 9, caption: 'Wing beats keyed with cubic splines; root motion carries the manta forward while its script banks it around the tank.' },
  { name: 'Pufferfish', target: 'Pufferfish', distance: 4.5, caption: 'Morph targets (blob.glb). When something big swims close, a puff trigger plays a clip that keys the mesh weights into spikes and swells the body.' },
  { name: 'Jellyfish', target: '#Jellies', distance: 7, caption: 'Each beat squashes the bell with a morph target, keys the glow light’s intensity (a field channel) and fires a pulse event that lifts the jelly.' },
  { name: 'Treasure chest', target: 'Treasure Chest', distance: 7, caption: 'A timeline clip: cubic lid keys, an active channel that shows the bubbles, the light’s intensity, labels, and an opened event that startles the tetras.' },
];

/**
 * The visitor's camera: a slow tour of the tank. 1–7 visit a creature, 0 the whole reef, A / D (or the arrows) orbit,
 * W / S zoom, T pauses or resumes the automatic tour.
 */
export default class Tour extends Script {
  /** Seconds at each stop of the automatic tour. */
  dwell = 14;
  /** Orbit speed, degrees per second. */
  orbitSpeed = 8;
  private stop = 0;
  private auto = true;
  private timer = 0;
  private angle = 30;
  private zoom = 1;
  private look: Vec3 = [0, 4, 0];
  private title: Text2D | null = null;
  private caption: Text2D | null = null;

  start(): void {
    this.title = this.find('Stop Title')?.getComponent(Text2D) ?? null;
    this.caption = this.find('Caption')?.getComponent(Text2D) ?? null;
    this.go(0);
  }

  /** The stop being shown. */
  get current(): string {
    return STOPS[this.stop].name;
  }

  go(stop: number): void {
    this.stop = stop;
    this.timer = 0;
    this.zoom = 1;
    if (this.title) this.title.text = (stop ? stop + '  ' : '') + STOPS[stop].name;
    if (this.caption) this.caption.text = STOPS[stop].caption;
  }

  private focus(stop: Stop): Vec3 {
    if (!stop.target) return [0, 4, 0];
    const named = this.find(stop.target.replace('#', ''));
    const objects: readonly GameObject[] = !named ? [] : stop.target.startsWith('#') ? named.children : [named];
    if (!objects.length) return [0, 4, 0];
    let sum: Vec3 = [0, 0, 0];
    for (const o of objects) sum = vec3.add(sum, o.transform.worldPosition);
    return vec3.scale(sum, 1 / objects.length);
  }

  update(dt: number): void {
    for (let i = 0; i < STOPS.length; i++) {
      if (input.pressed('Digit' + i, 'Numpad' + i)) {
        this.auto = false;
        this.go(i);
      }
    }
    if (input.pressed('KeyT')) this.auto = !this.auto;
    this.timer += dt;
    if (this.auto && this.timer > this.dwell) this.go((this.stop + 1) % STOPS.length);

    this.angle += (this.orbitSpeed + input.axis('horizontal') * 60) * dt;
    this.zoom = Math.min(2.5, Math.max(0.4, this.zoom * Math.exp(-input.axis('vertical') * dt)));
    const stop = STOPS[this.stop];
    // Ease toward the target; quickly when it's far (a new stop), so the camera doesn't lag behind a fast swimmer.
    const target = this.focus(stop);
    const far = vec3.distance(target, this.look);
    this.look = vec3.lerp(this.look, target, Math.min(1, dt * (1.5 + far * 0.3)));
    const a = (this.angle * Math.PI) / 180;
    const d = stop.distance * this.zoom;
    const want: Vec3 = [this.look[0] + Math.sin(a) * d, Math.max(0.8, this.look[1] + d * 0.3), this.look[2] + Math.cos(a) * d];
    this.transform.position = vec3.lerp(this.transform.position, want, Math.min(1, dt * 2));
    this.transform.rotation = quat.lookRotation(vec3.normalize(vec3.sub(this.look, this.transform.position)));
  }
}
`;

export const AQUARIUM_SCRIPTS: ScriptList = [
  ['Tour', TOUR_SCRIPT],
  ['Fish', FISH_SCRIPT],
  ['Manta', MANTA_SCRIPT],
  ['Squid', SQUID_SCRIPT],
  ['Puffer', PUFFER_SCRIPT],
  ['Jelly', JELLY_SCRIPT],
  ['Chest', CHEST_SCRIPT],
  ['Bubbles', BUBBLES_SCRIPT],
  ['RandomPhase', RANDOM_PHASE_SCRIPT],
];
