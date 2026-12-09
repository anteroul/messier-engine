// Tools for the project's input actions (src/engine/inputActions.ts): names scripts read instead of keys, bound to keys,
// mouse buttons and gamepad controls. Both hosts keep them with the project (project.json), through AgentHost.
import { ACTION_SLOTS, DEFAULT_ACTIONS, actionProblem, actionsEqual, type InputAction, type InputActionType } from '../engine/inputActions';
import { array, object, string } from './schema';
import type { AgentTool, ToolOutput } from './tools';

const CONTROLS =
  'Controls are KeyboardEvent.code names (KeyW, Space, ArrowLeft, ShiftLeft, Digit1, Enter…), MouseLeft, MouseRight, MouseMiddle, ' +
  'MouseBack, MouseForward, and gamepad controls (any pad, standard layout): GamepadSouth (A / Cross), GamepadEast (B / Circle), ' +
  'GamepadWest (X / Square), GamepadNorth (Y / Triangle), GamepadLeftShoulder, GamepadRightShoulder, GamepadLeftTrigger, ' +
  'GamepadRightTrigger, GamepadSelect, GamepadStart, GamepadLeftStickPress, GamepadRightStickPress, GamepadDpadUp, GamepadDpadDown, ' +
  'GamepadDpadLeft, GamepadDpadRight, GamepadHome, and the sticks as GamepadLeftStickUp/Down/Left/Right and ' +
  'GamepadRightStickUp/Down/Left/Right.';

const ALL_SLOTS = ['controls', 'negative', 'positive', 'left', 'right', 'down', 'up'] as const;

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });
const error = (text: string): ToolOutput => ({ text: `${text}. Nothing was changed.`, isError: true });

/** Every action as scripts see it: the built-in ones (as the project redefines them), then the project's own. */
function describeActions(own: readonly InputAction[]): object[] {
  const builtIn = DEFAULT_ACTIONS.map((d) => {
    const o = own.find((a) => a.name === d.name);
    return { ...(o ?? d), builtIn: true, ...(o && !actionsEqual(o, d) ? { redefined: true } : {}) };
  });
  return [...builtIn, ...own.filter((a) => !DEFAULT_ACTIONS.some((d) => d.name === a.name))];
}

const getInputActions: AgentTool = {
  name: 'get_input_actions',
  description:
    "The project's input actions: names scripts read instead of keys, each bound to keys, mouse buttons and gamepad controls. Built in: " +
    'horizontal and vertical (axes) and move (a vector), on WASD, the arrow keys, the left stick and the D-pad. Scripts read any action ' +
    "with input.isDown('jump') / pressed / released, an axis with input.axis('horizontal') (-1…1), a vector with input.vector('move') " +
    '([x, y], y up).',
  input: object({}),
  mutates: false,
  scoped: false,
  run: (_input, ctx) => json({ actions: describeActions(ctx.host.inputActions()) }),
};

const setInputAction: AgentTool = {
  name: 'set_input_action',
  description:
    'Adds an input action or redefines one (built-in ones too), saved with the project. A button (input.pressed / isDown / released) ' +
    'takes controls; an axis (input.axis, -1…1) negative and positive; a vector (input.vector: [x, y], y up, at most 1 long) left, right, ' +
    `down and up. The lists replace the action's controls (get_input_actions shows them). ${CONTROLS}`,
  input: object(
    {
      name: string('The name scripts use, e.g. jump, fire, steer, look'),
      type: string('What it is', ['button', 'axis', 'vector']),
      controls: array(string(), 'button: the controls that press it'),
      negative: array(string(), 'axis: controls toward -1'),
      positive: array(string(), 'axis: controls toward +1'),
      left: array(string(), 'vector: controls toward -x'),
      right: array(string(), 'vector: controls toward +x'),
      down: array(string(), 'vector: controls toward -y'),
      up: array(string(), 'vector: controls toward +y'),
    },
    ['name', 'type'],
  ),
  mutates: true,
  scoped: false,
  run(input, ctx) {
    const type = input.type as InputActionType;
    const slots: readonly string[] = ACTION_SLOTS[type];
    const wrong = ALL_SLOTS.filter((s) => input[s] !== undefined && !slots.includes(s));
    if (wrong.length) return error(`A ${type} action takes ${slots.join(', ')}, not ${wrong.join(', ')}`);
    const fields: Record<string, unknown> = { name: String(input.name), type };
    for (const s of slots) fields[s] = [...new Set((input[s] as string[] | undefined) ?? [])];
    const action = fields as unknown as InputAction;
    const problem = actionProblem(action);
    if (problem) return error(problem);

    // The project keeps only what differs from the built-in actions.
    const own = ctx.host.inputActions();
    const builtIn = DEFAULT_ACTIONS.find((d) => d.name === action.name);
    const asDefault = !!builtIn && actionsEqual(builtIn, action);
    const at = own.findIndex((a) => a.name === action.name);
    const next = own.filter((a) => a.name !== action.name);
    if (!asDefault) next.splice(at >= 0 ? at : next.length, 0, action);
    ctx.host.setInputActions(next, ctx.changes);
    const notes: string[] = [];
    if (slots.every((s) => !(fields[s] as string[]).length)) notes.push('it has no controls, so it never fires');
    if (asDefault) notes.push('these are its default controls');
    return json({ action, ...(builtIn ? { builtIn: true } : {}), ...(at < 0 && !builtIn ? { created: true } : {}), ...(notes.length ? { notes } : {}) });
  },
};

const removeInputAction: AgentTool = {
  name: 'remove_input_action',
  description: "Removes one of the project's input actions. A built-in one (horizontal, vertical, move) goes back to its default controls.",
  input: object({ name: string('The action name') }, ['name']),
  mutates: true,
  scoped: false,
  run(input, ctx) {
    const name = String(input.name);
    const own = ctx.host.inputActions();
    const builtIn = DEFAULT_ACTIONS.some((d) => d.name === name);
    if (!own.some((a) => a.name === name)) {
      return error(builtIn ? `${name} is built in and already has its default controls` : `There's no input action "${name}"`);
    }
    ctx.host.setInputActions(
      own.filter((a) => a.name !== name),
      ctx.changes,
    );
    return json({ removed: name, ...(builtIn ? { note: 'back to its default controls' } : {}) });
  },
};

export const INPUT_TOOLS: readonly AgentTool[] = [getInputActions, setInputAction, removeInputAction];
