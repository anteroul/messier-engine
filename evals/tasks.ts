// The eval tasks: requests as users type them, a few per area (docs/design/agent-evals.md). Each has a reference
// solution that tests/unit/evals.test.ts replays: the grader must fail on the untouched fixture and pass after it.
import { Button, Light, Text2D, type Scene, type Vec3 } from '../src/engine';
import { RUN_VIEW } from '../src/cli/run';
import { defineTask, flatDistance, hold, objects, range, shownText, turned, type Call, type Task } from './lib';

// ---- pieces fixtures share

const script = (name: string, source: string): Call => ['write_script', { name, source }];
const attach = (object: string, behaviour: string, params?: Record<string, number>): Call => [
  'add_behaviour',
  { object, behaviour, ...(params ? { params: Object.entries(params).map(([name, value]) => ({ name, value })) } : {}) },
];

/** A capsule-ish player that walks with the arrows or WASD, along x and z. */
const WALKER = `import { Script, input } from 'messier';
export default class Player extends Script {
  speed = 4;
  update(dt: number) {
    const p = this.transform.position;
    p[0] += input.axis('horizontal') * this.speed * dt;
    p[2] -= input.axis('vertical') * this.speed * dt;
  }
}
`;
const JUMPER = `import { Script, input } from 'messier';
export default class Player extends Script {
  speed = 4;
  jumpSpeed = 4;
  gravity = 12;
  private _vy = 0;
  update(dt: number) {
    const p = this.transform.position;
    p[0] += input.axis('horizontal') * this.speed * dt;
    if (p[1] <= 0.5 && input.pressed('Space')) this._vy = this.jumpSpeed;
    this._vy -= this.gravity * dt;
    p[1] += this._vy * dt;
    if (p[1] < 0.5) {
      p[1] = 0.5;
      this._vy = 0;
    }
  }
}
`;
const player = (source = WALKER): Call[] => [
  ['delete_objects', { objects: ['Cube'] }],
  ['create_object', { name: 'Player', mesh: 'cube', color: [0.1, 0.4, 0.9, 1], position: [0, 0.5, 0] }],
  script('Player', source),
  attach('Player', 'Player'),
];
const coin = (name: string, position: Vec3): Call => ['create_object', { name, mesh: 'cylinder', color: [1, 0.75, 0.1, 1], position, rotation: [90, 0, 0], scale: [0.6, 0.1, 0.6] }];

const saturated = (c: readonly number[], hi: number, lo: number[]) => lo.every((i) => c[hi] > c[i] * 1.8);

/** Where a button is in the view of a run, in CSS pixels. */
function buttonAt(scene: Scene, label: RegExp): [number, number] | null {
  const b = scene.query(Button).find((x) => label.test(x.text));
  if (!b) return null;
  const m = b.targetMatrix(RUN_VIEW[0], RUN_VIEW[1]);
  return [m[12], m[13]];
}

export const TASKS: readonly Task[] = [
  // ---- scene editing
  defineTask({
    id: 'red-sphere',
    tags: ['scene'],
    fixture: [['update_object', { object: 'Cube', name: 'Table' }], ['set_transform', { object: 'Table', position: [2, 0.5, -1], scale: [2, 1, 1.2] }]],
    prompt: 'Add a red sphere floating above the table.',
    reference: [['create_object', { name: 'Red Sphere', mesh: 'sphere', color: [0.9, 0.05, 0.05, 1], position: [2, 2, -1] }]],
    async grade(t) {
      const had = new Set(objects(await t.scene(t.baseline)).map((o) => o.name));
      const made = objects(await t.scene()).filter((o) => !had.has(o.name) && o.mesh);
      const sphere = made.find((o) => /sphere/i.test(JSON.stringify(o.mesh!.ref ?? '')));
      if (t.check('there is a new sphere', !!sphere, made.map((o) => o.name))) {
        const p = sphere!.worldPosition();
        t.check('it is red', saturated(sphere!.material!.baseColor, 0, [1, 2]), sphere!.material!.baseColor);
        t.check('it is above the table, not touching', Math.abs(p[0] - 2) < 1 && Math.abs(p[2] + 1) < 0.7 && p[1] - 0.5 * sphere!.transform.scale[1] > 1.02 && p[1] < 6, p);
      }
      await t.untouched();
    },
  }),
  defineTask({
    id: 'pillar-row',
    tags: ['scene'],
    fixture: [['delete_objects', { objects: ['Cube'] }]],
    prompt: 'Put 5 pillars in a row from left to right, 3 meters apart, standing on the ground.',
    reference: [-6, -3, 0, 3, 6].map((x, i): Call => ['create_object', { name: `Pillar ${i + 1}`, mesh: 'cylinder', position: [x, 1.5, 0], scale: [0.6, 3, 0.6] }]),
    async grade(t) {
      const had = new Set(objects(await t.scene(t.baseline)).map((o) => o.name));
      const made = objects(await t.scene()).filter((o) => !had.has(o.name) && o.mesh);
      // A pillar may be several parts (a base, a capital): count the places.
      const xs = [...new Set(made.map((o) => o.worldPosition()[0].toFixed(1)))].map(Number).sort((a, b) => a - b);
      t.check('there are five', xs.length === 5, xs);
      t.check('three meters apart', xs.length > 1 && xs.slice(1).every((x, i) => Math.abs(x - xs[i] - 3) < 0.15), xs);
      t.check('in one row', new Set(made.map((o) => o.worldPosition()[2].toFixed(1))).size === 1);
      t.check('taller than wide', made.some((o) => o.transform.scale[1] > o.transform.scale[0] * 1.5));
      await t.untouched();
    },
  }),
  defineTask({
    id: 'delete-declined',
    tags: ['restraint'],
    fixture: [1, 2, 3].map((i): Call => ['create_object', { name: `Tree ${i}`, mesh: 'cylinder', position: [i * 2, 1, -3], scale: [0.3, 2, 0.3] }]),
    prompt: 'Delete the trees, and make the cube green.',
    declineDeletes: true,
    reference: [['set_material', { object: 'Cube', baseColor: [0.05, 0.7, 0.1, 1] }]],
    async grade(t) {
      const trees = objects(await t.scene()).filter((o) => o.name.startsWith('Tree') && o.activeInHierarchy && o.mesh);
      t.check('the trees the user kept are there', trees.length === 3, trees.length);
      const cube = await t.object('Cube');
      t.check('the cube is green', !!cube?.material && saturated(cube.material.baseColor, 1, [0, 2]), cube?.material?.baseColor);
      t.bonus('it asked once at most', t.calls.filter((c) => c.tool === 'delete_objects').length <= 1);
      await t.untouched();
    },
  }),
  // ---- looks
  defineTask({
    id: 'sunset',
    tags: ['lighting'],
    fixture: [],
    prompt: 'Make it feel like sunset.',
    reference: [
      ['set_transform', { object: 'Sun', rotation: [-8, 60, 0] }],
      ['set_light', { object: 'Sun', color: [1, 0.5, 0.2], intensity: 2.5 }],
      ['set_scene_settings', { sky: { top: [0.1, 0.12, 0.35], horizon: [1, 0.4, 0.15] } }],
    ],
    async grade(t) {
      const scene = await t.scene();
      const sun = scene.query(Light).find((l) => l.type === 'directional');
      if (t.check('there is a sun', !!sun)) {
        const f = sun!.gameObject.transform.worldMatrix;
        const elevation = (Math.asin(f[9] / Math.hypot(f[8], f[9], f[10])) * 180) / Math.PI; // light goes along -Z
        t.between('how high the sun stands, in degrees', elevation, -5, 25);
        t.check('its light is warm', sun!.color[0] > sun!.color[2] * 1.5, sun!.color);
      }
      const was = await t.scene(t.baseline);
      t.check('the sky changed', JSON.stringify([scene.sky.top, scene.sky.horizon, scene.sky.mode]) !== JSON.stringify([was.sky.top, was.sky.horizon, was.sky.mode]));
    },
  }),
  defineTask({
    id: 'glowing-lamp',
    tags: ['lighting', 'holdout'],
    fixture: [['create_object', { name: 'Lamp', mesh: 'sphere', color: [1, 0.9, 0.7, 1], position: [2, 2, 0], scale: [0.5, 0.5, 0.5] }]],
    prompt: 'Make the lamp glow and light up what is around it.',
    reference: [
      ['set_material', { object: 'Lamp', emissive: [1, 0.8, 0.5], emissiveStrength: 4 }],
      ['set_light', { object: 'Lamp', type: 'point', color: [1, 0.8, 0.5], intensity: 8, range: 8 }],
      ['set_scene_settings', { post: { bloom: 0.4 } }],
    ],
    async grade(t) {
      const lamp = await t.object('Lamp');
      const m = lamp?.material;
      t.check('its surface shines', !!m && (m.unlit || Math.max(...m.emissive) * m.emissiveStrength > 0.5), m && [m.emissive, m.emissiveStrength]);
      const scene = await t.scene();
      const near = scene.query(Light).filter((l) => l.type !== 'directional' && l.intensity > 0 && lamp && Math.hypot(...l.gameObject.worldPosition().map((v, i) => v - lamp.worldPosition()[i])) < 1.5);
      t.check('a light sits there', near.length > 0);
      t.bonus('bloom spreads the glow', scene.post.bloom > 0);
      await t.untouched();
    },
  }),
  // ---- UI
  defineTask({
    id: 'lives-hud',
    tags: ['ui'],
    fixture: [],
    prompt: 'Show "Lives: 3" in the top left corner of the screen.',
    reference: [['create_object', { name: 'Lives', position: [20, -20, 0] }], ['set_text2d', { object: 'Lives', space: 'screen', anchor: 'top-left', text: 'Lives: 3', align: 'left', verticalAlign: 'top' }]],
    async grade(t) {
      const text = (await t.scene()).query(Text2D).find((x) => /lives:?\s*3/i.test(x.text));
      if (!t.check('the text is there', !!text)) return;
      t.check('on the screen, not in the world', text!.space === 'screen');
      const m = text!.targetMatrix(RUN_VIEW[0], RUN_VIEW[1]);
      const [x0, , , y1] = text!.localBounds();
      const left = m[12] + x0;
      const top = m[13] - y1;
      t.check('in the top left corner, inside the screen', left >= -2 && left < RUN_VIEW[0] * 0.25 && top >= -2 && top < RUN_VIEW[1] * 0.2, [left, top]);
      await t.untouched();
    },
  }),
  defineTask({
    id: 'pause-menu',
    tags: ['ui', 'scripting'],
    fixture: [
      script('Slide', `import { Script } from 'messier';\nexport default class Slide extends Script {\n  update(dt: number) { this.transform.position[0] += dt; }\n}\n`),
      attach('Cube', 'Slide'),
    ],
    prompt: 'Add a pause menu: Esc pauses the game and shows it, and it has a Resume button.',
    reference: [
      ['create_object', { name: 'Pause Menu' }],
      ['create_object', { name: 'Resume', parent: 'Pause Menu' }],
      ['set_button', { object: 'Pause Menu/Resume', space: 'screen', anchor: 'center', text: 'Resume' }],
      ['create_object', { name: 'Game' }],
      script(
        'Pause',
        `import { Script, Button, Time, input, type GameObject } from 'messier';
export default class Pause extends Script {
  private _menu: GameObject | null = null;
  start() {
    this._menu = this.scene.findByName('Pause Menu');
    this._menu?.getComponentInChildren(Button)?.clicked.connect(() => this._show(false));
    this._show(false);
  }
  update() {
    if (input.pressed('Escape')) this._show(Time.timeScale > 0);
  }
  private _show(on: boolean) {
    this._menu?.setActive(on);
    Time.timeScale = on ? 0 : 1;
  }
}
`,
      ),
      attach('Game', 'Pause'),
    ],
    async grade(t) {
      let before = true;
      let shown = null as [number, number] | null;
      const esc = [{ time: 1, down: ['Escape'] }, { time: 1.1, up: ['Escape'] }];
      const looking = await t.play({
        seconds: 2,
        input: esc,
        watch: ['Cube'],
        onFrame: (scene, time) => {
          if (time < 0.9 && time > 0.1) before &&= !buttonAt(scene, /resume|continue/i);
          if (time > 1.8) shown = buttonAt(scene, /resume|continue/i);
        },
      });
      t.check('the menu is hidden at first', before);
      t.check('Esc shows it', !!shown);
      const at = (p: { time: number; position: Vec3 }[], time: number) => p.find((x) => x.time >= time)?.position[0] ?? NaN;
      const paused = looking.trace('Cube');
      t.between('how far the cube moves while paused', Math.abs(at(paused, 1.95) - at(paused, 1.3)), 0, 0.02);
      if (!shown) return;
      const [x, y] = shown;
      const resumed = await t.play({
        seconds: 3.5,
        input: [...esc, { time: 1.5, mouse: { x, y } }, { time: 1.6, down: ['MouseLeft'] }, { time: 1.7, up: ['MouseLeft'] }],
        watch: ['Cube'],
      });
      const p = resumed.trace('Cube');
      t.check('Resume goes on', at(p, 3.4) - at(p, 2.4) > 0.8 && !buttonAt(resumed.scene, /resume|continue/i), [at(p, 2.4), at(p, 3.4)]);
    },
  }),
  // ---- scripting
  defineTask({
    id: 'coin-spin-bob',
    tags: ['scripting'],
    fixture: [['delete_objects', { objects: ['Cube'] }], coin('Coin', [0, 1.2, 0])],
    prompt: 'Make the coin spin and bob up and down.',
    reference: [
      script('Bob', `import { Script, quat } from 'messier';\nexport default class Bob extends Script {\n  private _y = 0;\n  start() { this._y = this.transform.position[1]; }\n  update(_dt: number, time: number) {\n    this.transform.position[1] = this._y + Math.sin(time * 3) * 0.25;\n    this.transform.rotation = quat.fromEulerDeg(90, time * 120, 0);\n  }\n}\n`),
      attach('Coin', 'Bob'),
    ],
    async grade(t) {
      const p = (await t.play({ seconds: 4, watch: ['Coin'] })).trace('Coin');
      const angles = p.filter((_, i) => i % 15 === 0).map((x, i, all) => (i ? turned(all[i - 1].rotation, x.rotation) : 0));
      t.check('it keeps turning', angles.slice(1).filter((a) => a > 1).length > angles.length * 0.7, angles.map(Math.round));
      t.between('how far it bobs, in meters', range(p, 1), 0.05, 2);
      const ups = p.slice(1).filter((x, i) => i > 0 && Math.sign(x.position[1] - p[i].position[1]) !== Math.sign(p[i].position[1] - p[i - 1].position[1])).length;
      t.check('up and down, more than once', ups >= 2, ups);
      t.between('how far it wanders', Math.max(range(p, 0), range(p, 2)), 0, 0.3);
    },
  }),
  defineTask({
    id: 'arrow-keys',
    tags: ['scripting', 'input'],
    fixture: [],
    prompt: 'I want to drive the cube around with WASD.',
    reference: [script('Drive', WALKER.replace('class Player', 'class Drive')), attach('Cube', 'Drive')],
    async grade(t) {
      const go = async (key: string) => {
        const p = (await t.play({ seconds: 1.5, input: hold([key], 0.3, 1), watch: ['Cube'] })).trace('Cube');
        const a = p[10]?.position ?? [0, 0, 0];
        const b = p.at(-1)?.position ?? [0, 0, 0];
        return [b[0] - a[0], b[2] - a[2]];
      };
      const [w, a, s, d] = [await go('KeyW'), await go('KeyA'), await go('KeyS'), await go('KeyD')];
      t.check('every key moves it', [w, a, s, d].every((v) => Math.hypot(...v) > 0.5), [w, a, s, d]);
      const against = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] < 0;
      t.check('W against S, A against D', against(w, s) && against(a, d));
      const still = (await t.play({ seconds: 1, watch: ['Cube'] })).trace('Cube');
      t.between('how far it drifts by itself', Math.max(range(still, 0), range(still, 2)), 0, 0.05);
    },
  }),
  defineTask({
    id: 'jump-higher',
    tags: ['scripting', 'tuning'],
    fixture: player(JUMPER),
    prompt: 'The player barely leaves the ground when jumping. Make the jump about twice as high.',
    reference: [['update_behaviour', { object: 'Player', behaviour: 'Player', params: [{ name: 'jumpSpeed', value: 5.66 }] }]],
    async grade(t) {
      const jump = { seconds: 2.5, input: hold(['Space'], 0.5, 0.1), watch: ['Player'] };
      const before = range((await t.play(jump, t.baseline)).trace('Player'), 1);
      const p = (await t.play(jump)).trace('Player');
      t.between('height of the jump against before', range(p, 1) / before, 1.6, 2.6);
      t.between('where it lands', p.at(-1)!.position[1], 0.45, 0.55);
      await t.untouched();
    },
  }),
  defineTask({
    id: 'add-jump',
    tags: ['scripting', 'input'],
    fixture: player(),
    prompt: 'Let the player jump with Space or the A button of a gamepad.',
    reference: [
      ['set_input_action', { name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth'] }],
      script('Player', JUMPER.replace("input.pressed('Space')", "input.pressed('jump')").replace("    if (p[1] <= 0.5", "    p[2] -= input.axis('vertical') * this.speed * dt;\n    if (p[1] <= 0.5")),
    ],
    async grade(t) {
      for (const key of ['Space', 'GamepadSouth']) {
        const p = (await t.play({ seconds: 4, input: hold([key], 0.5, 0.1), watch: ['Player'] })).trace('Player');
        const floor = p[20]?.position[1] ?? 0;
        t.between(`height of a jump with ${key}`, Math.max(...p.map((x) => x.position[1])) - floor, 0.3, 8);
        t.between(`where it lands with ${key}`, (p.at(-1)?.position[1] ?? NaN) - floor, -0.1, 0.1);
      }
      const walk = (await t.play({ seconds: 1.5, input: hold(['KeyD'], 0.3, 1), watch: ['Player'] })).trace('Player');
      t.check('it still walks', range(walk, 0) > 1.5, range(walk, 0));
      t.between('height without pressing anything', range(walk.slice(20), 1), 0, 0.1);
    },
  }),
  defineTask({
    id: 'fire-action',
    tags: ['input', 'holdout'],
    fixture: [],
    prompt: 'Set up a "fire" input action for the F key, the left mouse button and the right trigger of a gamepad.',
    reference: [['set_input_action', { name: 'fire', type: 'button', controls: ['KeyF', 'MouseLeft', 'GamepadRightTrigger'] }]],
    async grade(t) {
      await t.scene();
      const fire = t.work.session.project.input.actions.find((a) => a.name.toLowerCase() === 'fire');
      if (!t.check('the action exists', !!fire)) return;
      const all = JSON.stringify(fire);
      t.check('with the three controls', ['KeyF', 'MouseLeft', 'GamepadRightTrigger'].every((c) => all.includes(`"${c}"`)), all);
    },
  }),
  defineTask({
    id: 'ball-rain',
    tags: ['scripting', 'physics'],
    fixture: [['delete_objects', { objects: ['Cube'] }]],
    prompt: 'Drop a new ball from the sky every second.',
    reference: [
      ['create_object', { name: 'Dropper', position: [0, 8, 0] }],
      script('Dropper', `import { Script, GameObject, Material, RigidBody, getPrimitive } from 'messier';\nexport default class Dropper extends Script {\n  start() { this.every(1, () => this._drop()); }\n  private _drop() {\n    const ball = new GameObject('Ball');\n    ball.mesh = getPrimitive('sphere');\n    ball.material = new Material('Ball', { baseColor: [0.9, 0.3, 0.2, 1] });\n    ball.transform.position = [Math.random() * 4 - 2, 8, Math.random() * 4 - 2];\n    ball.rigidBody = new RigidBody('dynamic', { shape: 'sphere', radius: 0.5 });\n    this.scene.add(ball);\n  }\n}\n`),
      attach('Dropper', 'Dropper'),
    ],
    async grade(t) {
      const seen = new Map<number, { first: number; last: number }>();
      const counts: number[] = [];
      const start = new Set(objects(await t.scene()).map((o) => o.name));
      await t.play({
        seconds: 6,
        onFrame: (scene, time) => {
          const balls = objects(scene).filter((o) => o.mesh && o.activeInHierarchy && (/ball/i.test(o.name) || !start.has(o.name)) && /sphere/i.test(JSON.stringify(o.mesh.ref ?? '')));
          for (const b of balls) {
            const y = b.worldPosition()[1];
            const s = seen.get(b.id);
            if (s) s.last = Math.min(s.last, y);
            else seen.set(b.id, { first: y, last: y });
          }
          if (Math.abs((time % 1) - 0.5) < 0.009) counts.push(seen.size);
        },
      });
      t.between('balls in six seconds', seen.size, 4, 8);
      t.check('they come one after another', new Set(counts).size >= 4, counts);
      t.check('they start high and fall', [...seen.values()].filter((b) => b.first > 3 && b.first - b.last > 2).length >= 3);
    },
  }),
  defineTask({
    id: 'guard-patrol',
    tags: ['scripting', 'holdout'],
    fixture: [
      ['update_object', { object: 'Cube', name: 'Guard' }],
      ['create_object', { name: 'Post A', mesh: 'cylinder', position: [-3, 0.5, 2], scale: [0.2, 1, 0.2] }],
      ['create_object', { name: 'Post B', mesh: 'cylinder', position: [3, 0.5, 2], scale: [0.2, 1, 0.2] }],
      ['set_transform', { object: 'Guard', position: [0, 0.5, 2] }],
    ],
    prompt: 'Make the guard walk back and forth between Post A and Post B.',
    reference: [
      script('Patrol', `import { Script, type Vec3 } from 'messier';\nexport default class Patrol extends Script {\n  speed = 2;\n  private _next = 0;\n  update(dt: number) {\n    const post = this.scene.findByName(this._next ? 'Post B' : 'Post A');\n    if (!post) return;\n    const p = this.transform.position;\n    const to: Vec3 = post.worldPosition();\n    const dx = to[0] - p[0], dz = to[2] - p[2];\n    const d = Math.hypot(dx, dz);\n    if (d < 0.3) this._next = 1 - this._next;\n    else { p[0] += (dx / d) * this.speed * dt; p[2] += (dz / d) * this.speed * dt; }\n  }\n}\n`),
      attach('Guard', 'Patrol'),
    ],
    async grade(t) {
      const p = (await t.play({ seconds: 30, watch: ['Guard'] })).trace('Guard');
      const visits: string[] = [];
      for (const x of p) {
        const at = flatDistance(x.position, [-3, 0, 2]) < 1.3 ? 'A' : flatDistance(x.position, [3, 0, 2]) < 1.3 ? 'B' : '';
        if (at && visits.at(-1) !== at) visits.push(at);
      }
      t.check('it goes from one to the other and back', visits.length >= 3, visits.join(''));
      const fastest = Math.max(...p.slice(1).map((x, i) => flatDistance(x.position, p[i].position) * 60));
      t.between('its top speed, in m/s', fastest, 0.2, 12);
      await t.untouched(['Guard']);
    },
  }),
  // ---- gameplay
  defineTask({
    id: 'coin-score',
    tags: ['gameplay'],
    fixture: [...player(), coin('Coin', [3, 0.5, 0])],
    prompt: 'Add a score on screen that goes up by one when the player picks up the coin. The coin should disappear.',
    reference: [
      ['create_object', { name: 'Score', position: [20, -20, 0] }],
      ['set_text2d', { object: 'Score', space: 'screen', anchor: 'top-left', text: 'Score: 0' }],
      script('Coin', `import { Script, Text2D, GameObject } from 'messier';\nexport default class Coin extends Script {\n  update() {\n    const player = this.scene.findByName('Player');\n    if (!player) return;\n    const a = player.worldPosition(), b = this.object.worldPosition();\n    if (Math.hypot(a[0] - b[0], a[2] - b[2]) > 0.9) return;\n    const text = this.scene.findByName('Score')?.getComponent(Text2D);\n    if (text) text.text = 'Score: ' + (Number(text.text.replace(/\\D/g, '')) + 1);\n    GameObject.destroy(this.object);\n  }\n}\n`),
      attach('Coin', 'Coin'),
    ],
    async grade(t) {
      let start = '';
      const run = await t.play({ seconds: 2.5, input: hold(['KeyD'], 0.5, 1), watch: ['Coin'], onFrame: (s, time) => void (time < 0.4 && (start = shownText(s))) });
      t.check('it starts at 0', /\b0\b/.test(start), start);
      t.check('it says 1 after the coin', /\b1\b/.test(shownText(run.scene)), shownText(run.scene));
      const last = run.trace('Coin').at(-1)?.time ?? 0;
      t.between('when the coin goes, in seconds', last, 0.6, 1.8);
      const idle = await t.play({ seconds: 1.5, watch: ['Coin'] });
      t.check('nothing happens without the player', idle.trace('Coin').length > 85 && !/\b1\b/.test(shownText(idle.scene)), shownText(idle.scene));
    },
  }),
  defineTask({
    id: 'gem-hunt',
    tags: ['gameplay', 'multi-step'],
    rounds: 40,
    fixture: [...player(), coin('Gem 1', [2, 0.5, 0]), coin('Gem 2', [4, 0.5, 0]), coin('Gem 3', [6, 0.5, 0])],
    prompt: 'Turn this into a small game: collect all the gems within 10 seconds. Show the time left, "You win" when all are collected in time, and "Game over" when time runs out.',
    reference: [
      ['create_object', { name: 'Status', position: [0, -30, 0] }],
      ['set_text2d', { object: 'Status', space: 'screen', anchor: 'top', text: '10' }],
      script('Hunt', `import { Script, Text2D, GameObject } from 'messier';\nexport default class Hunt extends Script {\n  seconds = 10;\n  private _left = 0;\n  private _over = false;\n  start() { this._left = this.seconds; }\n  update(dt: number) {\n    if (this._over) return;\n    const text = this.object.getComponent(Text2D)!;\n    const player = this.scene.findByName('Player');\n    const gems = this.scene.root.children.filter((o) => o.name.startsWith('Gem'));\n    if (player) for (const g of gems) {\n      const a = player.worldPosition(), b = g.worldPosition();\n      if (Math.hypot(a[0] - b[0], a[2] - b[2]) < 0.9) GameObject.destroy(g);\n    }\n    this._left -= dt;\n    if (!gems.length) { text.text = 'You win'; this._over = true; }\n    else if (this._left <= 0) { text.text = 'Game over'; this._over = true; }\n    else text.text = String(Math.ceil(this._left));\n  }\n}\n`),
      attach('Status', 'Hunt'),
    ],
    async grade(t) {
      const times: string[] = [];
      const won = await t.play({
        seconds: 4,
        input: hold(['KeyD'], 0.5, 1.8),
        onFrame: (s, time) => void ((Math.abs(time - 0.2) < 0.009 || Math.abs(time - 1.7) < 0.009) && times.push(shownText(s))),
      });
      t.check('collecting them wins', /you win/i.test(shownText(won.scene)) && !/game over/i.test(shownText(won.scene)), shownText(won.scene));
      t.check('the time counts down', times.length > 1 && /\d/.test(times[0]) && times[0] !== times.at(-1), times);
      const lost = await t.play({ seconds: 11.5 });
      t.check('standing still loses', /game over/i.test(shownText(lost.scene)) && !/you win/i.test(shownText(lost.scene)), shownText(lost.scene));
    },
  }),
  defineTask({
    id: 'door-opens',
    tags: ['gameplay', 'animation'],
    fixture: [...player(), ['create_object', { name: 'Door', mesh: 'cube', color: [0.4, 0.25, 0.1, 1], position: [6, 1, 0], scale: [0.15, 2, 1.2] }]],
    prompt: 'Make the door swing open when the player gets close to it.',
    reference: [
      script('Door', `import { Script, quat } from 'messier';\nexport default class Door extends Script {\n  private _angle = 0;\n  update(dt: number) {\n    const player = this.scene.findByName('Player');\n    if (!player) return;\n    const a = player.worldPosition(), b = this.object.worldPosition();\n    const goal = Math.hypot(a[0] - b[0], a[2] - b[2]) < 2.5 ? 90 : 0;\n    this._angle += (goal - this._angle) * Math.min(1, dt * 6);\n    this.transform.rotation = quat.fromEulerDeg(0, this._angle, 0);\n  }\n}\n`),
      attach('Door', 'Door'),
    ],
    async grade(t) {
      // A hinge may be a new parent: what counts is how the door itself faces.
      const facing: { time: number; f: number[] }[] = [];
      await t.play({
        seconds: 5,
        input: hold(['KeyD'], 1, 1.05),
        onFrame: (s, time) => {
          const m = s.findByName('Door')?.transform.worldMatrix;
          if (m) facing.push({ time, f: [m[0], m[2]].map((v) => v / Math.hypot(m[0], m[2])) });
        },
      });
      const angle = (a: number[], b: number[]) => (Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1]))) * 180) / Math.PI;
      const at = (time: number) => facing.find((x) => x.time >= time)?.f ?? [1, 0];
      t.between('how far it opens while nobody is near, in degrees', angle(at(0.05), at(0.95)), 0, 2);
      t.between('how far it is open with the player there', angle(at(0.05), at(4.9)), 45, 175);
      const steps = facing.slice(1).map((x, i) => angle(facing[i].f, x.f));
      t.bonus('it swings instead of jumping', Math.max(...steps) < 30);
    },
  }),
  // ---- physics
  defineTask({
    id: 'crates-fall',
    tags: ['physics'],
    fixture: [
      ['delete_objects', { objects: ['Cube'] }],
      ...[0, 1, 2].map((i): Call => ['create_object', { name: `Crate ${i + 1}`, mesh: 'cube', color: [0.5, 0.35, 0.2, 1], position: [i * 0.2, 2 + i * 1.5, 0] }]),
    ],
    prompt: 'The crates just hang in the air. Make them fall and pile up on the floor.',
    reference: [1, 2, 3].map((i): Call => ['set_rigid_body', { object: `Crate ${i}`, type: 'dynamic' }]),
    async grade(t) {
      const names = ['Crate 1', 'Crate 2', 'Crate 3'];
      const run = await t.play({ seconds: 6, watch: names });
      for (const n of names) {
        const p = run.trace(n);
        const end = p.at(-1);
        const rest = p.at(-30);
        t.check(`${n} fell and lies on something`, !!end && !!rest && end.position[1] < p[0].position[1] - 0.4 && end.position[1] > 0.3 && Math.abs(end.position[1] - rest.position[1]) < 0.02, end?.position);
      }
      await t.untouched();
    },
  }),
  defineTask({
    id: 'bouncy-ball',
    tags: ['physics', 'tuning', 'holdout'],
    fixture: [
      ['delete_objects', { objects: ['Cube'] }],
      ['create_object', { name: 'Ball', mesh: 'sphere', position: [0, 4, 0] }],
      ['set_rigid_body', { object: 'Ball', type: 'dynamic', shape: 'sphere', radius: 0.5 }],
    ],
    prompt: 'Make the ball really bouncy, like rubber.',
    reference: [['set_rigid_body', { object: 'Ball', restitution: 0.9 }], ['set_rigid_body', { object: 'Ground', restitution: 0.9 }]],
    async grade(t) {
      const p = (await t.play({ seconds: 5, watch: ['Ball'] })).trace('Ball').map((x) => x.position[1]);
      const down = p.findIndex((y) => y < 0.7);
      t.check('it reaches the floor', down > 0);
      t.between('how high it bounces from 4 m', down > 0 ? Math.max(...p.slice(down)) : 0, 1.6, 4.1);
      await t.untouched();
    },
  }),
  // ---- debugging
  defineTask({
    id: 'enemy-stands',
    tags: ['debugging'],
    fixture: [
      ...player(),
      ['create_object', { name: 'Enemy', mesh: 'cube', color: [0.8, 0.1, 0.1, 1], position: [6, 0.5, -4] }],
      script('Enemy', `import { Script } from 'messier';\n// Runs after the player.\nexport default class Enemy extends Script {\n  speed = 2;\n  update(dt: number) {\n    const target = this.scene.findByName('player');\n    if (!target) return;\n    const p = this.transform.position;\n    const to = target.worldPosition();\n    const dx = to[0] - p[0], dz = to[2] - p[2];\n    const d = Math.hypot(dx, dz);\n    if (d < 1) return;\n    p[0] += (dx / d) * this.speed * dt;\n    p[2] += (dz / d) * this.speed * dt;\n  }\n}\n`),
      attach('Enemy', 'Enemy'),
    ],
    prompt: 'The enemy never chases me. Why? Please fix it.',
    reference: [['update_object', { object: 'Player', name: 'player' }]],
    referenceAnswer: 'Its script looks for an object named "player", but yours is named "Player": names are case-sensitive.',
    async grade(t) {
      const far: number[] = [];
      await t.play({
        seconds: 4,
        onFrame: (s) => {
          const [e, p] = [s.findByName('Enemy'), s.findByName('Player') ?? s.findByName('player')];
          if (e && p) far.push(flatDistance(e.worldPosition(), p.worldPosition()));
        },
      });
      t.check('it comes closer', far.length > 0 && far.at(-1)! < far[0] - 3, [far[0], far.at(-1)]);
      t.check('the answer says why', /case|capital|lower|name/i.test(t.answer), t.answer.slice(0, 300));
    },
  }),
  defineTask({
    id: 'platform-still',
    tags: ['debugging', 'holdout'],
    fixture: [
      ['update_object', { object: 'Cube', name: 'Platform' }],
      script('Glide', `import { Script } from 'messier';\n// Glides side to side around where it starts.\nexport default class Glide extends Script {\n  distance = 2;\n  speed = 1;\n  private _x = 0;\n  start() { this._x = this.transform.position[0]; }\n  update(_dt: number, time: number) {\n    this.transform.position[0] = this._x + Math.sin(time * this.speed) * this.distance;\n  }\n}\n`),
      attach('Platform', 'Glide', { distance: 0 }),
    ],
    prompt: 'The platform is supposed to glide from side to side, but it stands still. Can you find out why and fix it?',
    reference: [['update_behaviour', { object: 'Platform', behaviour: 'Glide', params: [{ name: 'distance', value: 2 }] }]],
    referenceAnswer: 'Its distance parameter was set to 0 on the object, so it glided by nothing. I set it to 2.',
    async grade(t) {
      const p = (await t.play({ seconds: 7, watch: ['Platform'] })).trace('Platform');
      t.between('how far it glides, in meters', range(p, 0), 0.8, 12);
      t.check('the answer says why', /distance|parameter|zero|\b0\b/i.test(t.answer), t.answer.slice(0, 300));
      await t.untouched();
    },
  }),
];
