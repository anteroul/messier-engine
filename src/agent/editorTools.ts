// The tools that drive an editor attached to `messier mcp` (docs/design/editor-bridge.md): what they're called and
// take. The server lists them; the editor runs them (src/editor/bridgeTools.ts), so there is no run() here.
import { inputStepsSchema } from '../cli/scriptedInput';
import { array, boolean, number, object, string, tuple } from './schema';
import type { AgentTool } from './tools';

/** Longest a call may keep the game playing: the server gives up on an editor after 60 s. */
export const MAX_PLAY_SECONDS = 45;

export const VIEW_PRESETS = ['front', 'back', 'left', 'right', 'top', 'bottom'] as const;

type EditorTool = Omit<AgentTool, 'run'>;

const tool = (name: string, description: string, input: AgentTool['input']): EditorTool => ({ name, description, input, mutates: false, scoped: false });
const WATCH = array(string(), 'Objects to report on (paths or #ids); default: the top-level ones');

export const EDITOR_TOOLS: readonly EditorTool[] = [
  tool('get_editor_state', "What the user's editor shows: the project, the open scene and the others, the selection, the editor camera, whether it's playing.", object({})),
  tool('open_scene', 'Opens a scene in the editor. (Scene tools given another scene open it too.) Each scene keeps its own undo history.', object({ scene: string("The scene's name or path") }, ['scene'])),
  tool('select', 'Sets what is selected in the editor, to show the user what you mean. An empty list clears the selection.', object({ objects: array(string(), 'Paths or #ids') }, ['objects'])),
  tool('frame', "Points the editor's camera at objects (default: the selection), so the user and a screenshot with view: editor see them.", object({ objects: array(string(), 'Paths or #ids') })),
  tool(
    'set_view',
    "Places the editor's camera: a preset looks at the target from that side at the current distance; or give position and target.",
    object({
      preset: string('The side to look from', VIEW_PRESETS),
      position: tuple(3, 'Where the camera is'),
      target: tuple(3, 'What it looks at (default: what it looks at now)'),
      distance: number('Meters from the target, with a preset', 0.2, 400),
    }),
  ),
  tool(
    'play',
    'Starts Play in the editor: the real game, rendered, in real time, on a copy of the scene. Returns how it goes (as get_play_state). With ' +
      "seconds it stops by itself after that long. Changes to the scene are refused while playing. For a quick repeatable check that needs no user's editor, use run_scene.",
    object({ seconds: number('Play this long, then stop (default: keep playing until stop)', 0.1, MAX_PLAY_SECONDS), watch: WATCH }),
  ),
  tool('stop', 'Stops Play: the scene is back as it was before.', object({})),
  tool(
    'send_input',
    'During Play: presses and releases keys, buttons, gamepad controls and touches and moves the pointer, in real time, then returns how the game is (as ' +
      'get_play_state). What a step presses stays held, over later calls too, until a step releases it.',
    object(
      {
        steps: inputStepsSchema("the game's view (get_play_state has its size)", 'Input by time (or frame, at 60 a second) from now'),
        seconds: number('How long to go on after the first step (default: just past the last step)', 0, MAX_PLAY_SECONDS),
        watch: WATCH,
      },
      ['steps'],
    ),
  ),
  tool(
    'get_play_state',
    'During Play: how long it has played, where objects are now, console output and script errors since it started. After Stop: the last output and errors.',
    object({ watch: WATCH }),
  ),
];

export const PAIR_TOOL: EditorTool = tool(
  'pair_editor',
  'Gives the code that connects a Messier editor to this server by hand, for an editor that does not have this project folder open. An editor with the ' +
    'folder open connects by itself. Call it when the user asks to connect the editor, and tell them to paste the code in ☰ → Connect to an Agent….',
  object({ new: boolean('Make a new code: the old one stops working and a connected editor is let go') }),
);
