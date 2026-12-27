// `messier run` and the MCP server's run_scene: plays a scene of a project folder headlessly for a while, through the
// same phases as Engine.step (fixed steps and physics, update, animators, late update), with scripted input, and
// reports what happened: script errors, console output, and where objects ended up. Math.random is seeded, so a run
// with the same input plays the same way. Nothing is rendered and nothing is saved. Engine-only.
import type { Engine } from '../engine/engine';
import { input } from '../engine/input';
import { audio } from '../engine/audio';
import { setLayers2D } from '../engine/layers2D';
import { quat, type Vec3 } from '../engine/math';
import { initPhysics } from '../engine/physics';
import type { ProjectResources, ProjectScene } from '../engine/project';
import type { GameObject, Scene } from '../engine/scene';
import { sceneManager } from '../engine/sceneManager';
import type { ScriptLibrary } from '../engine/scripting';
import { Time } from '../engine/time';
import { updateAnimators } from '../engine/animator';
import { updateParticles } from '../engine/particles';
import { layoutUI, ui, updateUI } from '../engine/gameUI';
import { updateStreaming } from '../engine/streaming';
import { clearTweens, updateTweens } from '../engine/tween';
import { updateNavigation } from '../engine/navigation';
import { MemoryStorage, save } from '../engine/saveData';
import { findObject, objectRef, round } from '../agent/describe';
import { ScriptedInput, inputStepsSchema, type InputStep } from './scriptedInput';
import { array, integer, number, string, type ObjectSchema } from '../agent/schema';

export type { InputStep } from './scriptedInput';

export interface RunOptions {
  /** How long to play (default 3 s), or a number of frames. */
  seconds?: number;
  frames?: number;
  /** Frames per second (default 60). */
  fps?: number;
  input?: InputStep[];
  /** Objects to report on (paths or #ids); default: the top-level ones. */
  watch?: string[];
  /** Seeds Math.random (default 1). */
  seed?: number;
  /** Called after every frame with the scene that is playing: for graders that need more than the end. */
  onFrame?(scene: Scene, time: number): void;
  /** Most console lines to keep (default 200). */
  maxLog?: number;
  /** Save data the game finds when it starts (`save.get()`); the report has what it holds at the end. */
  save?: Record<string, unknown>;
}

export interface RunReport {
  scene: string;
  frames: number;
  seconds: number;
  /** Scripts that threw (each one is paused after its first error, as in the editor). */
  errors: { time: number; script: string; object?: string; message: string; line?: number }[];
  log: { time: number; level: 'log' | 'info' | 'warn' | 'error'; message: string }[];
  /** Console lines past maxLog. */
  logDropped?: number;
  /** Scenes loaded by scripts (sceneManager.loadScene), in order. */
  sceneLoads?: string[];
  /** The save data at the end (`save.set()`), when there is any. */
  save?: Record<string, unknown>;
  objects: Record<string, unknown>[];
  warnings?: string[];
}

/** The project a run comes from (a ProjectSession provides it). */
export interface RunSource {
  resources: ProjectResources;
  scripts: ScriptLibrary;
  /** The scenes a script can load, in build order. */
  buildScenes(): ProjectScene[];
}

/** The input schema of run_scene (and what `messier run --input` reads). */
export const RUN_INPUT: Record<string, ObjectSchema['properties'][string]> = {
  seconds: number('How long to play, in seconds (default 3, at most 600)', 0, 600),
  frames: integer('Or how many frames to play (at 60 fps)', 0, 36000),
  input: inputStepsSchema('a 1280 × 720 view', 'Scripted input, by frame or time'),
  watch: array(string(), 'Objects to report on at the end (paths or #ids); default: the top-level objects'),
  seed: integer('Seed for Math.random (default 1)'),
  save: string('Save data the game starts with, as a JSON object of keys and values (save.get in scripts); the report has it at the end'),
};

/** The view a run's input positions and screen-space UI are measured in (CSS pixels). */
export const RUN_VIEW: readonly [number, number] = [1280, 720];

/** Plays `entry` and reports on it. The scene it plays is returned too (still running), for a screenshot of the end. */
export async function runScene(source: RunSource, entry: ProjectScene, opts: RunOptions = {}): Promise<{ report: RunReport; scene: Scene }> {
  await initPhysics();
  const fps = opts.fps ?? 60;
  const dt = 1 / fps;
  const frames = Math.max(0, Math.round(opts.frames ?? (opts.seconds ?? 3) * fps));
  const steps = [...(opts.input ?? [])]
    .map((s) => ({ ...s, at: s.frame ?? Math.round((s.time ?? 0) * fps) }))
    .sort((a, b) => a.at - b.at);
  const maxLog = opts.maxLog ?? 200;

  const report: RunReport = { scene: entry.name, frames: 0, seconds: 0, errors: [], log: [], objects: [] };
  const warnings: string[] = [];
  const now = () => round(Time.time);
  for (const s of source.scripts.scripts) s.clearRuntimeErrors();

  // Console output, script errors and Math.random belong to the run while it lasts.
  const saved = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error, random: Math.random };
  const scripted = new ScriptedInput();
  const record = (level: RunReport['log'][number]['level']) => (...args: unknown[]) => {
    if (report.log.length < maxLog) report.log.push({ time: now(), level, message: args.map(format).join(' ') });
    else report.logDropped = (report.logDropped ?? 0) + 1;
  };
  console.log = record('log');
  console.info = console.debug = record('info');
  console.warn = record('warn');
  console.error = record('error');
  let seed = (opts.seed ?? 1) >>> 0;
  Math.random = () => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const prevRuntimeError = source.scripts.onRuntimeError;
  source.scripts.onRuntimeError = (asset, diag, isNew) => {
    if (isNew) report.errors.push({ time: now(), script: asset.name, ...(diag.object ? { object: diag.object } : {}), message: diag.message, ...(diag.line ? { line: diag.line } : {}) });
  };

  let scene: Scene | null = null;
  try {
    scene = await source.resources.instantiate(entry, source.scripts, warnings);
    const watchBehaviourErrors = (s: Scene) =>
      s.behaviourError.connect((b, err) => report.errors.push({ time: now(), script: b.typeName, object: b.attached ? b.gameObject.name : undefined, message: format(err) }));
    watchBehaviourErrors(scene);
    const start = new Map<GameObject, Vec3>();
    scene.traverse((o) => void start.set(o, [...o.transform.position] as Vec3));

    // Scripts can load other scenes of the build, as in a game.
    const build = source.buildScenes();
    const sceneIds = new Map<Scene, string>();
    const stage = {
      scene,
      setActiveScene(next: Scene) {
        if (next === this.scene) return;
        this.scene.setRunning(false);
        next.physics.reset(next);
        watchBehaviourErrors(next);
        next.setRunning(true);
        this.scene = next;
        scene = next;
        (report.sceneLoads ??= []).push(build.find((e) => e.id === sceneIds.get(next))?.name ?? '?');
      },
    };
    sceneManager.attach(stage as unknown as Engine, {
      names: build.map((e) => e.name),
      load: async (i, progress) => {
        const s = await source.resources.instantiate(build[i], source.scripts, warnings, progress);
        sceneIds.set(s, build[i].id);
        return s;
      },
    }, build.findIndex((e) => e.id === entry.id));

    Time.reset();
    Time.timeScale = 1;
    input.setActions(source.resources.project.input.actions);
    audio.setBuses(source.resources.project.audio.buses);
    setLayers2D(source.resources.project.layers2D);
    input.reset();
    ui.reset();
    clearTweens();
    // A run's save data lives in memory: what it was given, and what the game saves.
    save.setStorage(new MemoryStorage(), 'run');
    for (const [k, v] of Object.entries(opts.save ?? {})) save.set(k, v);
    // Positions in the input (mouse, touches) are in a view of this size; screen-space UI lays out in it.
    input.setView(null, RUN_VIEW[0], RUN_VIEW[1]);
    scene.physics.reset(scene);
    scene.setRunning(true);
    let next = 0;
    for (let f = 0; f < frames; f++) {
      for (; next < steps.length && steps[next].at <= f; next++) {
        scripted.apply(steps[next]);
      }
      input.beginFrame();
      const active = stage.scene;
      layoutUI(active);
      updateUI(active);
      const fixed = Time.beginFrame(dt);
      for (let i = 0; i < fixed; i++) {
        active.fixedUpdate(Time.fixedDeltaTime);
        Time.fixedStepDone();
      }
      active.updateBehaviours(Time.deltaTime, Time.time);
      updateTweens(Time.deltaTime, Time.unscaledDeltaTime);
      updateNavigation(active, Time.deltaTime);
      updateAnimators(active, Time.deltaTime);
      active.lateUpdate(Time.deltaTime);
      updateStreaming(active);
      // Emitters queue their steps; a screenshot afterwards simulates the last couple of seconds of them.
      updateParticles(active, Time.deltaTime);
      input.endFrame();
      active.updateMatrices();
      active.processDestroyed();
      report.frames++;
      opts.onFrame?.(active, report.frames * dt);
      // A scene a script asked for replaces this one before the next frame (loading may need to decode assets).
      for (let waited = 0; sceneManager.isLoading && waited < 600; waited++) await new Promise((r) => setTimeout(r, 5));
    }
    report.seconds = round(report.frames * dt);
    scene = stage.scene;
    report.objects = watched(scene, opts.watch, start);
    const kept = save.all();
    if (Object.keys(kept).length) report.save = kept;
    if (scripted.unknown.size) warnings.push(scripted.unknownNote());
  } catch (err) {
    // Whatever was playing stops (and lets go of its physics world) before the error goes up.
    scene?.setRunning(false);
    throw err;
  } finally {
    sceneManager.detach();
    scripted.release();
    input.reset();
    ui.reset();
    clearTweens();
    input.setActions([]);
    setLayers2D([]);
    Object.assign(console, { log: saved.log, info: saved.info, debug: saved.debug, warn: saved.warn, error: saved.error });
    Math.random = saved.random;
    source.scripts.onRuntimeError = prevRuntimeError;
  }
  if (warnings.length) report.warnings = warnings;
  return { report, scene: scene! };
}

/** Where the watched objects (default: the top-level ones) are now, and where they started. */
export function watched(scene: Scene, refs: string[] | undefined, start: ReadonlyMap<GameObject, Vec3> = new Map()): Record<string, unknown>[] {
  const describe = (o: GameObject): Record<string, unknown> => {
    const d: Record<string, unknown> = { ref: objectRef(o), position: o.transform.position.map(round), rotation: quat.toEulerDeg(o.transform.rotation).map(round) };
    const from = start.get(o);
    if (from && from.some((v, i) => Math.abs(v - o.transform.position[i]) > 1e-4)) d.startPosition = from.map(round);
    if (o.parent?.parent) d.worldPosition = o.worldPosition().map(round);
    if (!o.activeInHierarchy) d.active = false;
    const rb = o.rigidBody;
    if (rb && rb.type === 'dynamic') d.velocity = rb.velocity.map(round);
    return d;
  };
  if (refs?.length) {
    return refs.map((ref) => {
      const o = findObject(scene, ref);
      return typeof o === 'string' ? { ref, error: o.startsWith('There') ? `${o.split('.')[0]} (destroyed, or never there)` : o } : describe(o);
    });
  }
  return scene.root.children.slice(0, 50).map(describe);
}

/** A console argument or a thrown value as a line of text. */
export function format(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

