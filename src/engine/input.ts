import type { Camera, Ray } from './camera';
import { GAMEPAD_CONTROLS, GamepadState, PRESS_POINT, gamepadControlIndex, type GamepadLike } from './gamepad';
import { DEFAULT_ACTIONS, actionControls, copyAction, type InputAction } from './inputActions';

/** The built-in axes (WASD, the arrow keys, the left stick and the D-pad). `vertical` is positive for W / Up. */
export type AxisName = 'horizontal' | 'vertical';

/** Mouse buttons, usable wherever a key code is (`input.pressed('MouseLeft')`, custom axes…). */
export type MouseButton = 'MouseLeft' | 'MouseRight' | 'MouseMiddle' | 'MouseBack' | 'MouseForward';

// The bits of `PointerEvent.buttons`.
const MOUSE_BITS: [bit: number, code: MouseButton][] = [
  [1, 'MouseLeft'],
  [2, 'MouseRight'],
  [4, 'MouseMiddle'],
  [8, 'MouseBack'],
  [16, 'MouseForward'],
];

// `WheelEvent.deltaMode` → units per wheel notch (pixels, lines, pages), so a notch is about 1 everywhere.
const WHEEL_NOTCH = [100, 3, 1];

/** The kind of device the player used last: for button prompts, or to show touch controls only on touch screens. */
export type InputDevice = 'keyboard' | 'mouse' | 'gamepad' | 'touch';

/** A finger on a touch screen, as `input.touches` lists it. Positions are CSS pixels from the view's top-left, y down. */
export interface TouchPoint {
  /** The same for as long as the finger stays down. */
  readonly id: number;
  readonly position: readonly [x: number, y: number];
  /** Where it touched down. */
  readonly start: readonly [x: number, y: number];
  /** How far it moved this frame. */
  readonly delta: readonly [dx: number, dy: number];
  /** It touched down this frame. */
  readonly began: boolean;
  /** It was lifted (or the browser cancelled it) this frame, the last one it's listed in. */
  readonly ended: boolean;
  /** A UI widget took it (it touched down on one): games usually leave it alone. */
  readonly ui: boolean;
}

interface TouchRecord {
  id: number;
  position: [number, number];
  start: [number, number];
  delta: [number, number];
  began: boolean;
  ended: boolean;
  ui: boolean;
}

/** The keys that edit typed text (`input.textInput`). */
export type TextEditKey = 'Backspace' | 'Delete' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End';
export const TEXT_EDIT_KEYS: readonly TextEditKey[] = ['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];

/** One step of typing: text to insert, or an editing key. */
export type TextEdit = { text: string } | { key: TextEditKey };

/**
 * Keyboard, mouse, gamepad and touch state for scripts. Keys go by `KeyboardEvent.code` ('KeyW', 'ArrowUp', 'Space',
 * 'ShiftLeft'…), so bindings don't move with the keyboard layout. Mouse buttons (`'MouseLeft'`, `'MouseRight'`…) and
 * gamepad controls (`'GamepadSouth'`, `'GamepadLeftStickUp'`… see GAMEPAD_BUTTONS) are codes in the same sets, and
 * any gamepad counts. Input actions (inputActions.ts) name what the player does and go wherever a code does:
 * `input.pressed('jump')`, `input.axis('horizontal')`, `input.vector('move')`.
 *
 * The engine never listens to the DOM itself: the host (the editor, or a game page) forwards events with
 * `keyDown`/`keyUp`/`mouseButtons`/`mouseMove`/`mouseWheel`/`touchStart`…, and gives a `gamepadSource` that
 * `beginFrame()` polls, which lets it decide when the game has the input. `Engine` calls `beginFrame()` before each
 * update and `endFrame()` after it, so `pressed`/`released` are true for exactly one update, even for a tap that went
 * down and up between two frames, and `mouseDelta`/`scroll` add up one frame's movement.
 */
export class InputState {
  private readonly down = new Set<string>();
  private readonly pressedNow = new Set<string>();
  private readonly releasedNow = new Set<string>();
  private mouseBits = 0;
  private readonly position: [number, number] = [0, 0];
  private readonly delta: [number, number] = [0, 0];
  private readonly wheel: [number, number] = [0, 0];
  private over = false;
  private locked = false;
  private view: Camera | null = null;
  private viewWidth = 0;
  private viewHeight = 0;
  private readonly pads: GamepadState[] = [];
  /** The controls any pad holds, as last passed on to the sets above (a mask over GAMEPAD_CONTROLS). */
  private padMask = 0;
  private readonly padValues = new Float32Array(GAMEPAD_CONTROLS.length);
  private readonly touchMap = new Map<number, TouchRecord>();
  private readonly actionMap = new Map<string, InputAction>();
  private projectActions: InputAction[] = [];
  /** Actions held at the end of the last update, for their edges. */
  private readonly actionsHeld = new Set<string>();
  /** Actions pressed by `pressAction()` (on-screen controls), as `[x, y]`; and those let go, cleared after the update. */
  private readonly pressedActions = new Map<string, [number, number]>();
  private readonly letGo = new Set<string>();
  /** Codes whose press a UI widget took: invisible to scripts until they're let go. */
  private readonly consumed = new Set<string>();
  private device: InputDevice | null = null;
  private readonly typed: TextEdit[] = [];
  private textWanted = false;

  /**
   * Set by `lockPointer()`. Browsers only lock the pointer from inside a user gesture, so the host locks it on the
   * next click on the canvas while this is set.
   */
  wantsPointerLock = false;
  /** Set by the host: lets go of a pointer lock (`lockPointer(false)`, `reset()`). */
  releasePointerLock: (() => void) | null = null;
  /**
   * Set by the host: called when `wantsTextInput` changes, so it can start or stop forwarding typed text (and show a
   * touch screen's keyboard).
   */
  textInputChanged: ((on: boolean) => void) | null = null;
  /** Set by the host: the gamepads connected now (a browser's `navigator.getGamepads()`), polled once a frame. */
  gamepadSource: (() => readonly (GamepadLike | null)[]) | null = null;
  /** Sticks read 0 inside this radius (0…0.9), so a stick at rest doesn't drift. */
  deadzone = 0.15;

  constructor() {
    this.setActions([]);
  }

  /** True while any of the keys, buttons or actions is held (an analog control past halfway). */
  isDown(...codes: string[]): boolean {
    return codes.some((c) => {
      const a = this.actionMap.get(c);
      return a ? this.held(a) : this.down.has(c);
    });
  }

  /** True on the update after any of the keys, buttons or actions went down (key repeat doesn't count). */
  pressed(...codes: string[]): boolean {
    return codes.some((c) => {
      const a = this.actionMap.get(c);
      return a ? !this.actionsHeld.has(a.name) && (this.held(a) || this.boundIn(a, this.pressedNow)) : this.pressedNow.has(c);
    });
  }

  /** True on the update after any of the keys, buttons or actions was let go. */
  released(...codes: string[]): boolean {
    return codes.some((c) => {
      const a = this.actionMap.get(c);
      if (!a) return this.releasedNow.has(c);
      // An action tapped between two updates (down and up again) is pressed and released in the same one.
      return !this.held(a) && (this.actionsHeld.has(a.name) || this.boundIn(a, this.releasedNow));
    });
  }

  /**
   * How strongly any of the controls or actions is held, 0…1: keys and buttons give 0 or 1, triggers and stick
   * directions anything between; an axis or vector action its size.
   */
  value(...codes: string[]): number {
    let max = 0;
    for (const c of codes) {
      const a = this.actionMap.get(c);
      const v = a ? Math.hypot(...this.actionValue(a)) : this.controlValue(c);
      if (v > max) max = v;
    }
    return max;
  }

  /**
   * -1…1: an axis action (the built-in `'horizontal'`: A/D, ←/→, the left stick and the D-pad; `'vertical'`: S/W,
   * ↓/↑…), or your own negative and positive lists of controls (or actions). Keys give -1, 0 or 1, sticks anything
   * between. Holding both sides gives 0.
   */
  axis(name: AxisName | (string & {})): number;
  axis(negative: readonly string[], positive: readonly string[]): number;
  axis(a: string | readonly string[], b?: readonly string[]): number {
    if (typeof a === 'string') {
      const action = this.actionMap.get(a);
      return action ? this.actionValue(action)[0] : 0;
    }
    return this.value(...(b ?? [])) - this.value(...a);
  }

  /**
   * A direction `[x, y]`, y up, at most 1 long: a vector action (the built-in `'move'`: WASD, the arrow keys, the
   * left stick and the D-pad), or your own lists of controls for left, right, down and up. An axis or button action
   * gives `[value, 0]`.
   */
  vector(name: string): [x: number, y: number];
  vector(left: readonly string[], right: readonly string[], down: readonly string[], up: readonly string[]): [x: number, y: number];
  vector(a: string | readonly string[], right?: readonly string[], down?: readonly string[], up?: readonly string[]): [x: number, y: number] {
    if (typeof a === 'string') {
      const action = this.actionMap.get(a);
      return action ? this.actionValue(action) : [0, 0];
    }
    return clampLength(this.value(...(right ?? [])) - this.value(...a), this.value(...(up ?? [])) - this.value(...(down ?? [])));
  }

  /** Keys, mouse buttons and gamepad controls currently held, for debugging. */
  get keys(): string[] {
    return [...this.down];
  }

  /** Keys, mouse buttons and gamepad controls that went down since the last update: for "press a key" prompts. */
  get pressedCodes(): string[] {
    return [...this.pressedNow];
  }

  /** The kind of device used last (null before any input). Touches don't count as the mouse they also act as. */
  get lastDevice(): InputDevice | null {
    return this.device;
  }

  /**
   * Presses an action as if one of its controls were held: `x` (0…1 for a button, -1…1 for an axis) and, for a vector,
   * `y`. On-screen controls use it (a UI button's `action`, a virtual stick), and so can scripts and tests. It stays
   * pressed until `releaseAction()`, which takes effect after the update, so a tap is always seen.
   */
  pressAction(name: string, x = 1, y = 0): void {
    this.pressedActions.set(name, [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0]);
    this.letGo.delete(name);
  }

  /** Lets go of an action pressed with `pressAction()`, after this update. */
  releaseAction(name: string): void {
    if (this.pressedActions.has(name)) this.letGo.add(name);
  }

  /**
   * Hides a key or button's current press from scripts until it's let go (and its release too): a UI widget that took
   * a click consumes `'MouseLeft'`, so the game doesn't also shoot.
   */
  consume(code: string): void {
    const held = this.down.delete(code);
    this.pressedNow.delete(code);
    if (held) this.consumed.add(code);
    else this.releasedNow.delete(code); // a tap between two updates: its release goes too
  }

  /**
   * Whether the game wants typed text now. A focused TextField sets it; a script reading `textInput` itself sets it
   * too. While it's set the host forwards typing (and shows the keyboard on a touch screen, after the next tap).
   */
  get wantsTextInput(): boolean {
    return this.textWanted;
  }
  set wantsTextInput(on: boolean) {
    if (this.textWanted === !!on) return;
    this.textWanted = !!on;
    this.textInputChanged?.(this.textWanted);
  }

  /**
   * This update's typing, in order and with key repeats: text (characters, a paste, a word from an input method) and
   * the editing keys. Only while `wantsTextInput` is set.
   */
  get textInput(): readonly TextEdit[] {
    return this.typed;
  }

  /** The text typed this update (`textInput`'s characters together). */
  get typedText(): string {
    let s = '';
    for (const e of this.typed) if ('text' in e) s += e.text;
    return s;
  }

  /** Hides every keyboard key's press but the modifiers' from scripts until it's let go (a text field has the keyboard). */
  _consumeKeys(): void {
    for (const c of [...this.down, ...this.pressedNow]) {
      if (!/^(Mouse|Gamepad|Shift|Control|Alt|Meta)/.test(c)) this.consume(c);
    }
  }

  /** Whether a press that `consume()` took is still held. */
  isConsumed(code: string): boolean {
    return this.consumed.has(code);
  }

  /** Marks a touch as taken by a UI widget (`TouchPoint.ui`). */
  claimTouch(id: number): void {
    const t = this.touchMap.get(id);
    if (t) t.ui = true;
  }

  // ---- actions

  /** Every action: the built-in ones (as the project or `setAction()` redefined them), then the others. */
  get actions(): InputAction[] {
    return [...this.actionMap.values()].map(copyAction);
  }

  /** An action's definition (a copy), or null when there's none by that name. */
  action(name: string): InputAction | null {
    const a = this.actionMap.get(name);
    return a ? copyAction(a) : null;
  }

  /**
   * Uses a project's actions (`project.input.actions`): they're added to the built-in ones, or replace those of the
   * same name. The editor, built games and `messier run` call it when a project loads.
   */
  setActions(actions: readonly InputAction[]): void {
    this.projectActions = actions.map(copyAction);
    this.resetActions();
  }

  /** Adds an action, or rebinds one, until the actions are set or reset again: for a key-binding menu. */
  setAction(action: InputAction): void {
    this.actionMap.set(action.name, copyAction(action));
    this.actionsHeld.delete(action.name);
  }

  /** Back to the project's actions, undoing `setAction()`. */
  resetActions(): void {
    this.actionMap.clear();
    for (const a of DEFAULT_ACTIONS) this.actionMap.set(a.name, copyAction(a));
    for (const a of this.projectActions) this.actionMap.set(a.name, copyAction(a));
    this.actionsHeld.clear();
  }

  // ---- mouse

  /** The pointer in CSS pixels from the canvas's top-left corner (y down), where it last was over the canvas. */
  get mousePosition(): readonly [x: number, y: number] {
    return this.position;
  }

  /** How far the mouse moved this frame, in CSS pixels (y down). Keeps working while the pointer is locked. */
  get mouseDelta(): readonly [dx: number, dy: number] {
    return this.delta;
  }

  /** The wheel this frame, about 1 per notch: `y` positive scrolling up (away), `x` positive to the right. */
  get scroll(): readonly [x: number, y: number] {
    return this.wheel;
  }

  /** Whether the pointer is over the canvas (always while it's locked). */
  get mouseOver(): boolean {
    return this.over || this.locked;
  }

  /** Whether the pointer is locked to the game (hidden, only `mouseDelta` moves), see `lockPointer()`. */
  get pointerLocked(): boolean {
    return this.locked;
  }

  /**
   * The world ray under the pointer, through the camera the last frame was rendered with (the scene camera in Play),
   * for `raycastScene()` or `scene.physics.raycast()`. While the pointer is locked, the ray through the view's
   * center. Null before the first frame or while the pointer is off the canvas.
   */
  mouseRay(): Ray | null {
    if (!this.view || this.viewWidth <= 0 || this.viewHeight <= 0 || !this.mouseOver) return null;
    const [x, y] = this.locked ? [this.viewWidth / 2, this.viewHeight / 2] : this.position;
    return this.screenRay(x, y);
  }

  /** The world ray through a point of the view (CSS pixels, y down), e.g. a touch's position. Null before a frame. */
  screenRay(x: number, y: number): Ray | null {
    if (!this.view || this.viewWidth <= 0 || this.viewHeight <= 0) return null;
    return this.view.screenRay(x, y, this.viewWidth, this.viewHeight);
  }

  /**
   * Hides the pointer and keeps it in the game, for mouse look: only `mouseDelta` changes. Browsers grant it on the
   * next click on the game, and Esc always lets go (another click locks it again while it's still wanted).
   */
  lockPointer(on = true): void {
    this.wantsPointerLock = on;
    if (!on && this.locked) this.releasePointerLock?.();
  }

  // ---- gamepads

  /** The connected gamepads, in the browser's order: `gamepads[1]` is the second player's. */
  get gamepads(): readonly GamepadState[] {
    return this.pads;
  }

  /** The `n`-th connected gamepad (default the first), or null. */
  gamepad(n = 0): GamepadState | null {
    return this.pads[n] ?? null;
  }

  /** Shakes every connected gamepad that can (see `GamepadState.rumble`; one pad: `input.gamepad(n)?.rumble(…)`). */
  rumble(strong: number, weak = strong, seconds = 0.2): void {
    for (const pad of this.pads) pad.rumble(strong, weak, seconds);
  }

  // ---- touch

  /** Fingers on the screen, in the order they touched down, including those lifted this frame (`ended`). */
  get touches(): readonly TouchPoint[] {
    return [...this.touchMap.values()];
  }

  // ---- what the host calls

  keyDown(code: string): void {
    if (!code.startsWith('Mouse') && !code.startsWith('Gamepad')) this.device = 'keyboard';
    if (this.down.has(code) || this.consumed.has(code)) return; // auto-repeat, or a press a widget took
    this.down.add(code);
    this.pressedNow.add(code);
  }

  /** Text typed while `wantsTextInput` is set (control characters are dropped). */
  typeText(text: string): void {
    if (!this.textWanted) return;
    const clean = String(text).replace(/[\u0000-\u001f\u007f]/g, '');
    if (clean) this.typed.push({ text: clean });
  }

  /** An editing key pressed (or repeated) while `wantsTextInput` is set. */
  typeKey(key: TextEditKey): void {
    if (this.textWanted && TEXT_EDIT_KEYS.includes(key)) this.typed.push({ key });
  }

  keyUp(code: string): void {
    if (this.consumed.delete(code)) return;
    if (!this.down.delete(code)) return;
    this.releasedNow.add(code);
  }

  /** The host passes `PointerEvent.buttons` from every pointer event: chords arrive as moves with other buttons. */
  mouseButtons(buttons: number): void {
    const changed = buttons ^ this.mouseBits;
    if (changed && this.touchMap.size === 0) this.device = 'mouse';
    this.mouseBits = buttons;
    for (const [bit, code] of MOUSE_BITS) {
      if (!(changed & bit)) continue;
      if (buttons & bit) this.keyDown(code);
      else this.keyUp(code);
    }
  }

  /** The host passes the pointer's canvas position (CSS pixels, y down) and `movementX`/`movementY`. */
  mouseMove(x: number, y: number, dx: number, dy: number): void {
    if ((dx || dy) && this.touchMap.size === 0) this.device = 'mouse';
    this.position[0] = x;
    this.position[1] = y;
    this.delta[0] += dx;
    this.delta[1] += dy;
    this.over = true;
  }

  /** The host passes `WheelEvent.deltaX`, `deltaY` and `deltaMode`. */
  mouseWheel(dx: number, dy: number, deltaMode = 0): void {
    const notch = WHEEL_NOTCH[deltaMode] ?? 1;
    this.wheel[0] += dx / notch;
    this.wheel[1] -= dy / notch;
  }

  /** The pointer left the canvas. */
  mouseLeave(): void {
    this.over = false;
  }

  /** The host reports pointer lock changes (granted, or let go by Esc or the browser). */
  pointerLockChanged(locked: boolean): void {
    this.locked = locked;
  }

  /** A finger touched down at a canvas position (CSS pixels, y down). `id`: the pointer's id. */
  touchStart(id: number, x: number, y: number): void {
    this.device = 'touch';
    this.touchMap.delete(id);
    this.touchMap.set(id, { id, position: [x, y], start: [x, y], delta: [0, 0], began: true, ended: false, ui: false });
  }

  touchMove(id: number, x: number, y: number): void {
    const t = this.touchMap.get(id);
    if (!t || t.ended) return;
    t.delta[0] += x - t.position[0];
    t.delta[1] += y - t.position[1];
    t.position[0] = x;
    t.position[1] = y;
  }

  /** The finger was lifted, or the browser cancelled the touch. It stays listed, as `ended`, until the next update. */
  touchEnd(id: number): void {
    const t = this.touchMap.get(id);
    if (t) t.ended = true;
  }

  /** The camera and canvas size (CSS pixels) the last frame was rendered with. `Engine` sets it after rendering. */
  setView(camera: Camera | null, width: number, height: number): void {
    this.view = camera;
    this.viewWidth = width;
    this.viewHeight = height;
  }

  /** The size of the view (CSS pixels) the last frame was rendered at: what screen positions are measured in. */
  get viewSize(): readonly [width: number, height: number] {
    return [this.viewWidth, this.viewHeight];
  }

  /**
   * Forget everything, e.g. on window blur, where keyup events never arrive. Also lets go of a pointer lock. Gamepad
   * controls still held press again on the next frame.
   */
  reset(): void {
    this.down.clear();
    this.pressedNow.clear();
    this.releasedNow.clear();
    this.mouseBits = 0;
    this.delta.fill(0);
    this.wheel.fill(0);
    this.touchMap.clear();
    for (const pad of this.pads) pad.clear();
    this.padMask = 0;
    this.padValues.fill(0);
    this.actionsHeld.clear();
    this.pressedActions.clear();
    this.letGo.clear();
    this.consumed.clear();
    this.typed.length = 0;
    this.wantsTextInput = false;
    this.wantsPointerLock = false;
    if (this.locked) this.releasePointerLock?.();
  }

  /** Before each update: reads the gamepads. */
  beginFrame(): void {
    const seen = new Set<number>();
    for (const p of this.gamepadSource?.() ?? []) {
      if (!p?.connected || seen.has(p.index)) continue;
      seen.add(p.index);
      let pad = this.pads.find((s) => s.index === p.index);
      if (!pad) {
        pad = new GamepadState(p.index);
        this.pads.push(pad);
        this.pads.sort((a, b) => a.index - b.index);
      }
      pad.update(p, this.deadzone);
    }
    for (let i = this.pads.length - 1; i >= 0; i--) if (!seen.has(this.pads[i].index)) this.pads.splice(i, 1);

    // Any pad counts: a control is held while one holds it, as strongly as the strongest one.
    let mask = 0;
    this.padValues.fill(0);
    for (const pad of this.pads) {
      mask |= pad.mask;
      for (let i = 0; i < this.padValues.length; i++) this.padValues[i] = Math.max(this.padValues[i], pad.valueAt(i));
    }
    const changed = mask ^ this.padMask;
    this.padMask = mask;
    if (changed & mask) this.device = 'gamepad';
    if (changed) {
      GAMEPAD_CONTROLS.forEach((code, i) => {
        if (!(changed & (1 << i))) return;
        if (mask & (1 << i)) this.keyDown(code);
        else this.keyUp(code);
      });
    }
  }

  /** After each update: this frame's presses, releases, movement and lifted fingers are over. */
  endFrame(): void {
    this.actionsHeld.clear();
    for (const a of this.actionMap.values()) if (this.held(a)) this.actionsHeld.add(a.name);
    for (const name of this.letGo) this.pressedActions.delete(name);
    this.letGo.clear();
    this.pressedNow.clear();
    this.releasedNow.clear();
    this.typed.length = 0;
    this.delta.fill(0);
    this.wheel.fill(0);
    for (const [id, t] of this.touchMap) {
      if (t.ended) this.touchMap.delete(id);
      else {
        t.began = false;
        t.delta[0] = t.delta[1] = 0;
      }
    }
  }

  // ---- internals

  /** A control's value, 0…1 (keys and buttons are 0 or 1). */
  private controlValue(code: string): number {
    const i = gamepadControlIndex(code);
    return i >= 0 ? this.padValues[i] : this.down.has(code) ? 1 : 0;
  }

  /** An action's value as `[x, y]`: `[value, 0]` for buttons and axes. */
  private actionValue(a: InputAction): [number, number] {
    const max = (codes: readonly string[]) => {
      let m = 0;
      for (const c of codes) m = Math.max(m, this.controlValue(c));
      return m;
    };
    const [px, py] = this.pressedActions.get(a.name) ?? [0, 0];
    switch (a.type) {
      case 'button':
        return [Math.max(max(a.controls), px), 0];
      case 'axis':
        return [Math.max(-1, Math.min(1, max(a.positive) - max(a.negative) + px)), 0];
      case 'vector':
        return clampLength(max(a.right) - max(a.left) + px, max(a.up) - max(a.down) + py);
    }
  }

  private held(a: InputAction): boolean {
    return Math.hypot(...this.actionValue(a)) >= PRESS_POINT;
  }

  /** Whether any control bound to the action is in `set` (this frame's presses or releases). */
  private boundIn(a: InputAction, set: ReadonlySet<string>): boolean {
    return set.size > 0 && actionControls(a).some((c) => set.has(c));
  }
}

function clampLength(x: number, y: number): [number, number] {
  const len = Math.hypot(x, y);
  return len > 1 ? [x / len, y / len] : [x, y];
}

/** The keyboard, mouse, gamepads and touches, shared by every script: `import { input } from 'messier'`. */
export const input = new InputState();
