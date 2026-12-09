import type { Engine } from './engine';
import type { Vec3 } from './math';
import { GameObject, type Scene } from './scene';
import { Signal } from './signal';

/** Where the scenes come from: a built game's embedded project, or the project open in the editor (during Play). */
export interface SceneSource {
  /** Scene names in build order. */
  readonly names: readonly string[];
  /** Builds a fresh, not yet running copy of scene `index`. `progress` hears how much of what it needs is ready, 0…1. */
  load(index: number, progress?: (fraction: number) => void): Promise<Scene>;
}

export interface AdditiveOptions {
  /** Where its objects go: they keep their own positions, relative to this. */
  position?: Readonly<Vec3>;
  /** An object of the active scene to load it under (default: the scene's top level). */
  parent?: GameObject;
}

/**
 * Switches between the scenes of a game: `sceneManager.loadScene('Level 2')` or `loadScene(1)`, by the order of
 * File → Build. The host attaches a source (the game page, or the editor while playing); without one, loading
 * fails with a warning.
 *
 * Loading is asynchronous (imported models may have to be decoded first), so the new scene replaces the active one
 * after the current frame at the earliest. Until then the old scene keeps running. When several loads overlap, the
 * last one wins. Replacing a scene stops it (onDisable → onDestroy) and, if this manager loaded it, destroys its
 * objects. `progress` and `loadProgress` follow the loads; `preload()` gets a scene ready ahead of time.
 *
 * Scenes can also be streamed into the active one: `loadAdditive()` adds a scene's objects under an object named after
 * it (their own settings, sky and lights aside, its objects run with the active scene's), and `unloadAdditive()` takes
 * them away again. A `SceneStreamer` does that by distance.
 */
export class SceneManager {
  /** Emitted after loadScene() made a scene active, with its build index. */
  readonly sceneLoaded = new Signal<[scene: Scene, index: number]>();
  /** Emitted after loadAdditive() added a scene's objects to the active scene, under `root`. */
  readonly sceneAdded = new Signal<[root: GameObject, index: number]>();
  /** Emitted as loads progress: how far along the loads in progress are together, 0…1 (1 when they're done). */
  readonly loadProgress = new Signal<[fraction: number]>();
  /** Where load problems go. Defaults to console.warn. */
  onWarning: ((message: string) => void) | null = null;

  private _engine: Engine | null = null;
  private _source: SceneSource | null = null;
  private _activeIndex = -1;
  private _request = 0;
  /** Bumped by detach(): loads that started before belong to a game that's gone. */
  private _generation = 0;
  private _owned: Scene | null = null;
  /** Loads in progress (loadScene, preload, loadAdditive), each with how far along it is. */
  private readonly _loads = new Map<object, number>();
  private readonly _preloaded = new Map<number, Promise<Scene | null>>();
  private readonly _additive = new Map<GameObject, number>();

  /** Called by the host. `activeIndex` is the build index of the scene already active, if any. */
  attach(engine: Engine, source: SceneSource, activeIndex = -1): void {
    this.detach();
    this._engine = engine;
    this._source = source;
    this._activeIndex = activeIndex;
  }

  /** Called by the host when the game stops. Loads still in progress are dropped, and so are preloaded scenes. */
  detach(): void {
    this._request++;
    this._generation++;
    for (const p of this._preloaded.values()) void p.then((s) => s && dispose(s));
    this._preloaded.clear();
    this._additive.clear();
    this._loads.clear();
    this._engine = this._source = this._owned = null;
    this._activeIndex = -1;
  }

  /** Number of scenes in the build. */
  get sceneCount(): number {
    return this._source?.names.length ?? 0;
  }

  /** Name of the scene at a build index, or null. */
  sceneName(index: number): string | null {
    return this._source?.names[index] ?? null;
  }

  /** Build index of the active scene, or -1 (e.g. when Play started in a scene that isn't in the build). */
  get activeSceneIndex(): number {
    return this._activeIndex;
  }

  get activeSceneName(): string | null {
    return this.sceneName(this._activeIndex);
  }

  /** True while a loadScene() (or a preload or an additive load) is in progress. */
  get isLoading(): boolean {
    return this._loads.size > 0;
  }

  /** How far along the loads in progress are together, 0…1; 1 when nothing is loading. */
  get progress(): number {
    if (!this._loads.size) return 1;
    let sum = 0;
    for (const f of this._loads.values()) sum += f;
    return sum / this._loads.size;
  }

  /** The objects of the scenes loaded into the active one (loadAdditive), under their own roots. */
  get additiveScenes(): GameObject[] {
    const active = this._engine?.scene;
    return [...this._additive.keys()].filter((root) => root.scene === active && !root.isDestroyed);
  }

  /** Makes a scene of the build active, by name or build index. Resolves to it, or to null if it didn't load. */
  async loadScene(scene: string | number): Promise<Scene | null> {
    const engine = this._engine;
    const index = this.indexOf(scene);
    if (!engine || index < 0) return null;
    const request = ++this._request;
    const next = await this.fetch(index);
    if (!next) return null;
    if (request !== this._request) {
      dispose(next);
      return null;
    }
    const prev = engine.scene;
    engine.setActiveScene(next);
    if (prev === this._owned) dispose(prev);
    this._owned = next;
    this._activeIndex = index;
    this._additive.clear();
    this.sceneLoaded.emit(next, index);
    return next;
  }

  /**
   * Loads a scene of the build in the background without showing it, so `loadScene()` (or `loadAdditive()`) of it
   * takes no time later: while a level plays, the next one decodes. Resolves to whether it loaded.
   */
  async preload(scene: string | number): Promise<boolean> {
    const index = this.indexOf(scene);
    if (index < 0 || !this._engine) return false;
    let p = this._preloaded.get(index);
    if (!p) {
      p = this.load(index);
      this._preloaded.set(index, p);
      const generation = this._generation;
      // A preload that failed isn't kept; one that outlived its game is let go.
      void p.then((s) => {
        if (!s && this._preloaded.get(index) === p) this._preloaded.delete(index);
        if (s && generation !== this._generation) dispose(s);
      });
    }
    return !!(await p);
  }

  /**
   * Loads a scene of the build into the active one: its objects go under a new object named after it (at `position`,
   * or under `parent`), and run with the active scene's. Its own settings (sky, ambient, physics) are left out.
   * Resolves to that root object (`unloadAdditive()` takes it away), or null when it didn't load, or the active scene
   * changed meanwhile.
   */
  async loadAdditive(scene: string | number, options: AdditiveOptions = {}): Promise<GameObject | null> {
    const engine = this._engine;
    const index = this.indexOf(scene);
    if (!engine || index < 0) return null;
    const target = engine.scene;
    const generation = this._generation;
    const loaded = await this.fetch(index);
    if (!loaded) return null;
    if (generation !== this._generation || engine.scene !== target) {
      dispose(loaded);
      return null;
    }
    const root = new GameObject(this._source!.names[index]);
    if (options.position) root.transform.position = [options.position[0], options.position[1], options.position[2]];
    // Moved over before the root joins the scene, so everything goes live at once.
    for (const o of [...loaded.rootObjects]) root.add(o);
    const parent = options.parent && options.parent.scene === target && !options.parent.isDestroyed ? options.parent : target.root;
    parent.add(root);
    this._additive.set(root, index);
    this.sceneAdded.emit(root, index);
    return root;
  }

  /**
   * Takes a scene loaded with `loadAdditive()` away again (onDisable → onDestroy for its behaviours): by its root
   * object, or by name (the first one loaded). Returns whether there was one.
   */
  unloadAdditive(scene: GameObject | string): boolean {
    const root = typeof scene === 'string' ? this.additiveScenes.find((r) => this._source?.names[this._additive.get(r)!] === scene) : scene;
    if (!root || !this._additive.has(root)) return false;
    this._additive.delete(root);
    if (!root.isDestroyed) GameObject.destroy(root);
    return true;
  }

  /** A build scene's index by name or index, or -1 with a warning. */
  private indexOf(scene: string | number): number {
    const source = this._source;
    if (!this._engine || !source) {
      this.warn(`Can't load scene ${JSON.stringify(scene)}: no game is running`);
      return -1;
    }
    const index = typeof scene === 'number' ? scene : source.names.indexOf(scene);
    if (!Number.isInteger(index) || index < 0 || index >= source.names.length) {
      this.warn(`Scene ${JSON.stringify(scene)} isn't in the build (${source.names.map((n) => JSON.stringify(n)).join(', ') || 'no scenes'})`);
      return -1;
    }
    return index;
  }

  /** A scene ready to use: the preloaded one (taken), or a fresh load. */
  private fetch(index: number): Promise<Scene | null> {
    const pre = this._preloaded.get(index);
    if (pre) {
      this._preloaded.delete(index);
      return pre;
    }
    return this.load(index);
  }

  private async load(index: number): Promise<Scene | null> {
    const source = this._source!;
    const key = {};
    this._loads.set(key, 0);
    this.loadProgress.emit(this.progress);
    try {
      return await source.load(index, (f) => {
        const fraction = Math.min(1, Math.max(0, Number.isFinite(f) ? f : 0));
        if (!this._loads.has(key) || this._loads.get(key) === fraction) return;
        this._loads.set(key, fraction);
        this.loadProgress.emit(this.progress);
      });
    } catch (err) {
      this.warn(`Could not load scene ${JSON.stringify(source.names[index])}: ${(err as Error).message}`);
      return null;
    } finally {
      if (this._loads.delete(key)) this.loadProgress.emit(this.progress);
    }
  }

  private warn(message: string): void {
    if (this.onWarning) this.onWarning(message);
    else console.warn(message);
  }
}

/** Lets go of a scene that won't be shown again: scripts stop being hot-swap targets, signals disconnect. */
function dispose(scene: Scene): void {
  scene.setRunning(false);
  for (const o of [...scene.rootObjects]) GameObject.destroy(o);
}

/** Scene switching and streaming for scripts: `import { sceneManager } from 'messier'`. */
export const sceneManager = new SceneManager();
