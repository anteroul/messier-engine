import {
  ASSETS_DIR,
  CameraComponent,
  GameObject,
  Light,
  MemoryFolder,
  Project,
  ProjectResources,
  SCENE_EXTENSION,
  TEXTURE_SLOTS,
  Scene,
  applySceneData,
  assetKind,
  ANIM_EXTENSION,
  TERRAIN_EXTENSION,
  Terrain,
  encodeTerrain,
  type TerrainData,
  dirName,
  encodeAnimationClip,
  fileName,
  fileStem,
  importAssetFile,
  audio,
  input,
  save,
  isAssetPath,
  isMetaFile,
  isAudioFile,
  isScenePath,
  isScriptPath,
  joinPath,
  loadAudioAsset,
  loadImageAsset,
  loadModelAssetsFromFiles,
  loadProjectFolder,
  manifestText,
  metaPath,
  metaText,
  newAssetId,
  prefabText,
  readPrefab,
  readInputSettings,
  readAudioSettings,
  readLayers2D,
  readQualityLevel,
  readReportUrl,
  renameLayer2DInData,
  Renderer2D,
  setLayers2D,
  upgradeSceneData,
  quat,
  readScene,
  safeFileName,
  sceneText,
  scenePath,
  scriptPath,
  serializeScene,
  tagAssetResources,
  writeProjectFolder,
  writeTypeFiles,
  AudioSource,
  Animator,
  type AnimationClip,
  type Asset,
  type AudioClip,
  type ClipRef,
  type FolderIO,
  type PrefabData,
  type ResourceRef,
  type ProjectManifest,
  type ProjectScene,
  type SceneData,
  type Texture,
} from '../engine';
import type { Editor } from './editor';
import { download } from './build';
import { createZip } from '../zip';
import { canPickFolders, filesFolder, folderPermission, handleFolder, pickFolder } from './folderIO';
import { FolderSync, type FolderChanges } from './folderSync';
import type { CapturedInstance } from './editor';
import type { History } from './history';
import { listSnapshots, loadSnapshot, takeSnapshot, type SnapshotInfo } from './snapshots';
import { button, el } from './ui';

// Project persistence for the editor. A project is either a *folder* on disk (project.json, scenes/*.messier,
// scripts/*.ts, assets/**: see engine/projectFolder.ts), opened through the File System Access API, or kept *in the
// browser* (the demo on a first visit, browsers without folder access, old single-file projects) in an IndexedDB
// working copy.
//
// Change detection is by value: every CHECK_INTERVAL_MS the current scene and the scripts are serialized and
// compared with what was last written. Inspector edits aren't all undoable commands, so watching the undo history
// would miss changes. A folder project writes the scene, script and manifest files that differ; a browser project
// autosaves to IndexedDB. Changes made to the folder from outside (files dropped into assets/, a script edited in
// VS Code) come in through FolderSync.

const CHECK_INTERVAL_MS = 1000;
const DB_NAME = 'messier';
const AUTOSAVE_KEY = 'autosave';
/** Where script sources lived before projects; read once by Editor.restoreLegacyScripts(). */
export const LEGACY_SCRIPTS_KEY = 'messier.scripts.v1';
/** First bytes of a single-file project from before project folders ("MSPJ"). */
const LEGACY_MAGIC = [0x4d, 0x53, 0x50, 0x4a];
/** Served next to the editor by scripts/types-plugin.mjs. */
const TYPES_FILE = 'messier.d.ts';

interface AutosaveRecord {
  /** Browser project: its manifest JSON. */
  json?: string;
  /** Browser project: unsaved to a folder or file at the time of the autosave. */
  dirty?: boolean;
  /** Folder project: the folder, to reopen on the next visit. */
  folder?: FileSystemDirectoryHandle | null;
  /** Its scripts were held when it was stored: the user hasn't trusted it (ProjectManager.held). */
  held?: boolean;
}

export class ProjectManager {
  project = new Project();
  /** Id of the scene shown in the editor (a folder project's scene ids are their paths). */
  sceneId = '';
  /** Changes not saved yet: to the folder (written within a second), or for a browser project, to any file. */
  dirty = false;
  /** Called when the project, the current scene or `dirty` changes. */
  onChange: (() => void) | null = null;
  /** Called when assets are added, removed, renamed or reloaded. */
  onAssetsChange: (() => void) | null = null;

  private resources = new ProjectResources(this.project);
  private folder: FolderIO | null = null;
  private folderHandle: FileSystemDirectoryHandle | null = null;
  private trustBox: HTMLElement | null = null;
  private watcher: FolderSync | null = null;
  /** Folder project: path → text last written (or read) for project.json, scenes and scripts. */
  private readonly written = new Map<string, string>();
  /** Serializes folder work: writes, imports and outside changes never interleave. */
  private queue: Promise<unknown> = Promise.resolve();
  private savedJSON = '';
  private autosavedJSON = '';
  private storedAssets = new Set<string>();
  private autosaving = false;
  private autosaveOk = true;
  /**
   * Scenes switched away from, live, with their undo histories, so switching back finds both. `data` is what the scene
   * was saved as when it was left: when the project's copy is replaced since (the file changed outside), it's stale.
   */
  private readonly kept = new Map<ProjectScene, KeptScene>();
  /** Set while a project or scene loads, so the periodic check doesn't save a half-built scene. */
  private busy = false;
  /** False until a project is in place: an early check would autosave an empty project over the stored one. */
  private ready = false;
  private folderInput: HTMLInputElement | null = null;
  /** messier.d.ts as served next to the editor ('' if it couldn't be fetched). */
  private types: Promise<string> | null = null;

  constructor(private readonly editor: Editor) {
    setInterval(() => this.check(), CHECK_INTERVAL_MS);
    window.addEventListener('beforeunload', (e) => {
      this.capture();
      // The autosave (or the folder) normally has everything; warn when it doesn't.
      if (this.folder ? this.pendingWrites().length > 0 : this.dirty && !this.autosaveOk) e.preventDefault();
    });
  }

  get currentScene() {
    return this.project.getScene(this.sceneId);
  }

  /** The open project folder's name, or null for a project kept in the browser. */
  get folderName(): string | null {
    return this.folderHandle?.name ?? null;
  }

  get isFolder(): boolean {
    return this.folder !== null;
  }

  /** The open project folder's files (null for a project kept in the browser). */
  get folderIO(): FolderIO | null {
    return this.folder;
  }

  /** File name for Download as .zip. */
  get fileName(): string {
    return `${safeFileName(this.project.name)}.zip`;
  }

  // ---------------------------------------------------------------------------
  // Boot

  /** Makes `project` (built in code: the demo) the open project, kept in the browser, not dirty. */
  async openProject(project: Project): Promise<void> {
    await this.load(project, true);
  }

  /**
   * Restores the last session: reopens its project folder (asking for permission if the browser wants a click
   * first), or the autosaved browser project. Returns false when there is nothing to restore (or the user declined).
   */
  async restoreAutosave(): Promise<boolean> {
    let rec: AutosaveRecord | undefined;
    try {
      const db = await openDB();
      rec = await request<AutosaveRecord | undefined>(db.transaction('kv').objectStore('kv').get(AUTOSAVE_KEY));
    } catch (err) {
      this.editor.notify(`Could not restore the last project: ${(err as Error).message}`, 'error');
      return false;
    }
    if (rec?.folder) {
      const handle = rec.folder;
      if (await folderPermission(handle, false)) return this.openFolder(handle, false, !rec.held);
      return this.reopenPrompt(handle, !rec.held);
    }
    if (!rec?.json) return false;
    let project: Project;
    try {
      const db = await openDB();
      const manifest = JSON.parse(rec.json) as ProjectManifest;
      const ids = (Array.isArray(manifest.assets) ? manifest.assets : []).map((a) => a.id);
      const store = db.transaction('assets').objectStore('assets');
      const assets = new Map<string, Asset | undefined>(await Promise.all(ids.map(async (id) => [id, await request<Asset | undefined>(store.get(id))] as const)));
      project = Project.fromManifest(manifest, (entry, file) => assets.get(entry.id)?.files.find((f) => f.name === file.name)?.bytes ?? null);
      // Drop stored assets that no longer belong to the project.
      const keys = await request<IDBValidKey[]>(db.transaction('assets').objectStore('assets').getAllKeys());
      const stale = keys.filter((k) => !assets.has(String(k)));
      if (stale.length) {
        const tx = db.transaction('assets', 'readwrite');
        for (const k of stale) tx.objectStore('assets').delete(k);
      }
      this.storedAssets = new Set(project.assets.map((a) => a.id));
    } catch (err) {
      this.editor.notify(`Could not restore the autosaved project: ${(err as Error).message}`, 'error');
      return false;
    }
    await this.load(project, !rec.held);
    this.autosavedJSON = rec.json;
    if (rec.dirty) {
      this.savedJSON = '';
      this.setDirty(true);
    }
    return true;
  }

  /** Browsers only let a page ask for a stored folder's permission after a click: a small prompt gets that click. */
  private reopenPrompt(handle: FileSystemDirectoryHandle, trusted: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const close = (reopen: boolean) => {
        box.remove();
        if (!reopen) resolve(false);
        else void this.openFolder(handle, false, trusted).then(resolve);
      };
      const box = el('div', { class: 'reopen-prompt', role: 'dialog' }, [
        el('div', { class: 'reopen-card' }, [
          el('h2', { text: `Reopen ${handle.name}?` }),
          el('p', { class: 'hint', text: 'Your browser asks before the editor can use the project folder again.' }),
          el('div', { class: 'reopen-actions' }, [
            button('Not now', () => close(false), 'btn'),
            button(`Reopen ${handle.name}`, () => close(true), 'btn btn-primary reopen-folder'),
          ]),
        ]),
      ]);
      document.body.append(box);
    });
  }

  // ---------------------------------------------------------------------------
  // Assets

  /** Every imported file in the project (assets/ of a folder project). */
  get assets(): readonly Asset[] {
    return this.project.assets;
  }

  /**
   * Imports files into the project and loads them: a folder project copies them into assets/ (a model with its
   * companion files into a directory of its own). Returns the assets that can be used on their own: models,
   * images and sounds, in the order given.
   */
  async importFiles(files: File[]): Promise<Asset[]> {
    if (!files.length) return [];
    if (this.folder) return this.enqueue(() => this.importIntoFolder(files));
    const out: Asset[] = [];
    const warnings: string[] = [];
    const models = files.filter((f) => assetKind(f.name) === 'model');
    if (models.length) {
      try {
        for (const { model, asset } of await loadModelAssetsFromFiles(files)) {
          this.project.assets.push(asset);
          this.resources.register(asset.id, tagAssetResources(model, asset.id), model);
          out.push(asset);
        }
      } catch (err) {
        warnings.push((err as Error).message);
      }
    }
    for (const f of files) {
      const kind = assetKind(f.name);
      if (kind === 'prefab') {
        const bytes = new Uint8Array(await f.arrayBuffer());
        try {
          readPrefab(bytes);
        } catch (err) {
          warnings.push(`Could not load ${f.name}: ${(err as Error).message}`);
          continue;
        }
        const asset: Asset = { id: newAssetId(), name: fileStem(f.name), files: [{ name: f.name, bytes }] };
        this.project.assets.push(asset);
        out.push(asset);
        continue;
      }
      if (kind === 'animation') {
        const asset: Asset = { id: newAssetId(), name: fileStem(f.name), files: [{ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }] };
        this.project.assets.push(asset);
        if (await this.resources.load(asset.id, warnings)) out.push(asset);
        else this.project.assets.pop();
        continue;
      }
      if (kind !== 'image' && kind !== 'sound') continue;
      // With a model, images are its textures, not assets of their own.
      if (kind === 'image' && models.length) continue;
      try {
        if (kind === 'image') {
          const { texture, asset } = await loadImageAsset(f.name, await f.arrayBuffer());
          this.project.assets.push(asset);
          this.resources.register(asset.id, { meshes: [], textures: [texture] });
          out.push(asset);
        } else {
          const { clip, asset } = await loadAudioAsset(f.name, await f.arrayBuffer());
          this.project.assets.push(asset);
          this.resources.registerClip(asset.id, clip);
          out.push(asset);
        }
      } catch (err) {
        warnings.push(`Could not load ${f.name}: ${(err as Error).message}`);
      }
    }
    for (const w of warnings) this.editor.notify(w, 'error');
    this.onAssetsChange?.();
    return out;
  }

  private async importIntoFolder(files: File[]): Promise<Asset[]> {
    const io = this.folder!;
    const taken = new Set(this.project.assets.map((a) => a.path?.toLowerCase()));
    const unique = (path: string) => {
      let p = path;
      for (let i = 2; taken.has(p.toLowerCase()); i++) p = path.replace(/(\.[^./]*)?$/, (ext) => ` ${i}${ext}`);
      taken.add(p.toLowerCase());
      return p;
    };
    const models = files.filter((f) => assetKind(f.name) === 'model');
    // A model and its companions share a directory, so its relative references keep working.
    let dir = '';
    if (models.length) {
      dir = safeFileName(fileStem(models[0].name));
      for (let i = 2; this.project.assets.some((a) => a.path?.toLowerCase().startsWith(`${dir.toLowerCase()}/`)); i++) dir = `${safeFileName(fileStem(models[0].name))} ${i}`;
    }
    const written: string[] = [];
    for (const f of files) {
      const rel = dir ? `${dir}/${safeFileName(f.name)}` : unique(safeFileName(f.name));
      const path = joinPath(ASSETS_DIR, rel);
      await io.write(path, new Uint8Array(await f.arrayBuffer()));
      written.push(path);
    }
    const changes: FolderChanges = { added: written, changed: [], removed: [] };
    const imported = await this.applyChanges(changes);
    for (const p of written) await this.watcher?.noteWrite(p);
    // With a model, the other files are its companions; on their own, images and sounds are assets to use.
    return written.map((p) => imported.get(p)).filter((a): a is Asset => !!a && (dir ? kindOf(a) === 'model' : kindOf(a) !== 'other'));
  }

  /** Where the open scene's prefabs come from (the project's resources). */
  get prefabs(): ProjectResources {
    return this.resources;
  }

  /**
   * Adds a prefab asset holding `data`, named `name` (made unique): in a folder project the file assets/<name>.prefab.
   */
  async createPrefabAsset(name: string, data: PrefabData): Promise<Asset> {
    const taken = new Set(this.project.assets.map((a) => (a.path ?? a.files[0]?.name ?? '').toLowerCase()));
    let stem = safeFileName(name);
    for (let i = 2; taken.has(`${stem}.prefab`.toLowerCase()); i++) stem = `${safeFileName(name)} ${i}`;
    const file = `${stem}.prefab`;
    const asset: Asset = { id: newAssetId(), name: stem, files: [{ name: file, bytes: new TextEncoder().encode(prefabText(data)) }] };
    if (this.folder) {
      const io = this.folder;
      asset.path = file;
      await this.enqueue(async () => {
        for (const [path, contents] of [[joinPath(ASSETS_DIR, file), asset.files[0].bytes], [metaPath(joinPath(ASSETS_DIR, file)), metaText(asset.id)]] as const) {
          await io.write(path, contents);
          await this.watcher?.noteWrite(path);
        }
      });
    }
    this.project.assets.push(asset);
    this.assetContentChanged(asset);
    return asset;
  }

  /**
   * Adds an .anim asset holding `clip`, named after it (made unique): in a folder project the file assets/<name>.anim.
   * The clip gets the asset's ref, so scenes save it.
   */
  async createAnimationAsset(clip: AnimationClip): Promise<Asset> {
    const taken = new Set(this.project.assets.map((a) => (a.path ?? a.files[0]?.name ?? '').toLowerCase()));
    let stem = safeFileName(clip.name);
    for (let i = 2; taken.has(`${stem}${ANIM_EXTENSION}`.toLowerCase()); i++) stem = `${safeFileName(clip.name)} ${i}`;
    const file = `${stem}${ANIM_EXTENSION}`;
    const asset: Asset = { id: newAssetId(), name: stem, files: [{ name: file, bytes: new TextEncoder().encode(encodeAnimationClip(clip)) }] };
    if (this.folder) {
      const io = this.folder;
      asset.path = file;
      await this.enqueue(async () => {
        for (const [path, contents] of [[joinPath(ASSETS_DIR, file), asset.files[0].bytes], [metaPath(joinPath(ASSETS_DIR, file)), metaText(asset.id)]] as const) {
          await io.write(path, contents);
          await this.watcher?.noteWrite(path);
        }
      });
    }
    this.project.assets.push(asset);
    clip.ref = { asset: asset.id, index: 0 };
    this.resources.register(asset.id, { meshes: [], textures: [], animations: [clip] });
    this.assetContentChanged(asset);
    return asset;
  }

  /** Adds a `.terrain` asset holding `data` (in a folder project, writes its file), named after it. */
  async createTerrainAsset(data: TerrainData): Promise<Asset> {
    const taken = new Set(this.project.assets.map((a) => (a.path ?? a.files[0]?.name ?? '').toLowerCase()));
    let stem = safeFileName(data.name);
    for (let i = 2; taken.has(`${stem}${TERRAIN_EXTENSION}`.toLowerCase()); i++) stem = `${safeFileName(data.name)} ${i}`;
    const file = `${stem}${TERRAIN_EXTENSION}`;
    const asset: Asset = { id: newAssetId(), name: stem, files: [{ name: file, bytes: encodeTerrain(data) }] };
    if (this.folder) {
      const io = this.folder;
      asset.path = file;
      await this.enqueue(async () => {
        for (const [path, contents] of [[joinPath(ASSETS_DIR, file), asset.files[0].bytes], [metaPath(joinPath(ASSETS_DIR, file)), metaText(asset.id)]] as const) {
          await io.write(path, contents);
          await this.watcher?.noteWrite(path);
        }
      });
    }
    this.project.assets.push(asset);
    data.ref = { asset: asset.id, index: 0 };
    this.resources.register(asset.id, { meshes: [], textures: [], terrains: [data] });
    this.assetContentChanged(asset);
    return asset;
  }

  /** Saves a terrain's edited heights into its asset (in a folder project, its file, in order with other folder work). */
  writeTerrain(data: TerrainData): void {
    const asset = data.ref && 'asset' in data.ref ? this.project.getAsset(data.ref.asset) : null;
    if (!asset) return;
    const bytes = encodeTerrain(data);
    asset.files[0] = { name: asset.files[0].name, bytes };
    if (this.folder && asset.path) {
      const io = this.folder;
      const path = joinPath(ASSETS_DIR, asset.path);
      void this.enqueue(async () => {
        await io.write(path, bytes);
        await this.watcher?.noteWrite(path);
      }).catch((err) => this.editor.notify(`Could not write ${asset.name}: ${(err as Error).message}`, 'error'));
    }
  }

  /**
   * Replaces an .anim asset's clip (in a folder project, its file) and swaps it into the scene's animators. Returns
   * once the project holds it; the file is written in order with other folder work.
   */
  writeAnimation(asset: Asset, clip: AnimationClip): void {
    const bytes = new TextEncoder().encode(encodeAnimationClip(clip));
    asset.files[0] = { name: asset.files[0].name, bytes };
    clip.ref = { asset: asset.id, index: 0 };
    this.resources.register(asset.id, { meshes: [], textures: [], animations: [clip] });
    this.swapResources(new Set([asset.id]));
    if (this.folder && asset.path) {
      const io = this.folder;
      const path = joinPath(ASSETS_DIR, asset.path);
      void this.enqueue(async () => {
        await io.write(path, bytes);
        await this.watcher?.noteWrite(path);
      }).catch((err) => this.editor.notify(`Could not write ${asset.name}: ${(err as Error).message}`, 'error'));
    }
    this.assetContentChanged(asset);
  }

  /** The .anim asset a clip came from, or null (a model's clip, or one made at runtime). */
  animationAsset(clip: AnimationClip): Asset | null {
    const ref = clip.ref;
    if (!ref || !('asset' in ref)) return null;
    const a = this.project.assets.find((x) => x.id === ref.asset);
    return a && kindOf(a) === 'animation' ? a : null;
  }

  /** Replaces a prefab's contents (in a folder project, its file). Instances in the open scene are the caller's. */
  async writePrefab(asset: Asset, data: PrefabData): Promise<void> {
    this.forgetKeptScenes();
    const bytes = new TextEncoder().encode(prefabText(data));
    asset.files[0] = { name: asset.files[0].name, bytes };
    if (this.folder && asset.path) {
      const io = this.folder;
      const path = joinPath(ASSETS_DIR, asset.path);
      await this.enqueue(async () => {
        await io.write(path, bytes);
        await this.watcher?.noteWrite(path);
      });
    }
    this.assetContentChanged(asset);
  }

  /** A browser project keeps assets in IndexedDB by id, and only writes new ones: a changed prefab or clip must go again. */
  private assetContentChanged(asset: Asset): void {
    if (!this.folder) {
      this.storedAssets.delete(asset.id);
      this.autosavedJSON = this.savedJSON = '';
    }
    this.onAssetsChange?.();
    this.markChanged();
  }

  /** A copy of a model asset's hierarchy (its own materials; meshes shared), or null if it isn't a loaded model. */
  instantiateModel(assetId: string): GameObject | null {
    const prefab = this.resources.model(assetId);
    if (!prefab) return null;
    const copy = prefab.clone();
    copy.traverse((o) => {
      if (o.material) o.material = o.material.clone();
    });
    return copy;
  }

  texture(assetId: string): Texture | null {
    return this.resources.texture({ asset: assetId, index: 0 });
  }

  /** The clip of an imported sound, once loaded. */
  audioClip(assetId: string): AudioClip | null {
    return this.resources.clip({ asset: assetId, index: 0 });
  }

  /** The clip of an .anim asset, once loaded. */
  animationClip(assetId: string): AnimationClip | null {
    return this.resources.animation({ asset: assetId, index: 0 });
  }

  /** Imported sounds in the project, for the inspector's clip picker. */
  audioAssets(): Asset[] {
    return this.project.assets.filter((a) => isAudioFile(a.files[0]?.name ?? ''));
  }

  /**
   * Makes a sound stream as it plays (long music) or decode whole when it loads (short effects). In a folder project
   * the setting is saved in its .meta. The clip reloads, and objects using it get the new one.
   */
  async setAssetStream(asset: Asset, stream: boolean): Promise<void> {
    if (!!asset.stream === stream) return;
    if (stream) asset.stream = true;
    else delete asset.stream;
    if (this.folder && asset.path) {
      const io = this.folder;
      const meta = metaPath(joinPath(ASSETS_DIR, asset.path));
      await this.enqueue(async () => {
        await io.write(meta, metaText(asset.id, asset));
        await this.watcher?.noteWrite(meta);
      });
    }
    const warnings: string[] = [];
    await this.resources.load(asset.id, warnings);
    this.swapResources(new Set([asset.id]));
    for (const w of warnings) this.editor.notify(w, 'error');
    this.onAssetsChange?.();
  }

  /** Whether builds may compress an image asset (Build Settings' Compress textures); saved in its .meta. */
  async setAssetCompress(asset: Asset, compress: boolean): Promise<void> {
    if ((asset.compress !== false) === compress) return;
    if (compress) delete asset.compress;
    else asset.compress = false;
    if (this.folder && asset.path) {
      const io = this.folder;
      const meta = metaPath(joinPath(ASSETS_DIR, asset.path));
      await this.enqueue(async () => {
        await io.write(meta, metaText(asset.id, asset));
        await this.watcher?.noteWrite(meta);
      });
    }
    this.markChanged();
    this.onAssetsChange?.();
  }

  /** Renames an asset; in a folder project the file moves (with its .meta, so references hold). */
  async renameAsset(asset: Asset, name: string): Promise<void> {
    const clean = safeFileName(name.trim());
    if (!clean || clean === asset.name) return;
    if (!this.folder || !asset.path) {
      asset.name = clean;
      this.onAssetsChange?.();
      return;
    }
    const io = this.folder;
    await this.enqueue(async () => {
      const ext = fileName(asset.path!).match(/\.[^.]*$/)?.[0] ?? '';
      const to = joinPath(dirName(asset.path!), clean + ext);
      if (this.project.assets.some((a) => a !== asset && a.path?.toLowerCase() === to.toLowerCase())) {
        this.editor.notify(`There's already an asset called ${clean}${ext} there`, 'error');
        return;
      }
      for (const [from, dest] of [[asset.path!, to], [metaPath(asset.path!), metaPath(to)]]) {
        const src = joinPath(ASSETS_DIR, from), dst = joinPath(ASSETS_DIR, dest);
        await io.write(dst, await io.read(src));
        await io.remove(src);
        await this.watcher?.noteWrite(dst);
        await this.watcher?.noteWrite(src);
      }
      asset.path = to;
      asset.name = clean;
      asset.files[0].name = fileName(to);
    });
    this.onAssetsChange?.();
  }

  /** Removes an asset (and in a folder project its file). Objects already using it keep what they loaded. */
  async deleteAsset(asset: Asset): Promise<void> {
    const i = this.project.assets.indexOf(asset);
    if (i < 0) return;
    this.project.assets.splice(i, 1);
    if (this.folder && asset.path) {
      const io = this.folder;
      await this.enqueue(async () => {
        for (const p of [asset.path!, metaPath(asset.path!)]) {
          await io.remove(joinPath(ASSETS_DIR, p));
          await this.watcher?.noteWrite(joinPath(ASSETS_DIR, p));
        }
      });
    }
    this.onAssetsChange?.();
  }

  /** How many objects in the open scene use the asset (meshes, textures, animations, sounds, the sky). */
  usesOf(assetId: string): number {
    let n = 0;
    this.editor.scene.traverse((o) => {
      const uses =
        (o.mesh?.ref && 'asset' in o.mesh.ref && o.mesh.ref.asset === assetId) ||
        TEXTURE_SLOTS.some((slot) => {
          const ref = o.material?.[slot]?.ref;
          return ref && 'asset' in ref && ref.asset === assetId;
        }) ||
        o.getComponents(AudioSource).some((s) => s.clip?.ref && 'asset' in s.clip.ref && s.clip.ref.asset === assetId) ||
        o.getComponents(Animator).some((a) => a.clips.some((c) => c.ref && 'asset' in c.ref && c.ref.asset === assetId)) ||
        o.prefab === assetId;
      if (uses) n++;
    });
    const sky = this.editor.scene.sky.texture?.ref;
    if (sky && 'asset' in sky && sky.asset === assetId) n++;
    return n;
  }

  // ---------------------------------------------------------------------------
  // Scenes

  async newScene(): Promise<void> {
    if (!this.canSwitch()) return;
    const name = uniqueName('Scene', this.project.scenes.map((s) => s.name));
    const scene = { id: this.sceneIdFor(name), name, data: defaultSceneData() };
    this.capture();
    this.project.scenes.push(scene);
    await this.showScene(scene.id);
  }

  async switchScene(id: string): Promise<void> {
    if (id === this.sceneId || !this.project.getScene(id) || !this.canSwitch()) return;
    this.capture();
    await this.showScene(id);
  }

  renameScene(id: string, name: string): void {
    const s = this.project.getScene(id);
    const clean = name.trim();
    if (!s || !clean || clean === s.name) return;
    s.name = clean;
    if (this.folder) {
      // The scene's file is its id: the next check writes it under the new name and removes the old one.
      const to = this.sceneIdFor(clean, s);
      for (const e of this.project.build.scenes) if (e.id === id) e.id = to;
      if (this.project.startScene === id) this.project.startScene = to;
      if (this.sceneId === id) this.sceneId = to;
      s.id = to;
      s.name = fileStem(to);
    }
    this.markChanged();
  }

  async deleteScene(id: string): Promise<void> {
    const s = this.project.getScene(id);
    if (!s) return;
    if (this.project.scenes.length === 1) {
      this.editor.notify('A project needs at least one scene');
      return;
    }
    if (!this.canSwitch() || !confirm(`Delete scene "${s.name}"? This can't be undone.`)) return;
    this.project.scenes.splice(this.project.scenes.indexOf(s), 1);
    this.project.build.scenes = this.project.build.scenes.filter((e) => e.id !== id);
    if (this.project.startScene === id) this.project.startScene = this.project.scenes[0].id;
    if (id === this.sceneId) await this.showScene(this.project.scenes[0].id);
    this.markChanged();
  }

  renameProject(name: string): void {
    if (!name.trim()) return;
    this.project.name = name.trim();
    this.markChanged();
  }

  /** A fresh copy of a project scene, for loading scenes at runtime during Play (see sceneManager). */
  async instantiate(entry: ProjectScene, progress?: (fraction: number) => void): Promise<Scene> {
    const warnings: string[] = [];
    const scene = await this.resources.instantiate(entry, this.editor.scene.scripts, warnings, progress);
    this.report(warnings, `Loaded ${entry.name} without`);
    return scene;
  }

  /** A folder project names scene files after their scenes; a browser project uses random ids. */
  private sceneIdFor(name: string, self?: ProjectScene): string {
    if (!this.folder) return newId();
    const taken = (p: string) => this.project.scenes.some((s) => s !== self && s.id.toLowerCase() === p.toLowerCase());
    let path = scenePath(name);
    for (let i = 2; taken(path); i++) path = scenePath(`${name} ${i}`);
    return path;
  }

  // ---------------------------------------------------------------------------
  // Files

  /** A new project: in a folder the user picks (where the browser can), else in the browser. */
  async newProject(): Promise<void> {
    if (!this.confirmDiscard()) return;
    const p = new Project();
    p.scenes = [{ id: newId(), name: 'Main', data: defaultSceneData() }];
    p.startScene = p.scenes[0].id;
    if (!canPickFolders()) {
      await this.load(p, true);
      return;
    }
    const handle = await this.pick();
    if (!handle) return;
    const io = handleFolder(handle);
    if (await io.stat('project.json')) {
      if (confirm(`${handle.name} already holds a Messier project. Open it?`)) await this.openFolder(handle, false);
      return;
    }
    if ((await io.list('')).some((e) => !e.name.startsWith('.')) && !confirm(`${handle.name} isn't empty. Create the project in it anyway?`)) return;
    p.name = handle.name;
    await writeProjectFolder(io, p);
    await this.openFolder(handle, false, true);
  }

  /** Writes changes now. A browser project is saved to a folder (where the browser can) or downloaded as a .zip. */
  async save(toNewFolder = false): Promise<boolean> {
    if (this.busy) return false;
    if (this.editor.engine.playing) this.editor.stopPlay();
    const warnings: string[] = [];
    this.capture(warnings);
    if (this.folder && !toNewFolder) {
      try {
        await this.enqueue(() => this.writeChanges());
      } catch (err) {
        this.editor.notify(`Save failed: ${(err as Error).message}`, 'error');
        return false;
      }
      this.editor.notify(`Saved ${this.folderName}`, 'success');
      this.report(warnings, 'Saved without');
      return true;
    }
    return canPickFolders() ? this.saveToFolder() : this.downloadZip();
  }

  /** Writes the project into a folder the user picks and continues there. */
  async saveToFolder(): Promise<boolean> {
    const handle = await this.pick();
    if (!handle) return false;
    const io = handleFolder(handle);
    if ((await io.stat('project.json')) && !confirm(`${handle.name} already holds a project. Replace it?`)) return false;
    this.capture();
    const sceneName = this.currentScene?.name;
    try {
      await writeProjectFolder(io, this.project);
    } catch (err) {
      this.editor.notify(`Save failed: ${(err as Error).message}`, 'error');
      return false;
    }
    if (!(await this.openFolder(handle, false, !this.held))) return false;
    const same = this.project.scenes.find((s) => s.name === sceneName);
    if (same) await this.switchScene(same.id);
    this.editor.notify(`Saved to ${handle.name}`, 'success');
    return true;
  }

  /**
   * Writes a copy of the project into a folder the user picks (with the script types for code editors). The editor
   * stays with the project where it was.
   */
  async exportToFolder(): Promise<boolean> {
    const handle = await this.pick();
    if (!handle) return false;
    const io = handleFolder(handle);
    if ((await io.list('')).some((e) => !e.name.startsWith('.')) && !confirm(`${handle.name} isn't empty. Export into it anyway?`)) return false;
    this.capture();
    try {
      await writeProjectFolder(io, this.project);
      await writeTypeFiles(io, await this.typesText());
    } catch (err) {
      this.editor.notify(`Export failed: ${(err as Error).message}`, 'error');
      return false;
    }
    this.editor.notify(`Exported to ${handle.name}`, 'success');
    return true;
  }

  /** The project as a .zip of its folder layout, script types included. */
  async downloadZip(): Promise<boolean> {
    this.capture();
    const io = new MemoryFolder();
    await writeProjectFolder(io, this.project);
    await writeTypeFiles(io, await this.typesText());
    const root = safeFileName(this.project.name);
    const zip = await createZip([...io.files].map(([path, f]) => ({ name: `${root}/${path}`, data: f.bytes })));
    download(zip, this.fileName, 'application/zip');
    this.savedJSON = this.json();
    this.setDirty(false);
    this.editor.notify(`Downloaded ${this.fileName}`, 'success');
    return true;
  }

  /** Opens a project folder: with the folder picker where the browser has one, else read from a picked folder. */
  async open(): Promise<void> {
    if (!this.confirmDiscard()) return;
    if (canPickFolders()) {
      const handle = await this.pick();
      if (handle) await this.openFolder(handle, false);
      return;
    }
    if (!this.folderInput) {
      this.folderInput = el('input', { type: 'file', hidden: true, webkitdirectory: '' });
      this.folderInput.addEventListener('change', () => {
        const files = [...(this.folderInput!.files ?? [])];
        this.folderInput!.value = '';
        if (files.length) void this.openFolderFiles(files);
      });
      document.body.append(this.folderInput);
    }
    this.folderInput.click();
  }

  /** Opens a project folder for reading and writing. An empty folder becomes a new project. */
  /**
   * Opens a project folder. Its scripts run when `trusted`, or when the user trusted this folder before; otherwise they
   * are held and the user is asked.
   */
  async openFolder(handle: FileSystemDirectoryHandle, confirmFirst = true, trusted?: boolean): Promise<boolean> {
    if (confirmFirst && !this.confirmDiscard()) return false;
    if (!(await folderPermission(handle, true))) {
      this.editor.notify(`No permission to use ${handle.name}`, 'error');
      return false;
    }
    const io = handleFolder(handle);
    let loaded: Awaited<ReturnType<typeof loadProjectFolder>>;
    try {
      loaded = await loadProjectFolder(io);
    } catch (err) {
      if ((await io.list('')).some((e) => !e.name.startsWith('.'))) {
        this.editor.notify(`Could not open ${handle.name}: ${(err as Error).message}`, 'error');
        return false;
      }
      const p = new Project();
      p.name = handle.name;
      p.scenes = [{ id: newId(), name: 'Main', data: defaultSceneData() }];
      p.startScene = p.scenes[0].id;
      await writeProjectFolder(io, p);
      loaded = await loadProjectFolder(io);
      trusted = true;
    }
    await this.load(loaded.project, trusted ?? (await isTrustedFolder(handle)), loaded.resources, { io, handle });
    // Script types for VS Code: added, or updated when the folder has another version's.
    void this.enqueue(async () => {
      for (const p of await writeTypeFiles(io, await this.typesText())) await this.watcher?.noteWrite(p);
    }).catch(() => undefined);
    this.report(loaded.warnings, 'Opened without');
    this.editor.notify(`Opened ${handle.name}`, 'success');
    return true;
  }

  /** A folder picked where the browser can't write to it: the project is read into the browser. */
  private async openFolderFiles(files: File[]): Promise<void> {
    const name = files[0].webkitRelativePath.split('/')[0] || 'project';
    try {
      const io = await filesFolder(files);
      const { project, resources, warnings } = await loadProjectFolder(io);
      await this.load(project, false, resources);
      this.report(warnings, 'Opened without');
      this.editor.notify(`Opened ${name} in the browser. Changes stay here: use Download as .zip to keep them.`, 'success');
    } catch (err) {
      this.editor.notify(`Could not open ${name}: ${(err as Error).message}`, 'error');
    }
  }

  /**
   * Opens a dropped or picked .messier file: a scene file joins the project as a new scene; a single-file project
   * from before project folders opens in the browser.
   */
  async openFile(file: File): Promise<void> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (LEGACY_MAGIC.every((b, i) => bytes[i] === b)) {
      if (!this.confirmDiscard()) return;
      let project: Project;
      try {
        project = Project.decode(bytes);
      } catch (err) {
        this.editor.notify(`Could not open ${file.name}: ${(err as Error).message}`, 'error');
        return;
      }
      await this.load(project, false);
      this.editor.notify(`Opened ${file.name}, a single-file project. Save it (Ctrl+S) to turn it into a project folder.`, 'success');
      return;
    }
    let data: SceneData;
    try {
      data = upgradeSceneData(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (err) {
      this.editor.notify(`Could not open ${file.name}: ${(err as Error).message}`, 'error');
      return;
    }
    if (!this.canSwitch()) return;
    const name = uniqueName(file.name.replace(new RegExp(`\\${SCENE_EXTENSION}$`, 'i'), '') || 'Scene', this.project.scenes.map((s) => s.name), true);
    const scene = { id: this.sceneIdFor(name), name, data };
    this.capture();
    this.project.scenes.push(scene);
    await this.showScene(scene.id);
    this.editor.notify(`Added scene ${name}`, 'success');
  }

  /** messier.d.ts from next to the editor (vite builds it); '' when it can't be had, so folders just go without. */
  private typesText(): Promise<string> {
    return (this.types ??= fetch(`${import.meta.env.BASE_URL}${TYPES_FILE}`)
      .then((r) => (r.ok ? r.text() : ''))
      .catch(() => ''));
  }

  private async pick(): Promise<FileSystemDirectoryHandle | null> {
    try {
      return await pickFolder();
    } catch (err) {
      if ((err as Error).name !== 'AbortError') this.editor.notify(`Could not open the folder: ${(err as Error).message}`, 'error');
      return null;
    }
  }

  // ---------------------------------------------------------------------------

  private async load(project: Project, trusted: boolean, resources?: ProjectResources, folder?: { io: FolderIO; handle: FileSystemDirectoryHandle }): Promise<void> {
    if (this.editor.engine.playing) this.editor.stopPlay();
    this.watcher?.stop();
    this.watcher = null;
    this.project = project;
    this.kept.clear();
    // Nothing of the previous project is shown any more, so showScene doesn't keep it.
    this.sceneId = '';
    input.setActions(project.input.actions);
    audio.setBuses(project.audio.buses);
    setLayers2D(project.layers2D);
    // What Play saves stays in this browser, per project (☰ → Clear Save Data).
    let storage: Storage | null = null;
    try {
      storage = localStorage;
    } catch {
      // Disabled storage: saves last until the page closes.
    }
    save.setStorage(storage, `editor/${project.name}`);
    this.resources = resources ?? new ProjectResources(project);
    this.folder = folder?.io ?? null;
    this.folderHandle = folder?.handle ?? null;
    this.storedAssets.clear();
    this.written.clear();
    this.ready = true;
    // Without scripts there's nothing to ask about.
    const held = !trusted && project.scripts.length > 0;
    this.editor.loadScripts(project.scripts, held);
    await this.showScene(project.startScene);
    this.savedJSON = this.json();
    this.setDirty(false);
    if (folder) {
      // As read from disk; the first check writes only what loading changed.
      for (const [path, text] of this.folderTexts()) this.written.set(path, text);
      for (const s of project.scenes) this.written.set(s.id, sceneText(s.data));
      this.watcher = new FolderSync(folder.io, (changes) => this.enqueue(() => this.applyChanges(changes)).then(() => undefined));
      await this.watcher.start(folder.handle);
      void this.remember({ folder: folder.handle, ...(held ? { held } : {}) });
      if (trusted) void trustFolder(folder.handle).catch(() => undefined);
    }
    if (held) this.askTrust();
    else this.closeTrust();
    this.onAssetsChange?.();
    this.onChange?.();
  }

  /**
   * Shows a scene: the one kept from when it was last left, or a fresh load of its data with a new undo history. The
   * scene being left is kept when it's another scene of the project; callers capture() it first.
   */
  private async showScene(id: string): Promise<void> {
    const entry = this.project.getScene(id);
    if (!entry) return;
    const warnings: string[] = [];
    const leaving = this.currentScene;
    const kept = this.kept.get(entry);
    this.kept.delete(entry);
    let scene: Scene;
    let history: History;
    this.busy = true;
    try {
      if (kept && kept.data === entry.data) {
        ({ scene, history } = kept);
      } else {
        await this.resources.prepare(entry.data, warnings);
        scene = new Scene(this.editor.scene.scripts);
        scene.prefabs = this.resources;
        history = this.editor.newHistory();
        applySceneData(scene, entry.data, this.resources, warnings);
      }
    } catch (err) {
      warnings.push((err as Error).message);
      scene = new Scene(this.editor.scene.scripts);
      scene.prefabs = this.resources;
      history = this.editor.newHistory();
    } finally {
      this.busy = false;
    }
    if (leaving && leaving !== entry && this.project.scenes.includes(leaving)) {
      this.kept.set(leaving, { scene: this.editor.scene, history: this.editor.history, data: leaving.data });
      for (const old of this.kept.keys()) {
        if (this.kept.size <= KEPT_SCENES && this.project.scenes.includes(old)) continue;
        this.kept.delete(old);
      }
    }
    this.sceneId = id;
    this.project.startScene = id;
    this.editor.showScene(scene, history);
    this.report(warnings, 'Loaded without');
    this.onChange?.();
  }

  /**
   * Drops the scenes kept from earlier (and their undo histories): they're loaded again when opened. For changes that
   * would leave them out of date, such as a prefab's (instances in the open scene are rebuilt by the editor).
   */
  private forgetKeptScenes(): void {
    this.kept.clear();
  }

  // ---- trust

  /**
   * Whether the project's scripts are off because the user hasn't said they trust it. Scripts run in the editor's own
   * page, where they could read the assistant's API keys and other projects, so one from elsewhere waits for a yes.
   */
  get held(): boolean {
    return this.editor.scene.scripts.held;
  }

  /** Asks whether to run a held project's scripts. */
  askTrust(): void {
    this.closeTrust();
    const n = this.project.scripts.length;
    this.trustBox = el('div', { class: 'reopen-prompt', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'trust-title' }, [
      el('div', { class: 'reopen-card' }, [
        el('h2', { id: 'trust-title', text: `Do you trust ${this.folderName ?? this.project.name}?` }),
        el('p', { class: 'hint', text: `It has ${n} script${n === 1 ? '' : 's'}. Scripts run inside the editor: they can use the network and read what the editor keeps in this browser, including the assistant's API keys and your other projects. Only run scripts from people you trust.` }),
        el('div', { class: 'reopen-actions' }, [
          button('Look without scripts', () => this.closeTrust(), 'btn'),
          button('Trust and run scripts', () => this.trust(), 'btn btn-primary trust-project'),
        ]),
      ]),
    ]);
    document.body.append(this.trustBox);
    this.trustBox.querySelector<HTMLElement>('.btn')?.focus();
  }

  private closeTrust(): void {
    this.trustBox?.remove();
    this.trustBox = null;
  }

  private trust(): void {
    this.closeTrust();
    this.editor.releaseScripts();
    if (this.folderHandle) {
      void this.remember({ folder: this.folderHandle });
      void trustFolder(this.folderHandle).catch(() => undefined);
    } else {
      this.autosavedJSON = ''; // the next check stores it again, without `held`
    }
  }

  // ---- snapshots (snapshots.ts)

  /** Which project snapshots and chats belong to: the folder's name, or a browser project's. */
  get key(): string {
    return this.folderName !== null ? `folder/${this.folderName}` : `browser/${this.project.name}`;
  }

  /** Whether a scene is being loaded or nothing is open yet. */
  get loading(): boolean {
    return this.busy || !this.ready;
  }

  /** The whole project in one file, unsaved changes included (during Play: as it was before). */
  packed(): Uint8Array<ArrayBuffer> {
    this.capture();
    return this.project.encode();
  }

  /** Keeps a copy of the whole project as it is now, unsaved changes included (during Play: as it was before). */
  async snapshot(label: string): Promise<SnapshotInfo> {
    this.capture();
    return takeSnapshot(this.project, this.key, label);
  }

  snapshots(): Promise<SnapshotInfo[]> {
    return listSnapshots(this.key);
  }

  /**
   * Puts the project back as a snapshot has it, after taking one of how it is now. In a folder, scenes and scripts made
   * since are removed and everything the snapshot has is written; other files stay. Undo histories start over.
   */
  async restoreSnapshot(id: string): Promise<void> {
    if (this.busy) throw new Error('A scene is still loading');
    if (this.editor.engine.playing) this.editor.stopPlay();
    const project = await loadSnapshot(id);
    await this.snapshot('Before restoring a snapshot');
    const io = this.folder;
    const handle = this.folderHandle;
    if (!io || !handle) {
      // Imported files no scene uses aren't in snapshots: they stay in the project.
      for (const a of this.project.assets) if (!project.getAsset(a.id)) project.assets.push(a);
      await this.load(project, !this.held);
      this.savedJSON = '';
      this.markChanged();
      return;
    }
    // Until the folder is opened again, the periodic check must not write the live scene over the restored files.
    this.busy = true;
    try {
      this.watcher?.stop();
      await this.enqueue(async () => {
        const keep = new Set([...project.scenes.map((s) => s.id), ...project.scripts.map((s) => scriptPath(s.name)), 'project.json']);
        for (const path of this.written.keys()) if (!keep.has(path)) await io.remove(path);
        // An asset moved since would be there twice, under one id.
        for (const a of this.project.assets) {
          const then = project.getAsset(a.id);
          if (!then?.path || !a.path || then.path === a.path) continue;
          await io.remove(joinPath(ASSETS_DIR, a.path));
          await io.remove(metaPath(joinPath(ASSETS_DIR, a.path)));
        }
        await writeProjectFolder(io, project);
      });
    } finally {
      this.busy = false;
    }
    if (!(await this.openFolder(handle, false, !this.held))) throw new Error(`${handle.name} couldn't be opened again`);
  }

  /** Copies the live scene and scripts into the project now, instead of at the next periodic check. */
  flush(warnings?: string[]): void {
    this.capture(warnings);
  }

  /**
   * A folder project: writes what changed to the folder now (the editor bridge, before the agent reads the files).
   * Waits for a scene that is loading; false when the files can't be brought up to date (still loading, or not open).
   */
  async writeNow(): Promise<boolean> {
    if (!this.folder) return true;
    for (let waited = 0; (this.busy || !this.ready) && waited < WRITE_NOW_WAIT_MS; waited += 50) await new Promise((r) => setTimeout(r, 50));
    if (this.busy || !this.ready) return false;
    this.capture();
    if (this.pendingWrites().length) await this.enqueue(() => this.writeChanges());
    return true;
  }

  /** Copies the live scene and scripts into the project. Skipped while playing: Play mutates the scene and Stop restores it. */
  private capture(warnings?: string[]): void {
    if (!this.ready || this.busy || this.editor.engine.playing) return;
    const entry = this.currentScene;
    if (entry) entry.data = this.editor.withRestPose(() => serializeScene(this.editor.scene, warnings));
    this.project.scripts = this.editor.scene.scripts.scripts.map((s) => ({ name: s.name, source: s.source }));
  }

  private json(): string {
    return JSON.stringify(this.project.manifest());
  }

  /** Periodic change detection: writes to the folder, or autosaves a browser project. */
  private check(): void {
    if (!this.ready || this.busy || this.editor.engine.playing) return;
    this.capture();
    if (this.folder) {
      if (this.pendingWrites().length) {
        this.setDirty(true);
        void this.enqueue(() => this.writeChanges()).catch((err) => this.editor.notify(`Could not write to ${this.folderName}: ${(err as Error).message}`, 'error'));
      }
      return;
    }
    const json = this.json();
    this.setDirty(json !== this.savedJSON);
    if (json !== this.autosavedJSON) void this.autosave(json);
  }

  /**
   * Renames a 2D layer in what uses it: the 2D renderers of the open scene and of the scenes kept from earlier, and
   * every scene's saved data (component fields and prefab overrides). Prefab assets keep the old name. Returns how
   * many renderers and overrides changed, and in how many scenes.
   */
  renameLayer2D(from: string, to: string): { uses: number; scenes: number } {
    let uses = 0, scenes = 0;
    const live = new Set<Scene>([this.editor.scene, ...[...this.kept.values()].map((k) => k.scene)]);
    for (const scene of live) {
      let here = 0;
      scene.traverse((o) => {
        for (const r of o.getComponents(Renderer2D)) {
          if (r.layer !== from) continue;
          r.layer = to;
          here++;
        }
      });
      uses += here;
      if (here) scenes++;
    }
    const open = this.currentScene;
    for (const entry of this.project.scenes) {
      const kept = this.kept.get(entry);
      const data = structuredClone(entry.data);
      const n = renameLayer2DInData(data, from, to);
      if (!n) continue;
      entry.data = data;
      // The live copies were renamed above; their data stays theirs.
      if (kept) kept.data = data;
      else if (entry !== open) {
        uses += n;
        scenes++;
      }
    }
    this.markChanged();
    return { uses, scenes };
  }

  /** Call after changing the project directly (names, build settings): updates the dirty flag and the UI. */
  markChanged(): void {
    this.check();
    this.onChange?.();
  }

  private setDirty(dirty: boolean): void {
    if (dirty === this.dirty) return;
    this.dirty = dirty;
    this.onChange?.();
  }

  // ---- folder projects

  /** What the folder should hold for the manifest, scenes and scripts. */
  private folderTexts(): Map<string, string> {
    const texts = new Map<string, string>([['project.json', manifestText(this.project)]]);
    for (const s of this.project.scenes) texts.set(s.id, sceneText(s.data));
    for (const s of this.project.scripts) texts.set(scriptPath(s.name), s.source);
    return texts;
  }

  /** Paths whose files differ from the project (to write, or to remove). */
  private pendingWrites(): string[] {
    const texts = this.folderTexts();
    const out = [...texts].filter(([path, t]) => this.written.get(path) !== t).map(([path]) => path);
    for (const path of this.written.keys()) if (!texts.has(path)) out.push(path);
    return out;
  }

  private async writeChanges(): Promise<void> {
    const io = this.folder;
    if (!io) return;
    const texts = this.folderTexts();
    for (const [path, t] of texts) {
      if (this.written.get(path) === t) continue;
      await io.write(path, t);
      this.written.set(path, t);
      await this.watcher?.noteWrite(path);
    }
    for (const path of [...this.written.keys()]) {
      if (texts.has(path)) continue;
      await io.remove(path);
      this.written.delete(path);
      await this.watcher?.noteWrite(path);
    }
    this.savedJSON = this.json();
    this.setDirty(false);
  }

  /**
   * Brings in changes to the folder: files added to or changed in assets/ are (re)loaded, and objects using them
   * get the new meshes, textures and sounds; scripts, scenes and project.json edited outside replace the editor's.
   * Returns the assets loaded, by path.
   */
  private async applyChanges(c: FolderChanges): Promise<Map<string, Asset>> {
    const io = this.folder!;
    const warnings: string[] = [];
    const loaded = new Map<string, Asset>();
    const reloaded = new Set<string>();
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

    // assets/: new and changed files (and sounds whose .meta changed: it holds the stream setting), then models whose
    // companion files changed.
    const touched = [...c.added, ...c.changed].filter(isAssetPath);
    for (const meta of c.changed.filter((p) => isMetaFile(p) && assetKind(p.slice(0, -'.meta'.length)) === 'sound')) {
      const path = meta.slice(0, -'.meta'.length);
      if (!touched.includes(path) && this.project.assets.some((a) => a.path === path.slice(ASSETS_DIR.length + 1))) touched.push(path);
    }
    // Prefabs edited outside: instances in the scene are rebuilt from what they saved against the old version.
    const prefabPaths = [...touched, ...c.removed].filter((p) => isAssetPath(p) && assetKind(p) === 'prefab');
    const instances: CapturedInstance[] = prefabPaths.length && !this.editor.engine.playing ? this.editor.captureInstances() : [];
    for (const path of touched) {
      const asset = await importAssetFile(io, path, this.project, this.resources, warnings);
      await this.watcher?.noteWrite(metaPath(path));
      loaded.set(path, asset);
      reloaded.add(asset.id);
    }
    for (const path of c.changed.filter(isAssetPath)) {
      for (const a of this.project.assets) {
        if (reloaded.has(a.id) || assetKind(a.path ?? '') !== 'model') continue;
        const dir = joinPath(ASSETS_DIR, dirName(a.path!));
        if (dirName(path) === dir && a.files.some((f) => f.name === fileName(path))) {
          await importAssetFile(io, joinPath(ASSETS_DIR, a.path!), this.project, this.resources, warnings);
          reloaded.add(a.id);
        }
      }
    }
    for (const path of c.removed.filter(isAssetPath)) {
      const rel = path.slice(ASSETS_DIR.length + 1);
      const asset = this.project.assets.find((a) => a.path === rel);
      if (!asset) continue;
      this.project.assets.splice(this.project.assets.indexOf(asset), 1);
      if (this.usesOf(asset.id)) warnings.push(`${path} was removed, but the scene still uses it`);
    }
    if (reloaded.size) this.swapResources(reloaded);
    if (prefabPaths.length) this.forgetKeptScenes();
    if (instances.length) {
      const ids = new Set(prefabPaths.map((p) => this.project.assets.find((a) => a.path === p.slice(ASSETS_DIR.length + 1))?.id ?? '').filter(Boolean));
      // A removed prefab's instances stay as they are (saving them turns them into plain objects).
      if (ids.size) this.editor.rebuildInstances(instances, ids, false, warnings);
    }

    // scripts/
    for (const path of [...c.added, ...c.changed].filter(isScriptPath)) {
      const source = decode(await io.read(path));
      this.written.set(path, source);
      this.editor.applyScriptSource(fileStem(path), source);
    }
    for (const path of c.removed.filter(isScriptPath)) {
      if (!this.written.has(path)) continue;
      this.written.delete(path);
      this.editor.removeScriptNamed(fileStem(path));
    }
    if (c.added.some(isScriptPath) || c.changed.some(isScriptPath) || c.removed.some(isScriptPath)) this.capture();

    // scenes/
    for (const path of [...c.added, ...c.changed].filter(isScenePath)) {
      const raw = decode(await io.read(path));
      if (this.written.get(path) === raw) continue;
      let scene: ProjectScene;
      try {
        scene = await readScene(io, path);
      } catch (err) {
        warnings.push(`${path}: ${(err as Error).message}`);
        continue;
      }
      this.written.set(path, sceneText(scene.data));
      const existing = this.project.getScene(path);
      if (!existing) this.project.scenes.push(scene);
      else {
        existing.data = scene.data;
        if (path === this.sceneId && !this.editor.engine.playing) await this.showScene(path);
      }
    }
    for (const path of c.removed.filter(isScenePath)) {
      const s = this.project.getScene(path);
      if (s && path === this.sceneId) {
        // The open scene's file went: a tool rebuilding the folder, say. Writing it straight back would undo that, so
        // unless it has edits the file doesn't have yet, it stays gone until the scene changes (or the file returns).
        this.capture();
        const unsaved = this.written.get(path) !== sceneText(s.data);
        if (unsaved) this.written.delete(path);
        this.editor.notify(
          unsaved
            ? `${path} was deleted outside the editor; it had unsaved changes, so it was written again`
            : `${path} was deleted outside the editor; it stays open here and is written again only if you change it`,
        );
        continue;
      }
      this.written.delete(path);
      if (!s || this.project.scenes.length === 1) continue;
      this.project.scenes.splice(this.project.scenes.indexOf(s), 1);
      this.project.build.scenes = this.project.build.scenes.filter((e) => e.id !== path);
    }

    // project.json
    if (c.changed.includes('project.json')) {
      try {
        const raw = decode(await io.read('project.json'));
        const json: unknown = JSON.parse(raw);
        if (raw !== this.written.get('project.json') && typeof json === 'object' && json) {
          const m = json as { name?: unknown; build?: { title?: unknown; scenes?: unknown; reportUrl?: unknown }; input?: unknown; audio?: unknown; layers2D?: unknown; quality?: unknown };
          if (typeof m.name === 'string') this.project.name = m.name;
          if (m.build && typeof m.build.title === 'string') this.project.build.title = m.build.title;
          const reportUrl = readReportUrl(m.build?.reportUrl);
          if (reportUrl) this.project.build.reportUrl = reportUrl;
          else delete this.project.build.reportUrl;
          if (m.build && Array.isArray(m.build.scenes)) {
            this.project.build.scenes = m.build.scenes
              .filter((e): e is { id: string; enabled?: boolean } => typeof e?.id === 'string')
              .map((e) => ({ id: e.id, enabled: e.enabled !== false }));
          }
          this.project.input = readInputSettings(m.input, warnings);
          input.setActions(this.project.input.actions);
          this.project.audio = readAudioSettings(m.audio, warnings);
          audio.setBuses(this.project.audio.buses);
          this.project.layers2D = readLayers2D(m.layers2D, warnings);
          setLayers2D(this.project.layers2D);
          this.project.quality = readQualityLevel(m.quality, warnings);
          this.written.set('project.json', manifestText(this.project));
        }
      } catch (err) {
        warnings.push(`project.json: ${(err as Error).message}`);
      }
    }

    this.report(warnings, 'Synced the folder without');
    const fresh = [...loaded.values()].filter((a) => c.added.includes(joinPath(ASSETS_DIR, a.path!)) && assetKind(a.path!) !== 'other');
    if (fresh.length) this.editor.notify(`New in assets: ${fresh.map((a) => fileName(a.path!)).join(', ')}`, 'success');
    if (loaded.size || c.removed.some(isAssetPath)) this.onAssetsChange?.();
    this.onChange?.();
    return loaded;
  }

  /** Points objects in the open and kept scenes at the newly loaded meshes, textures, animations and sounds of `assetIds`. */
  private swapResources(assetIds: Set<string>): void {
    for (const scene of [this.editor.scene, ...[...this.kept.values()].map((k) => k.scene)]) this.swapSceneResources(scene, assetIds);
    this.editor.inspector.refresh();
  }

  private swapSceneResources(scene: Scene, assetIds: Set<string>): void {
    const res = this.resources;
    const ours = (ref: ResourceRef | ClipRef | null | undefined): ref is { asset: string; index: number } => !!ref && 'asset' in ref && assetIds.has(ref.asset);
    scene.traverse((o) => {
      if (o.mesh && ours(o.mesh.ref)) o.mesh = res.mesh(o.mesh.ref) ?? o.mesh;
      for (const slot of TEXTURE_SLOTS) {
        const tex = o.material?.[slot];
        if (o.material && tex && ours(tex.ref)) o.material[slot] = res.texture(tex.ref) ?? tex;
      }
      for (const s of o.getComponents(AudioSource)) if (s.clip && ours(s.clip.ref)) s.clip = res.clip(s.clip.ref) ?? s.clip;
      for (const a of o.getComponents(Animator)) a.clips = a.clips.map((c) => (ours(c.ref) ? (res.animation(c.ref) ?? c) : c));
      const terrain = o.getComponent(Terrain);
      if (terrain?.data && ours(terrain.data.ref)) terrain.data = res.terrain(terrain.data.ref) ?? terrain.data;
      for (const layer of terrain?.layers ?? []) if (layer.texture && ours(layer.texture.ref)) layer.texture = res.texture(layer.texture.ref) ?? layer.texture;
    });
    const sky = scene.sky.texture;
    if (sky && ours(sky.ref)) scene.sky.texture = res.texture(sky.ref) ?? sky;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- browser projects

  private async autosave(json: string): Promise<void> {
    if (this.autosaving) return;
    this.autosaving = true;
    try {
      const db = await openDB();
      const fresh = this.project.referencedAssets().filter((a) => !this.storedAssets.has(a.id));
      const tx = db.transaction(['kv', 'assets'], 'readwrite');
      for (const a of fresh) tx.objectStore('assets').put(a, a.id);
      tx.objectStore('kv').put({ json, dirty: this.dirty, ...(this.held ? { held: true } : {}) } satisfies AutosaveRecord, AUTOSAVE_KEY);
      await done(tx);
      for (const a of fresh) this.storedAssets.add(a.id);
      this.autosavedJSON = json;
      this.autosaveOk = true;
      try {
        localStorage.removeItem(LEGACY_SCRIPTS_KEY); // the scripts are in the autosave now
      } catch {
        /* storage unavailable */
      }
    } catch (err) {
      if (this.autosaveOk) this.editor.notify(`Autosave failed: ${(err as Error).message}. Save the project to keep your work.`, 'error');
      this.autosaveOk = false;
    } finally {
      this.autosaving = false;
    }
  }

  /** Stores what the next visit should reopen. */
  private async remember(rec: AutosaveRecord): Promise<void> {
    try {
      const db = await openDB();
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(rec, AUTOSAVE_KEY);
      await done(tx);
    } catch {
      // Without it the next visit starts with the demo; the folder itself is fine.
    }
  }

  private canSwitch(): boolean {
    if (!this.editor.engine.playing) return true;
    this.editor.notify('Stop Play to change scenes');
    return false;
  }

  private confirmDiscard(): boolean {
    this.check();
    // A folder project's changes are on disk within a second.
    return this.folder !== null || !this.dirty || confirm(`Discard unsaved changes to "${this.project.name}"?`);
  }

  private report(warnings: string[], verb: string): void {
    if (!warnings.length) return;
    const more = warnings.length > 1 ? ` (+${warnings.length - 1} more)` : '';
    this.editor.notify(`${verb} some parts: ${warnings[0]}${more}`, 'error');
  }
}

/** How many scenes switched away from stay loaded with their undo histories. */
const KEPT_SCENES = 8;

/** How long writeNow() waits for a scene that is loading. */
const WRITE_NOW_WAIT_MS = 10_000;

interface KeptScene {
  scene: Scene;
  history: History;
  data: SceneData;
}

/** Kind of an asset by its main file: what it can be used for. */
export function kindOf(a: Asset): ReturnType<typeof assetKind> {
  return assetKind(a.path ?? a.files[0]?.name ?? '');
}

/** A new scene: a sun and a camera, like the demo's but without content. */
function defaultSceneData(): SceneData {
  const s = new Scene();
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 0.96, 0.9], 3);
  sun.light.castShadows = true;
  sun.transform.position = [0, 6, 0];
  sun.transform.setEulerDeg(-50, 30, 0);
  const cam = new GameObject('Main Camera');
  cam.camera = new CameraComponent();
  cam.transform.position = [0, 3, 8];
  cam.transform.rotation = quat.lookRotation([0, -0.35, -1]);
  s.add(sun);
  s.add(cam);
  return serializeScene(s);
}

let idCounter = 0;
function newId(): string {
  return `${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** `base N` not in `taken`; with `keepBase`, `base` itself when it's free. */
function uniqueName(base: string, taken: string[], keepBase = false): string {
  if (keepBase && !taken.includes(base)) return base;
  for (let i = keepBase ? 2 : 1; ; i++) if (!taken.includes(`${base} ${i}`)) return `${base} ${i}`;
}

// --- IndexedDB ----------------------------------------------------------------

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('kv');
      req.result.createObjectStore('assets');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  }).catch((err) => {
    dbPromise = null;
    throw err;
  }));
}

/** Folders the user trusted, by handle: names aren't enough, since another folder can have the same one. */
const TRUSTED_KEY = 'trusted-folders';
const KEPT_TRUSTED = 100;

async function trustedFolders(): Promise<FileSystemDirectoryHandle[]> {
  const db = await openDB();
  return (await request<FileSystemDirectoryHandle[] | undefined>(db.transaction('kv').objectStore('kv').get(TRUSTED_KEY))) ?? [];
}

async function isTrustedFolder(handle: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    for (const h of await trustedFolders()) if (await h.isSameEntry(handle)) return true;
  } catch {
    // Unreadable: ask.
  }
  return false;
}

async function trustFolder(handle: FileSystemDirectoryHandle): Promise<void> {
  if (await isTrustedFolder(handle)) return;
  const all = [handle, ...(await trustedFolders())].slice(0, KEPT_TRUSTED);
  const tx = (await openDB()).transaction('kv', 'readwrite');
  tx.objectStore('kv').put(all, TRUSTED_KEY);
  await done(tx);
}

function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}
