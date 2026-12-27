// Scripted input: the steps `messier run --input`, run_scene and the editor's send_input take, pressed on the `input`
// singleton the way a browser's events would press it.
import { input } from '../engine/input';
import { isControlCode } from '../engine/inputActions';
import { GAMEPAD_BUTTONS, GAMEPAD_STICK_DIRECTIONS, type GamepadLike } from '../engine/gamepad';
import { array, integer, number, object, string, tuple, type ArraySchema } from '../agent/schema';

/**
 * Input at one moment of a run. Keys are KeyboardEvent.code names (KeyW, Space, ArrowLeft…), MouseLeft/Right/Middle,
 * and gamepad controls (GamepadSouth…; a stick direction such as GamepadLeftStickUp pushes the stick all the way), which
 * a stand-in gamepad presses.
 */
export interface InputStep {
  /** When, in frames from the start (0 = before the first frame)… */
  frame?: number;
  /** …or in seconds. */
  time?: number;
  /** Keys and buttons pressed (held until released). */
  down?: string[];
  up?: string[];
  /** Pointer position in viewport pixels and movement since the last frame. */
  mouse?: { x?: number; y?: number; dx?: number; dy?: number; wheel?: number };
  /** Gamepad sticks, `[x, y]` each -1…1 with y up, held until changed. */
  sticks?: { left?: [number, number]; right?: [number, number] };
  /** Gamepad triggers, 0…1, held until changed. */
  triggers?: { left?: number; right?: number };
  /** Fingers touching down, moving and lifting (viewport pixels). */
  touches?: { id: number; x?: number; y?: number; phase: 'start' | 'move' | 'end' }[];
}

/** The schema of a list of steps; `view` says what pointer positions are measured in. */
export function inputStepsSchema(view: string, description: string): ArraySchema {
  return array(
    object({
      frame: integer('When: frames from the start', 0),
      time: number('Or when: seconds from the start', 0),
      down: array(
        string(),
        'Keys and buttons pressed and held: KeyboardEvent.code names (KeyW, Space, ArrowLeft…), MouseLeft, MouseRight, and gamepad ' +
          'controls (GamepadSouth, GamepadStart, GamepadDpadUp…; GamepadLeftStickUp and the like push a stick all the way)',
      ),
      up: array(string(), 'Keys and buttons released'),
      mouse: object(
        { x: number(`CSS pixels from the left of ${view}`), y: number('From the top'), dx: number('Movement since the last frame'), dy: number(), wheel: number('Wheel notches') },
        [],
        'The pointer (screen-space UI takes clicks on its widgets)',
      ),
      sticks: object({ left: tuple(2, 'Left stick [x, y], y up', -1, 1), right: tuple(2, 'Right stick [x, y], y up', -1, 1) }, [], 'Gamepad sticks, held until changed'),
      triggers: object({ left: number('0…1', 0, 1), right: number('0…1', 0, 1) }, [], 'Gamepad triggers, held until changed'),
      touches: array(
        object({ id: integer('Which finger'), x: number(`CSS pixels from the left of ${view}`), y: number('From the top'), phase: string('', ['start', 'move', 'end']) }, ['id', 'phase']),
        'Fingers on a touch screen',
      ),
    }),
    description,
  );
}

const MOUSE_BITS: Record<string, number> = { MouseLeft: 1, MouseRight: 2, MouseMiddle: 4, MouseBack: 8, MouseForward: 16 };

/** Presses steps and keeps what they hold: the mouse buttons and the stand-in gamepad. */
export class ScriptedInput {
  /** Codes that aren't KeyboardEvent.code names or controls (pressed anyway). */
  readonly unknown = new Set<string>();
  private readonly savedPads = input.gamepadSource;
  private readonly pad = scriptedGamepad();
  private mouseBits = 0;

  apply(s: InputStep): void {
    const { pad } = this;
    for (const [codes, down] of [[s.down, true], [s.up, false]] as const) {
      for (const code of codes ?? []) {
        if (code in MOUSE_BITS) input.mouseButtons((this.mouseBits = down ? this.mouseBits | MOUSE_BITS[code] : this.mouseBits & ~MOUSE_BITS[code]));
        else if (pad.control(code, down)) input.gamepadSource = pad.source;
        else {
          if (!isControlCode(code)) this.unknown.add(code);
          if (down) input.keyDown(code);
          else input.keyUp(code);
        }
      }
    }
    if (s.mouse) {
      const [x, y] = input.mousePosition;
      input.mouseMove(s.mouse.x ?? x, s.mouse.y ?? y, s.mouse.dx ?? 0, s.mouse.dy ?? 0);
      if (s.mouse.wheel) input.mouseWheel(0, -s.mouse.wheel * 100);
    }
    if (s.sticks || s.triggers) {
      pad.analog(s.sticks, s.triggers);
      input.gamepadSource = pad.source;
    }
    for (const t of s.touches ?? []) {
      if (t.phase === 'end') input.touchEnd(t.id);
      else if (t.phase === 'start') input.touchStart(t.id, t.x ?? 0, t.y ?? 0);
      else {
        const at = input.touches.find((p) => p.id === t.id)?.position ?? [0, 0];
        input.touchMove(t.id, t.x ?? at[0], t.y ?? at[1]);
      }
    }
  }

  /** Puts the real gamepads back. Held keys stay down: `input.reset()` lets go of them. */
  release(): void {
    input.gamepadSource = this.savedPads;
  }

  unknownNote(): string {
    return `unknown key codes in the input, pressed anyway: ${[...this.unknown].join(', ')} (see KeyboardEvent.code)`;
  }
}

/** The gamepad scripted input presses: connected (to `input`) once a step uses it, in the standard layout. */
function scriptedGamepad() {
  const buttons = GAMEPAD_BUTTONS.map(() => ({ value: 0, pressed: false }));
  const axes = [0, 0, 0, 0];
  const pad: GamepadLike = { id: 'Scripted gamepad (messier run)', index: 0, connected: true, mapping: 'standard', buttons, axes };
  const setButton = (i: number, value: number) => {
    buttons[i].value = value;
    buttons[i].pressed = value >= 0.5;
  };
  return {
    source: () => [pad],
    /** Presses or lets go of a button or a stick direction; false for codes that aren't the gamepad's. */
    control(code: string, down: boolean): boolean {
      const b = (GAMEPAD_BUTTONS as readonly string[]).indexOf(code);
      if (b >= 0) {
        setButton(b, down ? 1 : 0);
        return true;
      }
      const d = (GAMEPAD_STICK_DIRECTIONS as readonly string[]).indexOf(code);
      if (d < 0) return false;
      // Up, down, left, right of the left stick, then the right one; the Gamepad API's y points down.
      const axis = (d >> 2) * 2 + ((d & 3) < 2 ? 1 : 0);
      const sign = (d & 3) === 0 || (d & 3) === 2 ? -1 : 1;
      if (down) axes[axis] = sign;
      else if (Math.sign(axes[axis]) === sign) axes[axis] = 0;
      return true;
    },
    analog(sticks: InputStep['sticks'], triggers: InputStep['triggers']): void {
      const stick = (s: [number, number] | undefined, at: number) => {
        if (!Array.isArray(s)) return;
        axes[at] = clamp(Number(s[0]) || 0, -1, 1);
        axes[at + 1] = -clamp(Number(s[1]) || 0, -1, 1);
      };
      stick(sticks?.left, 0);
      stick(sticks?.right, 2);
      if (typeof triggers?.left === 'number') setButton(6, clamp(triggers.left, 0, 1));
      if (typeof triggers?.right === 'number') setButton(7, clamp(triggers.right, 0, 1));
    },
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
