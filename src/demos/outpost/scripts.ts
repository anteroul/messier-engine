import type { ScriptList } from '../arcade/shared';

// Outpost's scripts (source strings, as they'd be written in the Scripts tab). tsc never sees them here:
// tests/unit/outpost.test.ts type-checks them against the script types and plays the game.
//
// Scripts can't import each other, so they find one another by type name and describe the part they use with an
// interface. Anything with a `damage(amount, from)` method can be shot: drones, barrels and the player.

const PLAYER_SCRIPT = `import { AudioSource, CharacterController, Script, Shape2D, Text2D, input, quat, type GameObject, type Vec3 } from 'messier';

/**
 * The player: mouse look (the pointer locks on the first click), WASD / arrows to walk, Shift to sprint, Space to
 * jump, and health that drones and barrels take away. The camera and the rifle ride on the "Head" child.
 */
export default class Player extends Script {
  /** Walking speed, m/s. */
  speed = 5;
  /** Speed while Shift is held, m/s. */
  sprint = 8;
  /** Jump speed, m/s. */
  jump = 5;
  gravity = 16;
  /** Degrees turned per pixel of mouse movement. */
  sensitivity = 0.12;
  maxHealth = 100;
  private _health = 100;
  private _yaw = 0;
  private _pitch = 0;
  private _vy = 0;
  private _hurt = 0;
  private _frozen = false;
  private cc: CharacterController | null = null;
  private head: GameObject | null = null;
  private healthText: Text2D | null = null;
  private flash: Shape2D | null = null;
  private hurtSound: AudioSource | null = null;
  private pickupSound: AudioSource | null = null;

  start(): void {
    this.cc = this.object.getComponent(CharacterController);
    this.head = this.object.find('Head');
    this.healthText = this.scene.findByName('Health')?.getComponent(Text2D) ?? null;
    this.flash = this.scene.findByName('Damage Flash')?.getComponent(Shape2D) ?? null;
    this.hurtSound = this.scene.findByName('Hurt Sound')?.getComponent(AudioSource) ?? null;
    this.pickupSound = this.scene.findByName('Pickup Sound')?.getComponent(AudioSource) ?? null;
    this._yaw = quat.toEulerDeg(this.transform.rotation)[1];
    this._health = this.maxHealth;
    input.lockPointer();
    this.showHealth();
  }

  get health(): number {
    return this._health;
  }

  get dead(): boolean {
    return this._health <= 0;
  }

  /** Whether the player can act: alive and the game not over. */
  get active(): boolean {
    return !this.dead && !this._frozen;
  }

  /** Stops the player (the game is over) and gives the mouse back. */
  freeze(): void {
    this._frozen = true;
    input.lockPointer(false);
  }

  /** Recoil: tips the view up. */
  kick(degrees: number): void {
    this._pitch = Math.min(85, this._pitch + degrees);
  }

  damage(amount: number, from: Vec3): void {
    if (!this.active || amount <= 0) return;
    this._health = Math.max(0, this._health - amount);
    this._hurt = Math.min(1, this._hurt + 0.35 + amount / 60);
    this.hurtSound?.playOneShot();
    if (this.dead) input.lockPointer(false);
    this.showHealth();
  }

  /** Restores health; false when there's nothing to restore (the medkit stays). */
  heal(amount: number): boolean {
    if (!this.active || this._health >= this.maxHealth) return false;
    this._health = Math.min(this.maxHealth, this._health + amount);
    this.pickupSound?.playOneShot();
    this.showHealth();
    return true;
  }

  update(dt: number): void {
    this._hurt = Math.max(0, this._hurt - dt * 1.5);
    if (this.flash) this.flash.fillColor = [0.75, 0.02, 0.02, this.dead ? 0.45 : this._hurt * 0.4];
    const cc = this.cc;
    if (!cc || !this.active) return;

    const [dx, dy] = input.mouseDelta;
    this._yaw -= dx * this.sensitivity;
    this._pitch = Math.max(-85, Math.min(85, this._pitch - dy * this.sensitivity));
    this.transform.setEulerDeg(0, this._yaw, 0);
    this.head?.transform.setEulerDeg(this._pitch, 0, 0);

    // Walk relative to where the player faces: local −Z is forward.
    const yaw = (this._yaw * Math.PI) / 180;
    const x = input.axis('horizontal'), z = input.axis('vertical');
    let mx = Math.cos(yaw) * x - Math.sin(yaw) * z;
    let mz = -Math.sin(yaw) * x - Math.cos(yaw) * z;
    const len = Math.hypot(mx, mz);
    const speed = input.isDown('ShiftLeft', 'ShiftRight') ? this.sprint : this.speed;
    if (len > 0) {
      mx = (mx / len) * speed * dt;
      mz = (mz / len) * speed * dt;
    }
    if (cc.isGrounded) this._vy = input.pressed('Space') ? this.jump : -1;
    else this._vy -= this.gravity * dt;
    cc.move([mx, this._vy * dt, mz]);
    if (this.transform.position[1] < -10) this.damage(this._health, this.transform.position);
  }

  private showHealth(): void {
    if (!this.healthText) return;
    this.healthText.text = '+ ' + Math.ceil(this._health);
    this.healthText.color = this._health > 30 ? [0.85, 1, 0.9, 1] : [1, 0.3, 0.25, 1];
  }
}
`;

const RIFLE_SCRIPT = `import { AudioSource, GameObject, Light, Script, Shape2D, Text2D, input, vec3, type Vec3 } from 'messier';

interface PlayerApi { active: boolean; kick(degrees: number): void }
interface Damageable { damage(amount: number, from: Vec3): void }

/**
 * The rifle, held in front of the camera: hold the left mouse button to fire, R to reload. Each shot is a ray from
 * the camera through the crosshair (scene.physics.raycast): it damages what it hits, or shoves a loose body.
 */
export default class Rifle extends Script {
  /** Shots per second. */
  fireRate = 9;
  damage = 20;
  magazine = 30;
  /** Rounds carried besides the magazine. */
  reserve = 90;
  reloadTime = 1.3;
  range = 80;
  /** Speed given to a loose body that's hit, times 1 / its mass. */
  push = 40;
  private _ammo = 0;
  private _reserve = 0;
  private _cooldown = 0;
  private _reload = 0;
  private _kick = 0;
  private _flash = 0;
  private _marker = 0;
  private _shots = 0;
  private _hits = 0;
  private _rest: Vec3 = [0, 0, 0];
  private player: GameObject | null = null;
  private api: PlayerApi | null = null;
  private head: GameObject | null = null;
  private light: Light | null = null;
  private ammoText: Text2D | null = null;
  private crosshair: Shape2D[] = [];
  private sounds = new Map<string, AudioSource>();

  start(): void {
    this.head = this.object.parent;
    this.player = this.head?.parent ?? null;
    this.api = (this.player?.behaviours.find((b) => (b as Script).typeName === 'Player') ?? null) as unknown as PlayerApi | null;
    this.light = this.object.find('Rifle Muzzle/Muzzle Flash')?.light ?? null;
    this.ammoText = this.scene.findByName('Ammo')?.getComponent(Text2D) ?? null;
    this.crosshair = (this.scene.findByName('Crosshair')?.children ?? []).map((c) => c.getComponent(Shape2D)!).filter((s) => s);
    for (const name of ['Shot Sound', 'Empty Sound', 'Reload Sound', 'Hit Sound']) {
      const s = this.scene.findByName(name)?.getComponent(AudioSource);
      if (s) this.sounds.set(name, s);
    }
    this._rest = vec3.clone(this.transform.position);
    this._ammo = this.magazine;
    this._reserve = this.reserve;
    this.showAmmo();
  }

  get ammo(): number {
    return this._ammo;
  }

  get shots(): number {
    return this._shots;
  }

  get hits(): number {
    return this._hits;
  }

  /** Adds rounds to the reserve; false when it's full (the ammo box stays). */
  addAmmo(rounds: number): boolean {
    if (this._reserve >= this.reserve * 2) return false;
    this._reserve = Math.min(this.reserve * 2, this._reserve + rounds);
    this.showAmmo();
    return true;
  }

  update(dt: number): void {
    this._cooldown -= dt;
    this._flash = Math.max(0, this._flash - dt * 25);
    this._marker = Math.max(0, this._marker - dt * 5);
    this._kick = Math.max(0, this._kick - dt * 10);
    if (this.light) this.light.intensity = this._flash * 6;
    for (const c of this.crosshair) c.fillColor = this._marker > 0 ? [1, 0.3, 0.2, 1] : [1, 1, 1, 0.85];

    const active = this.api?.active ?? true;
    if (active) {
      if (this._reload > 0) {
        this._reload -= dt;
        if (this._reload <= 0) {
          const take = Math.min(this.magazine - this._ammo, this._reserve);
          this._ammo += take;
          this._reserve -= take;
          this.showAmmo();
        }
      } else if (input.pressed('KeyR') && this._ammo < this.magazine && this._reserve > 0) this.startReload();
      else if (input.isDown('MouseLeft') && this._cooldown <= 0) {
        if (this._ammo > 0) this.fire();
        else if (input.pressed('MouseLeft')) {
          this.play('Empty Sound');
          if (this._reserve > 0) this.startReload();
        }
      }
    }
    // The view model: kicks back when it fires, dips while reloading.
    const dip = this._reload > 0 ? Math.sin((this._reload / this.reloadTime) * Math.PI) : 0;
    this.transform.position = [this._rest[0], this._rest[1] - dip * 0.12, this._rest[2] + this._kick * 0.05];
    this.transform.setEulerDeg(this._kick * 4 - dip * 25, 0, dip * 15);
  }

  private startReload(): void {
    this._reload = this.reloadTime;
    this.play('Reload Sound');
    if (this.ammoText) this.ammoText.text = 'RELOADING';
  }

  private fire(): void {
    const head = this.head;
    if (!head) return;
    this._ammo--;
    this._shots++;
    this._cooldown = 1 / this.fireRate;
    this._kick = 1;
    this._flash = 1;
    this.api?.kick(0.6);
    this.play('Shot Sound');
    this.showAmmo();

    const origin = head.worldPosition();
    const spread = 0.006;
    const dir = vec3.normalize(vec3.add(head.transform.forward, [(Math.random() - 0.5) * spread, (Math.random() - 0.5) * spread, (Math.random() - 0.5) * spread]));
    const hit = this.scene.physics.raycast(origin, dir, { maxDistance: this.range, ignore: this.player });
    if (!hit) return;
    const spark = this.scene.instantiate('Impact');
    if (spark) spark.transform.position = vec3.addScaled(hit.point, hit.normal, 0.03);
    const target = damageable(hit.gameObject);
    if (target) {
      target.damage(this.damage, origin);
      this._hits++;
      this._marker = 1;
      this.play('Hit Sound');
    } else if (hit.rigidBody && hit.rigidBody.type === 'dynamic') {
      const rb = hit.rigidBody;
      rb.velocity = vec3.addScaled(rb.velocity, dir, this.push / Math.max(1, rb.mass));
    }
  }

  private showAmmo(): void {
    if (this.ammoText) this.ammoText.text = this._ammo + ' / ' + this._reserve;
  }

  private play(name: string): void {
    this.sounds.get(name)?.playOneShot();
  }
}

/** The first behaviour with a damage() method on the object or above it. */
function damageable(o: GameObject | null): Damageable | null {
  for (; o; o = o.parent) {
    for (const b of o.behaviours) if (typeof (b as unknown as Damageable).damage === 'function') return b as unknown as Damageable;
  }
  return null;
}
`;

const DRONE_SCRIPT = `import { AudioSource, GameObject, Script, vec3, type Vec3 } from 'messier';

interface BoltApi { launch(speed: number, damage: number, shooter: GameObject): void }

/**
 * A hover drone: rises from its pad, keeps its distance from the player above the walls, strafes, and fires bolts
 * (instances of the Bolt prefab) while it can see the player. Shot down, it leaves an Explosion behind.
 */
export default class Drone extends Script {
  health = 60;
  /** Flying speed, m/s. */
  speed = 3.5;
  /** Cruising height, m. */
  altitude = 4;
  /** The distance it tries to keep from the player, m. */
  distance = 10;
  range = 24;
  /** Bolts per second. */
  fireRate = 0.7;
  boltSpeed = 15;
  boltDamage = 10;
  private _hp = 0;
  private _t = 0;
  private _cooldown = 0;
  private _strafe = 1;
  private _hurt = 0;
  private _velocity: Vec3 = [0, 0, 0];
  private player: GameObject | null = null;
  private rotors: GameObject[] = [];
  private eye: GameObject | null = null;
  private muzzle: GameObject | null = null;
  private shot: AudioSource | null = null;

  awake(): void {
    // In awake, so the drones of the scene are counted before any update.
    this.object.addToGroup('drones');
  }

  start(): void {
    this._hp = this.health;
    this._t = Math.random() * 10;
    this._cooldown = 1.5 + Math.random() * 1.5;
    this._strafe = Math.random() < 0.5 ? -1 : 1;
    this.player = this.scene.findByName('Player');
    this.rotors = ['Drone Rotor L', 'Drone Rotor R'].map((n) => this.object.find(n)).filter((o): o is GameObject => !!o);
    this.eye = this.object.find('Drone Eye');
    this.muzzle = this.object.find('Drone Muzzle');
    this.shot = this.object.find('Drone Shot')?.getComponent(AudioSource) ?? null;
  }

  get alive(): boolean {
    return this._hp > 0;
  }

  damage(amount: number, from: Vec3): void {
    if (this._hp <= 0) return;
    this._hp -= amount;
    this._hurt = 1;
    // A hit knocks it away from the shooter.
    const away = vec3.normalize(vec3.sub(this.transform.position, from));
    this._velocity = vec3.addScaled(this._velocity, away, 2);
    if (this._hp <= 0) this.die();
  }

  update(dt: number): void {
    this._t += dt;
    for (const [i, r] of this.rotors.entries()) r.transform.setEulerDeg(0, this._t * (i ? 1500 : -1500), 0);
    this._hurt = Math.max(0, this._hurt - dt * 4);
    if (this.eye) {
      const s = 1 + this._hurt * 0.8;
      this.eye.transform.scale = [s, s, s];
    }
    const player = this.player;
    if (!player) return;
    const p = this.transform.position;
    const target = vec3.add(player.worldPosition(), [0, 1.5, 0]);
    const flat: Vec3 = [target[0] - p[0], 0, target[2] - p[2]];
    const d = Math.max(0.01, vec3.length(flat));
    const toward = vec3.scale(flat, 1 / d);

    // Steering: hold the distance, circle the player, keep the height, stay apart from the other drones.
    const rising = p[1] < this.altitude - 0.6;
    let want: Vec3 = [0, (this.altitude + Math.sin(this._t * 1.3) * 0.4 - p[1]) * 2, 0];
    if (!rising) {
      const close = d > this.distance + 2 ? 1 : d < this.distance - 2 ? -1 : 0;
      want = vec3.add(want, vec3.scale(toward, close * this.speed));
      want = vec3.add(want, vec3.scale([-toward[2], 0, toward[0]], this._strafe * this.speed * 0.6));
      if (Math.sin(this._t * 0.37) > 0.97) this._strafe = -this._strafe;
    }
    for (const other of this.scene.getGroup('drones')) {
      if (other === this.object) continue;
      const apart = vec3.sub(p, other.transform.position);
      const gap = vec3.length(apart);
      if (gap < 3 && gap > 1e-3) want = vec3.addScaled(want, apart, (3 - gap) * 2 / gap);
    }
    // Inside the yard's walls.
    for (const k of [0, 2]) if (Math.abs(p[k]) > 17) want[k] -= Math.sign(p[k]) * this.speed;
    this._velocity = vec3.lerp(this._velocity, want, Math.min(1, dt * 2));
    this.transform.position = vec3.addScaled(p, this._velocity, dt);
    this.transform.lookAt(target);

    this._cooldown -= dt;
    if (!rising && this._cooldown <= 0 && d < this.range && this.sees(player, target)) this.fire(target);
  }

  /** Whether nothing stands between the muzzle and the player. */
  private sees(player: GameObject, target: Vec3): boolean {
    const from = this.muzzle?.worldPosition() ?? this.transform.position;
    const hit = this.scene.physics.raycast(from, vec3.sub(target, from), { maxDistance: this.range + 2, ignore: this.object });
    for (let o: GameObject | null = hit?.gameObject ?? null; o; o = o.parent) if (o === player) return true;
    return false;
  }

  private fire(target: Vec3): void {
    this._cooldown = (1 / this.fireRate) * (0.7 + Math.random() * 0.6);
    const from = this.muzzle?.worldPosition() ?? this.transform.position;
    const aim = vec3.add(target, [(Math.random() - 0.5) * 0.8, (Math.random() - 0.5) * 0.6, (Math.random() - 0.5) * 0.8]);
    const bolt = this.scene.instantiate('Bolt');
    if (!bolt) return;
    bolt.transform.position = from;
    bolt.transform.lookAt(aim);
    const api = bolt.behaviours.find((b) => (b as Script).typeName === 'Bolt') as unknown as BoltApi | undefined;
    api?.launch(this.boltSpeed, this.boltDamage, this.object);
    this.shot?.playOneShot();
  }

  private die(): void {
    this.object.removeFromGroup('drones');
    const boom = this.scene.instantiate('Explosion');
    if (boom) boom.transform.position = vec3.clone(this.transform.position);
    GameObject.destroy(this.object);
  }
}
`;

const BOLT_SCRIPT = `import { GameObject, Script, vec3, type Vec3 } from 'messier';

interface Damageable { damage(amount: number, from: Vec3): void }

/** A drone's bolt: flies straight along its forward axis and hurts what it hits (not other drones). */
export default class Bolt extends Script {
  speed = 15;
  damage = 10;
  /** Seconds before it fizzles out. */
  life = 4;
  private _t = 0;
  private shooter: GameObject | null = null;

  launch(speed: number, damage: number, shooter: GameObject): void {
    this.speed = speed;
    this.damage = damage;
    this.shooter = shooter;
  }

  update(dt: number): void {
    this._t += dt;
    if (this._t > this.life) {
      GameObject.destroy(this.object);
      return;
    }
    const p = this.transform.position;
    const dir = this.transform.forward;
    const step = this.speed * dt;
    const hit = this.scene.physics.raycast(p, dir, { maxDistance: step, ignore: this.shooter });
    if (!hit) {
      this.transform.position = vec3.addScaled(p, dir, step);
      return;
    }
    for (let o: GameObject | null = hit.gameObject; o; o = o.parent) {
      const b = o.behaviours.find((s) => typeof (s as unknown as Damageable).damage === 'function' && (s as Script).typeName !== 'Drone');
      if (b) {
        (b as unknown as Damageable).damage(this.damage, p);
        break;
      }
    }
    const spark = this.scene.instantiate('Impact');
    if (spark) spark.transform.position = hit.point;
    GameObject.destroy(this.object);
  }
}
`;

const BARREL_SCRIPT = `import { GameObject, RigidBody, Script, vec3, type Vec3 } from 'messier';

interface Damageable { damage(amount: number, from: Vec3): void }

/** An explosive barrel: a few hits set it off, hurting drones, the player and other barrels nearby, and shoving crates. */
export default class Barrel extends Script {
  health = 25;
  /** How far the blast reaches, m. */
  radius = 5;
  /** Damage at the center, falling off to 0 at the radius. */
  blast = 120;
  /** Speed given to loose bodies at the center, m/s. */
  push = 9;
  private _hp = 0;
  private _fuse = -1;

  start(): void {
    this._hp = this.health;
  }

  damage(amount: number, from: Vec3): void {
    if (this._hp <= 0) return;
    this._hp -= amount;
    // A short fuse, so a chain of barrels goes off one after the other.
    if (this._hp <= 0) this._fuse = 0.15;
  }

  update(dt: number): void {
    if (this._fuse < 0) return;
    this._fuse -= dt;
    if (this._fuse <= 0) this.explode();
  }

  private explode(): void {
    this._fuse = -1;
    const center = vec3.add(this.transform.worldPosition, [0, 0.6, 0]);
    const boom = this.scene.instantiate('Explosion');
    if (boom) {
      boom.transform.position = center;
      boom.transform.scale = [1.6, 1.6, 1.6];
    }
    // A copy: drones shot down leave the list at once.
    for (const s of [...this.scene.query(Script)]) {
      const target = s as unknown as Damageable;
      if (s === (this as Script) || typeof target.damage !== 'function') continue;
      // The player's position is its feet: aim at its middle.
      const at = vec3.add(s.object.worldPosition(), [0, s.typeName === 'Player' ? 0.9 : 0, 0]);
      const d = vec3.distance(at, center);
      if (d < this.radius) target.damage(this.blast * (1 - d / this.radius), center);
    }
    for (const rb of this.scene.query(RigidBody)) {
      if (rb.type !== 'dynamic' || rb.gameObject === this.object) continue;
      const away = vec3.sub(rb.gameObject.worldPosition(), center);
      const d = vec3.length(away);
      if (d >= this.radius) continue;
      const dir = vec3.normalize(vec3.add(away, [0, d * 0.5 + 0.3, 0]));
      rb.velocity = vec3.addScaled(rb.velocity, dir, this.push * (1 - d / this.radius));
    }
    GameObject.destroy(this.object);
  }
}
`;

const PICKUP_SCRIPT = `import { GameObject, Script } from 'messier';

interface PlayerApi { heal(amount: number): boolean }
interface RifleApi { addAmmo(rounds: number): boolean }

/**
 * A medkit or an ammo box: its "Spinner" child turns and bobs (the trigger itself stays still), and it's used up when
 * the player walks into it and needs it.
 */
export default class Pickup extends Script {
  health = 0;
  ammo = 0;
  /** Degrees per second. */
  spin = 90;
  private _t = 0;
  private spinner: GameObject | null = null;

  start(): void {
    this.spinner = this.object.find('Spinner');
    this._t = this.transform.position[0];
  }

  update(dt: number): void {
    this._t += dt;
    if (!this.spinner) return;
    this.spinner.transform.setEulerDeg(0, this._t * this.spin, 0);
    this.spinner.transform.position = [0, 0.15 + Math.sin(this._t * 2.5) * 0.08, 0];
  }

  onTriggerEnter(other: GameObject): void {
    const player = other.behaviours.find((b) => (b as Script).typeName === 'Player') as unknown as PlayerApi | undefined;
    if (!player) return;
    const rifle = this.scene.query(Script).find((s) => s.typeName === 'Rifle') as unknown as RifleApi | undefined;
    let used = false;
    if (this.health > 0) used = player.heal(this.health) || used;
    if (this.ammo > 0 && rifle) used = rifle.addAmmo(this.ammo) || used;
    if (used) GameObject.destroy(this.object);
  }
}
`;

const FX_SCRIPT = `import { AudioSource, GameObject, Script, audio } from 'messier';

/**
 * A short-lived effect (Explosion, Impact): grows, fades its light and removes itself. Its sound, if it has one, is
 * played through audio.play() so it outlives the object.
 */
export default class Fx extends Script {
  /** Seconds. */
  life = 0.5;
  /** How much it grows over its life (1 = doubles). */
  grow = 1.5;
  private _t = 0;
  private _scale = 1;
  private _light = 0;

  start(): void {
    this._scale = this.transform.scale[0];
    this._light = this.object.light?.intensity ?? 0;
    const sound = this.object.getComponent(AudioSource);
    if (sound?.clip) audio.play(sound.clip, { position: this.transform.worldPosition, volume: sound.volume });
  }

  update(dt: number): void {
    this._t += dt;
    const k = Math.min(1, this._t / this.life);
    const s = this._scale * (1 + this.grow * k) * (1 - k * k * 0.9);
    this.transform.scale = [s, s, s];
    if (this.object.light) this.object.light.intensity = this._light * (1 - k) * (1 - k);
    if (k >= 1) GameObject.destroy(this.object);
  }
}
`;

const OUTPOST_SCRIPT = `import { AudioSource, Script, Shape2D, Text2D, input, sceneManager, vec3, type GameObject } from 'messier';

interface PlayerApi { dead: boolean; freeze(): void }
interface RifleApi { shots: number; hits: number }

/** Each wave's drones, by prefab: Heavy Drone is a variant of Drone (the same drone, tougher and bigger). */
const WAVES = [
  ['Drone', 'Drone', 'Drone'],
  ['Drone', 'Drone', 'Drone', 'Heavy Drone'],
  ['Drone', 'Drone', 'Heavy Drone', 'Drone', 'Heavy Drone', 'Drone'],
];

/**
 * The game: three waves of drones. The first wave is placed in the scene; the others are instantiated from the
 * prefabs on the drone pads. Clearing the last wave wins; running out of health loses. R plays again.
 */
export default class Outpost extends Script {
  /** Seconds between waves. */
  breather = 4;
  private _wave = 1;
  private _state: 'fight' | 'break' | 'won' | 'lost' = 'fight';
  private _timer = 0;
  private _time = 0;
  private _spawned = 0;
  private _announce = 3;
  private player: PlayerApi | null = null;
  private rifle: RifleApi | null = null;
  private title: Text2D | null = null;
  private subtitle: Text2D | null = null;
  private status: Text2D | null = null;
  private backdrop: Shape2D | null = null;
  private pads: GameObject[] = [];

  start(): void {
    const scripts = this.scene.query(Script);
    this.player = (scripts.find((s) => s.typeName === 'Player') ?? null) as unknown as PlayerApi | null;
    this.rifle = (scripts.find((s) => s.typeName === 'Rifle') ?? null) as unknown as RifleApi | null;
    this._spawned = scripts.filter((s) => s.typeName === 'Drone').length;
    this.title = this.scene.findByName('Title')?.getComponent(Text2D) ?? null;
    this.subtitle = this.scene.findByName('Subtitle')?.getComponent(Text2D) ?? null;
    this.status = this.scene.findByName('Wave')?.getComponent(Text2D) ?? null;
    this.backdrop = this.scene.findByName('Backdrop')?.getComponent(Shape2D) ?? null;
    this.pads = this.scene.findByName('Drone Pads')?.children.slice() ?? [];
    this.say('WAVE 1', 'Click to take aim, then shoot down the drones', [1, 0.85, 0.4, 1]);
  }

  get state(): string {
    return this._state;
  }

  get wave(): number {
    return this._wave;
  }

  /** Drones shot down so far. */
  get kills(): number {
    return this._spawned - this.scene.getGroup('drones').length;
  }

  update(dt: number): void {
    const over = this._state === 'won' || this._state === 'lost';
    if (over) {
      if (input.pressed('KeyR')) void sceneManager.loadScene(sceneManager.activeSceneIndex);
      return;
    }
    this._time += dt;
    const alive = this.scene.getGroup('drones').length;
    if (this.status) this.status.text = 'Wave ' + this._wave + ' / ' + WAVES.length + '    Drones ' + alive;
    if (this._announce > 0) {
      this._announce -= dt;
      if (this._announce <= 0) this.say('', '');
    }
    if (this.player?.dead) {
      this.lose();
      return;
    }
    if (this._state === 'fight' && alive === 0 && this._spawned > 0) {
      if (this._wave >= WAVES.length) {
        this.win();
        return;
      }
      this._state = 'break';
      this._timer = this.breather;
      this.play('Clear Sound');
    }
    if (this._state === 'break') {
      this._timer -= dt;
      this.say('WAVE ' + this._wave + ' CLEARED', 'Next wave in ' + Math.max(1, Math.ceil(this._timer)), [0.5, 1, 0.6, 1], 0.1);
      if (this._timer <= 0) {
        this._wave++;
        this._state = 'fight';
        this.spawn(WAVES[this._wave - 1]);
        this.say('WAVE ' + this._wave, this._wave === WAVES.length ? 'The last one. Heavy drones take more hits.' : 'Heavy drone incoming', [1, 0.85, 0.4, 1]);
      }
    }
  }

  private spawn(kinds: string[]): void {
    kinds.forEach((kind, i) => {
      const pad = this.pads[i % this.pads.length];
      const drone = this.scene.instantiate(kind);
      if (!drone || !pad) return;
      const lift = Math.floor(i / this.pads.length) * 1.5;
      drone.transform.position = vec3.add(pad.transform.position, [0, 0.6 + lift, 0]);
      this._spawned++;
    });
  }

  private win(): void {
    this._state = 'won';
    this.player?.freeze();
    const s = Math.floor(this._time);
    const time = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    this.say('OUTPOST SECURED', 'All ' + WAVES.length + ' waves cleared in ' + time + '\\n' + this.stats() + '\\n\\nR: play again', [0.45, 1, 0.55, 1], 0);
    this.play('Win Sound');
  }

  private lose(): void {
    this._state = 'lost';
    this.player?.freeze();
    this.say('YOU WERE SHOT DOWN', 'Fell in wave ' + this._wave + ' of ' + WAVES.length + '\\n' + this.stats() + '\\n\\nR: try again', [1, 0.3, 0.25, 1], 0);
    this.play('Lose Sound');
  }

  private stats(): string {
    const shots = this.rifle?.shots ?? 0;
    const accuracy = shots > 0 ? Math.round(((this.rifle?.hits ?? 0) / shots) * 100) : 0;
    return 'Drones destroyed ' + this.kills + '    Accuracy ' + accuracy + '%';
  }

  /** Shows a centered title and subtitle for hold seconds (0: until replaced). */
  private say(title: string, subtitle: string, color: [number, number, number, number] = [1, 1, 1, 1], hold = 3): void {
    if (this.title) {
      this.title.text = title;
      this.title.color = color;
    }
    if (this.subtitle) this.subtitle.text = subtitle;
    this._announce = hold;
    // The end screens dim the view and drop the crosshair, which would cross the text.
    const over = this._state === 'won' || this._state === 'lost';
    if (this.backdrop) this.backdrop.fillColor = [0, 0, 0, over ? 0.55 : 0];
    this.scene.findByName('Crosshair')?.setActive(!over);
  }

  private play(name: string): void {
    this.scene.findByName(name)?.getComponent(AudioSource)?.playOneShot();
  }
}
`;

export const OUTPOST_SCRIPTS: ScriptList = [
  ['Outpost', OUTPOST_SCRIPT],
  ['Player', PLAYER_SCRIPT],
  ['Rifle', RIFLE_SCRIPT],
  ['Drone', DRONE_SCRIPT],
  ['Bolt', BOLT_SCRIPT],
  ['Barrel', BARREL_SCRIPT],
  ['Pickup', PICKUP_SCRIPT],
  ['Fx', FX_SCRIPT],
];
