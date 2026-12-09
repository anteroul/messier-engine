import { check, eq, near } from './harness';
import { InputState } from '@root/src/engine/input.ts';
import { Camera } from '@root/src/engine/camera.ts';
import { GAMEPAD_BUTTONS, applyDeadzone, type GamepadLike } from '@root/src/engine/gamepad.ts';
import {
  DEFAULT_ACTIONS, actionProblem, controlLabel, inputSettingsJSON, isControlCode, readInputSettings, type InputAction,
} from '@root/src/engine/inputActions.ts';

// ---- buttons come from PointerEvent.buttons, chords included
{
  const i = new InputState();
  i.mouseButtons(1);
  check('left down and pressed', i.isDown('MouseLeft') && i.pressed('MouseLeft') && !i.isDown('MouseRight'));
  i.endFrame();
  check('pressed lasts one frame', i.isDown('MouseLeft') && !i.pressed('MouseLeft'));
  i.mouseButtons(1 | 2); // right added while left is held: a pointermove, not a pointerdown
  check('chorded right pressed', i.pressed('MouseRight') && !i.pressed('MouseLeft'));
  i.endFrame();
  i.mouseButtons(1);
  check('chorded right released, left still held', i.released('MouseRight') && !i.isDown('MouseRight') && i.isDown('MouseLeft'));
  i.endFrame();
  i.mouseButtons(4 | 8 | 16);
  eq('middle, back and forward', ['MouseMiddle', 'MouseBack', 'MouseForward'].map((c) => i.pressed(c)), [true, true, true]);
  check('left released with them', i.released('MouseLeft'));
  i.endFrame();
  i.mouseButtons(0);
  check('all up', i.keys.length === 0 && i.released('MouseMiddle', 'MouseBack') && i.released('MouseForward'));
}

// ---- a click between two frames still counts once
{
  const i = new InputState();
  i.mouseButtons(1);
  i.mouseButtons(0);
  check('tap is pressed and released, not held', i.pressed('MouseLeft') && i.released('MouseLeft') && !i.isDown('MouseLeft'));
  i.endFrame();
  check('and gone next frame', !i.pressed('MouseLeft') && !i.released('MouseLeft'));
}

// ---- mouse codes mix with keys
{
  const i = new InputState();
  i.keyDown('Space');
  check('isDown across keys and buttons', i.isDown('MouseLeft', 'Space'));
  i.mouseButtons(2);
  eq('custom axis from buttons', i.axis(['MouseLeft'], ['MouseRight']), 1);
  i.mouseButtons(3);
  eq('both buttons cancel', i.axis(['MouseLeft'], ['MouseRight']), 0);
  i.reset();
  check('reset releases buttons', !i.isDown('MouseLeft', 'MouseRight', 'Space'));
  i.mouseButtons(1);
  check('a button held across a reset presses again', i.pressed('MouseLeft'));
}

// ---- position and movement
{
  const i = new InputState();
  check('not over before a move', !i.mouseOver);
  i.mouseMove(10, 20, 3, -1);
  i.mouseMove(12, 21, 2, 1);
  eq('position is the last one', [...i.mousePosition], [12, 21]);
  eq('movement adds up over the frame', [...i.mouseDelta], [5, 0]);
  check('over after a move', i.mouseOver);
  i.endFrame();
  eq('movement zeroed by endFrame', [...i.mouseDelta], [0, 0]);
  eq('position kept', [...i.mousePosition], [12, 21]);
  i.mouseLeave();
  check('not over after leaving', !i.mouseOver);
}

// ---- wheel: about 1 per notch in every delta mode, positive up
{
  const i = new InputState();
  i.mouseWheel(0, -100, 0);
  near('pixels: a notch up', i.scroll[1], 1);
  i.mouseWheel(0, 3, 1);
  near('lines: a notch down cancels it', i.scroll[1], 0);
  i.mouseWheel(1, 2, 2);
  near('pages', [...i.scroll], [1, -2]);
  i.endFrame();
  eq('scroll zeroed by endFrame', [...i.scroll], [0, 0]);
  i.mouseWheel(0, 50, 0);
  i.reset();
  eq('and by reset', [...i.scroll], [0, 0]);
}

// ---- ray under the pointer
{
  const i = new InputState();
  eq('no ray before a frame', i.mouseRay(), null);
  const cam = new Camera();
  cam.position = [0, 0, 10];
  cam.target = [0, 0, 0];
  cam.aspect = 2;
  i.setView(cam, 200, 100);
  eq('no ray while the pointer is off the canvas', i.mouseRay(), null);
  i.mouseMove(100, 50, 0, 0);
  const center = i.mouseRay()!;
  near('center ray looks along the view', center.dir, [0, 0, -1]);
  near('from the near plane', center.origin, [0, 0, 10 - cam.near], 1e-3);
  i.mouseMove(200, 50, 0, 0);
  const right = i.mouseRay()!;
  // The right edge of a 55° vertical view with aspect 2: x = 2·tan(27.5°) per unit of depth.
  const t = Math.tan((55 / 2) * Math.PI / 180) * 2;
  near('right edge ray', right.dir, [t / Math.hypot(t, 1), 0, -1 / Math.hypot(t, 1)], 1e-4);
  i.mouseMove(0, 0, 0, 0);
  const corner = i.mouseRay()!;
  check('top-left ray goes up and left', corner.dir[0] < 0 && corner.dir[1] > 0);
  i.pointerLockChanged(true);
  i.mouseLeave();
  near('locked: through the center, even off the canvas', i.mouseRay()!.dir, [0, 0, -1]);
  i.setView(cam, 0, 0);
  eq('no ray for a hidden canvas', i.mouseRay(), null);
}

// ---- pointer lock requests go through the host
{
  const i = new InputState();
  let released = 0;
  i.releasePointerLock = () => released++;
  i.lockPointer();
  check('lockPointer only asks', i.wantsPointerLock && !i.pointerLocked && released === 0);
  i.pointerLockChanged(true);
  check('the host reports the lock', i.pointerLocked && i.mouseOver);
  i.lockPointer(false);
  check('unlocking asks the host at once', !i.wantsPointerLock && released === 1);
  i.pointerLockChanged(false);
  i.lockPointer();
  i.pointerLockChanged(true);
  i.reset();
  check('reset lets go and forgets the request', !i.wantsPointerLock && released === 2);
}

// ---- gamepads: a stand-in pad in the standard layout, polled by beginFrame()
interface FakePad extends GamepadLike {
  buttons: { value: number; pressed: boolean }[];
  axes: number[];
  connected: boolean;
  rumbles: { strongMagnitude?: number; weakMagnitude?: number; duration?: number }[];
}
function fakePad(index = 0, id = 'Test Pad'): FakePad {
  const pad: FakePad = {
    id, index, connected: true, mapping: 'standard',
    buttons: GAMEPAD_BUTTONS.map(() => ({ value: 0, pressed: false })),
    axes: [0, 0, 0, 0],
    rumbles: [],
    vibrationActuator: { playEffect: async (_type, params) => void pad.rumbles.push(params ?? {}) },
  };
  return pad;
}
const press = (pad: FakePad, code: string, value = 1) => {
  const b = pad.buttons[(GAMEPAD_BUTTONS as readonly string[]).indexOf(code)];
  b.value = value;
  b.pressed = value >= 0.5;
};
/** One frame as Engine.step runs it: read the pads, (the update), then the frame's edges end. */
const frameOf = (i: InputState, update?: () => void) => {
  i.beginFrame();
  update?.();
  i.endFrame();
};

{
  const i = new InputState();
  const pad = fakePad();
  let list: (GamepadLike | null)[] = [null, pad];
  i.gamepadSource = () => list;
  i.beginFrame();
  eq('a connected pad is listed', i.gamepads.map((g) => [g.index, g.id, g.standard]), [[0, 'Test Pad', true]]);
  check('nothing held yet', !i.isDown('GamepadSouth') && i.keys.length === 0);
  i.endFrame();

  press(pad, 'GamepadSouth');
  i.beginFrame();
  check('a button press is a code like a key', i.isDown('GamepadSouth') && i.pressed('GamepadSouth') && i.gamepad()!.pressed('GamepadSouth'));
  eq('pressedCodes lists it', i.pressedCodes, ['GamepadSouth']);
  i.endFrame();
  i.beginFrame();
  check('pressed lasts one frame, held stays', i.isDown('GamepadSouth') && !i.pressed('GamepadSouth') && !i.gamepad()!.pressed('GamepadSouth'));
  i.endFrame();
  press(pad, 'GamepadSouth', 0);
  i.beginFrame();
  check('released', !i.isDown('GamepadSouth') && i.released('GamepadSouth') && i.gamepad()!.released('GamepadSouth'));
  i.endFrame();

  // Triggers are analog: held past halfway, their value in between.
  press(pad, 'GamepadRightTrigger', 0.3);
  i.beginFrame();
  near('trigger value', i.value('GamepadRightTrigger'), 0.3);
  check('a light squeeze is not held', !i.isDown('GamepadRightTrigger'));
  i.endFrame();
  press(pad, 'GamepadRightTrigger', 0.8);
  i.beginFrame();
  check('past halfway it presses', i.pressed('GamepadRightTrigger') && i.isDown('GamepadRightTrigger'));
  near('trigger(side)', i.gamepad()!.trigger('right'), 0.8);
  i.endFrame();
  press(pad, 'GamepadRightTrigger', 0.02);
  i.beginFrame();
  eq('a trigger resting just above 0 reads 0', i.value('GamepadRightTrigger'), 0);
  i.endFrame();

  // Sticks: a round dead zone, y up, and directions as codes.
  pad.axes[0] = 0.1;
  pad.axes[1] = -0.1;
  i.beginFrame();
  eq('inside the dead zone the stick is still', i.gamepad()!.stick('left'), [0, 0]);
  i.endFrame();
  pad.axes[0] = 0;
  pad.axes[1] = -1; // the Gamepad API's y points down: this is up
  i.beginFrame();
  near('full up reads [0, 1]', i.gamepad()!.stick('left'), [0, 1]);
  check('and presses GamepadLeftStickUp', i.pressed('GamepadLeftStickUp') && !i.isDown('GamepadLeftStickDown'));
  near('vertical axis follows the stick', i.axis('vertical'), 1);
  i.endFrame();
  pad.axes[1] = -0.5;
  i.beginFrame();
  const half = (0.5 - 0.15) / (0.95 - 0.15);
  near('a half-pushed stick is scaled past the dead zone', i.axis('vertical'), half, 1e-6);
  check('and below halfway it no longer holds the direction', !i.isDown('GamepadLeftStickUp') && i.released('GamepadLeftStickUp'));
  i.endFrame();
  pad.axes[1] = 0;
  pad.axes[2] = 0.7071;
  pad.axes[3] = 0.7071;
  i.beginFrame();
  const [rx, ry] = i.gamepad()!.stick('right');
  check('a diagonal stays diagonal, y flipped', Math.abs(rx + ry) < 1e-6 && rx > 0.9 / Math.SQRT2);
  i.endFrame();
  near('applyDeadzone keeps direction and reaches 1 before the rim', applyDeadzone(0, 0.96, 0.15), [0, 1]);
  eq('NaN axes read 0', applyDeadzone(NaN, 0, 0.15), [0, 0]);

  // Two pads: any pad counts; each has its own state; unplugging lets go.
  const second = fakePad(3, 'Second Pad');
  list = [pad, null, null, second];
  pad.axes.fill(0);
  i.beginFrame();
  i.endFrame();
  press(second, 'GamepadStart');
  i.beginFrame();
  eq('both listed in index order', i.gamepads.map((g) => g.index), [0, 3]);
  check('the second pad presses the shared code', i.pressed('GamepadStart'));
  check('per pad: only the second', i.gamepad(1)!.isDown('GamepadStart') && !i.gamepad(0)!.isDown('GamepadStart'));
  i.endFrame();
  press(pad, 'GamepadStart');
  i.beginFrame();
  check('held by both: no second press', i.isDown('GamepadStart') && !i.pressed('GamepadStart') && i.gamepad(0)!.pressed('GamepadStart'));
  i.endFrame();
  press(pad, 'GamepadStart', 0);
  i.beginFrame();
  check('one lets go, the other still holds', i.isDown('GamepadStart') && !i.released('GamepadStart'));
  i.endFrame();
  list = [pad];
  i.beginFrame();
  check('unplugged: the pad goes, its buttons are let go', i.gamepads.length === 1 && i.released('GamepadStart') && !i.isDown('GamepadStart'));
  i.endFrame();
  second.connected = false;
  list = [pad, second];
  i.beginFrame();
  eq('a disconnected pad is not listed', i.gamepads.length, 1);
  i.endFrame();

  // Rumble goes to the pad's actuator, clamped.
  i.rumble(2, 0.25, 0.5);
  eq('rumble reaches the pad', pad.rumbles, [{ duration: 500, strongMagnitude: 1, weakMagnitude: 0.25 }]);
  i.gamepad()!.rumble(0.5);
  eq('one pad: weak defaults to strong, 0.2 s', pad.rumbles[1], { duration: 200, strongMagnitude: 0.5, weakMagnitude: 0.5 });

  // A button held across a reset presses again, like keys and the mouse.
  press(pad, 'GamepadNorth');
  i.beginFrame();
  i.endFrame();
  i.reset();
  check('reset lets go', !i.isDown('GamepadNorth'));
  i.beginFrame();
  check('held across a reset: pressed again', i.pressed('GamepadNorth') && i.gamepad()!.pressed('GamepadNorth'));
  i.endFrame();
  i.gamepadSource = null;
  i.beginFrame();
  check('no source: no pads, nothing held', i.gamepads.length === 0 && !i.isDown('GamepadNorth'));
}

// ---- actions: names wherever a code goes
{
  const i = new InputState();
  eq('the built-in actions', i.actions.map((a) => `${a.name}:${a.type}`), ['horizontal:axis', 'vertical:axis', 'move:vector']);
  i.keyDown('KeyD');
  eq('horizontal from keys', i.axis('horizontal'), 1);
  i.keyDown('KeyA');
  eq('both sides cancel', i.axis('horizontal'), 0);
  i.keyUp('KeyA');
  i.keyDown('KeyW');
  near('move: a diagonal is at most 1 long', i.vector('move'), [Math.SQRT1_2, Math.SQRT1_2]);
  check('an axis action is held while pushed', i.isDown('horizontal') && i.isDown('move'));
  near('value of a vector is its length', i.value('move'), 1);
  eq('an unknown name is neither an action nor a held key', [i.axis('nothing'), i.isDown('nothing'), ...i.vector('nothing')], [0, false, 0, 0]);
  i.reset();

  i.setActions([
    { name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth'] },
    { name: 'horizontal', type: 'axis', negative: ['KeyJ'], positive: ['KeyL'] },
    { name: 'throttle', type: 'axis', negative: ['GamepadLeftTrigger'], positive: ['GamepadRightTrigger'] },
  ]);
  eq('project actions after the built-in ones, which they can redefine', i.actions.map((a) => a.name), ['horizontal', 'vertical', 'move', 'jump', 'throttle']);
  i.keyDown('KeyD');
  eq('a redefined built-in drops its old keys', i.axis('horizontal'), 0);
  i.keyDown('KeyL');
  eq('and uses its new ones', i.axis('horizontal'), 1);
  near('move keeps its own bindings', i.vector('move'), [1, 0]);
  i.reset();

  // Edges at the action level: a second control doesn't press it again; a tap between updates counts.
  i.keyDown('Space');
  check('pressed through a key', i.pressed('jump') && i.isDown('jump'));
  i.endFrame();
  check('held, not pressed again', i.isDown('jump') && !i.pressed('jump'));
  const pad = fakePad();
  i.gamepadSource = () => [pad];
  press(pad, 'GamepadSouth');
  i.beginFrame();
  check('another control of a held action: no new press', !i.pressed('jump') && i.pressed('GamepadSouth'));
  i.endFrame();
  i.keyUp('Space');
  check('one control let go, the other holds it', i.isDown('jump') && !i.released('jump'));
  i.endFrame();
  press(pad, 'GamepadSouth', 0);
  i.beginFrame();
  check('released when the last one lets go', i.released('jump') && !i.isDown('jump'));
  i.endFrame();
  i.beginFrame();
  check('released lasts one update', !i.released('jump'));
  i.endFrame();
  i.keyDown('Space');
  i.keyUp('Space');
  check('a tap between updates: pressed and released together', i.pressed('jump') && i.released('jump') && !i.isDown('jump'));
  i.endFrame();
  check('and gone after', !i.pressed('jump') && !i.released('jump'));

  // Analog through actions.
  press(pad, 'GamepadRightTrigger', 0.6);
  press(pad, 'GamepadLeftTrigger', 0.2);
  i.beginFrame();
  near('an axis of triggers', i.axis('throttle'), 0.4, 1e-6);
  near('code lists work as axes too, analog', i.axis(['GamepadLeftTrigger'], ['GamepadRightTrigger']), 0.4, 1e-6);
  near('and lists may name actions', i.axis([], ['jump', 'throttle']), 0.4, 1e-6);
  near('vector from code lists, clamped', i.vector(['KeyA'], ['GamepadRightTrigger'], [], ['GamepadRightTrigger']), [0.6, 0.6]);
  i.endFrame();
  press(pad, 'GamepadRightTrigger', 0);
  press(pad, 'GamepadLeftTrigger', 0);
  pad.axes[0] = -1;
  i.beginFrame();
  near('the built-in move follows the left stick', i.vector('move'), [-1, 0]);
  i.endFrame();

  // Rebinding at runtime, and back.
  i.setAction({ name: 'jump', type: 'button', controls: ['KeyK'] });
  i.keyDown('KeyK');
  check('setAction rebinds', i.pressed('jump'));
  eq('action() is a copy of the definition', i.action('jump'), { name: 'jump', type: 'button', controls: ['KeyK'] });
  const copy = i.action('jump') as { controls: string[] };
  copy.controls.push('KeyX');
  eq('changing the copy changes nothing', i.action('jump'), { name: 'jump', type: 'button', controls: ['KeyK'] });
  i.resetActions();
  check('resetActions goes back to the project\'s', !i.isDown('jump') && i.action('jump')!.type === 'button');
  i.setActions([]);
  eq('setActions([]) leaves the built-in ones', i.actions.length, DEFAULT_ACTIONS.length);
  check('and the project\'s are gone', i.action('jump') === null);
}

// ---- touches
{
  const i = new InputState();
  i.touchStart(7, 10, 20);
  i.touchStart(9, 100, 50);
  eq('touches in the order they began', i.touches.map((t) => [t.id, t.began, t.ended]), [[7, true, false], [9, true, false]]);
  i.endFrame();
  i.touchMove(7, 13, 24);
  i.touchMove(7, 15, 30);
  const t = i.touches[0];
  eq('position, start and the frame\'s movement', [t.position, t.start, t.delta, t.began], [[15, 30], [10, 20], [5, 10], false]);
  i.endFrame();
  eq('movement is per frame', [...i.touches[0].delta], [0, 0]);
  i.touchEnd(7);
  eq('a lifted finger is listed once more, ended', i.touches.map((x) => [x.id, x.ended]), [[7, true], [9, false]]);
  i.endFrame();
  eq('then it\'s gone', i.touches.map((x) => x.id), [9]);
  i.touchMove(42, 1, 1);
  i.touchEnd(42);
  eq('moves and ends of unknown fingers are ignored', i.touches.map((x) => x.id), [9]);
  i.touchStart(3, 5, 5);
  i.touchEnd(3);
  eq('a tap between frames: began and ended in one frame', i.touches.filter((x) => x.id === 3).map((x) => [x.began, x.ended]), [[true, true]]);
  i.reset();
  eq('reset forgets every finger', i.touches.length, 0);
  check('touches are not the mouse (the host emulates it)', !i.isDown('MouseLeft'));
  const cam = new Camera();
  cam.position = [0, 0, 10];
  cam.target = [0, 0, 0];
  i.setView(cam, 200, 100);
  near('screenRay through a point of the view', i.screenRay(100, 50)!.dir, [0, 0, -1]);
}

// ---- reading and checking actions (project.json's "input")
{
  const warnings: string[] = [];
  const s = readInputSettings(
    {
      actions: [
        { name: ' jump ', type: 'button', controls: ['Space', 'Space', 'GamepadSouth', 3, ''] },
        { name: 'steer', type: 'axis', negative: ['KeyA'], positive: 'KeyD' },
        { name: 'jump', type: 'button', controls: ['KeyJ'] },
        { name: 'bad', type: 'trigger' },
        'nope',
        { name: 'look', type: 'vector', left: ['GamepadRightStickLeft'], up: ['GamepadRightStickUp'], extra: 1 },
      ],
    },
    warnings,
  );
  eq('cleaned up: trimmed names, unique strings, missing lists empty', s.actions, [
    { name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth'] },
    { name: 'steer', type: 'axis', negative: ['KeyA'], positive: [] },
    { name: 'look', type: 'vector', left: ['GamepadRightStickLeft'], right: [], down: [], up: ['GamepadRightStickUp'] },
  ]);
  eq('a warning per dropped action', warnings.length, 3);
  eq('nothing to read: no actions', readInputSettings(undefined), { actions: [] });
  const w2: string[] = [];
  eq('not an object', [readInputSettings([1], w2).actions.length, w2.length], [0, 1]);
  eq('no actions: nothing written', inputSettingsJSON({ actions: [] }), undefined);
  eq('unknown controls are kept for check to report', readInputSettings({ actions: [{ name: 'x', type: 'button', controls: ['Spacebar'] }] }).actions[0], { name: 'x', type: 'button', controls: ['Spacebar'] });

  const problem = (a: InputAction) => actionProblem(a);
  eq('a good action', problem({ name: 'fire', type: 'button', controls: ['MouseLeft', 'GamepadRightTrigger', 'KeyF'] }), null);
  check('unknown controls are named', /unknown control "Spacebar"/.test(problem({ name: 'fire', type: 'button', controls: ['Spacebar'] }) ?? ''));
  check('a code is not a name', /code of a control/.test(problem({ name: 'Space', type: 'button', controls: [] }) ?? ''));
  check('names need text', /needs a name/.test(problem({ name: ' ', type: 'button', controls: [] }) ?? ''));
  eq('codes', ['KeyW', 'Digit0', 'F24', 'Numpad5', 'MouseBack', 'GamepadHome', 'GamepadRightStickRight', 'Spacebar', 'W'].map(isControlCode), [true, true, true, true, true, true, true, false, false]);
  eq('labels', ['KeyW', 'Digit3', 'ArrowLeft', 'GamepadSouth', 'GamepadLeftStickUp', 'MouseRight', 'Space', 'Numpad7'].map(controlLabel), ['W', '3', '←', 'A / ✕', 'Left stick ↑', 'Right Click', 'Space', 'Num 7']);
  check('the built-in actions bind only known controls', DEFAULT_ACTIONS.every((a) => actionProblem(a) === null));
}
