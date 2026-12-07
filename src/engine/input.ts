import type { Camera, Ray } from './camera';

/** Built-in axes: WASD and the arrow keys. `vertical` is positive for W / Up. */
export type AxisName = 'horizontal' | 'vertical';

/** Mouse buttons, usable wherever a key code is (`input.pressed('MouseLeft')`, custom axes…). */
export type MouseButton = 'MouseLeft' | 'MouseRight' | 'MouseMiddle' | 'MouseBack' | 'MouseForward';

const AXES: Record<AxisName, [negative: string[], positive: string[]]> = {
  horizontal: [['KeyA', 'ArrowLeft'], ['KeyD', 'ArrowRight']],
  vertical: [['KeyS', 'ArrowDown'], ['KeyW', 'ArrowUp']],
};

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

/**
 * Keyboard and mouse state for scripts. Keys go by `KeyboardEvent.code` ('KeyW', 'ArrowUp', 'Space',
 * 'ShiftLeft'…), so bindings don't move with the keyboard layout; mouse buttons are the codes `'MouseLeft'`,
 * `'MouseRight'`, `'MouseMiddle'`, `'MouseBack'` and `'MouseForward'` in the same sets.
 *
 * The engine never listens to the DOM itself: the host (the editor, or a game page) forwards events with
 * `keyDown`/`keyUp`/`mouseButtons`/`mouseMove`/`mouseWheel`, which lets it decide when the game has the input.
 * `Engine` calls `endFrame()` after each update, so `pressed`/`released` are true for exactly one update, even for a
 * tap that went down and up between two frames, and `mouseDelta`/`scroll` add up one frame's movement.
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

  /**
   * Set by `lockPointer()`. Browsers only lock the pointer from inside a user gesture, so the host locks it on the
   * next click on the canvas while this is set.
   */
  wantsPointerLock = false;
  /** Set by the host: lets go of a pointer lock (`lockPointer(false)`, `reset()`). */
  releasePointerLock: (() => void) | null = null;

  /** True while any of the keys or mouse buttons is held. */
  isDown(...codes: string[]): boolean {
    return codes.some((c) => this.down.has(c));
  }

  /** True on the update after any of the keys or buttons went down (key repeat doesn't count). */
  pressed(...codes: string[]): boolean {
    return codes.some((c) => this.pressedNow.has(c));
  }

  /** True on the update after any of the keys or buttons was let go. */
  released(...codes: string[]): boolean {
    return codes.some((c) => this.releasedNow.has(c));
  }

  /**
   * -1, 0 or 1. Either a built-in axis (`'horizontal'`: A/D and ←/→,
   * `'vertical'`: S/W and ↓/↑) or your own negative and positive key lists.
   * Holding both sides gives 0.
   */
  axis(name: AxisName): number;
  axis(negative: string[], positive: string[]): number;
  axis(a: AxisName | string[], b?: string[]): number {
    const [neg, pos] = typeof a === 'string' ? AXES[a] : [a, b ?? []];
    return (this.isDown(...pos) ? 1 : 0) - (this.isDown(...neg) ? 1 : 0);
  }

  /** Keys and mouse buttons currently held, for debugging. */
  get keys(): string[] {
    return [...this.down];
  }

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

  keyDown(code: string): void {
    if (this.down.has(code)) return; // auto-repeat
    this.down.add(code);
    this.pressedNow.add(code);
  }

  keyUp(code: string): void {
    if (!this.down.delete(code)) return;
    this.releasedNow.add(code);
  }

  /** The host passes `PointerEvent.buttons` from every pointer event: chords arrive as moves with other buttons. */
  mouseButtons(buttons: number): void {
    const changed = buttons ^ this.mouseBits;
    this.mouseBits = buttons;
    for (const [bit, code] of MOUSE_BITS) {
      if (!(changed & bit)) continue;
      if (buttons & bit) this.keyDown(code);
      else this.keyUp(code);
    }
  }

  /** The host passes the pointer's canvas position (CSS pixels, y down) and `movementX`/`movementY`. */
  mouseMove(x: number, y: number, dx: number, dy: number): void {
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

  /** The camera and canvas size (CSS pixels) the last frame was rendered with. `Engine` sets it after rendering. */
  setView(camera: Camera | null, width: number, height: number): void {
    this.view = camera;
    this.viewWidth = width;
    this.viewHeight = height;
  }

  /** Forget everything, e.g. on window blur, where keyup events never arrive. Also lets go of a pointer lock. */
  reset(): void {
    this.down.clear();
    this.pressedNow.clear();
    this.releasedNow.clear();
    this.mouseBits = 0;
    this.delta.fill(0);
    this.wheel.fill(0);
    this.wantsPointerLock = false;
    if (this.locked) this.releasePointerLock?.();
  }

  endFrame(): void {
    this.pressedNow.clear();
    this.releasedNow.clear();
    this.delta.fill(0);
    this.wheel.fill(0);
  }
}

/** The keyboard and mouse, shared by every script: `import { input } from 'messier'`. */
export const input = new InputState();
