// Gamepads, read in the Gamepad API's standard layout (https://w3c.github.io/gamepad/#remapping). The engine never
// calls navigator itself: the host gives `input` a source of pads (inputBinding.ts), which it polls once a frame, so
// tests and headless runs can hand it stand-ins.

/** What `input` reads from a pad each frame: a browser `Gamepad`, or a stand-in with the same fields. */
export interface GamepadLike {
  readonly id: string;
  readonly index: number;
  readonly connected: boolean;
  /** `'standard'` when the browser maps the pad to the standard layout. */
  readonly mapping: string;
  readonly buttons: readonly { readonly value: number; readonly pressed: boolean }[];
  readonly axes: readonly number[];
  readonly vibrationActuator?: {
    playEffect(type: 'dual-rumble', params?: { duration?: number; strongMagnitude?: number; weakMagnitude?: number }): Promise<unknown>;
  } | null;
}

/**
 * The standard layout's buttons, in its order: face buttons by position (South is A on an Xbox pad and Cross on a
 * PlayStation one), shoulders, triggers (analog), Select (View, Share) and Start (Menu, Options), the stick clicks,
 * the D-pad and Home (which browsers often keep for themselves).
 */
export const GAMEPAD_BUTTONS = [
  'GamepadSouth',
  'GamepadEast',
  'GamepadWest',
  'GamepadNorth',
  'GamepadLeftShoulder',
  'GamepadRightShoulder',
  'GamepadLeftTrigger',
  'GamepadRightTrigger',
  'GamepadSelect',
  'GamepadStart',
  'GamepadLeftStickPress',
  'GamepadRightStickPress',
  'GamepadDpadUp',
  'GamepadDpadDown',
  'GamepadDpadLeft',
  'GamepadDpadRight',
  'GamepadHome',
] as const;

/** The two sticks as eight controls, each 0…1 in its direction past the dead zone. */
export const GAMEPAD_STICK_DIRECTIONS = [
  'GamepadLeftStickUp',
  'GamepadLeftStickDown',
  'GamepadLeftStickLeft',
  'GamepadLeftStickRight',
  'GamepadRightStickUp',
  'GamepadRightStickDown',
  'GamepadRightStickLeft',
  'GamepadRightStickRight',
] as const;

/** A gamepad control's code, usable wherever a key code is: `input.isDown('GamepadSouth')`. */
export type GamepadControl = (typeof GAMEPAD_BUTTONS)[number] | (typeof GAMEPAD_STICK_DIRECTIONS)[number];

export const GAMEPAD_CONTROLS: readonly GamepadControl[] = [...GAMEPAD_BUTTONS, ...GAMEPAD_STICK_DIRECTIONS];

const CONTROL_BIT = new Map<string, number>(GAMEPAD_CONTROLS.map((c, i) => [c, i]));

/** The bit of a gamepad control in a mask over GAMEPAD_CONTROLS (25 of them), or -1 for other codes. */
export function gamepadControlIndex(code: string): number {
  return CONTROL_BIT.get(code) ?? -1;
}

/** An analog control counts as held past halfway (triggers, stick directions). */
export const PRESS_POINT = 0.5;
/** Sticks reach full value a little before the rim, since many never quite get to 1. */
const STICK_OUTER = 0.95;
/** Triggers rest a little above 0 on some pads. */
const TRIGGER_FLOOR = 0.05;
const BUTTON_COUNT = GAMEPAD_BUTTONS.length;
const LEFT_TRIGGER = 6;
const RIGHT_TRIGGER = 7;

/**
 * A stick after a round dead zone: nothing inside `deadzone`, then scaled so it starts from 0 at its edge and reaches
 * 1 just before the rim. Keeps the direction, so diagonals stay diagonals.
 */
export function applyDeadzone(x: number, y: number, deadzone: number): [number, number] {
  const dz = Math.min(Math.max(deadzone, 0), 0.9);
  const m = Math.hypot(x, y);
  if (!(m > dz)) return [0, 0];
  const k = Math.min(1, (m - dz) / (STICK_OUTER - dz)) / m;
  return [x * k, y * k];
}

/**
 * One gamepad, as `input.gamepads` lists it: its controls by code, read once a frame, with `pressed`/`released`
 * edges from one frame to the next (a press shorter than a frame can be missed: pads are polled, not evented).
 */
export class GamepadState {
  /** The device's name as the browser reports it. */
  id = '';
  /** False when the browser doesn't map it to the standard layout, so its buttons may sit elsewhere. */
  standard = true;
  private readonly values = new Float32Array(GAMEPAD_CONTROLS.length);
  private readonly axes: [number, number, number, number] = [0, 0, 0, 0];
  private down = 0;
  private was = 0;
  private pad: GamepadLike | null = null;

  /** `index`: its slot in the browser's list of pads. */
  constructor(readonly index: number) {}

  /** Reads the pad's state for this frame. `input` calls it once a frame. */
  update(pad: GamepadLike, deadzone: number): void {
    this.pad = pad;
    this.id = pad.id;
    this.standard = pad.mapping === 'standard';
    this.was = this.down;
    let down = 0;
    const v = this.values;
    for (let i = 0; i < BUTTON_COUNT; i++) {
      const b = pad.buttons[i];
      let value = b ? (Number.isFinite(b.value) ? Math.min(1, Math.max(0, b.value)) : 0) : 0;
      // Some browsers report digital buttons only through `pressed`.
      if (b?.pressed && value === 0) value = 1;
      if ((i === LEFT_TRIGGER || i === RIGHT_TRIGGER) && value < TRIGGER_FLOOR) value = 0;
      v[i] = value;
      if (value >= PRESS_POINT) down |= 1 << i;
    }
    const axis = (k: number) => (Number.isFinite(pad.axes[k]) ? pad.axes[k] : 0);
    for (let s = 0; s < 2; s++) {
      // The Gamepad API's y points down; the engine's up.
      const [x, y] = applyDeadzone(axis(s * 2), -axis(s * 2 + 1), deadzone);
      this.axes[s * 2] = x;
      this.axes[s * 2 + 1] = y;
      const base = BUTTON_COUNT + s * 4;
      const dirs = [Math.max(0, y), Math.max(0, -y), Math.max(0, -x), Math.max(0, x)]; // up, down, left, right
      for (let d = 0; d < 4; d++) {
        v[base + d] = dirs[d];
        if (dirs[d] >= PRESS_POINT) down |= 1 << (base + d);
      }
    }
    this.down = down;
  }

  /** Lets go of everything (the pad went away, or input was reset), so held controls press again when read next. */
  release(): void {
    this.was = this.down;
    this.down = 0;
    this.values.fill(0);
    this.axes.fill(0);
  }

  /** Forgets the last frame too, so nothing is released or pressed until the next read. */
  clear(): void {
    this.release();
    this.was = 0;
  }

  /** The controls held now, as a mask over GAMEPAD_CONTROLS. */
  get mask(): number {
    return this.down;
  }

  /** A control's value now, 0…1 (by its index in GAMEPAD_CONTROLS). */
  valueAt(index: number): number {
    return this.values[index];
  }

  /** True while any of the controls is held (analog ones past halfway). */
  isDown(...codes: string[]): boolean {
    return codes.some((c) => this.bit(c) & this.down);
  }

  /** True on the frame any of the controls went down. */
  pressed(...codes: string[]): boolean {
    return codes.some((c) => this.bit(c) & this.down & ~this.was);
  }

  /** True on the frame any of the controls was let go. */
  released(...codes: string[]): boolean {
    return codes.some((c) => this.bit(c) & this.was & ~this.down);
  }

  /** The strongest of the controls, 0…1: buttons are 0 or 1, triggers and stick directions anything between. */
  value(...codes: string[]): number {
    let max = 0;
    for (const c of codes) {
      const i = CONTROL_BIT.get(c);
      if (i !== undefined && this.values[i] > max) max = this.values[i];
    }
    return max;
  }

  /** A stick past the dead zone: x to the right, y up, each -1…1 (length at most 1). */
  stick(side: 'left' | 'right'): [x: number, y: number] {
    const s = side === 'right' ? 2 : 0;
    return [this.axes[s], this.axes[s + 1]];
  }

  /** A trigger, 0…1. */
  trigger(side: 'left' | 'right'): number {
    return this.values[side === 'right' ? RIGHT_TRIGGER : LEFT_TRIGGER];
  }

  /**
   * Shakes the pad, where the browser and the pad support it: `strong` drives the low-frequency (heavy) motor,
   * `weak` the high-frequency one, both 0…1, for `seconds`. A new rumble replaces the one playing.
   */
  rumble(strong: number, weak = strong, seconds = 0.2): void {
    const actuator = this.pad?.vibrationActuator;
    if (!actuator) return;
    const clamp = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
    const params = { duration: Math.max(0, Number.isFinite(seconds) ? seconds : 0) * 1000, strongMagnitude: clamp(strong), weakMagnitude: clamp(weak) };
    // Not supported, or not allowed here: nothing to do either way.
    try {
      Promise.resolve(actuator.playEffect('dual-rumble', params)).catch(() => {});
    } catch {
      // A browser that throws instead of rejecting.
    }
  }

  private bit(code: string): number {
    const i = CONTROL_BIT.get(code);
    return i === undefined ? 0 : 1 << i;
  }
}
