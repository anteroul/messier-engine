// The assistant's tools for trying out what it made: run_scene and check_project, as the MCP server has them, on a copy
// of the open project with its unsaved changes. Nothing they do reaches the editor's scene.
import { object, string } from '../../agent/schema';
import type { AgentTool, Json } from '../../agent/tools';
import type { CheckReport } from '../../cli/check';
import { RUN_INPUT, type InputStep, type RunOptions, type RunReport } from '../../cli/run';
import type { Editor } from '../editor';
import { SCRIPTS_HELD } from '../../engine';
import { playtest } from './client';

/** Longest run a model can ask for, in game seconds. */
const MAX_SECONDS = 120;

export function playtestTools(editor: Editor, signal: () => AbortSignal | undefined): AgentTool[] {
  const playing = () => (editor.project.held ? { text: `${SCRIPTS_HELD}, so it can't be run or checked. Ask the user to press Play, which asks them.`, isError: true } : editor.engine.playing ? { text: 'The editor is playing, so the project can\'t be copied for a run. Ask the user to stop Play (Esc) first.', isError: true } : null);
  return [
    {
      name: 'run_scene',
      description:
        'Plays a copy of a scene in the background (no rendering, faster than real time) and reports what happened: script errors, console ' +
        'output, and where objects ended up (watch lists the ones to report). input scripts key presses, the mouse, gamepads and touches by ' +
        'frame or time. Math.random is seeded, so runs repeat. Nothing changes in the editor or in the game\'s save data. Use it after ' +
        'writing a script or setting up physics, to check that it really works.',
      input: object({ ...RUN_INPUT, scene: string('Which scene, by name (default: the open one)') }),
      mutates: false,
      scoped: true,
      async run(input) {
        const no = playing();
        if (no) return no;
        const pm = editor.project;
        pm.flush();
        const key = typeof input.scene === 'string' ? input.scene.trim() : '';
        const scenes = pm.project.scenes;
        const entry = key ? (scenes.find((s) => s.name === key) ?? scenes.find((s) => s.name.toLowerCase() === key.toLowerCase())) : pm.currentScene;
        if (!entry) return { text: `There's no scene "${key}". Scenes: ${scenes.map((s) => s.name).join(', ')}`, isError: true };
        const options = runOptions(input);
        if (typeof options === 'string') return { text: `${options} Nothing was run.`, isError: true };
        try {
          return { text: JSON.stringify(await playtest<RunReport>(pm.project, { kind: 'run', sceneId: entry.id, options }, signal())) };
        } catch (err) {
          return { text: `The run failed: ${(err as Error).message}`, isError: true };
        }
      },
    },
    {
      name: 'check_project',
      description:
        "Checks the whole project: assets that don't load, scripts that don't compile, scenes that load with warnings, build settings and " +
        'input actions. (Types are not checked here.) Use it after larger changes.',
      input: object({}),
      mutates: false,
      scoped: false,
      async run() {
        const no = playing();
        if (no) return no;
        editor.project.flush();
        try {
          return { text: JSON.stringify(await playtest<CheckReport>(editor.project.project, { kind: 'check' }, signal())) };
        } catch (err) {
          return { text: `The check failed: ${(err as Error).message}`, isError: true };
        }
      },
    },
  ];
}

/** run_scene's input as run options, or what's wrong with it. */
export function runOptions(input: Json): RunOptions | string {
  let save: Record<string, unknown> | undefined;
  if (typeof input.save === 'string' && input.save.trim()) {
    try {
      const parsed: unknown = JSON.parse(input.save);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      save = parsed as Record<string, unknown>;
    } catch (err) {
      return `save must be a JSON object of keys and values (${(err as Error).message}).`;
    }
  }
  const seconds = input.seconds as number | undefined;
  const frames = input.frames as number | undefined;
  if ((seconds ?? 0) > MAX_SECONDS || (frames ?? 0) > MAX_SECONDS * 60) return `A run can be at most ${MAX_SECONDS} seconds here.`;
  return { seconds, frames, input: input.input as InputStep[] | undefined, watch: input.watch as string[] | undefined, seed: input.seed as number | undefined, save };
}
