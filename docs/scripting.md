# Scripting API

Messier composes games Unity-style: a scene is a hierarchy of **GameObjects**, each with one **Transform** and any
number of **components**. Behaviour is added with **Behaviour** components (in the editor, TypeScript **Script**s).
Typed **signals** and **groups** come from Godot.

In a project folder each script is a file, `scripts/<Name>.ts`. Write it in the editor's Scripts tab or in any other
editor (VS Code): the Messier editor picks up changes to the file within a second and hot-reloads them.

## A minimal script

Scripts are written in the editor's Scripts tab and import the engine from `'messier'`:

```ts
import { Script, Signal } from 'messier';

/** Spins the object and announces each full turn. */
export default class Spinner extends Script {
  speed = 90; // degrees per second; public number fields are inspector parameters
  readonly lap = new Signal<[laps: number]>();
  private angle = 0; // private, protected and _-prefixed fields stay hidden
  private laps = 0;

  start(): void {
    // With `this` as the owner, the listener is dropped when this script is destroyed.
    this.lap.connect((n) => console.log(`${this.object.name} finished lap ${n}`), this);
  }

  update(dt: number): void {
    this.angle += this.speed * dt;
    this.transform.setEulerDeg(0, this.angle, 0);
    if (this.angle >= (this.laps + 1) * 360) this.lap.emit(++this.laps);
  }
}
```

The demo project's `Carousel` and `LapFlash` scripts show a signal crossing between two objects. Its **Gem Rush**
scene is a whole game made of scripts (`GameManager`, `PlayerBall`, `GemSpawner`, `Gem`, `Sentinel`…): a bigger
example of input, physics, signals, groups and spawning from templates. The **Neon Run**, **Topple** and **Starfall** scenes each
run on one larger script that hands out pooled objects, and **Arcade** switches scenes with `sceneManager`.

## Importing other scripts

Scripts import each other by file name, `'./Name'` for `scripts/Name.ts`. A script's default export is its component
class; named exports (`export const`, `export function`, `export class`, `export { a as b }`) are shared code. A script
with no default export is a module only: it can't be attached to an object, and the **Add…** menu leaves it out.

```ts
// scripts/Tuning.ts: a module
export const MAX_HEALTH = 100;
export function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}
```

```ts
// scripts/Health.ts
import { Script, Signal } from 'messier';
import { MAX_HEALTH, clamp01 } from './Tuning';

export default class Health extends Script {
  hp = MAX_HEALTH;
  readonly died = new Signal<[]>();
  get fraction(): number {
    return clamp01(this.hp / MAX_HEALTH);
  }
  hit(damage: number): void {
    this.hp -= damage;
    if (this.hp <= 0) this.died.emit();
  }
}
```

```ts
// scripts/Spikes.ts
import { Script, type Collision } from 'messier';
import Health from './Health';

export default class Spikes extends Script {
  damage = 10;
  onCollisionEnter(c: Collision): void {
    c.gameObject.getComponent(Health)?.hit(this.damage);
  }
}
```

- `import Health from './Health'` is the class itself, so `getComponent(Health)`, `scene.query(Health)` and
  `instanceof Health` work, with full types in VS Code. A script can also extend another script's class.
- When a script compiles, the scripts that import it compile again (and their running instances hot-swap), so they
  always use its current exports. If it doesn't compile, the scripts importing it report that at their import and
  keep running their last version.
- Imports can't go in a circle: if `Player` imports `Enemy`, `Enemy` can only import `Player`'s types
  (`import type Player from './Player'`), which disappear when the script compiles. Find the object at runtime
  instead (`this.find('Player')?.getComponent(…)`, a group, or a signal).
- A script is evaluated once per compile, and importers get its exports as they were then: an exported `let` that
  the script reassigns later isn't seen by them. Export an object or a function to share state that changes.
- Only `'messier'` and other scripts can be imported (no npm packages or other folders), and exports must be
  plain names (no `export const { a, b } = …`).

## Lifecycle

Hooks run only while the scene runs (Play). Override the ones you need:

| Hook | When |
| --- | --- |
| `awake()` | Once, when the object is first active in a running scene (also if the behaviour is disabled) |
| `onEnable()` / `onDisable()` | Each time the behaviour becomes live / stops being live (enabled and object active in hierarchy) |
| `start()` | Once, right before the first `fixedUpdate` or `update`, only while enabled |
| `fixedUpdate(fixedDt)` | Every fixed step (60 Hz by default), before physics |
| `update(dt, time)` | Every frame |
| `lateUpdate(dt)` | Every frame, after all updates |
| `onDestroy()` | Once, when the behaviour or its object is destroyed, or Play stops |
| `onCollisionEnter(c)` / `onCollisionExit(c)` | The object's rigid body starts / stops touching another (see [Physics](#physics)) |
| `onTriggerEnter(other)` / `onTriggerExit(other)` | It starts / stops overlapping a trigger, or, on a trigger, another body does |

Each frame: fixed steps → `update` → tweens and timers → animators → `lateUpdate` → transform sync → render →
deferred destroys.

- A behaviour is only dispatched for the per-frame hooks its class overrides, so an empty one costs nothing.
- Adding components or objects inside a hook is safe: they wake at once and first update next frame.
- `GameObject.destroy(objOrComponent)` is deferred: the target gets no more callbacks from that moment, and
  `onDisable` → `onDestroy` run at the end of the frame, when it's detached.
- A hook that throws pauses that behaviour. Script errors show in the Scripts tab, mapped to the source line.
- `start()`, the collision and trigger hooks and animation event handlers can be `async`, to wait for a
  [timer or a tween](#tweens-and-timers): `async start() { await this.after(1); … }`. An error after an `await`
  pauses the behaviour like any other.
- Play runs a copy of the scene. Stop discards it, so everything a script did is undone.

## GameObjects and components

```ts
const obj = new GameObject('Enemy');
const hp = obj.addComponent(Health, { max: 50 }); // init is applied before awake
obj.getComponent(Health);               // first instance (subclasses count), or null
obj.getComponents(Behaviour);           // all of them
obj.getComponentInChildren(Light);      // self, then descendants (skips inactive unless asked)
obj.getComponentInParent(RigidBody);    // self, then ancestors
obj.removeComponent(hp);                // destroys it
obj.find('Body/Weapon');                // child path by names
obj.setActive(false);                   // also: activeSelf, activeInHierarchy
obj.addToGroup('enemies');              // groups (tags)
GameObject.instantiate(prefab, parent?); // deep copy into the scene
GameObject.destroy(obj);
```

Built-in components: `MeshRenderer` (mesh, material, castShadows), `Light`, `CameraComponent`, `RigidBody`, `Joint`,
`CharacterController`, `WaterVolume`.
`obj.mesh`, `obj.material`, `obj.light`, `obj.camera` and `obj.rigidBody` are shortcuts for them.
Objects also have `childAdded`, `childRemoved` and `destroyed` signals.

A component class only needs to extend `Component` (data) or `Behaviour` (hooks). `clone()` copies public fields
for `instantiate`; override it for deeper copies. Signal fields get a fresh signal in each copy.

## Input

`input` holds the keyboard, the mouse, gamepads and touches. Keys go by `KeyboardEvent.code` (`'KeyW'`, `'Space'`,
`'ShiftLeft'`…), so bindings don't move with the layout. Mouse buttons and gamepad controls are codes too, and work
everywhere a key does: `'MouseLeft'`, `'MouseRight'`, `'MouseMiddle'`, `'MouseBack'`, `'MouseForward'`, and the
gamepad's (below).

```ts
input.isDown('KeyW', 'ArrowUp');             // held
input.pressed('Space', 'MouseLeft');         // went down since the last update (one update only)
input.released('MouseRight');                // was let go since the last update
input.axis('horizontal');                    // -1…1 from A/D, ←/→, the left stick and the D-pad; also 'vertical'
input.vector('move');                        // [x, y] from WASD, the arrows, the left stick and the D-pad, y up, at most 1 long
input.axis(['MouseRight'], ['MouseLeft']);   // or your own negative and positive lists
input.value('GamepadRightTrigger');          // how far a control is held, 0…1 (keys and buttons: 0 or 1)
input.mousePosition;                         // [x, y] in CSS pixels from the view's top-left corner, y down
input.mouseDelta;                            // [dx, dy] moved this frame (also while the pointer is locked)
input.scroll;                                // [x, y] wheel this frame, about 1 per notch; y > 0 scrolls up
input.mouseOver;                             // the pointer is over the view
input.mouseRay();                            // world ray under the pointer through the rendered camera, or null
```

### Actions

An action names what the player does (`jump`, `fire`, `steer`) and is bound to keys, mouse buttons and gamepad
controls, so a script works the same on a keyboard and a gamepad and players can rebind it. Define them under
**☰ → Input…**: a *button* (`isDown` / `pressed` / `released`, with `value` 0…1), an *axis* (`axis()`, -1…1, from
negative and positive controls) or a *vector* (`vector()`, `[x, y]` from left, right, down and up controls). Add a
control by pressing it or by picking it from the list. Actions are saved in `project.json`, and their names go wherever
a key code does:

```ts
if (input.pressed('jump')) this._vy = 5;
const [x, y] = input.vector('move');         // built in: WASD, the arrow keys, the left stick and the D-pad
const steer = input.axis('steer');           // a project's own axis
```

`horizontal`, `vertical` (axes) and `move` (a vector) are built in, and a project can rebind them. An action is pressed
once when its first control goes down and released when its last one lets go; a tap between two updates is both
pressed and released in the same one. Scripts can rebind for a session, for a controls menu:
`input.setAction({ name: 'jump', type: 'button', controls: ['KeyK', 'GamepadSouth'] })`, `input.actions` lists them
all, `input.pressedCodes` lists what went down this frame (for "press a key"), and `input.resetActions()` goes back to
the project's.

### Gamepads

Any connected gamepad counts for the codes, read in the browser's standard layout:

| Code | Xbox / PlayStation |
| --- | --- |
| `GamepadSouth`, `GamepadEast`, `GamepadWest`, `GamepadNorth` | A, B, X, Y / ✕, ○, □, △ |
| `GamepadLeftShoulder`, `GamepadRightShoulder` | LB, RB / L1, R1 |
| `GamepadLeftTrigger`, `GamepadRightTrigger` | LT, RT / L2, R2 (analog: held past halfway) |
| `GamepadSelect`, `GamepadStart`, `GamepadHome` | View, Menu, Xbox / Share, Options, PS |
| `GamepadLeftStickPress`, `GamepadRightStickPress` | the sticks clicked in (L3, R3) |
| `GamepadDpadUp`, `GamepadDpadDown`, `GamepadDpadLeft`, `GamepadDpadRight` | the D-pad |
| `GamepadLeftStickUp` … `GamepadLeftStickRight`, `GamepadRightStickUp` … | a stick's direction, 0…1 (held past halfway) |

For local multiplayer, `input.gamepads` lists the pads and `input.gamepad(n)` is the `n`-th one (or null), with its own
`isDown`, `pressed`, `released` and `value`, `stick('left')` (`[x, y]`, y up) and `trigger('right')`. Sticks read 0
inside `input.deadzone` (0.15). `input.rumble(strong, weak, seconds)` shakes every pad that can, and
`input.gamepad(n)?.rumble(…)` one. Browsers list a pad only after a button on it was pressed with the page in front, and
only on `https`, `localhost` or a file; pads are read once a frame, so a press shorter than a frame can be missed.

### Touch

`input.touches` lists the fingers on the view, in the order they touched down: each has an `id`, `position` and
`start` (CSS pixels, y down), `delta` (moved this frame), `began` (touched down this frame) and `ended` (lifted this
frame, the last frame it's listed in). `input.screenRay(x, y)` is the world ray through a point. The first finger also
acts as the mouse (`'MouseLeft'` and `mousePosition`), so games made for the mouse work on touch screens; pens are the
mouse.

```ts
for (const t of input.touches) {
  if (t.began && t.position[0] < 200) this._jump = true;          // a tap on the left edge
  if (!t.ended) this._turn += t.delta[0] * 0.2;                    // drag to turn
}
```

### The mouse

Click an object by casting the ray into the scene:

```ts
import { Script, input, raycastScene } from 'messier';

export default class Clicker extends Script {
  update(): void {
    const ray = input.pressed('MouseLeft') ? input.mouseRay() : null;
    const hit = ray && raycastScene(this.scene, ray);
    if (hit) console.log(`clicked ${hit.object.name}`);
  }
}
```

For mouse look, `input.lockPointer()` hides the pointer and keeps it in the game, so only `mouseDelta` changes and
`mouseRay()` goes through the view's center. Browsers only lock it from a click, so it takes effect on the player's
next click. Esc always lets go first, and the next click locks it again until you call `lockPointer(false)`.
`input.pointerLocked` tells whether it's locked now. In the editor, the pointer only locks while Play looks through a
scene camera. Stop lets go of it.

During Play the game gets the mouse, touches and gamepads. Right click, Back and Forward don't open the browser's menu
or navigate (Firefox may still navigate on Back/Forward).

## Physics

A `RigidBody` is `dynamic` (simulated), `static` (scenery) or `kinematic` (moved by you, pushing dynamic bodies).
Its collider is a `box`, `sphere` or `capsule` sized by the body, or the `convex` hull or the triangles (`mesh`) of
the object's mesh. Bodies only collide with other rigid bodies.

```ts
const body = this.object.rigidBody!;
body.addImpulse([0, 5, 0]);  // also addForce(), addTorque(), velocity, angularVelocity
body.layer = 2;               // collision layer, 0–15
body.collidesWith = ~(1 << 2) & 0xffff; // layers it meets; two bodies collide only if each takes the other's
```

After each physics step, behaviours on both objects hear about contacts that started or ended:

```ts
onCollisionEnter(c: Collision) {
  // c.gameObject, c.rigidBody: the other one; c.point, c.normal (from it toward us); c.relativeVelocity
  if (vec3.length(c.relativeVelocity) > 8) this.object.find('Sparks')?.setActive(true);
}
```

A body with `isTrigger` doesn't push anything: it reports what passes through it with `onTriggerEnter(other)` and
`onTriggerExit(other)`, on the trigger's behaviours and on the other object's. Triggers notice dynamic, kinematic and
static bodies, so a static trigger makes a pickup, a checkpoint or a kill zone. A body that's destroyed or deactivated
ends its contacts: whatever it touched gets the exit.

A `Joint` connects the object's body to the body of the object at `target` (a path like `../Frame`), or to a fixed
point in the world when `target` is empty: `fixed`, `hinge` (about `axis`), `ball`, `slider` (along `axis`) or
`spring` (pulls toward `distance` apart). Hinges and sliders take limits (`useLimits`, `limitMin`, `limitMax`, in
degrees for hinges) and a motor (`motorSpeed`, up to `motorForce`), both changeable while playing. A joint anchors
where its bodies are when it's built, so place them first.

```ts
const door = scene.findByName('Door')!;
door.addComponent(Joint, { type: 'hinge', target: '../Frame', anchor: [-0.5, 0, 0], axis: [0, 1, 0] });
```

A `CharacterController` moves a player or an NPC as an upright capsule that isn't simulated: it goes where the script
says, but slides along walls, walks up steps (`stepHeight`) and slopes (`slopeLimit`, degrees), stays on the ground
going down (`snapToGround`) and pushes dynamic bodies. Gravity and jumping are up to the script. Use it instead of a
rigid body, not with one.

```ts
export default class Player extends Script {
  speed = 4;
  private _vy = 0;
  update(dt: number) {
    const cc = this.object.getComponent(CharacterController)!;
    if (cc.isGrounded) this._vy = input.pressed('Space') ? 5 : -1; // a little down keeps it grounded
    else this._vy -= 9.81 * dt;
    const move = vec3.scale([input.axis('horizontal'), 0, -input.axis('vertical')], this.speed * dt);
    cc.move([move[0], this._vy * dt, move[2]]); // also: cc.velocity, cc.hits (what this move ran into)
  }
}
```

A `WaterVolume` is a box of water (in its object's space; the surface is its top): dynamic bodies in it float or sink
by their mass for their size against its `density` (default 2, so a 1 kg unit cube floats half under), are slowed by
`linearDrag` and `angularDrag`, and carried by its `flow`. Set `ccd` on small, fast bodies (bullets, balls) to sweep
their motion each step so they never skip through thin colliders.

`scene.physics.raycast(origin, direction, { maxDistance, mask, ignore })` returns the first body or character along a
ray (triggers don't count) as `{ gameObject, rigidBody, point, normal, distance }`, or null. It works while playing.

```ts
const below = this.scene.physics.raycast(this.object.worldPosition(), [0, -1, 0], { maxDistance: 2, ignore: this.object });
```

## Navigation

Agents that walk round walls to where they're sent: a **NavMesh Surface** bakes the walkable area (a navmesh) from
the scene, and **NavMesh Agents** find paths over it and follow them. **＋ Add → Navigation** adds both; selecting a
surface shows its navmesh in the viewport.

```ts
import { NavMeshAgent, Script, type GameObject } from 'messier';

export default class Guard extends Script {
  private agent!: NavMeshAgent;
  private _stop = 0;
  private points: GameObject[] = [];

  start(): void {
    this.agent = this.object.getComponent(NavMeshAgent)!;
    this.points = this.find('Patrol')?.children ?? [];
    this.agent.arrived.connect(() => this.after(1, () => this.next()), this); // wait a second at each point
    this.next();
  }

  next(): void {
    if (!this.points.length) return;
    this._stop = (this._stop + 1) % this.points.length;
    this.agent.setDestination(this.points[this._stop].worldPosition());
  }
}
```

- The surface bakes from what stands still when the game starts (or when first asked): the meshes of active objects
  (**Bake from: Static colliders** uses static rigid bodies' shapes instead), but not agents, characters, moving
  bodies or obstacles. **Include: This object and its children** bakes only a level's own objects. Floors no steeper
  than **Max slope**, with **Agent height** of headroom, joined by steps up to **Step height**, stay walkable, kept
  **Agent radius** from walls and edges. It doesn't follow the scene afterwards: after building a level from code,
  call `surface.bake()`.
- `agent.setDestination(point)` plans a path (false when the agent or the point isn't on the navmesh). A point it
  can't reach gives a path as near as it gets: `agent.pathStatus` is `'partial'`. It walks at `speed`, speeding up and
  slowing down by `acceleration`, stops `stoppingDistance` short, turns its local −Z (like a camera) toward where it
  goes, and steers round other agents (lower `avoidancePriority` matters more). Then `arrived` fires.
- `agent.remainingDistance`, `hasPath`, `path` (the corners left), `velocity` (to drive a walk animation),
  `isStopped`, `resetPath()`, `warp(point)`. Its object stands `baseOffset` above the navmesh: half the height of a
  model centered on its object. With `updatePosition` off the agent doesn't move its object: read `nextPosition` and
  `desiredVelocity` (for a character controller or root motion), and set `nextPosition` to where the object went.
- A **NavMesh Obstacle** (a box or a cylinder) is cut out of the navmesh, again whenever it moves (doors, crates
  pushed around); with **Carve** off, agents steer round it instead (cheaper for things that keep moving).
- Several kinds of agents (a giant and a mouse) need a surface each, with its own `agentType`, radius and height.
- `this.scene.navigation` answers questions without an agent: `findPath(from, to)` (`points`, `length`, `partial`),
  `samplePosition(point, maxDistance)` (the nearest walkable point), `raycast(from, to)` (whether a straight walk is
  clear), `randomPoint({ near, radius })` (a reachable place to wander to). Each takes the agent type too.

## 2D shapes, images and text

`Shape2D`, `Image2D` and `Text2D` are components. With `space: 'world'` they lie on the object's local XY plane (facing +Z,
sizes in meters); with `space: 'screen'` they're a HUD, positioned in pixels from `anchor` (+Y up). Colors are
display-space RGBA (0…1), like CSS colors.

```ts
import { Script, Text2D } from 'messier';

export default class Score extends Script {
  private label: Text2D | null = null;
  private points = 0;

  start(): void {
    this.label = this.object.getComponent(Text2D);
  }

  addPoint(): void {
    this.points++;
    if (this.label) this.label.text = `Score ${this.points}`;
  }
}
```

| `Shape2D` | |
| --- | --- |
| `shape` | `'rectangle'` (with `cornerRadius`), `'ellipse'`, `'polygon'` (`sides`) or `'path'` (`points`: flat x, y list, `closed`) |
| `width` / `height` | size in local units |
| `filled`, `fillColor`, `strokeWidth`, `strokeColor` | fill and outline (`strokeWidth` 0 = none) |

| `Image2D` | |
| --- | --- |
| `texture` | the image (set it in the inspector); `null` draws a plain rectangle of `color` |
| `width` / `height` | size in local units |
| `color` | multiplies the image (alpha fades it) |
| `region` | the part shown: `[x, y, width, height]` as fractions of the image from its top-left corner, e.g. a sprite sheet frame |
| `preserveAspect` | fits the image inside `width` × `height` at its own aspect ratio instead of stretching it |
| `border`, `borderScale` | nine-slice borders in image pixels (`[left, bottom, right, top]`): the corners keep their size, the edges and middle stretch; `borderScale` is local units per image pixel (1 on the screen, about 0.01 in the world) |
| `flipX` / `flipY` | mirror the image |
| `fill`, `fillOrigin` | how much of it shows (0–1) from `'left'`, `'right'`, `'bottom'` or `'top'`: a health or loading bar |

Images are drawn as they are, in display colors, like the rest of 2D. To flip through a sprite sheet, step `region`:

```ts
const FRAMES = 8;
const image = this.object.getComponent(Image2D)!; // 12 frames a second
image.region = [(Math.floor(Time.time * 12) % FRAMES) / FRAMES, 0, 1 / FRAMES, 1];
```

| `Text2D` | |
| --- | --- |
| `text` | the string (`\n` breaks lines) |
| `fontSize`, `fontFamily`, `bold`, `color` | em size in local units, any CSS font family |
| `align` / `verticalAlign` | which side of the text is at the object's origin |
| `lineHeight`, `maxWidth` | line spacing (× size); wrap width (0 = none) |
| `outlineWidth`, `outlineColor` | outline around the glyphs |

All three have `space`, `anchor` (screen space: `'top-left'`, `'top'`, … `'center'` … `'bottom-right'`), `layer` and
`order`. 2D draws by **layer** first: the project's 2D layers, bottom to top, are `Background`, `Default`, `Foreground`
and `UI` unless you change them in **☰ → 2D Layers…** (`layers2D()` lists them). Within a layer, higher `order` draws on
top, then the hierarchy decides: children over their parents, later siblings over earlier ones. World and screen space
are sorted apart (screen space is always over the world), and world-space 2D at the same layer and order draws back to
front. A `layer` that isn't one of the project's draws as `Default`. Widgets take clicks in the same order.

```ts
const backdrop = this.object.getComponent(Image2D)!;
backdrop.layer = 'Background'; // behind every sprite in Default, whatever their order
```

A `Mask2D` cuts the 2D of its object and everything under it (in its own space) to its `width` × `height` rectangle,
centered on the object; it draws nothing itself. Masks nest, and clicks skip what a mask hides. To scroll a list, move
the content under the mask (**＋ Add → UI → Scroll Area** builds one):

```ts
// On the Scroll Area: the wheel scrolls its Content, 20 pixels a notch (wheel up: back toward the first line).
const content = this.object.find('Content')!;
const [x, y, z] = content.transform.position;
content.transform.position = [x, Math.min(200, Math.max(-60, y - input.scroll[1] * 20)), z];
```

For throwaway drawing, `draw2d` draws over the frame in pixels from the top-left corner (y down). It only lasts one
frame, so call it from `update` every frame:

```ts
draw2d.rect(10, 10, 200, 24, { fill: '#0008', stroke: '#fff', strokeWidth: 1 }, 6); // last arg: corner radius
draw2d.rect(12, 12, 196 * health, 20, { fill: [0.9, 0.2, 0.2] });
draw2d.circle(x, y, 8, { fill: '#ffcc33' });
draw2d.line(x1, y1, x2, y2, '#f00', 2);
draw2d.polygon([[0, 0], [20, 10], [0, 20]], { fill: '#fff' });
draw2d.image(icon, 10, 40, 32, 32, { region: [0, 0, 0.5, 1], color: '#fff8' }); // icon: a Texture, e.g. an Image2D's
draw2d.text('Paused', draw2d.width / 2, 40, { size: 32, align: 'center', bold: true, outlineWidth: 2 });
draw2d.measureText('Paused', { size: 32 }); // { width, height }
```

`draw2d` draws over every 2D component. `draw2d.layer(name, order)` gives a drawer with the same methods that draws in a
2D layer instead: over that layer's screen-space components of `order` and lower, under the rest.

```ts
const under = draw2d.layer('UI', -1); // under the UI layer's components (order 0), over Foreground
under.rect(0, 0, draw2d.width, 64, { fill: '#000a' });
```

## UI

Widgets are 2D components that draw themselves (screen space by default, so a HUD; **＋ Add → UI** in the editor):
`Button` (a label; `clicked`), `Toggle` (a checkbox; `checked`, `changed`), `Slider` (a value between `min` and `max`
on a bar; `changed`), `ProgressBar` (a value shown as a bar filled from `fillOrigin`; no input), `TextField` (a box the
player types into; `changed`, `submitted`), `Dropdown` (one of its `options`, picked from a list that opens over
everything; `value` is the index; `changed(index, option)`) and `VirtualStick` (an on-screen joystick).
`Layout2D` on a parent stacks its 2D children in a `column` or a `row`. While the scene runs, the `ui` system hands
them the pointer before the scripts' updates: a click or a tap that lands on a widget is the widget's, so the game
doesn't see it (`input.pressed('MouseLeft')` stays false, and that finger's `TouchPoint.ui` is true).

```ts
import { Button, Script, Slider, audio, sceneManager, ui } from 'messier';

export default class PauseMenu extends Script {
  start(): void {
    const resume = this.scene.findByName('Resume')!.getComponent(Button)!;
    resume.clicked.connect(() => this.close());
    this.scene.findByName('Quit')?.getComponent(Button)?.clicked.connect(() => void sceneManager.loadScene('Title'));
    this.scene.findByName('Volume')?.getComponent(Slider)?.changed.connect((v) => (audio.masterVolume = v));
    ui.focus(resume); // so a gamepad or the keyboard can work the menu at once
    ui.cancelled.connect(() => this.close()); // Esc or B / ○
  }

  close(): void {
    this.object.setActive(false);
  }
}
```

With the focus on a widget, arrows, the D-pad and the left stick move it to the nearest widget that way (Tab to the
next), Enter, Space or A / ✕ press it, left and right move a focused slider, up and down move through an open dropdown's
list, and Esc or B / ○ fire `ui.cancelled` (or close an open list); the keys the UI used don't reach the game. A pointer
press clears the focus (or gives it to the text field it landed on). `ui.pointerOverUI` says whether the mouse is
over a widget (or one is held), for games that act on clicks themselves.

**Images:** a widget can wear an image instead of its drawn shape: `image` on every widget but the stick, plus
`Toggle.checkImage`, `Slider.fillImage` / `handleImage` and `ProgressBar.fillImage`. They're nine-sliced by
`imageBorder` (image pixels, a local unit each) and multiplied by the widget's colors, so set those white to show the
images as they are.

**Typing:** clicking a `TextField` (or moving the focus to it) gives it the keyboard: characters go in at the caret,
left / right / Home / End move it, Backspace and Delete erase, Enter fires `submitted`, and Esc or a click elsewhere
lets go. Meanwhile the game's scripts get no keys. Built games show the on-screen keyboard on touch screens. To read
typing without a text field, set `input.wantsTextInput = true` and read `input.typedText` (this frame's characters) or
`input.textInput` (characters and editing keys, with key repeats) each update.

```ts
const name = this.scene.findByName('Name')!.getComponent(TextField)!;
name.maxLength = 12;
name.submitted.connect((text) => save.set('name', text));
const mode = this.scene.findByName('Mode')!.getComponent(Dropdown)!;
mode.options = ['Easy', 'Normal', 'Hard'];
mode.changed.connect((i) => (this.difficulty = i));
this.scene.findByName('Health')!.getComponent(ProgressBar)!.value = this.health / this.maxHealth;
```

**Touch controls:** a `Button` with an `action` holds that input action while it's pressed, so `input.pressed('jump')`
works for a tap on it as for Space; a `VirtualStick` presses its `action` (the built-in `move` by default) by how far
it's pushed. Each finger is its own pointer, so steering and jumping work at once. Scripts can press actions
themselves: `input.pressAction('fire')`, `input.releaseAction('fire')` (`pressAction('move', x, y)` for a vector).
`input.lastDevice` (`'keyboard'`, `'mouse'`, `'gamepad'` or `'touch'`) tells what the player used last, to show the
right button prompts or touch controls only on touch screens.

**Sizes:** screen space is in CSS pixels from the anchor. Set the scene's **UI height** (inspector, nothing selected:
`scene.uiHeight`) to lay the UI out for a view that tall: it's scaled to the real view, so it keeps its proportions on
a phone or a 4K screen. Set **UI width** too (`scene.uiWidth`) and it also stays within the view's width (the smaller
scale wins), so a UI laid out for 1280 × 720 shrinks to fit a phone held upright instead of running off its sides.

## Scene

```ts
this.scene.query(Health);        // live components: enabled, on active objects; kept up to date
this.scene.getGroup('enemies');  // objects in a group
this.scene.findByName('Player');
this.scene.activeCamera();
const enemy = this.scene.instantiate('Enemy'); // an instance of assets/Enemy.prefab (or null), at the top level
this.scene.instantiate('Effects/Spark', this.object); // by path under assets/, as a child of this object
this.scene.sky.mode = 'gradient';   // or 'color' (scene.background) or 'image' (sky.texture, a 2:1 panorama)
this.scene.sky.top = [0.3, 0.05, 0.2]; // sky colors are linear; ambient light and reflections follow the sky
```

`instantiate()` takes a prefab's name (`'Enemy'` for `assets/Enemy.prefab`) or its path under `assets/`, and places
the instance where the prefab's root was when it was made; move it afterwards. A built game ships every prefab of
the project, used in a scene or not, so scripts can spawn any of them.

## Sound

An `AudioSource` component plays a clip from its object. Clips are imported sound files (pick one in the inspector)
or sound effects from the built-in synthesizer, which needs no files. Sounds play only while the scene runs, and stop
when their source is disabled or destroyed or another scene loads.

A sound file is decoded whole into memory when its scene loads, so it plays at once. Long music is better
*streamed*: right-click it in the Assets panel → **Stream**. A streamed clip (`clip.streamed`) stays encoded and
plays through the browser's media decoder, through the same volume, pitch, buses and 3D panning, but it can start a
moment late, and `clip.duration` is 0 until the browser has read the file's header.

```ts
import { AudioClip, AudioSource, SFX_PRESETS, Script, audio, input } from 'messier';

export default class Blaster extends Script {
  private source: AudioSource | null = null;
  private boom = AudioClip.synth({ ...SFX_PRESETS.explosion, frequency: 900 }); // cached: same parameters, same clip

  start(): void {
    this.source = this.object.getComponent(AudioSource); // the clip set in the inspector
  }

  update(): void {
    if (input.pressed('Space')) this.source?.playOneShot(); // overlapping one-shots
    if (input.pressed('KeyB')) audio.play(this.boom, { position: this.transform.worldPosition, volume: 0.8 });
  }
}
```

- `source.play()` / `stop()` / `isPlaying` for its own sound (music, an engine loop with `loop` on);
  `source.playOneShot(clip?, volumeScale?)` for overlapping effects. `volume` and `pitch` can change while it plays.
- `audio.play(clip, { volume, pitch, loop, position, minDistance, maxDistance })` plays without a source and returns
  an `AudioVoice` (`stop()`, `playing`). Use it for a sound that must outlive its object (a pickup that destroys
  itself) or to play a source's clip somewhere else. Pass `position` for a positional sound.
- Presets: `coin`, `laser`, `explosion`, `hit`, `jump`, `powerup`, `blip`, `select`, `thump`, `hum` (a seamless loop).
  `SfxParams` has the knobs (wave, frequency, slide, envelope, vibrato, arpeggio, low-pass…); `mutateSfx(params, seed)`
  makes variations.
- The listener is the camera the picture is rendered from. `audio.muted` and `audio.masterVolume` mix everything.

### The mixer

Buses are named channels sounds play through: an Audio Source's **Bus** (`source.bus = 'music'`), or
`audio.play(clip, { bus: 'sfx' })`. Each has a `volume`, `muted`, a low-pass filter (`lowpass`, a cutoff in Hz that
muffles what's above it: under water, behind a wall, a pause menu) and `fadeTo(volume, seconds)`; `solo` silences the
other buses while you listen. **☰ → Audio Mixer…** sets the project's buses up (saved in `project.json`); any other
name works too and starts at full volume. `audio.bus(name)` gets one, and `audio.buses` lists them.

```ts
import { Script, audio } from 'messier';

export default class Underwater extends Script {
  onTriggerEnter(): void {
    audio.bus('sfx').lowpass = 600;      // muffled
    audio.bus('music').fadeTo(0.3, 1);   // quieter over a second
  }

  onTriggerExit(): void {
    audio.bus('sfx').lowpass = 0;
    audio.bus('music').fadeTo(1, 1);
  }
}
```

## Particles

A `ParticleSystem` (**＋ Add → Particle System**, or **+ Add… → Particle System** on an object) emits camera-facing
sprites that the GPU simulates and draws, so thousands cost the CPU nothing. Particles fly out from a shape around the
object's local +Y (`point`, `sphere`, `hemisphere`, `cone`, `box`), fall with `gravity` (times the scene's), slow with
`drag`, swirl with `noise`, grow or shrink to `endSize` and fade from `color` (random up to `color2`) to `endColor`
over their `lifetime`. `additive` blending adds light (fire, sparks, magic), `alpha` covers what's behind (smoke,
dust); `stretch` draws them along their motion (sparks, rain); a `texture` replaces the soft round dot. In `world`
space they stay where they were emitted (trails), in `local` space they move with the object. The editor previews every
system; in Play one starts by itself (`playOnStart`). They're only drawn: scripts can't read where particles are.

```ts
import { ParticleSystem, Script, input } from 'messier';

export default class Blaster extends Script {
  private _sparks: ParticleSystem | null = null;

  start(): void {
    this._sparks = this.scene.findByName('Sparks')?.getComponent(ParticleSystem) ?? null;
  }

  update(): void {
    const sparks = this._sparks;
    const ray = input.pressed('MouseLeft') ? input.mouseRay() : null;
    const hit = ray && this.scene.physics.raycast(ray.origin, ray.dir);
    if (sparks && hit) {
      sparks.transform.position = hit.point; // a burst spawns where the emitter is now
      sparks.emit(30);
    }
  }
}
```

`play()` starts a cycle (its `burst`, then `rate` per second for `duration` seconds, over again while `looping`),
`stop()` stops emitting (the particles alive live out their lives; `stop(true)` takes them away too), `emit(count)`
spawns some at once, playing or not, and `clear()` removes them all. `isPlaying` tells whether it's emitting and
`particleCount` how many may still be alive (an upper bound), so an effect can be destroyed once
`!fx.isPlaying && fx.particleCount === 0`. Every setting can change while it plays, and timelines can animate them.

## Animation

Imported models with animations get an `Animator` on their root holding every clip of the file, and dragging an
`.anim` clip asset onto an object adds it to that object's animator (giving it one). It plays its `clip` (the first
one by default) when Play starts; scripts pick clips by name. Animators advance after every script's
`update()` and before `lateUpdate()`, so a script can start a clip in `update()` and adjust the posed bones in
`lateUpdate()`.

```ts
import { Animator, Script, input } from 'messier';

export default class Creature extends Script {
  private animator: Animator | null = null;

  start(): void {
    this.animator = this.object.getComponent(Animator);
  }

  update(): void {
    const a = this.animator;
    if (!a) return;
    if (input.pressed('Space')) {
      a.loop = false; // curl once, then stop on its last pose…
      a.play('Curl');
    } else if (!a.isPlaying) {
      a.loop = true; // …and go back to swaying
      a.play('Sway');
    }
  }
}
```

- `animator.play(name?, time = 0, layer = 0)` cuts to a state or clip (false when there's none of that name),
  `crossFade(name, seconds = 0.25, layer = 0)` blends into it, `stop()` keeps the pose, `isPlaying`, `current` (the
  clip), `time` (seconds; set it to seek), `stateInfo(layer)` (`name`, `time`, `normalizedTime`, `duration`),
  `getClip(name)`, `clips`.
- `speed` (negative plays backwards, 0 holds the pose), `loop` (clips played by name; otherwise the clip stops on its
  last pose), `playOnStart`.
- `rootMotion`: the root bone's movement across the ground (`rootBone`, a path; `''` picks the shallowest object a
  clip moves, `rootBonePath` says which) moves the animator's object instead, and the bone keeps its place there, so a
  walk cycle walks where the object faces. Turn the object from a script; `rootMotionDelta` is the last update's move.
- A mesh with morph targets has a weight per target: `obj.getComponent(MeshRenderer).morphWeights` (as many as
  `obj.mesh.morph.names`); clips animate them as the `morphWeights` property.
- A clip (`AnimationClip`) has a `name`, a `duration` and `channels`; each animates one `property` of the object at its
  `path` from the animator (child names separated by `/`). Renaming or moving those objects breaks the path. The
  property is `position`, `rotation` or `scale`; `active`; `morphWeights`; a saved field of a built-in component as
  `<component>.<field>` (`light.intensity`, `material.baseColor`, `shape2d.fillColor`, `text2d.color`,
  `audioSource.volume`…: numbers, booleans and colors or vectors); or a number parameter of a behaviour or script as
  `<name>.<parameter>` (`Spin.speed`). Booleans and `active` switch at the halfway mark of a blend. An animated field
  is overwritten every frame, so a script that wants to change it does so in `lateUpdate()`.
  `clip.sample(time, clip.bind(root))` poses transforms directly.

### Timelines: labels, events and goto

A clip can carry `labels` (named times) and `events` (names at times, with an optional number or string `arg`), as
Flash timelines did. `.anim` assets hold both.

```ts
import { Animator, Script } from 'messier';

export default class Door extends Script {
  start(): void {
    const a = this.object.getComponent(Animator)!;
    a.gotoAndStop('closed');
    a.animationEvent.connect((name) => console.log('door:', name));
  }

  open(): void {
    this.object.getComponent(Animator)!.gotoAndPlay('opening');
  }

  // Called by the clip's event named "opened" (any method of that name on the animator's object).
  opened(): void {
    this.object.getComponent(Animator)!.pause();
  }
}
```

- `gotoAndPlay(labelOrSeconds, name?)` jumps the base layer to a label of its clip (or a time) and plays on;
  `gotoAndStop(…)` jumps and holds there. With `name`, it first plays that state or clip. Both return false, changing
  nothing, when there's no such label, state or clip. `pause()`, `resume()`, `paused`.
- When the playhead passes an event, after the pose is written, the animator emits `animationEvent` (`name`, `arg`,
  `clip`) and calls the method of that name with `arg` on its object's live behaviours and scripts (never a method
  every behaviour has, like `destroy`). A long frame fires every event it passed, in order, across loops; playing
  backwards fires them in reverse. Jumps (`play` at a time, `goto…`, setting `time`) fire none of the events they
  skip, but playing from a time fires an event exactly there. A handler that throws pauses its script, like a hook.
- `finished` (`state`, `layer`) is emitted when a state that doesn't loop reaches its end.
- Skinned meshes follow their joints, which are ordinary objects: a script can turn a bone like any other object, and
  the mesh bends with it. The object that draws a skinned mesh doesn't move it; its joints do.

### Layers and state machines

An animator can also run a state machine per layer: `parameters` (`float`, `int`, `bool`, `trigger`) and `layers`,
each with `states` and `transitions`. Edit them as JSON in the inspector's **States** field, or set them from a
script. Scripts drive them through the parameters:

```ts
update(): void {
  const a = this.animator!;
  a.setFloat('speed', this.speed); // a blend tree from idle to run
  if (input.pressed('Space')) a.setTrigger('jump');
}
```

```json
{
  "parameters": [{ "name": "speed", "type": "float" }, { "name": "jump", "type": "trigger" }],
  "layers": [{
    "name": "Base",
    "states": [
      { "name": "Move", "blend": { "parameter": "speed", "motions": [{ "clip": "Idle", "threshold": 0 }, { "clip": "Run", "threshold": 5 }] } },
      { "name": "Jump", "clip": "Jump", "loop": false }
    ],
    "transitions": [
      { "from": "*", "to": "Jump", "duration": 0.1, "conditions": [{ "parameter": "jump", "mode": "if" }] },
      { "from": "Jump", "to": "Move", "exitTime": 1 }
    ]
  }, {
    "name": "Wave", "weight": 1, "mask": ["Armature/Hips/Spine/Shoulder.R"],
    "states": [{ "name": "Wave", "clip": "Wave" }]
  }]
}
```

- A state plays a `clip` or a 1D `blend` tree (the two clips around the parameter's value, weighted by distance, kept
  in step). Optional: `speed`, `speedParameter` (a float that multiplies it), `loop` (default true).
- A layer starts in its `defaultState` (or its first state) when Play starts. Transitions are checked in order every
  frame: `from` a state name or `'*'` (any state, except into the one playing), crossfading over `duration` seconds
  (default 0.25). `exitTime` is the normalized time of `from` it waits for (1 = its end; looping states pass it each
  loop). Every condition must hold: `if` / `ifNot` (a bool or trigger), or `greater`, `less`, `equals`, `notEquals`
  against `value`. Firing a transition resets the triggers it tested. A transition needs conditions or an exit time.
- `setFloat` / `setInt` / `setBool` / `setTrigger` / `resetTrigger`, and `getFloat` / `getInt` / `getBool`. Parameters
  start at their `default`; names that aren't declared work too.
- The first layer is the base. Each layer above covers it by its `weight` (0…1, change it any time), only on the
  objects under its `mask` paths (all when empty). `"blending": "additive"` adds each clip's change from its first
  frame instead (a nod on top of any walk). `layerIndex(name)`; `play` / `crossFade` take a layer.
- Blending is per property: what no playing clip animates is left alone; while a clip fades in or out, the rest pose
  (each object's transform when Play started) fills in what the others don't animate.

## Switching scenes

A game's scenes are the ones ticked in **☰ → Build…**, in that order. `sceneManager` loads them by name or build
index, in a built game and during Play in the editor:

```ts
import { Script, input, sceneManager } from 'messier';

export default class LevelExit extends Script {
  update(): void {
    if (input.pressed('KeyR')) void sceneManager.loadScene(sceneManager.activeSceneIndex); // restart
    if (this.object.transform.position[1] < -10) void sceneManager.loadScene('Game Over');
  }
}
```

| Member | |
| --- | --- |
| `loadScene(nameOrIndex)` | Starts a fresh copy of that scene. Resolves to the new `Scene`, or `null` (with a warning) |
| `preload(nameOrIndex)` | Loads a scene in the background without showing it, so `loadScene()` of it is instant. Resolves to whether it loaded |
| `loadAdditive(nameOrIndex, { position?, parent? })` | Loads a scene *into* the active one, under a new object named after it. Resolves to that object |
| `unloadAdditive(rootOrName)` | Takes an additively loaded scene away again |
| `sceneCount` / `sceneName(i)` | The build's scenes |
| `activeSceneIndex` / `activeSceneName` | The scene loadScene() last loaded (-1 / null when Play started in one that isn't in the build) |
| `isLoading` / `progress` | A load is in progress / how far along the loads are together, 0…1 |
| `additiveScenes` | The roots of the scenes loaded into the active one |
| `sceneLoaded` / `sceneAdded` / `loadProgress` | Signals: `(scene, index)` after a load, `(root, index)` after an additive one, `(fraction)` as loads progress |

The switch happens after the current frame at the earliest (imported models may have to load first), and the last
call wins. The old scene stops (`onDisable` → `onDestroy`) and is thrown away, so keep game state that should survive
in module-level variables of a script or pass it some other way. Loading the scene that's running restarts it. A built
game shows a progress bar while its first scene loads, and for any later load that takes a moment.

```ts
// On the title screen: get the first level ready while the player reads the menu, with a bar showing how far it is.
const bar = this.scene.findByName('Loading')?.getComponent(Slider); // a Slider that isn't interactable
sceneManager.loadProgress.connect((f) => {
  if (bar) bar.value = f;
});
void sceneManager.preload('Level 1');
```

### Streaming

Big levels can be split into scenes that come and go with the player. `loadAdditive()` adds a scene's objects to the
running one, under their own root object (at `position`), and they run with it; that scene's own settings (sky,
ambient light, gravity) are left out. `unloadAdditive()` takes them away again. A `SceneStreamer` component (**+ Add… →
Scene Streamer**) does it by distance: its `sceneName` loads around its object when the `target` (an object by name, or
the active camera) comes within `radius`, and unloads once the target is a quarter further away than that, so a chunk
doesn't flicker in and out at the edge. Each chunk's scene must be in the build (ticked under **☰ → Build…**), after
the first one, which is the scene the game starts with.

```ts
const root = await sceneManager.loadAdditive('Cave', { position: [40, 0, -10] });
// …later
if (root) sceneManager.unloadAdditive(root);
```

## Transform

`position`, `rotation` (quaternion `[x, y, z, w]`) and `scale` are local. Assign them or edit in place
(`transform.position[1] = 2`); world matrices are cached and recomputed only when something above changed.

| Member | |
| --- | --- |
| `worldPosition` / `worldRotation` | get and set in world space |
| `setParent(parent, keepWorldTransform = true)` | reparent (`parent` is a Transform or null) |
| `lookAt(target, up?)` | point local −Z at a point or another transform |
| `forward` / `right` / `up` | world directions of −Z / +X / +Y |
| `transformPoint` / `inverseTransformPoint` | local ↔ world points |
| `transformDirection` / `inverseTransformDirection` | local ↔ world directions (rotation only) |
| `setEulerDeg(x, y, z)` / `getEulerDeg()` | degrees, XYZ order |

Hot code can avoid allocations with `getWorldPosition(out)`, `getWorldRotation(out)` and `getAxis(axis, sign, out)`.

## Signals

```ts
const hit = new Signal<[damage: number, from: GameObject]>();
const off = hit.connect((damage, from) => …, this); // owner: auto-disconnects when `this` is destroyed
hit.once((damage) => …);
hit.emit(5, attacker);
const [damage] = await hit.next();
off(); // or hit.disconnect(fn)
```

## Time

`Time.deltaTime`, `Time.time`, `Time.frameCount`, `Time.fixedDeltaTime` (or `Time.fixedRate` in Hz),
`Time.timeScale` (0 pauses), `Time.maxSubsteps` and `Time.alpha` (fraction between fixed steps).
`Time.unscaledDeltaTime` and `Time.unscaledTime` keep counting while the game is paused.

## Tweens and timers

A tween moves properties from where they are to where you say over some seconds: positions, rotations, scales,
colors, intensities, any number or list of numbers on any object. A timer calls a function later. A behaviour's own
(`this.tween()`, `this.after()`, `this.every()`) belong to it: they wait while it's switched off or its object is
inactive, and are dropped when it's destroyed, Play stops or another scene loads. Both run on game time, which
`Time.timeScale` slows down and pauses, unless `unscaled` is set (a pause menu's animations).

```ts
import { Script, Text2D } from 'messier';

export default class Countdown extends Script {
  async start(): Promise<void> {
    const label = this.object.getComponent(Text2D)!;
    for (const n of ['3', '2', '1']) {
      label.text = n;
      // Pop: up to 1.5× and back, in a fifth of a second.
      this.tween(this.transform, { scale: [1.5, 1.5, 1.5] }, 0.1, { ease: 'easeOut', repeat: 1, yoyo: true });
      await this.after(1); // if the object is destroyed meanwhile, nothing after this runs
    }
    label.text = 'Go!';
    this.every(0.25, () => (label.enabled = !label.enabled)); // blink
    this.after(2, () => (this.object.active = false));
  }
}
```

- `this.tween(target, to, seconds, options?)` animates `target`'s properties to the values in `to`, from where they
  are when it starts. Options: `ease` (`'easeInOut'` by default, `'linear'`, `'easeIn'`, `'easeOut'`, `'sineInOut'`,
  `'backOut'` (overshoots), `'elasticOut'`, `'bounceOut'`, or your own `(t) => number`), `delay` (seconds),
  `repeat` (times it plays again; -1 forever), `yoyo` (repeats go back and forth) and `unscaled`. A transform's
  `rotation` turns the short way round: `this.tween(this.transform, { rotation: quat.fromEulerDeg(0, 90, 0) }, 0.5)`.
  Lists are written into the arrays the target has.
- It returns a `Tween`: `stop()` (where it is), `stop(true)` (where it would end), `pause()`, `resume()`,
  `isPlaying`. `await` it to wait for it: `true` when it played to its end, `false` when it was stopped.
- `this.after(seconds, fn?)` calls `fn` once; `await this.after(2)` just waits. `this.every(seconds, fn)` calls `fn`
  every `seconds` (the first time after `seconds`). Both return a `Timer`: `cancel()`, `isPending`, `fired`,
  `remaining`. A cancelled timer never fires, and code awaiting it doesn't go on.
- When its owner goes, a tween or timer is dropped without finishing: code awaiting it stops there, like a coroutine
  that stops with its object. A callback that throws pauses its behaviour, like a hook that throws.
- A behaviour's timers wait while it's switched off, so a timer can't switch its own behaviour (or its object) back
  on: put that timer on another object, or use the free functions.
- `tween()`, `after()` and `every()` imported from `'messier'` are the same without a behaviour: a tween of a
  transform or a component belongs to its object, other tweens and timers to nothing (pass `{ owner }` to tie one to
  an object or a behaviour), and they still stop with Play.
- `EASINGS` holds the curves, to use elsewhere: `EASINGS.backOut(t)`.

## Save data

`save` keeps what a game remembers between sessions: high scores, progress, settings, rebound controls. Values are
anything JSON can hold (numbers, strings, booleans, lists, plain objects), each stored the moment it's set.

```ts
import { Script, save } from 'messier';

export default class Score extends Script {
  score = 0;
  private _best = 0;

  start(): void {
    this._best = save.get('best', 0); // 0 the first time
  }

  gameOver(): void {
    if (this.score > this._best) save.set('best', (this._best = this.score));
    save.set('games', save.get('games', 0) + 1);
  }
}
```

- `save.get(key, fallback)`, `save.set(key, value)` (`undefined` deletes it), `save.has(key)`, `save.delete(key)`,
  `save.keys()`, `save.all()` (everything, as one object) and `save.clear()`.
- A built game keeps it in the player's browser (local storage), by the game's title (Build settings; without one,
  the project's name), so a new upload of the game keeps its players' saves. Give the game a title of its own:
  games with the same title on one site share save data.
- In the editor, what Play saves stays in this browser for the project, from one Play to the next.
  **☰ → Clear Save Data** forgets it, to try the game as a first-time player.
- `messier run --save data.json` (and the `run_scene` tool's `save`) starts a headless run with that save data,
  and its report shows what the data holds at the end.
- If the browser refuses to store it (storage full or blocked), values last until the page closes, with a warning
  in the console.

## Quality

`quality` is how much rendering work a frame may cost, so one game runs on a phone and looks its best on a desktop.
A tier scales the renderer down without changing the scenes: `high` draws them as they're set up, `medium` and `low`
render fewer pixels (the browser scales them up), with smaller shadow maps and fewer cascades, fewer lights, coarser
levels of detail sooner and fewer particles, and `low` without bloom.

```ts
import { Script, quality } from 'messier';

export default class Settings extends Script {
  // From a settings menu: a tier, or 'auto' to let the game choose.
  choose(level: 'auto' | 'high' | 'medium' | 'low'): void {
    quality.set(level);
  }
}
```

- `quality.set(level)`, `quality.level` (what was asked for) and `quality.current` (the tier in use);
  `quality.changed` is a signal fired when the tier changes. `quality.settings` holds what the tier sets.
- A built game starts at the project's level (Build settings → Quality). The default, `auto`, starts at medium on
  phones and tablets, low when the browser draws without the graphics card, and high otherwise. It then steps down
  after a couple of seconds of slow frames (under 50 fps) and tries the tier above again after ten seconds at full
  speed (longer each time that tier turned out too slow).
- In the editor, Play runs at the project's level, or at the one picked in the quality menu at the bottom right of the
  viewport. The editor's own view is always high.

## Graphics

`graphics` says what the game draws with: `graphics.backend` is `'webgpu'`, `'software'` (WebGPU drawing on the CPU, many
times slower) or `'none'` (a headless `messier run`), and `graphics.gpu` what the GPU calls itself, as much as the
browser tells (often an architecture such as `rdna-2`, or nothing).

```ts
import { Script, graphics } from 'messier';

export default class SlowWarning extends Script {
  start(): void {
    this.object.visible = graphics.backend === 'software';
  }
}
```

A browser that can't draw the game at all never runs its scripts. To count those players too, set a *Graphics report*
address in the build settings: the game's page then posts there, once per visit, what it got.

## From code (outside the editor)

```ts
const engine = await Engine.create(canvas);
engine.scene.add(obj);
engine.setPlaying(true); // run behaviours and physics in the active scene
engine.start();
engine.setActiveScene(otherScene); // switch scenes; the old one stops running
```

Write engine-side behaviours as `Behaviour` subclasses. In scripts, `Script` adds `this.object` (the GameObject),
`this.scene` and `this.find(name)`.
