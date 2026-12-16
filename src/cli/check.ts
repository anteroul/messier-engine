// `messier check`: opens a project folder the way the editor does, without writing to it, and reports everything
// that would go wrong there: folder and asset load problems, scripts that don't compile or type-check, scenes that
// load with warnings, build settings that point nowhere, and input actions bound to controls that don't exist.
// Engine-only (no Node APIs), so the Node entry (scripts/messier.mjs) supplies the folder and the type checker, and
// unit tests can run it on a MemoryFolder.
import { loadProjectFolder, scriptPath, type FolderIO } from '../engine/projectFolder';
import { ScriptAsset, ScriptLibrary } from '../engine/scripting';
import { actionProblem } from '../engine/inputActions';
import { NavMeshAgent, NavMeshSurface } from '../engine/navigation';
import type { Scene } from '../engine/scene';
import { Renderer2D } from '../engine/shapes2d';

export type Severity = 'error' | 'warning' | 'info';

export interface Diagnostic {
  severity: Severity;
  /** What found it: opening the folder, compiling a script, type-checking, loading a scene, the build settings or the input actions. */
  source: 'project' | 'compile' | 'types' | 'scene' | 'build' | 'input';
  message: string;
  /** Path in the project folder, when the problem belongs to a file. */
  file?: string;
  /** 1-based; absent when unknown. */
  line?: number;
  column?: number;
}

/** Type-checks the scripts (`scripts/<Name>.ts` → source); diagnostics name files by those paths. */
export type TypeChecker = (scripts: Map<string, string>) => Diagnostic[] | Promise<Diagnostic[]>;

export interface CheckOptions {
  /** Skipped when absent. */
  typecheck?: TypeChecker;
  /** Finds where a script's JavaScript syntax error is, for the host's JS engine (see ScriptLibrary). */
  locateSyntaxError?: ScriptLibrary['locateSyntaxError'];
}

export interface CheckReport {
  /** Null when the folder couldn't be opened as a project. */
  project: string | null;
  counts: { scenes: number; scripts: number; assets: number };
  diagnostics: Diagnostic[];
  /** No errors or warnings (infos don't count). */
  ok: boolean;
}

export async function checkProject(folder: FolderIO, options: CheckOptions = {}): Promise<CheckReport> {
  const io = readOnly(folder);
  const diagnostics: Diagnostic[] = [];
  const report = (): CheckReport => ({
    project: loaded?.project.name ?? null,
    counts: {
      scenes: loaded?.project.scenes.length ?? 0,
      scripts: loaded?.project.scripts.length ?? 0,
      assets: loaded?.project.assets.length ?? 0,
    },
    diagnostics,
    ok: !diagnostics.some((d) => d.severity !== 'info'),
  });

  let loaded: Awaited<ReturnType<typeof loadProjectFolder>> | null = null;
  try {
    loaded = await loadProjectFolder(io);
  } catch (err) {
    diagnostics.push({ severity: 'error', source: 'project', message: (err as Error).message });
    return report();
  }
  const { project, resources, warnings } = loaded;
  for (const w of warnings) {
    const { file } = fileOf(w);
    // The file goes in front of the message anyway.
    diagnostics.push({ severity: 'warning', source: 'project', message: file && w.startsWith(`${file}: `) ? w.slice(file.length + 2) : w, ...(file ? { file } : {}) });
  }
  for (const path of io.created) {
    if (path.endsWith('.meta')) {
      const asset = path.slice(0, -'.meta'.length);
      diagnostics.push({ severity: 'info', source: 'project', file: asset, message: `has no .meta yet; the editor gives it an id when it opens the project` });
    }
  }

  const scripts = new ScriptLibrary();
  scripts.locateSyntaxError = options.locateSyntaxError ?? null;
  for (const { name, source } of project.scripts) scripts.add(new ScriptAsset(name, source));
  for (const asset of scripts.compileAll()) {
    for (const d of asset.diagnostics) {
      diagnostics.push({ severity: 'error', source: 'compile', file: scriptPath(asset.name), message: d.message, ...(d.line ? { line: d.line, column: d.column } : {}) });
    }
  }
  if (options.typecheck && project.scripts.length) {
    diagnostics.push(...(await options.typecheck(new Map(project.scripts.map((s) => [scriptPath(s.name), s.source])))));
  }

  for (const entry of project.scenes) {
    const sceneWarnings: string[] = [];
    try {
      const scene = await resources.instantiate(entry, scripts, sceneWarnings);
      for (const w of [...navigationProblems(scene), ...layerProblems(scene, project.layers2D)]) {
        diagnostics.push({ severity: 'warning', source: 'scene', file: entry.id, message: w });
      }
    } catch (err) {
      diagnostics.push({ severity: 'error', source: 'scene', file: entry.id, message: (err as Error).message });
    }
    for (const w of sceneWarnings) diagnostics.push({ severity: 'warning', source: 'scene', file: entry.id, message: w });
  }

  for (const e of project.build.scenes) {
    if (!project.getScene(e.id)) diagnostics.push({ severity: 'warning', source: 'build', file: 'project.json', message: `the build lists a scene that doesn't exist: ${e.id}` });
  }
  if (project.buildScenes().length === 0) diagnostics.push({ severity: 'error', source: 'build', file: 'project.json', message: 'the build includes no scenes' });
  for (const a of project.input.actions) {
    const problem = actionProblem(a);
    if (problem) diagnostics.push({ severity: 'warning', source: 'input', file: 'project.json', message: `input action ${problem}` });
  }
  return report();
}

/** Formats a report for a terminal, one problem per line (`file:line:col severity message`), then a summary. */
export function formatReport(r: CheckReport): string {
  const lines = r.diagnostics.map((d) => {
    const where = d.file ? `${d.file}${d.line ? `:${d.line}:${d.column ?? 1}` : ''} ` : '';
    return `${where}${d.severity}: ${d.message}`;
  });
  const count = (s: Severity) => r.diagnostics.filter((d) => d.severity === s).length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const what = r.project === null ? 'not a project' : `${r.project}: ${plural(r.counts.scenes, 'scene')}, ${plural(r.counts.scripts, 'script')}, ${plural(r.counts.assets, 'asset')}`;
  lines.push(`${r.ok ? 'OK' : 'FAILED'} (${what}; ${plural(count('error'), 'error')}, ${plural(count('warning'), 'warning')})`);
  return lines.join('\n');
}

/** A load warning that names a project file (`scenes/…: …`, `Could not load assets/…: …`, `project.json: …`) belongs to it. */
function fileOf(warning: string): { file?: string } {
  const m = /(?:^|\s)((?:scenes|scripts|assets)\/[^:]+|project\.json):/.exec(warning);
  return m ? { file: m[1] } : {};
}

/** The folder as loading sees it, with writes (asset ids for files without a .meta) kept in memory. */
export function readOnly(io: FolderIO): FolderIO & { created: string[] } {
  const written = new Map<string, Uint8Array<ArrayBuffer>>();
  const created: string[] = [];
  return {
    created,
    list: (dir) => io.list(dir),
    read: async (path) => written.get(path) ?? io.read(path),
    async write(path, data) {
      if (!written.has(path)) created.push(path);
      written.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data));
    },
    async remove() {
      throw new Error('checking a project never removes files');
    },
    async stat(path) {
      const w = written.get(path);
      return w ? { size: w.byteLength, modified: Date.now() } : io.stat(path);
    },
  };
}

/** 2D renderers (inactive ones too) naming a layer the project doesn't have: they draw as Default. */
function layerProblems(scene: Scene, layers: readonly string[]): string[] {
  const out: string[] = [];
  scene.traverse((o) => {
    for (const r of o.getComponents(Renderer2D)) {
      if (!layers.includes(r.layer)) out.push(`${o.name}: its 2D layer "${r.layer}" isn't one of the project's (${layers.join(', ')}), so it draws as Default`);
    }
  });
  return out;
}

/** Agents with nothing to walk on: no NavMesh Surface of their agent type in the scene. */
function navigationProblems(scene: Scene): string[] {
  const types = new Set(scene.query(NavMeshSurface).map((s) => s.agentType));
  const out: string[] = [];
  for (const a of scene.query(NavMeshAgent)) {
    if (types.has(a.agentType)) continue;
    const kind = a.agentType ? ` of agent type "${a.agentType}"` : '';
    out.push(`${a.gameObject.name}: its NavMesh Agent has no NavMesh Surface${kind} in the scene to walk on`);
  }
  return out;
}
