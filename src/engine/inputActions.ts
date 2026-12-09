// Input actions: names for what the player does ('jump', 'move'), each bound to keys, mouse buttons and gamepad
// controls, so scripts don't hard-code devices and players can rebind. A project's actions live in project.json
// ("input"), on top of the built-in ones; scripts read them through `input` by name, wherever a key code goes:
// input.pressed('jump'), input.axis('horizontal'), input.vector('move').
import { GAMEPAD_CONTROLS } from './gamepad';
import { isObject } from './data';

export type InputActionType = 'button' | 'axis' | 'vector';

/** Held while any of its controls is (an analog one past halfway); its value is the strongest one, 0…1. */
export interface ButtonAction {
  name: string;
  type: 'button';
  controls: string[];
}

/** -1…1: the strongest positive control minus the strongest negative one (sticks and triggers give values between). */
export interface AxisAction {
  name: string;
  type: 'axis';
  negative: string[];
  positive: string[];
}

/** A direction, `[x, y]` with y up, at most 1 long, so moving diagonally isn't faster. */
export interface VectorAction {
  name: string;
  type: 'vector';
  left: string[];
  right: string[];
  down: string[];
  up: string[];
}

export type InputAction = ButtonAction | AxisAction | VectorAction;

/** The lists each type of action binds controls to, in the order they're shown. */
export const ACTION_SLOTS = {
  button: ['controls'],
  axis: ['negative', 'positive'],
  vector: ['left', 'right', 'down', 'up'],
} as const satisfies Record<InputActionType, readonly string[]>;

export const ACTION_TYPES: readonly InputActionType[] = ['button', 'axis', 'vector'];

/** Project-wide input settings, saved as "input" in project.json. */
export interface InputSettings {
  /** Actions the project adds or redefines. Built-in ones it doesn't list keep their bindings. */
  actions: InputAction[];
}

const LEFT = ['KeyA', 'ArrowLeft', 'GamepadLeftStickLeft', 'GamepadDpadLeft'];
const RIGHT = ['KeyD', 'ArrowRight', 'GamepadLeftStickRight', 'GamepadDpadRight'];
const DOWN = ['KeyS', 'ArrowDown', 'GamepadLeftStickDown', 'GamepadDpadDown'];
const UP = ['KeyW', 'ArrowUp', 'GamepadLeftStickUp', 'GamepadDpadUp'];

/** Built into every project: WASD, the arrow keys, the left stick and the D-pad. A project can redefine them. */
export const DEFAULT_ACTIONS: readonly InputAction[] = [
  { name: 'horizontal', type: 'axis', negative: LEFT, positive: RIGHT },
  { name: 'vertical', type: 'axis', negative: DOWN, positive: UP },
  { name: 'move', type: 'vector', left: LEFT, right: RIGHT, down: DOWN, up: UP },
];

export function defaultAction(name: string): InputAction | null {
  const a = DEFAULT_ACTIONS.find((d) => d.name === name);
  return a ? copyAction(a) : null;
}

/** A deep copy (actions are plain data; lists are copied so nothing is shared). */
export function copyAction(a: InputAction): InputAction {
  switch (a.type) {
    case 'button':
      return { name: a.name, type: 'button', controls: [...a.controls] };
    case 'axis':
      return { name: a.name, type: 'axis', negative: [...a.negative], positive: [...a.positive] };
    case 'vector':
      return { name: a.name, type: 'vector', left: [...a.left], right: [...a.right], down: [...a.down], up: [...a.up] };
  }
}

/** Every control an action is bound to, in slot order. */
export function actionControls(a: InputAction): string[] {
  return ACTION_SLOTS[a.type].flatMap((slot) => (a as unknown as Record<string, string[]>)[slot]);
}

export function actionsEqual(a: InputAction, b: InputAction): boolean {
  if (a.name !== b.name || a.type !== b.type) return false;
  const x = a as unknown as Record<string, string[]>;
  const y = b as unknown as Record<string, string[]>;
  return ACTION_SLOTS[a.type].every((s) => x[s].length === y[s].length && x[s].every((c, i) => c === y[s][i]));
}

/** An action of `type` named `name` with no controls yet. */
export function emptyAction(name: string, type: InputActionType): InputAction {
  if (type === 'axis') return { name, type, negative: [], positive: [] };
  if (type === 'vector') return { name, type, left: [], right: [], down: [], up: [] };
  return { name, type: 'button', controls: [] };
}

// ---- controls

/** The `KeyboardEvent.code` values a binding can use (the UI Events list). */
export const KEY_CODES: readonly string[] = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `Key${c}`),
  ...'0123456789'.split('').map((d) => `Digit${d}`),
  'Space', 'Enter', 'Escape', 'Backspace', 'Tab', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft',
  'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'ContextMenu', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Help', 'Backquote', 'Minus', 'Equal', 'BracketLeft',
  'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'IntlBackslash', 'IntlRo', 'IntlYen',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  'PrintScreen', 'ScrollLock', 'Pause', 'NumLock',
  ...'0123456789'.split('').map((d) => `Numpad${d}`),
  'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal', 'NumpadEnter', 'NumpadEqual',
  'NumpadComma', 'NumpadParenLeft', 'NumpadParenRight', 'NumpadBackspace', 'NumpadClear', 'NumpadHash', 'NumpadStar',
  'Convert', 'NonConvert', 'KanaMode', 'Lang1', 'Lang2', 'Lang3', 'Lang4', 'Lang5', 'Fn', 'FnLock',
  'AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp', 'MediaPlayPause', 'MediaStop', 'MediaTrackNext',
  'MediaTrackPrevious', 'MediaSelect', 'BrowserBack', 'BrowserForward', 'BrowserHome', 'BrowserRefresh',
  'BrowserSearch', 'BrowserStop', 'BrowserFavorites', 'LaunchApp1', 'LaunchApp2', 'LaunchMail', 'Eject', 'Power',
  'Sleep', 'WakeUp',
];

export const MOUSE_BUTTONS = ['MouseLeft', 'MouseRight', 'MouseMiddle', 'MouseBack', 'MouseForward'] as const;

const KNOWN = new Set<string>([...KEY_CODES, ...MOUSE_BUTTONS, ...GAMEPAD_CONTROLS]);

/** Whether `code` names a key, a mouse button or a gamepad control. */
export function isControlCode(code: string): boolean {
  return KNOWN.has(code);
}

const KEY_LABELS: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Backquote: '`', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.',
  Slash: '/', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift', ControlLeft: 'Left Ctrl', ControlRight: 'Right Ctrl',
  AltLeft: 'Left Alt', AltRight: 'Right Alt', MetaLeft: 'Left Meta', MetaRight: 'Right Meta', Escape: 'Esc',
  MouseLeft: 'Left Click', MouseRight: 'Right Click', MouseMiddle: 'Middle Click', MouseBack: 'Mouse Back',
  MouseForward: 'Mouse Forward',
};

const PAD_LABELS: Record<string, string> = {
  South: 'A / ✕', East: 'B / ○', West: 'X / □', North: 'Y / △', LeftShoulder: 'LB / L1', RightShoulder: 'RB / R1',
  LeftTrigger: 'LT / L2', RightTrigger: 'RT / R2', Select: 'View / Share', Start: 'Menu / Options',
  LeftStickPress: 'L3', RightStickPress: 'R3', DpadUp: 'D-pad ↑', DpadDown: 'D-pad ↓', DpadLeft: 'D-pad ←',
  DpadRight: 'D-pad →', Home: 'Home', LeftStickUp: 'Left stick ↑', LeftStickDown: 'Left stick ↓',
  LeftStickLeft: 'Left stick ←', LeftStickRight: 'Left stick →', RightStickUp: 'Right stick ↑',
  RightStickDown: 'Right stick ↓', RightStickLeft: 'Right stick ←', RightStickRight: 'Right stick →',
};

/** A short name for a control, for showing bindings: 'KeyW' → 'W', 'GamepadSouth' → 'A / ✕', 'ArrowLeft' → '←'. */
export function controlLabel(code: string): string {
  if (code.startsWith('Gamepad')) return PAD_LABELS[code.slice(7)] ?? code;
  if (KEY_LABELS[code]) return KEY_LABELS[code];
  const m = /^(?:Key|Digit)(.)$/.exec(code);
  if (m) return m[1];
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`;
  return code;
}

// ---- reading and checking

/** What's wrong with an action's name, or null. Scripts look names up before codes, so a code can't be one. */
export function actionNameProblem(name: string): string | null {
  if (!name.trim()) return 'An action needs a name';
  if (name !== name.trim()) return `"${name}" starts or ends with a space`;
  if (isControlCode(name)) return `"${name}" is the code of a control: give the action another name`;
  return null;
}

/** What's wrong with an action's definition (for the editor and agents), or null. */
export function actionProblem(a: InputAction): string | null {
  const named = actionNameProblem(a.name);
  if (named) return named;
  const unknown = actionControls(a).filter((c) => !isControlCode(c));
  if (unknown.length) return `${a.name}: unknown control${unknown.length > 1 ? 's' : ''} ${unknown.map((c) => `"${c}"`).join(', ')}`;
  return null;
}

/**
 * Reads the "input" part of project.json. Malformed actions are dropped (with a warning), and so are later ones with a
 * name already taken; unknown control codes are kept (`messier check` reports them).
 */
export function readInputSettings(json: unknown, warnings: string[] = []): InputSettings {
  const out: InputSettings = { actions: [] };
  if (json === undefined || json === null) return out;
  if (!isObject(json)) {
    warnings.push('project.json: "input" should be an object with a list of actions');
    return out;
  }
  const list = json.actions ?? [];
  if (!Array.isArray(list)) {
    warnings.push('project.json: input.actions should be a list');
    return out;
  }
  for (const raw of list) {
    const name = isObject(raw) && typeof raw.name === 'string' ? raw.name.trim() : '';
    const type = isObject(raw) ? raw.type : undefined;
    if (!isObject(raw) || !name || !ACTION_TYPES.includes(type as InputActionType)) {
      warnings.push(`project.json: skipped an input action that isn't { name, type: "button" | "axis" | "vector", … }`);
      continue;
    }
    if (out.actions.some((a) => a.name === name)) {
      warnings.push(`project.json: two input actions are called "${name}"; the first one is used`);
      continue;
    }
    const action = emptyAction(name, type as InputActionType) as unknown as Record<string, unknown>;
    for (const slot of ACTION_SLOTS[type as InputActionType]) {
      const codes = raw[slot];
      action[slot] = Array.isArray(codes) ? [...new Set(codes.filter((c): c is string => typeof c === 'string' && c !== ''))] : [];
    }
    out.actions.push(action as unknown as InputAction);
  }
  return out;
}

/** Project actions only where they say something: none means the built-in ones as they are. */
export function inputSettingsJSON(settings: InputSettings): InputSettings | undefined {
  return settings.actions.length ? { actions: settings.actions.map(copyAction) } : undefined;
}
