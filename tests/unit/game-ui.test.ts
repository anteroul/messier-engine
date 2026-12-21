import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { input } from '@root/src/engine/input.ts';
import { GAMEPAD_BUTTONS, type GamepadLike } from '@root/src/engine/gamepad.ts';
import { Button, Layout2D, Slider, Toggle, VirtualStick, layoutUI, ui, updateUI, type Widget2D } from '@root/src/engine/gameUI.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { uiScale } from '@root/src/engine/shapes2d.ts';

// The game UI: widgets taking the pointer, fingers, the keyboard and gamepads, what the game still sees of that
// input, layouts and UI scaling. Views are 800 × 600 CSS pixels; screen space is y up from the anchor.

const W = 800, H = 600;
input.setView(null, W, H);

/** One frame as Engine.step runs it while playing: read pads, place layouts, the UI takes its input; `scripts` runs as the update would; edges end. */
function frame(scene: Scene, scripts?: () => void): void {
  input.beginFrame();
  layoutUI(scene);
  updateUI(scene);
  scripts?.();
  input.endFrame();
}

function setup<T extends Widget2D>(widget: T, position: [number, number] = [0, 0]): { scene: Scene; obj: GameObject; w: T } {
  ui.reset();
  input.reset();
  const scene = new Scene();
  const obj = scene.add(new GameObject(widget.constructor.name));
  obj.transform.position = [position[0], position[1], 0];
  obj.attachComponent(widget);
  return { scene, obj, w: widget };
}

// ---- a button clicked with the mouse; the game doesn't see the click
{
  const { scene, w } = setup(new Button({ width: 160, height: 44 }));
  let clicks = 0;
  w.clicked.connect(() => clicks++);
  input.mouseMove(400, 300, 0, 0);
  frame(scene);
  check('the mouse over it hovers it', w._hovered && ui.pointerOverUI);
  input.mouseButtons(1);
  let seen = { pressed: true, down: true };
  frame(scene, () => (seen = { pressed: input.pressed('MouseLeft'), down: input.isDown('MouseLeft') }));
  check('pressing it holds it, and the game sees no press', w._pressed && !seen.pressed && !seen.down, JSON.stringify(seen));
  frame(scene, () => (seen.down = input.isDown('MouseLeft')));
  check('nor the button held after', !seen.down && w._pressed);
  input.mouseButtons(0);
  let released = true;
  frame(scene, () => (released = input.released('MouseLeft')));
  check('let go over it: clicked, and the game sees no release either', clicks === 1 && !w._pressed && !released);

  input.mouseButtons(1);
  frame(scene);
  input.mouseMove(700, 300, 300, 0);
  frame(scene);
  check('dragged off it: still held, not hovered', w._pressed && !w._hovered);
  input.mouseButtons(0);
  frame(scene);
  eq('let go outside: no click', clicks, 1);

  input.mouseMove(400, 300, 0, 0);
  input.mouseButtons(1);
  input.mouseButtons(0);
  let tap = true;
  frame(scene, () => (tap = input.pressed('MouseLeft') || input.released('MouseLeft')));
  check('a click between two frames: clicked once, hidden from the game', clicks === 2 && !tap);

  input.mouseMove(50, 50, 0, 0);
  input.mouseButtons(1);
  let gamePress = false;
  frame(scene, () => (gamePress = input.pressed('MouseLeft')));
  input.mouseButtons(0);
  frame(scene);
  check('a click off every widget is the game\'s', gamePress && clicks === 2);

  w.interactable = false;
  input.mouseMove(400, 300, 0, 0);
  input.mouseButtons(1);
  frame(scene, () => (gamePress = input.pressed('MouseLeft')));
  input.mouseButtons(0);
  frame(scene);
  check('not interactable: ignored, and the click goes to the game', clicks === 2 && gamePress && !w._hovered);
}

// ---- an on-screen control: a button holding an input action
{
  input.setActions([{ name: 'jump', type: 'button', controls: ['Space'] }]);
  const { scene, w } = setup(new Button({ action: 'jump' }));
  input.mouseMove(400, 300, 0, 0);
  input.mouseButtons(1);
  let s = { pressed: false, down: false, released: false };
  frame(scene, () => (s = { pressed: input.pressed('jump'), down: input.isDown('jump'), released: input.released('jump') }));
  check('pressing it presses the action', s.pressed && s.down && !s.released, JSON.stringify(s));
  frame(scene, () => (s = { pressed: input.pressed('jump'), down: input.isDown('jump'), released: input.released('jump') }));
  check('holds it', !s.pressed && s.down);
  input.mouseButtons(0);
  frame(scene, () => (s.down = input.isDown('jump')));
  check('let go after the update it happened in', s.down);
  frame(scene, () => (s = { pressed: input.pressed('jump'), down: input.isDown('jump'), released: input.released('jump') }));
  check('then released', !s.down && s.released);
  input.mouseButtons(1);
  input.mouseButtons(0);
  frame(scene, () => (s = { pressed: input.pressed('jump'), down: input.isDown('jump'), released: false }));
  check('a tap still presses it for an update', s.pressed && s.down);
  frame(scene);
  void w;
  input.setActions([]);
}

// ---- toggles and sliders
{
  const { scene, w } = setup(new Toggle({ width: 200, height: 30 }));
  const values: boolean[] = [];
  w.changed.connect((v) => values.push(v));
  input.mouseMove(400 - 90, 300, 0, 0);
  input.mouseButtons(1);
  frame(scene);
  input.mouseButtons(0);
  frame(scene);
  check('a click flips a toggle', w.checked && values.join() === 'true');

  const sl = setup(new Slider({ width: 200, height: 20, min: 0, max: 10, step: 1, value: 5 }));
  const seen: number[] = [];
  sl.w.changed.connect((v) => seen.push(v));
  // The track runs between the handle's half-widths: x from -90 to 90.
  input.mouseMove(400 - 100, 300, 0, 0);
  input.mouseButtons(1);
  frame(sl.scene);
  eq('pressing a slider\'s left end sets its least value', sl.w.value, 0);
  input.mouseMove(400 + 27, 300, 0, 0);
  frame(sl.scene);
  eq('dragging snaps to the step', sl.w.value, 7);
  input.mouseMove(400 + 500, 300, 0, 0);
  frame(sl.scene);
  input.mouseButtons(0);
  frame(sl.scene);
  eq('dragged past the end: its greatest; changed fires per change', [sl.w.value, seen], [10, [0, 7, 10]]);
  ui.focus(sl.w);
  input.keyDown('ArrowLeft');
  let arrow = true;
  frame(sl.scene, () => (arrow = input.pressed('ArrowLeft')));
  input.keyUp('ArrowLeft');
  check('with the focus, left lowers it a step; the game doesn\'t see the key', sl.w.value === 9 && !arrow);
  sl.w.setValue(42);
  eq('setValue clamps', sl.w.value, 10);
}

// ---- focus: arrows, the D-pad, Tab, submit and cancel, over a column laid out by Layout2D
{
  ui.reset();
  input.reset();
  const scene = new Scene();
  const menu = scene.add(new GameObject('Menu'));
  menu.attachComponent(new Layout2D({ spacing: 12 }));
  const buttons = ['Play', 'Options', 'Quit'].map((t) => menu.add(new GameObject(t)).attachComponent(new Button({ text: t, width: 200, height: 44 })));
  const clicked: string[] = [];
  for (const b of buttons) b.clicked.connect(() => clicked.push(b.text));
  let cancelled = 0;
  ui.cancelled.connect(() => cancelled++);
  frame(scene);
  eq('Layout2D stacks a column from the top, centered on its object', buttons.map((b) => b.transform.position[1]), [56, 0, -56]);
  const press = (code: string) => {
    input.keyDown(code);
    frame(scene);
    input.keyUp(code);
    frame(scene);
  };
  press('ArrowDown');
  eq('no focus: arrows are the game\'s', ui.focused, null);
  ui.focus(buttons[0]);
  press('ArrowDown');
  check('ArrowDown moves the focus down', ui.focused === buttons[1]);
  const pad: GamepadLike & { buttons: { value: number; pressed: boolean }[] } = {
    id: 'Pad', index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0],
    buttons: GAMEPAD_BUTTONS.map(() => ({ value: 0, pressed: false })),
  };
  input.gamepadSource = () => [pad];
  const padPress = (code: string) => {
    const b = pad.buttons[(GAMEPAD_BUTTONS as readonly string[]).indexOf(code)];
    b.value = 1;
    b.pressed = true;
    frame(scene);
    b.value = 0;
    b.pressed = false;
    frame(scene);
  };
  padPress('GamepadDpadDown');
  check('so does the D-pad', ui.focused === buttons[2]);
  press('ArrowDown');
  check('nothing further down: it stays', ui.focused === buttons[2]);
  padPress('GamepadSouth');
  press('Enter');
  eq('A / ✕ and Enter press the focused button', clicked, ['Quit', 'Quit']);
  press('Tab');
  check('Tab wraps to the first', ui.focused === buttons[0]);
  padPress('GamepadEast');
  press('Escape');
  eq('B / ○ and Esc cancel', cancelled, 2);
  input.mouseMove(400, 300 - 56, 0, 0);
  input.mouseButtons(1);
  frame(scene);
  input.mouseButtons(0);
  frame(scene);
  check('a click leaves the keyboard focus', ui.focused === null && clicked.at(-1) === 'Play');
  input.gamepadSource = null;
  input.reset();

  const row = menu.getComponent(Layout2D)!;
  row.direction = 'row';
  row.align = 'start';
  buttons[1].height = 20;
  buttons[2].gameObject.setActive(false);
  frame(scene);
  eq('a row from the left; inactive children are left out; align start is the top', buttons.slice(0, 2).map((b) => [...b.transform.position.slice(0, 2)]), [[-106, 0], [106, 12]]);
}

// ---- fingers: a stick and a button at once
{
  input.setActions([{ name: 'fire', type: 'button', controls: ['KeyF'] }]);
  ui.reset();
  input.reset();
  const scene = new Scene();
  const stick = scene.add(new GameObject('Stick')).attachComponent(new VirtualStick({ radius: 60 }));
  stick.transform.position = [100, 100, 0]; // from the bottom-left corner: (100, 500) on the view
  const fire = scene.add(new GameObject('Fire')).attachComponent(new Button({ anchor: 'bottom-right', action: 'fire', width: 80, height: 80 }));
  fire.transform.position = [-100, 100, 0]; // (700, 500)
  input.touchStart(1, 100 + 30, 500);
  input.touchStart(2, 700, 500);
  let state = { move: [0, 0], fire: false, ui: [false, false], mouse: true };
  frame(scene, () => (state = {
    move: input.vector('move'), fire: input.isDown('fire'), ui: input.touches.map((t) => t.ui), mouse: input.isDown('MouseLeft'),
  }));
  near('the stick pushed halfway right moves move', state.move, [0.5, 0]);
  check('while the other finger holds fire, and both are marked as the UI\'s', state.fire && state.ui.join() === 'true,true', JSON.stringify(state));
  input.touchMove(1, 100, 500 - 120);
  frame(scene, () => (state.move = input.vector('move')));
  near('pushed past its edge: full up', state.move, [0, 1]);
  input.touchEnd(1);
  frame(scene, () => (state.fire = input.isDown('fire')));
  check('lifting one finger leaves the other', state.fire && stick.knob[1] === 0);
  frame(scene, () => (state.move = input.vector('move')));
  near('the stick lets go of move', state.move, [0, 0]);
  input.touchEnd(2);
  frame(scene);
  frame(scene, () => (state.fire = input.isDown('fire')));
  check('and the button of fire', !state.fire);
  input.touchStart(3, 300, 300);
  frame(scene, () => (state.ui = input.touches.map((t) => t.ui)));
  check('a finger off the widgets is the game\'s', state.ui.join() === 'false');
  input.touchEnd(3);
  frame(scene);
  input.setActions([]);
}

// ---- the scene's uiHeight scales screen space, for drawing and for the pointer
{
  const { scene, w } = setup(new Button({ width: 160, height: 44 }));
  scene.uiHeight = 300; // a 600 px view: twice the size
  let clicks = 0;
  w.clicked.connect(() => clicks++);
  for (const x of [400 + 150, 400 + 170]) {
    input.mouseMove(x, 300, 0, 0);
    input.mouseButtons(1);
    frame(scene);
    input.mouseButtons(0);
    frame(scene);
  }
  eq('160 wide at twice the size: 150 px from the middle is on it, 170 isn\'t', clicks, 1);
  const m = w.targetMatrix(W, H);
  eq('the matrix scales and keeps the anchor', [m[0], m[5], m[12], m[13]], [2, -2, 400, 300]);
}

// ---- uiWidth keeps screen space within the view's width: the smaller scale wins
{
  eq('height only, width only, both, neither', [uiScale(720, 1440), uiScale(0, 1440, 1280, 640), uiScale(720, 1440, 1280, 640), uiScale(0, 600)], [2, 0.5, 0.5, 1]);
  eq('a wide view keeps the height\'s scale', uiScale(720, 720, 1280, 2560), 1);
  eq('a zero-sized view leaves it unscaled', uiScale(720, 0, 1280, 0), 1);
  // A 1280 × 720 layout on a portrait phone (W × H = 800 × 600 stands in): scaled by the width, not the height.
  const { scene, w } = setup(new Button({ width: 160, height: 44 }));
  scene.uiHeight = 300;
  scene.uiWidth = 1600;
  const m = w.targetMatrix(W, H);
  eq('the width limits the scale to a half', [m[0], m[5], m[12], m[13]], [0.5, -0.5, 400, 300]);
  let clicks = 0;
  w.clicked.connect(() => clicks++);
  for (const x of [400 + 35, 400 + 45]) {
    input.mouseMove(x, 300, 0, 0);
    input.mouseButtons(1);
    frame(scene);
    input.mouseButtons(0);
    frame(scene);
  }
  eq('160 wide at half the size: 35 px from the middle is on it, 45 isn\'t', clicks, 1);
}

// ---- the device used last
{
  input.reset();
  input.keyDown('KeyW');
  const k = input.lastDevice;
  input.mouseMove(1, 1, 3, 0);
  const m = input.lastDevice;
  input.touchStart(9, 10, 10);
  input.mouseMove(10, 10, 9, 9); // the finger acting as the mouse
  const t = input.lastDevice;
  input.touchEnd(9);
  input.endFrame();
  eq('keyboard, mouse, then touch (its mouse doesn\'t count)', [k, m, t], ['keyboard', 'mouse', 'touch']);
  input.keyUp('KeyW');
  input.reset();
}

// ---- saving
{
  const scene = new Scene();
  const menu = scene.add(new GameObject('Menu'));
  menu.attachComponent(new Layout2D({ direction: 'row', spacing: 4, align: 'end' }));
  menu.add(new GameObject('B')).attachComponent(new Button({ text: 'Go', action: 'jump', color: [1, 0, 0, 1] }));
  menu.add(new GameObject('T')).attachComponent(new Toggle({ checked: true, text: 'Sound' }));
  menu.add(new GameObject('S')).attachComponent(new Slider({ value: 3, max: 5, interactable: false }));
  scene.add(new GameObject('Stick')).attachComponent(new VirtualStick({ radius: 50, action: 'look' }));
  scene.uiHeight = 720;
  scene.uiWidth = 1280;
  const data = serializeScene(scene);
  const back = new Scene();
  const warnings: string[] = [];
  applySceneData(back, data, { mesh: () => null, texture: () => null }, warnings);
  const l = back.findByName('Menu')!.getComponent(Layout2D)!;
  const b = back.findByName('B')!.getComponent(Button)!;
  const t = back.findByName('T')!.getComponent(Toggle)!;
  const s = back.findByName('S')!.getComponent(Slider)!;
  const st = back.findByName('Stick')!.getComponent(VirtualStick)!;
  eq('widgets, the layout and the UI size load back', [l.direction, l.spacing, l.align, b.text, b.action, b.color, b.space, t.checked, s.value, s.interactable, st.radius, st.action, st.anchor, back.uiHeight, back.uiWidth, warnings], [
    'row', 4, 'end', 'Go', 'jump', [1, 0, 0, 1], 'screen', true, 3, false, 50, 'look', 'bottom-left', 720, 1280, [],
  ]);
  const copy = b.clone();
  copy.color[0] = 0;
  check('clones copy their colors and get their own signal', b.color[0] === 1 && copy.clicked !== b.clicked && copy.action === 'jump');
}
