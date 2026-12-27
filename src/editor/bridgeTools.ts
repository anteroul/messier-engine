// The tools that drive the editor for an agent on `messier mcp` (src/agent/editorTools.ts says what they take): opening
// scenes, the selection, the camera, and Play with scripted input. The user comes first: nothing is switched or
// moved in the middle of a drag, and Play the user stops ends the call that was waiting on it.
import type { BridgeOutput, EditorState } from '../agent/bridgeProtocol';
import { findObject, objectRef, round } from '../agent/describe';
import { EDITOR_TOOLS, VIEW_PRESETS } from '../agent/editorTools';
import { validate } from '../agent/schema';
import type { Json } from '../agent/tools';
import { findScene } from '../cli/bridge';
import { format, watched } from '../cli/run';
import { ScriptedInput, type InputStep } from '../cli/scriptedInput';
import { Time, vec3, worldBounds, type GameObject, type Vec3, SCRIPTS_HELD } from '../engine';
import type { Editor } from './editor';

/** Console lines kept of a Play. */
const MAX_LOG = 200;
/** Lets start() and the first updates run before the first report. */
const FIRST_LOOK = 0.1;

type Level = 'log' | 'info' | 'warn' | 'error';

/** Console output while playing (it still reaches the browser's console). */
class PlayLog {
  lines: { time: number; level: Level; message: string }[] = [];
  dropped = 0;
  private undo: (() => void) | null = null;

  start(): void {
    if (this.undo) return;
    this.lines = [];
    this.dropped = 0;
    const levels: Record<string, Level> = { log: 'log', info: 'info', debug: 'info', warn: 'warn', error: 'error' };
    const target = console as unknown as Record<string, (...args: unknown[]) => void>;
    const restore: (() => void)[] = [];
    for (const [name, level] of Object.entries(levels)) {
      const original = target[name];
      const patched = (...args: unknown[]) => {
        if (this.lines.length < MAX_LOG) this.lines.push({ time: round(Time.time), level, message: args.map(format).join(' ') });
        else this.dropped++;
        original.apply(console, args);
      };
      target[name] = patched;
      restore.push(() => {
        if (target[name] === patched) target[name] = original;
      });
    }
    this.undo = () => restore.forEach((r) => r());
  }

  stop(): void {
    this.undo?.();
    this.undo = null;
  }
}

const json = (v: unknown): BridgeOutput => ({ text: JSON.stringify(v) });
const refuse = (text: string): BridgeOutput => ({ text, isError: true });

export class EditorTools {
  private readonly log = new PlayLog();
  private keys: ScriptedInput | null = null;

  constructor(
    private readonly editor: Editor,
    /** Who is calling, for notices. */
    private readonly who: () => string,
    private readonly state: () => EditorState,
  ) {}

  has(name: string): boolean {
    return EDITOR_TOOLS.some((t) => t.name === name);
  }

  /** Follows Play: whoever starts it, its output is kept while an agent is connected. */
  playChanged(connected: boolean): void {
    if (this.editor.engine.playing) {
      if (connected) this.log.start();
      return;
    }
    this.log.stop();
    this.keys?.release();
    this.keys = null;
  }

  async run(name: string, input: Json): Promise<BridgeOutput> {
    const problems = validate(EDITOR_TOOLS.find((t) => t.name === name)!.input, input);
    if (problems.length) return refuse(`Invalid input: ${problems.join('; ')}`);
    switch (name) {
      case 'get_editor_state': return json(this.describe());
      case 'open_scene': return this.openScene(String(input.scene));
      case 'select': return this.select(input.objects as string[]);
      case 'frame': return this.frame(input.objects as string[] | undefined);
      case 'set_view': return this.setView(input);
      case 'play': return this.play(input.seconds as number | undefined, input.watch as string[] | undefined);
      case 'stop': return this.stop();
      case 'send_input': return this.sendInput(input.steps as InputStep[], input.seconds as number | undefined, input.watch as string[] | undefined);
      case 'get_play_state': return this.playState(input.watch as string[] | undefined);
      default: return refuse(`The editor has no tool ${name}`);
    }
  }

  /** Opens a scene by id or name; an error output, or null once it's open. */
  async showScene(key: string): Promise<BridgeOutput | null> {
    const ed = this.editor;
    const pm = ed.project;
    const scene = findScene(pm.project.scenes, key);
    if (!scene) return refuse(`There's no scene "${key}". Scenes: ${pm.project.scenes.map((s) => s.name).join(', ')}`);
    if (scene.id === pm.sceneId) return null;
    if (ed.engine.playing) return refuse(`The editor is playing, so it can't open ${scene.name}: stop Play first (stop, or the user with Esc).`);
    const busy = this.busy();
    if (busy) return busy;
    await pm.switchScene(scene.id);
    if (pm.sceneId !== scene.id) return refuse(`The editor couldn't open ${scene.name}`);
    ed.notify(`${this.who()} opened ${scene.name}`);
    return null;
  }

  private async openScene(key: string): Promise<BridgeOutput> {
    return (await this.showScene(key)) ?? json(this.describe());
  }

  private describe(): Record<string, unknown> {
    const ed = this.editor;
    const { project, folder, scene, scenes, playing } = this.state();
    const camera = ed.camera;
    return {
      project,
      folder,
      scene: scene?.name ?? null,
      scenes: scenes.map((s) => s.name),
      selection: ed.selection.items.map((o) => ({ ref: objectRef(o), id: o.id })),
      playing,
      tab: ed.view,
      showing: ed.view2D ? '2D view' : ed.cameraView ? 'game camera' : 'editor camera',
      camera: { position: camera.position.map(round), target: camera.target.map(round) },
    };
  }

  private select(refs: string[]): BridgeOutput {
    const busy = this.busy();
    if (busy) return busy;
    const objs = this.find(refs);
    if (typeof objs === 'string') return refuse(objs);
    this.editor.selection.setMany(objs);
    return json({ selected: objs.map(objectRef) });
  }

  private frame(refs: string[] | undefined): BridgeOutput {
    const busy = this.busy();
    if (busy) return busy;
    const ed = this.editor;
    const objs = refs ? this.find(refs) : [...ed.selection.items];
    if (typeof objs === 'string') return refuse(objs);
    if (!objs.length) return refuse('Nothing to frame: give objects, or select some first');
    let min: Vec3 | null = null;
    let max: Vec3 | null = null;
    for (const o of objs) {
      const b = worldBounds(o) ?? { min: o.worldPosition(), max: o.worldPosition() };
      min = min ? (min.map((v, i) => Math.min(v, b.min[i])) as Vec3) : ([...b.min] as Vec3);
      max = max ? (max.map((v, i) => Math.max(v, b.max[i])) as Vec3) : ([...b.max] as Vec3);
    }
    this.editorCamera();
    ed.controls.focus(vec3.lerp(min!, max!, 0.5), Math.max(0.5, vec3.distance(min!, max!) / 2));
    // At once: the next call may be a screenshot.
    ed.controls.settle();
    return json({ framed: objs.map(objectRef), camera: { position: ed.camera.position.map(round), target: ed.camera.target.map(round) } });
  }

  private setView(input: Json): BridgeOutput {
    const busy = this.busy();
    if (busy) return busy;
    const ed = this.editor;
    const cam = ed.camera;
    const target = (input.target as Vec3 | undefined) ?? ([...cam.target] as Vec3);
    const preset = input.preset as (typeof VIEW_PRESETS)[number] | undefined;
    let position = input.position as Vec3 | undefined;
    if (preset && position) return refuse('Give a preset or a position, not both');
    if (preset) {
      const d = (input.distance as number | undefined) ?? vec3.distance(cam.position, cam.target);
      // Straight up or down has no yaw: a hair off keeps the view's up well defined.
      const from: Record<typeof preset, Vec3> = { front: [0, 0, 1], back: [0, 0, -1], left: [-1, 0, 0], right: [1, 0, 0], top: [0, 1, 0.02], bottom: [0, -1, 0.02] };
      position = vec3.addScaled(target, vec3.normalize(from[preset]), d);
    }
    if (!position && !input.target) return refuse('Give a preset, a position or a target');
    this.editorCamera();
    ed.controls.settle();
    cam.position = position ?? cam.position;
    cam.target = target;
    ed.controls.syncFromCamera();
    return json({ camera: { position: cam.position.map(round), target: cam.target.map(round) } });
  }

  private async play(seconds: number | undefined, watch: string[] | undefined): Promise<BridgeOutput> {
    const ed = this.editor;
    if (ed.engine.playing) return refuse('The editor is already playing (stop ends it)');
    const busy = this.busy();
    if (busy) return busy;
    if (ed.project.held) {
      ed.project.askTrust();
      return refuse(`${SCRIPTS_HELD}. The editor is asking them: try again once they have answered.`);
    }
    ed.setView('scene');
    // Before Play starts: awake() and start() may log.
    this.log.start();
    ed.startPlay();
    ed.notify(`${this.who()} started Play (Esc stops it)`);
    const ended = await this.wait(seconds ?? FIRST_LOOK);
    const state = this.report(watch, ended);
    if (seconds !== undefined && ed.engine.playing) {
      ed.stopPlay();
      state.playing = false;
      state.note = `stopped after ${seconds} s`;
    }
    return json(state);
  }

  private stop(): BridgeOutput {
    if (!this.editor.engine.playing) return refuse("The editor isn't playing");
    const state = this.report([], null);
    delete state.objects;
    this.editor.stopPlay();
    return json({ ...state, playing: false });
  }

  private playState(watch: string[] | undefined): BridgeOutput {
    return json(this.report(watch, null));
  }

  private async sendInput(steps: InputStep[], seconds: number | undefined, watch: string[] | undefined): Promise<BridgeOutput> {
    if (!this.editor.engine.playing) return refuse("The editor isn't playing: call play first");
    const keys = (this.keys ??= new ScriptedInput());
    const list = steps.map((s) => ({ ...s, at: s.time ?? (s.frame ?? 0) / 60 })).sort((a, b) => a.at - b.at);
    const last = list.at(-1)?.at ?? 0;
    const length = seconds ?? last + FIRST_LOOK;
    if (Math.max(length, last) > 45) return refuse('Input can go on for at most 45 seconds a call');
    let next = 0;
    const ended = await this.wait(Math.max(length, last), (t) => {
      for (; next < list.length && list[next].at <= t; next++) keys.apply(list[next]);
    });
    const state = this.report(watch, ended);
    if (keys.unknown.size) state.warning = keys.unknownNote();
    return json(state);
  }

  /** Lets the game run, calling `each` between its frames with the seconds since; says why it ended early, if it did. */
  private async wait(seconds: number, each: (t: number) => void = () => undefined): Promise<string | null> {
    const start = performance.now();
    for (;;) {
      if (!this.editor.engine.playing) return 'the user stopped Play';
      const t = (performance.now() - start) / 1000;
      each(t);
      if (t >= seconds) return null;
      const frame = await new Promise<boolean>((done) => {
        const timer = setTimeout(() => done(false), 1000);
        requestAnimationFrame(() => {
          clearTimeout(timer);
          done(true);
        });
      });
      // Browsers don't draw tabs in the background, and the game stands still with them.
      if (!frame && document.hidden) return "the editor's tab is in the background, where the game stands still: ask the user to show it";
    }
  }

  private report(watch: string[] | undefined, ended: string | null): Record<string, unknown> {
    const ed = this.editor;
    const playing = ed.engine.playing;
    const canvas = ed.engine.renderer.canvas;
    const errors = ed.scene.scripts.scripts.flatMap((s) =>
      s.diagnostics.filter((d) => d.kind === 'runtime').map((d) => ({ script: s.name, message: d.message, ...(d.object ? { object: d.object } : {}), ...(d.line ? { line: d.line } : {}) })),
    );
    return {
      playing,
      ...(ended ? { ended } : {}),
      ...(playing ? { seconds: round(Time.time), view: { width: canvas.clientWidth, height: canvas.clientHeight }, objects: watched(ed.scene, watch) } : {}),
      errors,
      log: this.log.lines,
      ...(this.log.dropped ? { logDropped: this.log.dropped } : {}),
    };
  }

  /** What `frame` and `set_view` move has to be what's on screen. */
  private editorCamera(): void {
    this.editor.setView2D(false);
    if (!this.editor.engine.playing) this.editor.setCameraView(false);
  }

  private find(refs: string[]): GameObject[] | string {
    const objs: GameObject[] = [];
    for (const ref of refs) {
      const o = findObject(this.editor.scene, ref);
      if (typeof o === 'string') return o;
      objs.push(o);
    }
    return objs;
  }

  private busy(): BridgeOutput | null {
    if (this.editor.gestureActive) return refuse('The user is working in the editor (a drag is going on). Try again in a moment.');
    if (this.editor.project.loading) return refuse('The editor is still loading a scene. Try again in a moment.');
    return null;
  }
}
