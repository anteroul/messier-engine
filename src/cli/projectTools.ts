// The tools an agent gets on a project folder besides the scene tools (src/agent/tools.ts): the project overview, the
// check, new scenes, headless runs, screenshots and builds. Engine-only; the Node side supplies what needs Node.
import { fileStem, isScenePath, scenePath, sceneText } from '../engine/projectFolder';
import { applyPose, POSE_INPUT } from '../agent/animationTools';
import { integer, number, object, string } from '../agent/schema';
import type { AgentTool, ToolOutput } from '../agent/tools';
import { buildGame, gameFileName, zipGame } from './build';
import type { BasisFiles } from '../gamePage';
import type { TextureEncoder } from '../textureCompression';
import type { CheckReport } from './check';
import { SCENE_TEMPLATES, templateScene, type SceneTemplate } from './newProject';
import { RUN_INPUT, runScene, type InputStep } from './run';
import { screenshot } from './screenshot';
import type { ProjectSession } from './session';

export interface ProjectToolOptions {
  /** Runs `messier check` on the folder. */
  check(): Promise<CheckReport>;
  /** The game runtime for builds, with or without physics; without it there's no build_game. */
  runtime?(physics: boolean): Promise<string>;
  /** Basis Universal's transcoder files, for builds of projects with KTX2 textures. */
  basis?(): Promise<BasisFiles>;
  /** Basis Universal's encoder, for builds with Compress textures on. */
  encoder?(): Promise<TextureEncoder>;
  /** Makes WebGPU available (navigator.gpu), or throws saying why it can't; without it there's no screenshot. */
  gpu?(): Promise<void>;
}

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });

function base64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function projectTools(session: ProjectSession, opts: ProjectToolOptions): AgentTool[] {
  const tools: AgentTool[] = [
    {
      name: 'get_project',
      description:
        "The project: its name, scenes (with which one starts and which are in the build), scripts and their status, asset counts and " +
        'build settings. Scene tools take a scene name; without one they work on the start scene.',
      input: object({}),
      mutates: false,
      scoped: false,
      run: async () => json(await session.describe()),
    },
    {
      name: 'check_project',
      description:
        "Checks the whole project the way the editor would open it: files and assets that don't load, scripts that don't compile or " +
        'type-check, scenes that load with warnings, build settings. Run it after changing files directly.',
      input: object({}),
      mutates: false,
      scoped: false,
      run: async () => json(await opts.check()),
    },
    {
      name: 'create_scene',
      description: 'Adds a scene to the project: starter (camera, sun, ground and a cube under a gradient sky) or empty (camera and sun).',
      input: object({ name: string('Scene name (its file name)'), template: string('What it starts with (default starter)', SCENE_TEMPLATES) }, ['name']),
      mutates: true,
      scoped: false,
      async run(input) {
        const name = String(input.name).trim();
        const path = scenePath(name);
        if (!name || !isScenePath(path)) return { text: `"${input.name}" can't be a scene name`, isError: true };
        if (session.project.scenes.some((s) => s.id.toLowerCase() === path.toLowerCase())) return { text: `There's already a scene at ${path}`, isError: true };
        const data = templateScene((input.template as SceneTemplate | undefined) ?? 'starter');
        await session.io.write(path, sceneText(data));
        session.project.scenes.push({ id: path, name: fileStem(path), data });
        await session.noteWrites();
        return json({ created: path, inBuild: true });
      },
    },
    {
      name: 'run_scene',
      description:
        'Plays a scene headlessly (no rendering) for a while and reports what happened: script errors, console output, and where objects ' +
        'ended up (watch lists the ones to report). input scripts key presses and the mouse by frame or time. Math.random is seeded, so ' +
        'runs repeat. Nothing is saved to the project; the game\'s save data starts as save says and is in the report. Use it to check a ' +
        'script or a physics setup works.',
      input: object(RUN_INPUT),
      mutates: false,
      scoped: true,
      async run(input, ctx) {
        const entry = session.entry(ctx.host.sceneName);
        let saveData: Record<string, unknown> | undefined;
        if (typeof input.save === 'string' && input.save.trim()) {
          try {
            const parsed: unknown = JSON.parse(input.save);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
            saveData = parsed as Record<string, unknown>;
          } catch (err) {
            return { text: `save must be a JSON object of keys and values (${(err as Error).message}). Nothing was run.`, isError: true };
          }
        }
        const { report, scene } = await runScene(runSource(session), entry, {
          seconds: input.seconds as number | undefined,
          frames: input.frames as number | undefined,
          input: input.input as InputStep[] | undefined,
          watch: input.watch as string[] | undefined,
          seed: input.seed as number | undefined,
          save: saveData,
        });
        scene.setRunning(false);
        return json(report);
      },
    },
  ];
  if (opts.gpu) {
    const gpu = opts.gpu;
    tools.push({
      name: 'screenshot',
      description:
        "Renders a scene through its active camera (or, without one, a view of everything) and returns the image. With seconds, the scene " +
        'plays that long first (like run_scene, with the same input) and the end is shown. With pose, an animator is posed at a time of one ' +
        'of its clips, to check an animation frame by frame. Textures other than PNGs show as plain white, and 2D text is not drawn (there is ' +
        'no font rasterizer here).',
      input: object({
        width: integer('Pixels (default 1024)', 16, 2048),
        height: integer('Pixels (default 576)', 16, 2048),
        seconds: number('Play this long first (default 0: the scene as saved)', 0, 600),
        input: RUN_INPUT.input,
        pose: POSE_INPUT,
      }),
      mutates: false,
      scoped: true,
      async run(input, ctx) {
        try {
          await gpu();
        } catch (err) {
          return { text: (err as Error).message, isError: true };
        }
        const entry = session.entry(ctx.host.sceneName);
        let scene = ctx.host.scene;
        let ran: Awaited<ReturnType<typeof runScene>> | null = null;
        if (typeof input.seconds === 'number' && input.seconds > 0) {
          ran = await runScene(runSource(session), entry, { seconds: input.seconds, input: input.input as InputStep[] | undefined });
          scene = ran.scene;
        }
        let unpose: (() => void) | null = null;
        try {
          if (input.pose) {
            const posed = applyPose(scene, input.pose as { object: string; clip?: string; time: number });
            if (typeof posed === 'string') return { text: posed, isError: true };
            unpose = posed;
          }
          const shot = await screenshot(scene, { width: (input.width as number | undefined) ?? 1024, height: (input.height as number | undefined) ?? 576 });
          const notes = [`${shot.width}×${shot.height}, through ${shot.view === 'overview' ? 'an overview (the scene has no camera)' : `the camera on ${shot.view}`}`];
          if (input.pose) notes.push(`posed as ${(input.pose as { clip?: string }).clip ?? 'its first clip'} at ${(input.pose as { time: number }).time} s`);
          if (shot.placeholders) notes.push(`${shot.placeholders} texture${shot.placeholders > 1 ? 's' : ''} shown as placeholders (not PNG)`);
          if (ran?.report.errors.length) notes.push(`script errors while playing: ${ran.report.errors.map((e) => `${e.script}: ${e.message}`).join('; ')}`);
          return { text: notes.join('. '), image: { mediaType: 'image/png', data: base64(shot.png) } };
        } finally {
          unpose?.();
          ran?.scene.setRunning(false);
        }
      },
    });
  }
  if (opts.runtime) {
    const runtime = opts.runtime;
    tools.push({
      name: 'build_game',
      description:
        'Builds the game as File → Build does: one index.html with the runtime and the build scenes, zipped, written into the project ' +
        'folder (build/<title>.zip by default). Returns the path, the scenes it includes and warnings.',
      input: object({ out: string('Where to write it, relative to the project folder (.zip, or .html for the bare page)') }),
      mutates: false,
      scoped: false,
      async run(input) {
        const game = await buildGame(
          session.project,
          session.scripts,
          runtime,
          () => (opts.basis ? opts.basis() : Promise.reject(new Error('This host has no KTX2 transcoder to put in the game'))),
          () => (opts.encoder ? opts.encoder() : Promise.reject(new Error('This host can\'t compress textures'))),
        );
        const out = typeof input.out === 'string' && input.out.trim() ? input.out.trim().replace(/\\/g, '/') : `build/${gameFileName(game.title, '.zip')}`;
        if (out.startsWith('/') || /^[A-Za-z]:/.test(out) || out.split('/').includes('..')) return { text: 'out must be a path inside the project folder', isError: true };
        const bytes = out.toLowerCase().endsWith('.html') ? new TextEncoder().encode(game.html) : await zipGame(game);
        await session.io.write(out, bytes);
        await session.noteWrites();
        const compressed = game.compression?.compressed.map((c) => `${c.name} (${c.role}): ${c.before} → ${c.after} bytes`);
        return json({ wrote: out, bytes: bytes.byteLength, scenes: game.scenes, physics: game.physics, ...(compressed ? { compressedTextures: compressed } : {}), ...(game.warnings.length ? { warnings: game.warnings } : {}) });
      },
    });
  }
  return tools;
}

function runSource(session: ProjectSession) {
  return { resources: session.resources, scripts: session.scripts, buildScenes: () => session.project.buildScenes() };
}

