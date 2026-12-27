// Agent evals (docs/design/agent-evals.md): what a task is, and what its grader works with. A task is a fixture project,
// a request as a user would type it, and a grader that looks at the project afterwards, mostly by playing it. Graders
// judge the outcome, never how the model got there. Engine-only, so unit tests can replay the reference solutions.
import type { AgentTool, Json } from '../src/agent/tools';
import { checkProject } from '../src/cli/check';
import { newProject } from '../src/cli/newProject';
import { projectTools } from '../src/cli/projectTools';
import { runScene, type InputStep, type RunReport } from '../src/cli/run';
import { ProjectSession, type SessionOptions } from '../src/cli/session';
import { findObject } from '../src/agent/describe';
import { MemoryFolder, Text2D, quat, writeProjectFolder, type GameObject, type Scene, type Vec3 } from '../src/engine';

/** A tool call written down: fixtures and reference solutions are made of them, so they break when a tool changes. */
export type Call = [tool: string, input: Json];

export interface Task {
  id: string;
  /** What it exercises. `holdout`: not looked at while tuning tools and prompts, only to confirm a change. */
  tags: string[];
  /** Calls that turn the starter project (camera, sun, ground, Cube) into what the request is about. */
  fixture: Call[];
  prompt: string;
  /** Most rounds of tool calls (default 30). */
  rounds?: number;
  /** The user says no when asked whether to delete something. */
  declineDeletes?: boolean;
  /** A solution: the grader must fail without it and pass with it. Some only need a good answer in text. */
  reference: Call[];
  referenceAnswer?: string;
  grade(t: Grader): Promise<void>;
}

export const defineTask = (task: Task): Task => task;

export interface Check {
  name: string;
  ok: boolean;
  info?: string;
  /** The trial passes only if this does. */
  required: boolean;
  weight: number;
}

export interface Grade {
  pass: boolean;
  /** The weighted share of checks that passed. */
  score: number;
  checks: Check[];
}

/** A project in memory with its tools, as a trial gets it. */
export interface Workspace {
  io: MemoryFolder;
  session: ProjectSession;
  tools: AgentTool[];
}

export async function openWorkspace(io: MemoryFolder, options: SessionOptions = {}): Promise<Workspace> {
  const session = new ProjectSession(io, options);
  await session.sync();
  const tools = session.tools(projectTools(session, { check: () => checkProject(io, options) }));
  return { io, session, tools };
}

/** Runs calls in order; a failing one throws (a fixture or a reference that no longer fits the tools). */
export async function replay(w: Workspace, calls: readonly Call[]): Promise<void> {
  for (const [name, input] of calls) {
    const tool = w.tools.find((t) => t.name === name);
    if (!tool) throw new Error(`there's no tool ${name}`);
    const out = await w.session.call(tool, input);
    if (out.isError) throw new Error(`${name} ${JSON.stringify(input).slice(0, 200)}: ${out.text}`);
    if (name === 'write_script' && out.text.includes('"compiled":false')) throw new Error(`${name} ${String(input.name)}: ${out.text}`);
  }
}

/** The project a task starts from. */
export async function makeFixture(task: Task): Promise<MemoryFolder> {
  const io = new MemoryFolder();
  await writeProjectFolder(io, newProject('Game', 'starter'));
  await replay(await openWorkspace(io), task.fixture);
  return io;
}

export async function copyFolder(from: MemoryFolder): Promise<MemoryFolder> {
  const to = new MemoryFolder();
  const walk = async (dir: string): Promise<void> => {
    for (const e of await from.list(dir)) {
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.kind === 'directory') await walk(path);
      else await to.write(path, await from.read(path));
    }
  };
  await walk('');
  return to;
}

export interface TracePoint {
  time: number;
  position: Vec3;
  rotation: Vec3;
}

/** A play-through: its report, the scene at the end, and where watched objects were after each frame. */
export interface Played {
  report: RunReport;
  scene: Scene;
  /** Frames where the object was there and active. */
  trace(name: string): TracePoint[];
}

export interface PlayOptions {
  seconds: number;
  input?: InputStep[];
  watch?: string[];
  onFrame?(scene: Scene, time: number): void;
}

export class Grader {
  readonly checks: Check[] = [];

  constructor(
    readonly work: Workspace,
    /** The fixture as it was. */
    readonly baseline: Workspace,
    /** What the model said, all its replies together. */
    readonly answer: string,
    /** The calls it made. */
    readonly calls: readonly { tool: string; input: Json; isError: boolean }[],
    private readonly options: SessionOptions = {},
  ) {}

  /** Must hold for the trial to pass. */
  check(name: string, ok: boolean, info: unknown = ''): boolean {
    this.checks.push({ name, ok, required: true, weight: 1, ...(info === '' ? {} : { info: typeof info === 'string' ? info : JSON.stringify(info) }) });
    return ok;
  }

  /** Counts toward the score only. */
  bonus(name: string, ok: boolean, weight = 0.5): void {
    this.checks.push({ name, ok, required: false, weight });
  }

  between(name: string, value: number, min: number, max: number): boolean {
    return this.check(name, value >= min && value <= max, `${Number.isFinite(value) ? value.toFixed(3) : value} (wanted ${min} to ${max})`);
  }

  /** The start scene as saved. */
  async scene(w: Workspace = this.work): Promise<Scene> {
    await w.session.sync();
    return (await w.session.scene(w.session.entry())).scene;
  }

  async object(ref: string, w: Workspace = this.work): Promise<GameObject | null> {
    const o = findObject(await this.scene(w), ref);
    return typeof o === 'string' ? null : o;
  }

  /** Plays the start scene. Script errors fail the trial (on the work, not the baseline). */
  async play(opts: PlayOptions, w: Workspace = this.work): Promise<Played> {
    await w.session.sync();
    const traces = new Map<string, TracePoint[]>((opts.watch ?? []).map((n) => [n, []]));
    const { report, scene } = await runScene(
      { resources: w.session.resources, scripts: w.session.scripts, buildScenes: () => w.session.project.buildScenes() },
      w.session.entry(),
      {
        seconds: opts.seconds,
        input: opts.input,
        onFrame: (s, time) => {
          for (const [name, points] of traces) {
            const o = findObject(s, name);
            if (typeof o !== 'string' && o.activeInHierarchy) points.push({ time, position: [...o.worldPosition()] as Vec3, rotation: quat.toEulerDeg(o.transform.rotation) as Vec3 });
          }
          opts.onFrame?.(s, time);
        },
      },
    );
    scene.setRunning(false);
    if (w === this.work && report.errors.length) this.check('no script errors while playing', false, report.errors);
    return { report, scene, trace: (n) => traces.get(n) ?? [] };
  }

  /** The fixture's objects that `except` doesn't name are where they were: a bonus, for not making a mess. */
  async untouched(except: string[] = []): Promise<void> {
    const before = await this.scene(this.baseline);
    const after = await this.scene();
    const moved = before.root.children.filter((o) => {
      if (except.includes(o.name)) return false;
      const now = after.root.children.find((c) => c.name === o.name);
      return !now || o.transform.position.some((v, i) => Math.abs(v - now.transform.position[i]) > 1e-3);
    });
    this.bonus('the rest of the scene is as it was', !moved.length);
  }

  async finish(): Promise<Grade> {
    const before = await checkProject(this.baseline.io, this.options);
    const known = new Set(before.diagnostics.map((d) => d.message));
    const report = await checkProject(this.work.io, this.options);
    const fresh = report.diagnostics.filter((d) => d.severity !== 'info' && !known.has(d.message));
    this.check('the project has no new problems', !fresh.length, fresh.length ? fresh.map((d) => `${d.file ?? ''} ${d.message}`).join('; ') : '');
    const total = this.checks.reduce((n, c) => n + c.weight, 0);
    const got = this.checks.reduce((n, c) => n + (c.ok ? c.weight : 0), 0);
    return { pass: this.checks.every((c) => c.ok || !c.required), score: total ? got / total : 0, checks: this.checks };
  }
}

// ---- what graders ask about a scene

/** All objects, depth first. */
export function objects(scene: Scene): GameObject[] {
  const out: GameObject[] = [];
  scene.traverse((o) => void out.push(o));
  return out;
}

/** The text a player can read right now. */
export function shownText(scene: Scene): string {
  return scene.query(Text2D).map((t) => t.text).join('\n');
}

/** Largest minus smallest of one coordinate. */
export function range(points: readonly TracePoint[], axis: 0 | 1 | 2): number {
  const v = points.map((p) => p.position[axis]);
  return v.length ? Math.max(...v) - Math.min(...v) : 0;
}

/** Degrees between two orientations given as Euler angles. */
export function turned(a: Vec3, b: Vec3): number {
  const p = quat.fromEulerDeg(...a);
  const q = quat.fromEulerDeg(...b);
  return (2 * Math.acos(Math.min(1, Math.abs(p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3]))) * 180) / Math.PI;
}

export const flatDistance = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[2] - b[2]);

/** Holds keys for a while from `at`. */
export const hold = (keys: string[], at: number, seconds: number): InputStep[] => [{ time: at, down: keys }, { time: at + seconds, up: keys }];
