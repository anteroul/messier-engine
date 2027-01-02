// A project folder opened for agents (the MCP server, `messier tool`): loads it like the editor does, keeps it in sync
// with the files (anything changed outside is read again before the next call), and runs agent tools on its scenes,
// saving a scene after a tool changed it. Engine-only: the Node side supplies the folder and the type checker.
import type { AnimationClip } from '../engine/animation';
import { ANIM_EXTENSION, encodeAnimationClip } from '../engine/animFile';
import { Animator } from '../engine/animator';
import { AudioSource } from '../engine/audioSource';
import type { AudioClip } from '../engine/audioClip';
import type { Texture } from '../engine/material';
import type { Mesh } from '../engine/mesh';
import { newAssetId } from '../engine/loaders';
import { isPrefabAsset, type Asset, type Project, type ProjectResources, type ProjectScene } from '../engine/project';
import {
  ASSETS_DIR, PROJECT_MANIFEST, assetKind, joinPath, loadProjectFolder, manifestText, metaPath, metaText, safeFileName, scriptPath, sceneText, snapshotFolder,
  type FolderIO, type FolderSnapshot,
} from '../engine/projectFolder';
import { DEFAULT_ACTIONS, copyAction, type InputAction } from '../engine/inputActions';
import type { BusSettings } from '../engine/audioBus';
import { setLayers2D } from '../engine/layers2D';
import type { QualityLevel } from '../engine/quality';
import type { ChangeSet } from '../agent/changes';
import { prefabText, type PrefabData } from '../engine/prefab';
import { GameObject, Scene } from '../engine/scene';
import { ScriptAsset, ScriptLibrary } from '../engine/scripting';
import { instantiatePrefab, isClipRef, isResourceRef, prefabFromObject, serializeScene } from '../engine/serialize';
import { isObject } from '../engine/data';
import {
  runTool, SCENE_TOOLS, type AgentHost, type AgentTool, type AssetInfo, type Json, type ScriptProblem, type ScriptWriteResult, type ToolOutput,
} from '../agent/tools';
import { string, boolean as booleanSchema } from '../agent/schema';
import type { TypeChecker } from './check';

export interface SessionOptions {
  /** Type-checks scripts after write_script (the Node side's TypeScript); skipped when absent. */
  typecheck?: TypeChecker;
  /** Finds where a script's syntax error is (see ScriptLibrary). */
  locateSyntaxError?: ScriptLibrary['locateSyntaxError'];
}

interface LoadedScene {
  scene: Scene;
  /** What saving it now would drop because it didn't load (missing scripts, meshes…), apart from any edit. */
  lost: string[];
}

/** A tool's extra inputs on a project: which scene, and whether to save over references that didn't load. */
const SCENE_INPUT = string("The scene: its name or path (default: the project's start scene)");
const FORCE_INPUT = booleanSchema('Save the scene even though some of its references did not load (they are dropped)');

export class ProjectSession {
  project!: Project;
  resources!: ProjectResources;
  readonly scripts = new ScriptLibrary();
  /** Problems the last load found (missing files, assets that don't load). */
  loadWarnings: string[] = [];
  private snapshot: FolderSnapshot | null = null;
  /** A tool changed what project.json holds (the input actions): it's written when the call succeeds. */
  private manifestChanged = false;
  /** Asset files a tool wrote (.anim clips and their .meta), by path: written when the call succeeds. */
  private readonly pendingFiles = new Map<string, string>();
  private readonly scenes = new Map<string, LoadedScene>();
  /** Type-check problems by script path, from the last write_script. */
  private readonly typeProblems = new Map<string, ScriptProblem[]>();

  constructor(
    readonly io: FolderIO,
    private readonly options: SessionOptions = {},
  ) {
    this.scripts.locateSyntaxError = options.locateSyntaxError ?? null;
  }

  /** Loads the project, or loads it again when a file changed since. Throws when the folder isn't a project. */
  async sync(): Promise<void> {
    const snap = await snapshotFolder(this.io);
    if (this.snapshot && sameSnapshot(snap, this.snapshot)) return;
    const loaded = await loadProjectFolder(this.io);
    this.project = loaded.project;
    this.resources = loaded.resources;
    this.loadWarnings = loaded.warnings;
    // Screenshots draw 2D in the project's layers.
    setLayers2D(this.project.layers2D);
    for (const s of [...this.scripts.scripts]) this.scripts.remove(s);
    for (const { name, source } of this.project.scripts) this.scripts.add(new ScriptAsset(name, source));
    this.scripts.compileAll();
    this.scenes.clear();
    this.typeProblems.clear();
    // Loading may have given new assets their .meta files.
    this.snapshot = await snapshotFolder(this.io);
  }

  /** A scene entry by name or path (default: the start scene). */
  entry(key?: string): ProjectScene {
    const p = this.project;
    if (!key) return p.getScene(p.startScene) ?? p.scenes[0];
    const k = key.trim();
    const found = p.getScene(k) ?? p.scenes.find((s) => s.name === k) ?? p.scenes.find((s) => s.name.toLowerCase() === k.toLowerCase());
    if (!found) throw new Error(`There's no scene "${key}". Scenes: ${p.scenes.map((s) => s.name).join(', ')}`);
    return found;
  }

  /** The scene, loaded once and kept while its file doesn't change. */
  async scene(entry: ProjectScene): Promise<LoadedScene> {
    let loaded = this.scenes.get(entry.id);
    if (!loaded) {
      const warnings: string[] = [];
      const scene = await this.resources.instantiate(entry, this.scripts, warnings);
      loaded = { scene, lost: lostReferences(entry.data, serializeScene(scene)) };
      this.scenes.set(entry.id, loaded);
    }
    return loaded;
  }

  /** Writes a scene back to its file. Returns what couldn't be saved (meshes made at runtime). */
  async saveScene(entry: ProjectScene, scene: Scene): Promise<string[]> {
    const warnings: string[] = [];
    entry.data = serializeScene(scene, warnings);
    await this.io.write(entry.id, sceneText(entry.data));
    const loaded = this.scenes.get(entry.id);
    if (loaded) loaded.lost = [];
    await this.noteWrites();
    return warnings;
  }

  /** Takes the folder's current state as known, after the session wrote to it. */
  async noteWrites(): Promise<void> {
    this.snapshot = await snapshotFolder(this.io);
  }

  /**
   * The tools a project offers: the scene tools and `extra`, the ones that work on a scene with `scene` (and `force` on
   * the ones that save it) added to their inputs.
   */
  tools(extra: readonly AgentTool[] = []): AgentTool[] {
    return [...SCENE_TOOLS, ...extra].map((t) =>
      t.scoped
        ? {
            ...t,
            input: {
              ...t.input,
              properties: { ...t.input.properties, scene: SCENE_INPUT, ...(t.mutates ? { force: FORCE_INPUT } : {}) },
            },
          }
        : t,
    );
  }

  /**
   * Runs a tool on the project: picks its scene (the `scene` input), runs it, and saves the scene when it changed.
   * Errors come back as error outputs.
   */
  async call(tool: AgentTool, input: Json): Promise<ToolOutput> {
    try {
      await this.sync();
      const entry = this.entry(typeof input.scene === 'string' ? input.scene : undefined);
      // Project-wide tools (scripts, assets, builds) don't need a scene loaded: an empty one shares the scripts.
      const loaded = tool.scoped ? await this.scene(entry) : { scene: new Scene(this.scripts), lost: [] };
      if (tool.scoped && tool.mutates && loaded.lost.length && input.force !== true) {
        return {
          text:
            `${entry.name} loaded without some of its references, and saving it now would drop them: ${loaded.lost.join('; ')}. ` +
            'Restore what is missing (see check_project), or call the tool again with force: true to save without them.',
          isError: true,
        };
      }
      const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'scene' && k !== 'force'));
      const { output, changes } = await runTool(tool, rest, this.host(entry, loaded.scene));
      if (this.manifestChanged) {
        // A call that failed took its change back already.
        this.manifestChanged = false;
        if (!output.isError) {
          await this.io.write(PROJECT_MANIFEST, manifestText(this.project));
          await this.noteWrites();
        }
      }
      if (this.pendingFiles.size) {
        const files = [...this.pendingFiles];
        this.pendingFiles.clear();
        if (!output.isError) {
          for (const [path, text] of files) await this.io.write(path, text);
          await this.noteWrites();
        }
      }
      if (!output.isError && !changes.empty && tool.scoped) {
        const warnings = await this.saveScene(entry, loaded.scene);
        if (warnings.length) return { ...output, text: `${output.text}\nSaved with warnings: ${warnings.join('; ')}` };
      }
      return output;
    } catch (err) {
      return { text: (err as Error)?.message ?? String(err), isError: true };
    }
  }

  /** The agent host for one scene of the project. */
  host(entry: ProjectScene, scene: Scene): AgentHost {
    const session = this;
    const res = this.resources;
    return {
      kind: 'project',
      scene,
      sceneName: entry.name,
      assetName: (id) => {
        const a = session.project.getAsset(id);
        return a ? (a.path ?? a.name) : null;
      },
      assets: () => session.assetInfos(),
      texture: (id): Texture | null => res.texture({ asset: id, index: 0 }),
      sound: (id): AudioClip | null => res.clip({ asset: id, index: 0 }),
      mesh: (id, index): Mesh | null => res.mesh({ asset: id, index }),
      instantiate: (asset, warnings) => session.instantiate(asset, scene, warnings),
      writeScript: (name, source) => session.writeScript(name, source),
      deleteScript: (name) => session.deleteScript(name),
      scriptProblems: (name) => session.scriptProblems(name),
      inputActions: () => session.project.input.actions.map(copyAction),
      setInputActions: (actions, changes) => session.setInputActions(actions, changes),
      audioBuses: () => session.project.audio.buses.map((b) => ({ ...b })),
      setAudioBuses: (buses, changes) => session.setAudioBuses(buses, changes),
      layers2D: () => [...session.project.layers2D],
      setLayers2D: (layers, changes) => session.setLayers2D(layers, changes),
      quality: () => session.project.quality,
      setQuality: (level, changes) => {
        const before = session.project.quality;
        const apply = (l: QualityLevel) => {
          session.project.quality = l;
          session.manifestChanged = true;
        };
        changes.custom(() => apply(level), () => apply(before));
        apply(level);
      },
      createPrefab: (name, obj, warnings, changes) =>
        Promise.resolve(session.addAsset(name, '.prefab', prefabText(prefabFromObject(obj, res, warnings)), changes)),
      resources: res,
      writePrefab: (id, data, changes) => Promise.resolve(session.writePrefab(id, data, scene, changes)),
      animation: (id, index) => res.animation({ asset: id, index }),
      createAnimation: (clip, changes) => Promise.resolve(session.createAnimation(clip, changes)),
      writeAnimation: (id, clip, changes) => session.writeAnimation(id, clip, changes),
    };
  }

  /** A new .anim asset for `clip` at assets/<clip name>.anim (made unique). */
  private createAnimation(clip: AnimationClip, changes: ChangeSet): AssetInfo {
    return this.addAsset(clip.name, ANIM_EXTENSION, encodeAnimationClip(clip), changes, (id) => {
      clip.ref = { asset: id, index: 0 };
      this.resources.register(id, { meshes: [], textures: [], animations: [clip] });
    });
  }

  /** A new text asset at assets/<name><extension> (made unique). Its files are written when the call succeeds. */
  private addAsset(name: string, extension: string, text: string, changes: ChangeSet, register?: (id: string) => void): AssetInfo {
    const taken = new Set(this.project.assets.map((a) => (a.path ?? '').toLowerCase()));
    const base = safeFileName(name) || 'Asset';
    let stem = base;
    for (let i = 2; taken.has(`${stem}${extension}`.toLowerCase()); i++) stem = `${base} ${i}`;
    const file = `${stem}${extension}`;
    const asset: Asset = { id: newAssetId(), name: stem, path: file, files: [{ name: file, bytes: new TextEncoder().encode(text) }] };
    const path = joinPath(ASSETS_DIR, file);
    const add = () => {
      this.project.assets.push(asset);
      register?.(asset.id);
      this.pendingFiles.set(path, text);
      this.pendingFiles.set(metaPath(path), metaText(asset.id));
    };
    const remove = () => {
      this.project.assets = this.project.assets.filter((a) => a !== asset);
      this.resources.forget(asset.id);
      this.pendingFiles.delete(path);
      this.pendingFiles.delete(metaPath(path));
    };
    add();
    changes.custom(add, remove);
    return { id: asset.id, name: asset.name, path: file, kind: assetKind(file) };
  }

  /** Replaces a prefab: its file (when the call succeeds). Other loaded scenes hold instances of the old version, so they're read again. */
  private writePrefab(id: string, data: PrefabData, scene: Scene, changes: ChangeSet): void {
    const asset = this.project.getAsset(id);
    const before = this.project.prefabData(id);
    if (!asset?.path || !before) throw new Error(`There's no prefab asset ${id}`);
    const path = joinPath(ASSETS_DIR, asset.path);
    const apply = (d: PrefabData) => {
      const text = prefabText(d);
      asset.files[0] = { name: asset.files[0].name, bytes: new TextEncoder().encode(text) };
      for (const [key, loaded] of this.scenes) if (loaded.scene !== scene) this.scenes.delete(key);
      this.pendingFiles.set(path, text);
    };
    apply(data);
    changes.custom(() => apply(data), () => apply(before));
  }

  /** Replaces an .anim asset's clip: its file (when the call succeeds), and the clip in every loaded scene's animators. */
  private writeAnimation(id: string, clip: AnimationClip, changes: ChangeSet): void {
    const asset = this.project.getAsset(id);
    if (!asset?.path) throw new Error(`There's no animation asset ${id}`);
    const before = this.resources.animation({ asset: id, index: 0 });
    const path = joinPath(ASSETS_DIR, asset.path);
    const apply = (c: AnimationClip | null) => {
      if (!c) return;
      const text = encodeAnimationClip(c);
      asset.files[0] = { name: asset.files[0].name, bytes: new TextEncoder().encode(text) };
      c.ref = { asset: id, index: 0 };
      this.resources.register(id, { meshes: [], textures: [], animations: [c] });
      for (const { scene } of this.scenes.values()) {
        scene.traverse((o) => {
          for (const a of o.getComponents(Animator)) a.clips = a.clips.map((x) => (x.ref && 'asset' in x.ref && x.ref.asset === id ? c : x));
        });
      }
      this.pendingFiles.set(path, text);
    };
    apply(clip);
    changes.custom(() => apply(clip), () => apply(before));
  }

  private setAudioBuses(buses: BusSettings[], changes: ChangeSet): void {
    const before = this.project.audio.buses;
    const apply = (list: BusSettings[]) => {
      this.project.audio = { buses: list.map((b) => ({ ...b })) };
      this.manifestChanged = true;
    };
    changes.custom(() => apply(buses), () => apply(before));
    apply(buses);
  }

  private setLayers2D(layers: string[], changes: ChangeSet): void {
    const before = this.project.layers2D;
    const apply = (list: string[]) => {
      this.project.layers2D = [...list];
      setLayers2D(list);
      this.manifestChanged = true;
    };
    changes.custom(() => apply(layers), () => apply(before));
    apply(layers);
  }

  private setInputActions(actions: InputAction[], changes: ChangeSet): void {
    const before = this.project.input.actions;
    const apply = (list: InputAction[]) => {
      this.project.input = { actions: list.map(copyAction) };
      this.manifestChanged = true;
    };
    changes.custom(() => apply(actions), () => apply(before));
    apply(actions);
  }

  assetInfos(): AssetInfo[] {
    return this.project.assets.map((a) => ({ id: a.id, name: a.name, path: a.path ?? null, kind: assetKind(a.path ?? a.files[0]?.name ?? '') }));
  }

  private instantiate(asset: AssetInfo, scene: Scene, warnings: string[]): GameObject | null {
    if (asset.kind === 'model') {
      const model = this.resources.model(asset.id);
      if (!model) {
        warnings.push(`${asset.path ?? asset.name} didn't load, so it can't be placed`);
        return null;
      }
      const copy = model.clone();
      copy.traverse((o) => {
        if (o.material) o.material = o.material.clone();
      });
      return copy;
    }
    if (asset.kind === 'prefab') {
      const obj = instantiatePrefab(asset.id, scene, this.resources, warnings);
      if (!obj) warnings.push(`${asset.path ?? asset.name} can't be read, so it can't be placed`);
      return obj;
    }
    if (asset.kind === 'sound') {
      const clip = this.resources.clip({ asset: asset.id, index: 0 });
      if (!clip) {
        warnings.push(`${asset.path ?? asset.name} didn't load, so it can't be placed`);
        return null;
      }
      const obj = new GameObject(asset.name);
      obj.attachComponent(new AudioSource({ clip, spatial: false }));
      return obj;
    }
    warnings.push(`${asset.path ?? asset.name} is ${asset.kind === 'image' ? 'an image: use it as a texture or the sky' : 'not something to place'}`);
    return null;
  }

  scriptProblems(name: string): ScriptProblem[] {
    const asset = this.scripts.get(name);
    const out: ScriptProblem[] = (asset?.diagnostics ?? []).map((d) => ({
      severity: 'error' as const,
      message: d.kind === 'runtime' ? `runtime: ${d.message}${d.object ? ` (on ${d.object})` : ''}` : d.message,
      ...(d.line ? { line: d.line, column: d.column } : {}),
    }));
    return [...out, ...(this.typeProblems.get(scriptPath(name)) ?? [])];
  }

  /** Compiles first: a script that doesn't compile isn't written. Then writes it, recompiles the live one and type-checks. */
  private async writeScript(name: string, source: string): Promise<ScriptWriteResult> {
    const existing = this.scripts.get(name);
    const probe = new ScriptAsset(name, source);
    probe.library = this.scripts;
    if (!probe.compile()) {
      return { created: !existing, rolledBack: true, problems: probe.diagnostics.map((d) => ({ severity: 'error', message: d.message, ...(d.line ? { line: d.line, column: d.column } : {}) })) };
    }
    const path = scriptPath(name);
    await this.io.write(path, source);
    if (existing) {
      existing.source = source;
      existing.compile();
    } else {
      this.scripts.add(new ScriptAsset(name, source)).compile();
    }
    const list = this.project.scripts;
    const entry = list.find((s) => s.name === name);
    if (entry) entry.source = source;
    else list.push({ name, source });
    const problems: ScriptProblem[] = [];
    if (this.options.typecheck) {
      const all = await this.options.typecheck(new Map(list.map((s) => [scriptPath(s.name), s.source])));
      this.typeProblems.clear();
      for (const d of all) {
        if (!d.file) continue;
        const p: ScriptProblem = { severity: d.severity === 'warning' ? 'warning' : 'error', message: d.message, ...(d.line ? { line: d.line, column: d.column } : {}) };
        this.typeProblems.set(d.file, [...(this.typeProblems.get(d.file) ?? []), p]);
      }
      problems.push(...(this.typeProblems.get(path) ?? []));
    }
    await this.noteWrites();
    return { created: !existing, rolledBack: false, problems };
  }

  /**
   * Removes the script's file, and its uses from every scene and prefab of the project (in their files: loaded scenes
   * are read again), so nothing is left referring to it.
   */
  private async deleteScript(name: string): Promise<string[]> {
    const asset = this.scripts.get(name)!;
    const cleaned: string[] = [];
    for (const entry of this.project.scenes) {
      const data = JSON.parse(JSON.stringify(entry.data)) as typeof entry.data;
      if (!removeScriptUses(data, name)) continue;
      entry.data = data;
      await this.io.write(entry.id, sceneText(data));
      cleaned.push(entry.name);
    }
    for (const a of this.project.assets) {
      if (!isPrefabAsset(a) || !a.path) continue;
      const data = this.project.prefabData(a.id);
      if (!data || !removeScriptUses(data, name)) continue;
      const text = prefabText(data);
      a.files[0] = { ...a.files[0], bytes: new TextEncoder().encode(text) };
      await this.io.write(joinPath(ASSETS_DIR, a.path), text);
      cleaned.push(a.path);
    }
    // Instances of a changed prefab were built from its old version: every scene is read again when next used.
    if (cleaned.length) this.scenes.clear();
    await this.io.remove(scriptPath(name));
    this.scripts.remove(asset);
    this.project.scripts = this.project.scripts.filter((s) => s.name !== name);
    this.typeProblems.delete(scriptPath(name));
    await this.noteWrites();
    return cleaned.length ? [`removed from ${cleaned.join(', ')}`] : [];
  }

  /** The project's scenes, scripts, assets and build settings, for get_project. */
  async describe(): Promise<Json> {
    const p = this.project;
    const scenes = [];
    const build = p.buildList();
    for (const s of p.scenes) {
      const inBuild = build.find((e) => e.scene === s);
      scenes.push({ name: s.name, path: s.id, start: s.id === p.startScene, inBuild: inBuild?.enabled ?? false, objects: countObjects(s.data.objects) });
    }
    const kinds: Record<string, number> = {};
    for (const a of this.assetInfos()) kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
    return {
      name: p.name,
      scenes,
      scripts: p.scripts.map((s) => {
        const problems = this.scriptProblems(s.name).filter((x) => x.severity === 'error');
        return { name: s.name, path: scriptPath(s.name), status: problems.length ? `${problems.length} error(s): ${problems[0].message}` : 'ok' };
      }),
      assets: kinds,
      build: { title: p.build.title || p.name, scenes: p.buildScenes().map((s) => s.name) },
      // Names only; get_input_actions has their controls.
      inputActions: [...DEFAULT_ACTIONS.filter((d) => !p.input.actions.some((a) => a.name === d.name)), ...p.input.actions].map((a) => `${a.name} (${a.type})`),
      ...(p.audio.buses.length ? { audioBuses: p.audio.buses.map((b) => b.name) } : {}),
      layers2D: p.layers2D,
      quality: p.quality,
      ...(this.loadWarnings.length ? { loadWarnings: this.loadWarnings } : {}),
    };
  }
}

function sameSnapshot(a: FolderSnapshot, b: FolderSnapshot): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function countObjects(nodes: unknown): number {
  if (!Array.isArray(nodes)) return 0;
  return nodes.reduce((n: number, o) => n + 1 + (isObject(o) ? countObjects(o.children) : 0), 0);
}

/** Drops the behaviours running script `name` everywhere in saved data (objects, instance overrides, added objects). Returns how many. */
function removeScriptUses(data: unknown, name: string): number {
  if (Array.isArray(data)) return data.reduce((n: number, x) => n + removeScriptUses(x, name), 0);
  if (!isObject(data)) return 0;
  let n = 0;
  if (Array.isArray(data.behaviours)) {
    const kept = data.behaviours.filter((b) => !(isObject(b) && b.script === name));
    n += data.behaviours.length - kept.length;
    data.behaviours = kept;
  }
  for (const v of Object.values(data)) if (typeof v === 'object' && v !== null) n += removeScriptUses(v, name);
  return n;
}

/**
 * What a scene's saved data refers to (resources, scripts, built-in behaviours) that its data after a load-and-save
 * no longer does: references that didn't load. Counted, so two objects using one missing mesh are both noticed.
 */
export function lostReferences(before: unknown, after: unknown): string[] {
  const count = (data: unknown) => {
    const out = new Map<string, number>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!isObject(v)) return;
      const ref: unknown = v;
      if (isResourceRef(ref) || (isClipRef(ref) && 'asset' in ref)) add(out, refLabel(v));
      if (Array.isArray(v.behaviours)) {
        for (const b of v.behaviours) {
          if (!isObject(b)) continue;
          if (typeof b.script === 'string') add(out, `script "${b.script}"`);
          else if (typeof b.type === 'string') add(out, `behaviour "${b.type}"`);
        }
      }
      for (const x of Object.values(v)) if (typeof x === 'object' && x !== null) walk(x);
    };
    walk(data);
    return out;
  };
  const had = count(before);
  const has = count(after);
  const lost: string[] = [];
  for (const [label, n] of had) {
    const missing = n - (has.get(label) ?? 0);
    if (missing > 0) lost.push(missing > 1 ? `${label} (×${missing})` : label);
  }
  return lost;
}

function add(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function refLabel(ref: Json): string {
  if (typeof ref.primitive === 'string') return `primitive ${ref.primitive}(${(ref.args as number[]).join(', ')})`;
  return `asset ${String(ref.asset)}#${String(ref.index)}`;
}

