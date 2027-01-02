import type { AnimationClip } from '../engine/animation';
import { BEHAVIOURS, createBehaviour, type Behaviour } from '../engine/behaviours';
import { AudioClip } from '../engine/audioClip';
import type { Component } from '../engine/component';
import { Material, type Texture } from '../engine/material';
import { quat, vec3, type Quat, type Vec3 } from '../engine/math';
import type { Mesh } from '../engine/mesh';
import { MeshRenderer } from '../engine/meshRenderer';
import { getPrimitive, type PrimitiveKind } from '../engine/primitives';
import type { PrefabData, PrefabLibrary } from '../engine/prefab';
import type { AssetKind } from '../engine/projectFolder';
import { worldBounds } from '../engine/raycast';
import type { InputAction } from '../engine/inputActions';
import type { BusSettings } from '../engine/audioBus';
import type { QualityLevel } from '../engine/quality';
import { GameObject, type Scene } from '../engine/scene';
import { Script } from '../engine/scripting';
import { captureInstances, deserializeObject, prefabFromObject, type SceneResources } from '../engine/serialize';
import { SFX_PRESETS, type SfxPresetName } from '../engine/sfx';
import { Shape2D } from '../engine/shapes2d';
import { ChangeSet } from './changes';
import { ToolError, fail, findAsset } from './lookup';
import { ANIMATION_TOOLS } from './animationTools';
import { describeBehaviour, describeObject, describeScene, findObject, findObjects, objectRef, round } from './describe';
import { COMPONENTS, fieldsSchema, FOG_SPEC, POST_SPEC, SCENE_FIELDS, SKY_SPEC, type ComponentSpec, type FieldSpec } from './fields';
import { INPUT_TOOLS } from './inputTools';
import { AUDIO_TOOLS } from './audioTools';
import { LAYER_TOOLS } from './layerTools';
import { QUALITY_TOOLS } from './qualityTools';
import { NAVIGATION_TOOLS } from './navigationTools';
import { array, boolean, integer, number, object, string, tuple, validate, type ObjectSchema } from './schema';

// The tools agents use on a scene: the editor's assistant (on the open scene, each call one undo step) and the MCP
// server (on a scene of a project folder, saved after each call). A tool reads or changes the scene only through its
// host and records every change in a ChangeSet, so a call that fails part way is rolled back.

export type Json = Record<string, unknown>;

export { ToolError, findAsset };

/** Where tools run: the editor (live scene, undo history) or a project folder (the command line and MCP). */
export type HostKind = 'editor' | 'project';

export interface AssetInfo {
  id: string;
  name: string;
  /** Its path under assets/, when it has one. */
  path: string | null;
  kind: AssetKind;
}

export interface ScriptProblem {
  severity: 'error' | 'warning';
  message: string;
  line?: number;
  column?: number;
}

export interface ScriptWriteResult {
  /** The script didn't exist before. */
  created: boolean;
  /** Problems found compiling (and, where the host can, type-checking) it. */
  problems: ScriptProblem[];
  /** It failed to compile, so the change was taken back. */
  rolledBack: boolean;
}

export interface AgentHost {
  readonly kind: HostKind;
  /** The scene the tools read and change. */
  readonly scene: Scene;
  readonly sceneName: string;
  /** An asset's display name (path or name) by id, for descriptions. */
  assetName(id: string): string | null;
  assets(): AssetInfo[];
  /** A loaded image asset's texture. */
  texture(assetId: string): Texture | null;
  /** A loaded sound asset's clip. */
  sound(assetId: string): AudioClip | null;
  /** A mesh of a loaded model asset. */
  mesh(assetId: string, index: number): Mesh | null;
  /** A new detached object for a model, prefab or sound asset; null when it can't be placed (with a warning). */
  instantiate(asset: AssetInfo, warnings: string[]): GameObject | null;
  /** Creates or replaces a script and compiles it. A script that doesn't compile is taken back. */
  writeScript(name: string, source: string, changes: ChangeSet): Promise<ScriptWriteResult>;
  /** Deletes a script, detaching it from objects. Returns notes for the model. */
  deleteScript(name: string, changes: ChangeSet): Promise<string[]>;
  /** Problems the host knows of in a script (compile errors, runtime errors from the last run). */
  scriptProblems(name: string): ScriptProblem[];
  /** The project's own input actions (a copy): those it adds or redefines on top of the built-in ones. */
  inputActions(): InputAction[];
  /** Replaces the project's input actions, kept with the project. The change is recorded in `changes`. */
  setInputActions(actions: InputAction[], changes: ChangeSet): void;
  /** The project's mixer buses (a copy). */
  audioBuses(): BusSettings[];
  /** Replaces the project's mixer buses, kept with the project and heard at once. Recorded in `changes`. */
  setAudioBuses(buses: BusSettings[], changes: ChangeSet): void;
  /** The project's 2D layers, bottom to top (a copy). */
  layers2D(): string[];
  /** Replaces the project's 2D layers, kept with the project and drawn by at once. Recorded in `changes`. */
  setLayers2D(layers: string[], changes: ChangeSet): void;
  /** The quality level a built game starts at (quality.ts). */
  quality(): QualityLevel;
  /** Sets the project's quality level, kept with the project. Recorded in `changes`. */
  setQuality(level: QualityLevel, changes: ChangeSet): void;
  /**
   * Adds a prefab asset made of `obj` and its descendants, its file named `name` (made unique). The object stays as it is.
   */
  createPrefab(name: string, obj: GameObject, warnings: string[], changes: ChangeSet): Promise<AssetInfo>;
  /** The project's loaded assets, which saved objects are rebuilt with. */
  readonly resources: SceneResources & PrefabLibrary;
  /** Replaces a prefab's contents, in its file. The instances in the scene are the caller's. Recorded in `changes`. */
  writePrefab(assetId: string, data: PrefabData, changes: ChangeSet): Promise<void>;
  /** A loaded animation clip: an .anim asset's (index 0) or a model's n-th. */
  animation(assetId: string, index: number): AnimationClip | null;
  /** Adds an .anim asset holding `clip`, its file named after the clip (made unique); the clip gets the asset's ref. */
  createAnimation(clip: AnimationClip, changes: ChangeSet): Promise<AssetInfo>;
  /** Replaces an .anim asset's clip, in its file and in every animator using it. Recorded in `changes`. */
  writeAnimation(assetId: string, clip: AnimationClip, changes: ChangeSet): void;
}

export interface ToolContext {
  host: AgentHost;
  changes: ChangeSet;
}

export interface ToolImage {
  mediaType: 'image/png' | 'image/jpeg';
  /** Base64, no data: prefix. */
  data: string;
}

export interface ToolOutput {
  /** For the model: JSON or plain text. */
  text: string;
  image?: ToolImage;
  isError?: boolean;
  /** Objects the editor selects afterwards (what was created). */
  select?: GameObject[];
}

export interface AgentTool {
  name: string;
  description: string;
  input: ObjectSchema;
  /** Changes the scene or the project's scripts. */
  mutates: boolean;
  /** Works on one scene (a project host adds a `scene` input to pick it). */
  scoped: boolean;
  /** When the editor asks the user first: what would happen, in a sentence. Null: no need to ask. */
  confirm?(input: Json, host: AgentHost): string | null;
  run(input: Json, ctx: ToolContext): ToolOutput | Promise<ToolOutput>;
}


/** What the model gets back from a tool call: the output, and the changes it made (empty after an error). */
export interface ToolCallResult {
  output: ToolOutput;
  changes: ChangeSet;
}

/** Validates `input` and runs `tool` on `host`. Errors are reported, never thrown; a failed call changes nothing. */
export async function runTool(tool: AgentTool, input: unknown, host: AgentHost): Promise<ToolCallResult> {
  const value = input ?? {};
  const problems = validate(tool.input, value);
  if (problems.length) {
    return { output: { text: `Invalid input for ${tool.name}: ${problems.join('; ')}. Nothing was changed.`, isError: true }, changes: new ChangeSet() };
  }
  const changes = new ChangeSet();
  try {
    const output = await tool.run(value as Json, { host, changes });
    if (output.isError) changes.undo();
    return { output, changes: output.isError ? new ChangeSet() : changes };
  } catch (err) {
    changes.undo();
    const message = err instanceof ToolError ? err.message : `Internal error in ${tool.name}: ${(err as Error)?.message ?? String(err)}`;
    return { output: { text: `${message}${changes.empty ? '' : ' Nothing was changed.'}`, isError: true }, changes: new ChangeSet() };
  }
}

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });

// ---- inputs shared by several tools

const OBJECT = string("The object: its path from the top level ('Player/Body'; 'Cube[1]' is the second sibling named Cube) or '#id'");
const VEC3 = (d: string) => tuple(3, d);
const PRIMITIVES: readonly PrimitiveKind[] = ['cube', 'sphere', 'plane', 'cylinder', 'torus'];
const PRIMITIVE_HELP = 'cube (1 m), sphere (1 m across), plane (10 × 10 m, facing +Y), cylinder (1 m), torus';
const COMPONENT_KEYS = ['mesh', ...COMPONENTS.map((c) => c.key)];
const PARAMS = array(object({ name: string('Parameter name'), value: number('Its value') }, ['name', 'value']), 'Number parameters to set, by name');
const ASSET_KINDS: readonly AssetKind[] = ['model', 'image', 'sound', 'prefab', 'animation', 'other'];

function target(ctx: ToolContext, ref: unknown): GameObject {
  const found = findObject(ctx.host.scene, String(ref));
  return typeof found === 'string' ? fail(found) : found;
}

/** The parent named by `ref` ('' or absent: the scene's top level). */
function parentOf(ctx: ToolContext, ref: unknown): GameObject {
  return typeof ref === 'string' && ref.trim() ? target(ctx, ref) : ctx.host.scene.root;
}

function textureOf(ctx: ToolContext, key: string): Texture | null {
  if (!key.trim()) return null;
  const asset = findAsset(ctx.host, key, ['image']);
  return ctx.host.texture(asset.id) ?? fail(`${asset.path ?? asset.name} didn't load, so it can't be used as a texture`);
}

function soundOf(ctx: ToolContext, key: string): AudioClip {
  if (key in SFX_PRESETS) return AudioClip.synth(SFX_PRESETS[key as SfxPresetName], key);
  const asset = findAsset(ctx.host, key, ['sound']);
  return ctx.host.sound(asset.id) ?? fail(`${asset.path ?? asset.name} didn't load, so it can't be played`);
}

/** The listed objects without the ones inside another listed one, in hierarchy order. */
function topMost(objs: GameObject[]): GameObject[] {
  const set = new Set(objs);
  const out = objs.filter((o, i) => objs.indexOf(o) === i && ![...ancestors(o)].some((a) => set.has(a)));
  const order = new Map<GameObject, number>();
  let n = 0;
  objs[0]?.scene?.traverse((o) => void order.set(o, n++));
  return out.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

function* ancestors(o: GameObject): Generator<GameObject> {
  for (let p = o.parent; p; p = p.parent) yield p;
}

/** `name`, or `name (n)` with the smallest free n when a sibling has it (as the editor names duplicates). */
function uniqueName(name: string, siblings: readonly GameObject[]): string {
  const taken = new Set(siblings.map((s) => s.name));
  if (!taken.has(name)) return name;
  const stem = name.replace(/ \(\d+\)$/, '');
  for (let n = 1; ; n++) if (!taken.has(`${stem} (${n})`)) return `${stem} (${n})`;
}

/** Records a transform edit made by `edit`. */
function editTransform(ctx: ToolContext, o: GameObject, edit: () => void): void {
  const t = o.transform;
  const before = t.snapshot();
  edit();
  const after = t.snapshot();
  ctx.changes.custom(() => t.copyFrom(after), () => t.copyFrom(before));
}

const brief = (o: GameObject) => ({ ref: objectRef(o), id: o.id });

function sizeOf(o: GameObject): Vec3 | null {
  const b = worldBounds(o);
  return b ? (vec3.sub(b.max, b.min).map(round) as Vec3) : null;
}

// ---- reading

const getScene: AgentTool = {
  name: 'get_scene',
  description:
    'Lists the scene: its settings (ambient light, background, sky, post-processing, gravity) and its objects in hierarchy order, each with ' +
    'its path, id, component tags and local position. Call it first to see what is there; use get_objects for full details.',
  input: object({
    under: string('Only list the descendants of this object (path or #id)'),
    depth: integer('How many levels to list (0 = only the top level); deeper objects are counted', 0),
    limit: integer('Most objects to list (default 200)', 1, 2000),
  }),
  mutates: false,
  scoped: true,
  run(input, ctx) {
    const h = ctx.host;
    const under = typeof input.under === 'string' && input.under.trim() ? target(ctx, input.under) : null;
    return json(describeScene(h.scene, h.sceneName, (id) => h.assetName(id), { under, depth: input.depth as number | undefined, limit: input.limit as number | undefined }));
  },
};

const getObjects: AgentTool = {
  name: 'get_objects',
  description:
    'Full details of objects: transform (local position, rotation as Euler degrees XYZ, scale; world position), mesh, every component with ' +
    'all its fields, behaviours and scripts with their parameters, prefab and children. Read an object before changing it.',
  input: object({ objects: array(OBJECT, 'The objects', 1, 50) }, ['objects']),
  mutates: false,
  scoped: true,
  run(input, ctx) {
    const h = ctx.host;
    return json(
      (input.objects as string[]).map((ref) => {
        const found = findObject(h.scene, ref);
        return typeof found === 'string' ? { ref, error: found } : describeObject(found, (id) => h.assetName(id));
      }),
    );
  },
};

const findObjectsTool: AgentTool = {
  name: 'find_objects',
  description: 'Finds objects by part of their name (case-insensitive), by a component they have, or by a behaviour or script they run.',
  input: object({
    name: string('Part of the name'),
    component: string('A component the objects have', COMPONENT_KEYS),
    behaviour: string('A built-in behaviour or script name the objects run'),
    limit: integer('Most results (default 100)', 1, 1000),
  }),
  mutates: false,
  scoped: true,
  run(input, ctx) {
    const h = ctx.host;
    const found = findObjects(h.scene, input as { name?: string; component?: string; behaviour?: string; limit?: number }, (id) => h.assetName(id));
    return json({ count: found.length, objects: found });
  },
};

const listAssets: AgentTool = {
  name: 'list_assets',
  description:
    "Lists the project's assets (imported models, images, sounds, prefabs and animation clips, by path under assets/) and its scripts " +
    'with their status. Place models, prefabs and sounds with place_asset; use images as textures or the sky.',
  input: object({ kind: string('Only assets of this kind', ASSET_KINDS) }),
  mutates: false,
  scoped: false,
  run(input, ctx) {
    const h = ctx.host;
    const assets = h.assets().filter((a) => !input.kind || a.kind === input.kind);
    const scripts = h.scene.scripts.scripts.map((s) => {
      const problems = h.scriptProblems(s.name).filter((p) => p.severity === 'error');
      return { name: s.name, status: problems.length ? `${problems.length} error${problems.length > 1 ? 's' : ''}: ${problems[0].message}` : 'ok' };
    });
    return json({
      assets: assets.map((a) => ({ path: a.path ?? undefined, name: a.name, id: a.id, kind: a.kind })),
      scripts,
      builtInBehaviours: Object.keys(BEHAVIOURS),
      soundPresets: Object.keys(SFX_PRESETS),
    });
  },
};

const readScript: AgentTool = {
  name: 'read_script',
  description: "Returns a script's TypeScript source and its known problems (compile errors, and runtime errors from the last Play).",
  input: object({ name: string('The script name (its class and file name, without .ts)') }, ['name']),
  mutates: false,
  scoped: false,
  run(input, ctx) {
    const lib = ctx.host.scene.scripts;
    const asset = lib.get(String(input.name)) ?? fail(`There's no script "${input.name}". Scripts: ${lib.scripts.map((s) => s.name).join(', ') || 'none'}.`);
    return json({ name: asset.name, source: asset.source, problems: ctx.host.scriptProblems(asset.name) });
  },
};

// ---- objects

const createObject: AgentTool = {
  name: 'create_object',
  description:
    'Creates an object: empty, or with a primitive mesh (' + PRIMITIVE_HELP + ') and a material. Position, rotation (Euler degrees XYZ) ' +
    'and scale are local (relative to the parent). Units are meters, +Y is up. Add lights, cameras, physics, 2D, sound and behaviours ' +
    'afterwards with the set_… and add_behaviour tools.',
  input: object(
    {
      name: string('Object name'),
      parent: string('Parent object (path or #id); omit for the top level'),
      mesh: string('A primitive mesh', PRIMITIVES),
      color: tuple(4, 'Material base color, linear RGBA 0–1 (objects with a mesh)', 0, 1),
      position: VEC3('Local position'),
      rotation: VEC3('Local rotation, Euler degrees XYZ'),
      scale: VEC3('Local scale'),
    },
    ['name'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const parent = parentOf(ctx, input.parent);
    const obj = primitiveObject(input);
    applyTRS(obj, input);
    ctx.changes.insert(parent, obj);
    return { ...json({ created: brief(obj) }), select: [obj] };
  },
};

/** A detached object, empty or with the primitive mesh and color `input` asks for. */
function primitiveObject(input: Json): GameObject {
  const obj = new GameObject(String(input.name));
  const color = input.color as number[] | undefined;
  if (input.mesh) {
    obj.mesh = getPrimitive(input.mesh as PrimitiveKind);
    obj.material = new Material(`${obj.name} material`, { baseColor: color ? [color[0], color[1], color[2], color[3]] : [0.8, 0.8, 0.8, 1], roughness: 0.5 });
  } else if (color) fail('color needs a mesh: give mesh too, or add a material to a mesh object with set_material');
  return obj;
}

const createObjects: AgentTool = {
  name: 'create_objects',
  description:
    'Creates many objects in one call, such as the walls of a level or a row of enemies. Each is empty, a primitive mesh (as in create_object), a copy ' +
    'of an object that exists (copy: its children, material, physics and behaviours come along) or a placed asset (asset: a prefab or a model). ' +
    'To build a level, make and finish one wall, enemy or pickup first, then place the rest as copies, or as instances of a prefab ' +
    '(create_prefab). They are made in order, so an object can be the parent of later ones. A name a sibling has gets a number: the result ' +
    'lists the paths. If one fails, none are made.',
  input: object(
    {
      objects: array(
        object(
          {
            name: string('Object name'),
            parent: string('Parent object (path or #id), which may be made earlier in this call; omit for the top level'),
            mesh: string('A primitive mesh', PRIMITIVES),
            color: tuple(4, 'Material base color, linear RGBA 0–1 (with mesh)', 0, 1),
            copy: string('An object to copy (path or #id) instead of mesh'),
            asset: string('A prefab or model to place (path under assets/, name or id) instead of mesh'),
            position: VEC3('Local position (a copy or an asset keeps its own when omitted; the same for rotation and scale)'),
            rotation: VEC3('Local rotation, Euler degrees XYZ'),
            scale: VEC3('Local scale'),
          },
          ['name'],
        ),
        'The objects to create, in order',
        1,
        300,
      ),
    },
    ['objects'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const made: GameObject[] = [];
    const warnings = new Set<string>();
    (input.objects as Json[]).forEach((item, i) => {
      try {
        if ([item.mesh, item.copy, item.asset].filter(Boolean).length > 1) fail('give one of mesh, copy and asset');
        if (item.color && !item.mesh) fail('color goes with mesh: change the material of a copy or an asset with set_material');
        const parent = parentOf(ctx, item.parent);
        let obj: GameObject;
        if (item.copy) obj = target(ctx, item.copy).clone();
        else if (item.asset) {
          const asset = findAsset(ctx.host, String(item.asset), ['model', 'prefab']);
          const problems: string[] = [];
          obj = ctx.host.instantiate(asset, problems) ?? fail(problems[0] ?? `${asset.path ?? asset.name} can't be placed`);
          for (const p of problems) warnings.add(p);
        } else obj = primitiveObject(item);
        obj.name = uniqueName(String(item.name), parent.children);
        applyTRS(obj, item);
        ctx.changes.insert(parent, obj);
        made.push(obj);
      } catch (err) {
        if (err instanceof ToolError) fail(`objects[${i}] (${String(item.name)}): ${err.message}`);
        throw err;
      }
    });
    return { ...json({ created: made.map(objectRef), ...(warnings.size ? { warnings: [...warnings] } : {}) }), select: topMost(made) };
  },
};

function applyTRS(obj: GameObject, input: Json): void {
  if (input.position) obj.transform.position = [...(input.position as Vec3)] as Vec3;
  if (input.rotation) obj.transform.rotation = quat.fromEulerDeg(...(input.rotation as [number, number, number]));
  if (input.scale) obj.transform.scale = [...(input.scale as Vec3)] as Vec3;
}

const placeAsset: AgentTool = {
  name: 'place_asset',
  description:
    'Places a copy of an asset in the scene: a model (its whole hierarchy, with materials), a prefab (an instance linked to it) or a sound ' +
    '(an object with an audio source). It keeps its own transform unless position, rotation or scale are given (local to the parent). ' +
    'The result gives its size in meters, so scale it if it came out too big or small.',
  input: object(
    {
      asset: string('The asset: path under assets/, name or id (see list_assets)'),
      parent: string('Parent object; omit for the top level'),
      name: string('Name for the new object (default: the asset name)'),
      position: VEC3('Local position'),
      rotation: VEC3('Local rotation, Euler degrees XYZ'),
      scale: VEC3('Local scale'),
    },
    ['asset'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const asset = findAsset(ctx.host, String(input.asset), ['model', 'prefab', 'sound']);
    const parent = parentOf(ctx, input.parent);
    const warnings: string[] = [];
    const obj = ctx.host.instantiate(asset, warnings) ?? fail(warnings[0] ?? `${asset.path ?? asset.name} can't be placed`);
    if (typeof input.name === 'string' && input.name) obj.name = input.name;
    applyTRS(obj, input);
    ctx.changes.insert(parent, obj);
    const out: Json = { placed: brief(obj), kind: asset.kind };
    const size = sizeOf(obj);
    if (size) out.size = size;
    if (warnings.length) out.warnings = warnings;
    return { ...json(out), select: [obj] };
  },
};

const createPrefab: AgentTool = {
  name: 'create_prefab',
  description:
    'Saves an object with its children, components and behaviours as a prefab: an asset to place many times (create_objects or place_asset with its ' +
    "name) and to spawn from scripts (this.scene.instantiate('Name')). The object becomes an instance of it, with a new id. Finish the " +
    'object first: later changes to an instance stay on that instance until apply_prefab. Saving an instance makes a variant of its prefab. Undo turns the ' +
    'object back, but the prefab stays in the project.',
  input: object({ object: OBJECT, name: string("The prefab's name (default: the object's)") }, ['object']),
  mutates: true,
  scoped: true,
  async run(input, ctx) {
    const obj = target(ctx, input.object);
    const parent = obj.parent!;
    const warnings: string[] = [];
    const asset = await ctx.host.createPrefab(String(input.name ?? '').trim() || obj.name, obj, warnings, ctx.changes);
    const instance = ctx.host.instantiate(asset, warnings) ?? fail(warnings[0] ?? `${asset.name} can't be placed`);
    instance.name = obj.name;
    instance.transform.copyFrom(obj.transform.snapshot());
    const index = parent.children.indexOf(obj);
    ctx.changes.remove(obj);
    ctx.changes.insert(parent, instance, index);
    return { ...json({ prefab: asset.name, path: asset.path, instance: brief(instance), ...(warnings.length ? { warnings } : {}) }), select: [instance] };
  },
};

const applyPrefab: AgentTool = {
  name: 'apply_prefab',
  description:
    'Saves the changes made to one instance into its prefab, so every other instance gets them (except where one has changes of its own), in ' +
    'every scene, and so do the ones scripts spawn. To change all enemies of a prefab: change one (set_…, add_behaviour, new children), then ' +
    "apply it. The instance's own name, position and rotation stay its own; its scale goes to the prefab and to this scene's instances that had " +
    "the prefab's scale. The instances are rebuilt, so their ids change.",
  input: object({ object: string('An instance of the prefab (or an object in it), by path or #id') }, ['object']),
  mutates: true,
  scoped: true,
  async run(input, ctx) {
    const { scene, resources } = ctx.host;
    const named = target(ctx, input.object);
    let obj: GameObject | null = named;
    while (obj && !obj.prefab) obj = obj.parent;
    if (!obj?.prefab) return fail(`${objectRef(named)} isn't an instance of a prefab: make one of it with create_prefab`);
    for (let p = obj.parent; p; p = p.parent) {
      if (p.prefab) fail(`${objectRef(obj)} is inside ${objectRef(p)}, an instance of another prefab: apply ${objectRef(p)}, which keeps the change in its prefab`);
    }
    const id = obj.prefab;
    const name = ctx.host.assetName(id) ?? id;
    const before = resources.prefab(id) ?? fail(`The prefab of ${objectRef(obj)} is missing`);
    const warnings: string[] = [];
    const data = prefabFromObject(obj, resources, warnings, id);
    // Where the instance stands and what it's called say nothing about the others, or about where new ones appear.
    data.root.name = before.root.name;
    data.root.position = [...before.root.position];
    data.root.rotation = [...before.root.rotation];
    const captured = captureInstances(scene, resources, obj).filter((c) => c.uses.has(id));
    await ctx.host.writePrefab(id, data, ctx.changes);
    let applied = obj;
    for (const c of captured) {
      // An instance always saves its scale: one that had the prefab's follows it.
      if (c.obj.prefab === id && c.data.scale.every((v, i) => v === before.root.scale[i])) c.data.scale = [...data.root.scale];
      const fresh = deserializeObject(c.data, scene, resources, warnings);
      const parent = c.obj.parent!;
      const index = parent.children.indexOf(c.obj);
      ctx.changes.remove(c.obj);
      ctx.changes.insert(parent, fresh, index);
      if (c.obj === obj) applied = fresh;
    }
    return {
      ...json({ prefab: name, instance: brief(applied), instancesUpdated: captured.length, ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}) }),
      select: [applied],
    };
  },
};

const deleteObjects: AgentTool = {
  name: 'delete_objects',
  description: 'Deletes objects with everything under them. The editor asks the user first.',
  input: object({ objects: array(OBJECT, 'The objects to delete', 1, 200) }, ['objects']),
  mutates: true,
  scoped: true,
  confirm(input, host) {
    const refs = input.objects as string[];
    const found = refs.map((r) => findObject(host.scene, r)).filter((o): o is GameObject => typeof o !== 'string');
    if (!found.length) return null;
    const roots = topMost(found);
    let count = 0;
    for (const r of roots) r.traverse(() => void count++);
    const names = roots.slice(0, 6).map((o) => o.name).join(', ');
    return `Delete ${roots.length === 1 ? `"${roots[0].name}"` : `${roots.length} objects (${names}${roots.length > 6 ? ', …' : ''})`}${count > roots.length ? `, ${count} objects in all with their children` : ''}?`;
  },
  run(input, ctx) {
    const roots = topMost((input.objects as string[]).map((r) => target(ctx, r)));
    const deleted = roots.map(objectRef);
    for (const o of roots) ctx.changes.remove(o);
    return json({ deleted });
  },
};

const duplicateObjects: AgentTool = {
  name: 'duplicate_objects',
  description: 'Copies objects (with their children and components), each placed right after its original and moved by offset (local).',
  input: object({ objects: array(OBJECT, 'The objects to copy', 1, 100), offset: VEC3('Added to each copy’s local position') }, ['objects']),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const roots = topMost((input.objects as string[]).map((r) => target(ctx, r)));
    const copies: GameObject[] = [];
    for (const o of roots) {
      const parent = o.parent!;
      const copy = o.clone();
      copy.name = uniqueName(o.name, parent.children);
      if (input.offset) copy.transform.position = vec3.add(copy.transform.position, input.offset as Vec3);
      ctx.changes.insert(parent, copy, parent.children.indexOf(o) + 1);
      copies.push(copy);
    }
    return { ...json({ copies: copies.map(brief) }), select: copies };
  },
};

const updateObject: AgentTool = {
  name: 'update_object',
  description:
    'Renames an object, shows or hides it (inactive objects are not drawn and their components do not run), sets whether its mesh casts ' +
    'shadows and draws levels of detail, or moves it under another parent (keeping where it is in the world unless keepWorld is false).',
  input: object(
    {
      object: OBJECT,
      name: string('New name'),
      active: boolean('Shown and running'),
      castShadows: boolean('Its mesh casts shadows'),
      lod: boolean('Its mesh draws simplified levels of detail as it gets small on screen (not skinned or morphing meshes)'),
      parent: string("New parent (path or #id); '' moves it to the top level"),
      keepWorld: boolean('Keep its world transform when reparenting (default true)'),
      index: integer('Its place among the parent’s children (0 = first)', 0),
    },
    ['object'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    const c = ctx.changes;
    if (typeof input.name === 'string') c.set(o, 'name', input.name || fail('The name must not be empty'));
    if (typeof input.active === 'boolean') c.custom(...toggle(o, input.active));
    if (typeof input.castShadows === 'boolean') c.set(o, 'castShadows', input.castShadows);
    if (typeof input.lod === 'boolean') {
      const renderer = o.getComponent(MeshRenderer);
      if (!renderer?.mesh) return fail(`${objectRef(o)} has no mesh to draw levels of detail of`);
      c.set(renderer, 'lod', input.lod);
    }
    if (input.parent !== undefined || input.index !== undefined) {
      const parent = input.parent !== undefined ? parentOf(ctx, input.parent) : o.parent!;
      if (parent === o || o.isAncestorOf(parent)) fail(`${objectRef(o)} can't be moved under itself`);
      c.reparent(o, parent, input.keepWorld !== false, input.index as number | undefined);
    }
    return json({ updated: brief(o), active: o.activeSelf, parent: o.parent?.parent ? objectRef(o.parent) : null });
  },
};

/** Sets an object's active flag, returning apply/revert for ChangeSet.custom. */
function toggle(o: GameObject, active: boolean): [() => void, () => void] {
  const before = o.activeSelf;
  o.setActive(active);
  return [() => o.setActive(active), () => o.setActive(before)];
}

const setTransform: AgentTool = {
  name: 'set_transform',
  description:
    'Moves, rotates or scales an object. Rotations are Euler degrees XYZ. space local (default) is relative to the parent; world sets ' +
    'the world position and rotation (scale is always local). lookAt turns the object so its -Z axis faces a world point: lights and ' +
    'cameras shine and look along -Z.',
  input: object(
    {
      object: OBJECT,
      position: VEC3('Position'),
      rotation: VEC3('Rotation, Euler degrees XYZ'),
      scale: VEC3('Local scale'),
      space: string('local (default) or world', ['local', 'world']),
      lookAt: VEC3('A world point to face (after moving)'),
    },
    ['object'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    const world = input.space === 'world';
    if (input.rotation && input.lookAt) fail('Give rotation or lookAt, not both');
    editTransform(ctx, o, () => {
      const t = o.transform;
      if (input.position) {
        if (world) o.setWorldPosition([...(input.position as Vec3)] as Vec3);
        else t.position = [...(input.position as Vec3)] as Vec3;
      }
      if (input.rotation) {
        const q: Quat = quat.fromEulerDeg(...(input.rotation as [number, number, number]));
        if (world) o.setWorldRotation(q);
        else t.rotation = q;
      }
      if (input.scale) t.scale = [...(input.scale as Vec3)] as Vec3;
      if (input.lookAt) t.lookAt(input.lookAt as Vec3);
    });
    const t = o.transform;
    return json({
      ref: objectRef(o),
      position: t.position.map(round),
      rotation: quat.toEulerDeg(t.rotation).map(round),
      scale: t.scale.map(round),
      worldPosition: o.worldPosition().map(round),
    });
  },
};

const setMesh: AgentTool = {
  name: 'set_mesh',
  description:
    'Gives an object a mesh: a primitive (' + PRIMITIVE_HELP + ') or a mesh of an imported model asset (asset + index). An object without ' +
    'a material gets a gray one. Remove a mesh with remove_component.',
  input: object(
    {
      object: OBJECT,
      primitive: string('A primitive mesh', PRIMITIVES),
      asset: string('A model asset (path, name or id)'),
      index: integer('Which mesh of the model (0 = first)', 0),
    },
    ['object'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    if (!!input.primitive === !!input.asset) fail('Give either primitive or asset');
    let mesh: Mesh;
    if (input.primitive) mesh = getPrimitive(input.primitive as PrimitiveKind);
    else {
      const asset = findAsset(ctx.host, String(input.asset), ['model']);
      const index = (input.index as number | undefined) ?? 0;
      mesh = ctx.host.mesh(asset.id, index) ?? fail(`${asset.path ?? asset.name} has no mesh ${index} (or didn't load)`);
    }
    ctx.changes.set(o, 'mesh', mesh);
    if (!o.material) ctx.changes.set(o, 'material', new Material(`${o.name} material`, { baseColor: [0.8, 0.8, 0.8, 1], roughness: 0.5 }));
    return json({ ref: objectRef(o), mesh: mesh.ref && 'primitive' in mesh.ref ? mesh.ref.primitive : mesh.name, size: sizeOf(o) });
  },
};

// ---- components

/** set_material, set_light…: adds the component when the object has none, then sets the given fields. */
function componentTool(spec: ComponentSpec): AgentTool {
  return {
    name: spec.tool,
    description: `${spec.title}: adds one to the object if it has none, then sets the given fields (others keep their values). ${spec.description}`,
    input: object({ object: OBJECT, ...fieldsSchema(spec.fields) }, ['object']),
    mutates: true,
    scoped: true,
    run(input, ctx) {
      const o = target(ctx, input.object);
      const values = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'object'));
      let c = spec.get(o) as Record<string, unknown> | null;
      const added = !c;
      if (!c) {
        c = spec.create(o, values) as Record<string, unknown>;
        if (spec.key === 'material') ctx.changes.set(o, 'material', c as unknown as Material);
        else ctx.changes.attach(o, c as unknown as Component);
      }
      for (const field of spec.fields) {
        if (values[field.key] !== undefined) setField(ctx, c, field, values[field.key]);
      }
      if (c instanceof Shape2D && c.points.length % 2) fail('points needs an x and a y for every point (an even count)');
      const notes = componentNotes(spec, o, ctx.host.scene);
      const fields: Json = {};
      for (const field of spec.fields) if (!field.extra) fields[field.key] = Array.isArray(c[field.key]) ? (c[field.key] as number[]).map(round) : c[field.key];
      return json({ ref: objectRef(o), [added ? 'added' : 'updated']: spec.key, fields, ...(notes.length ? { notes } : {}) });
    },
  };
}

function setField(ctx: ToolContext, c: Record<string, unknown>, field: FieldSpec, value: unknown): void {
  switch (field.kind) {
    case 'texture':
      ctx.changes.set(c, field.key, textureOf(ctx, String(value)));
      return;
    case 'sound':
      ctx.changes.set(c, field.key, soundOf(ctx, String(value)));
      return;
    default:
      ctx.changes.set(c, field.key, Array.isArray(value) ? [...value] : value);
  }
}

function componentNotes(spec: ComponentSpec, o: GameObject, scene: Scene): string[] {
  const notes: string[] = [];
  if (spec.key === 'material') {
    if (!o.mesh) notes.push(`${o.name} has no mesh, so the material isn't drawn (add one with set_mesh)`);
    const m = o.material;
    let shared = 0;
    scene.traverse((x) => void (x !== o && x.material === m && shared++));
    if (shared) notes.push(`this material is shared with ${shared} other object${shared > 1 ? 's' : ''}, which changed too`);
  }
  if (spec.key === 'rigidBody' && o.rigidBody && ['convex', 'mesh'].includes(o.rigidBody.shape) && !o.mesh) notes.push('convex and mesh colliders need a mesh');
  if (spec.key === 'joint' && !o.rigidBody) notes.push('a joint needs a rigid body on this object (set_rigid_body)');
  if (spec.key === 'light' && o.light?.type === 'directional' && o.light.castShadows) {
    let first: GameObject | null = null;
    scene.traverse((x) => void (!first && x.light?.type === 'directional' && x.light.castShadows && (first = x)));
    if (first && first !== o) notes.push(`only the first shadow-casting directional light (${objectRef(first)}) casts shadows`);
  }
  return notes;
}

const removeComponent: AgentTool = {
  name: 'remove_component',
  description: 'Removes a component from an object: its mesh, material, light, camera, rigid body, joint, character controller, water volume, 2D shape or text, audio source or animator.',
  input: object({ object: OBJECT, component: string('Which one', COMPONENT_KEYS) }, ['object', 'component']),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    const key = String(input.component);
    if (key === 'mesh') {
      if (!o.mesh) fail(`${objectRef(o)} has no mesh`);
      ctx.changes.set(o, 'mesh', null);
    } else if (key === 'material') {
      if (!o.material) fail(`${objectRef(o)} has no material`);
      ctx.changes.set(o, 'material', null);
    } else {
      const spec = COMPONENTS.find((c) => c.key === key)!;
      const c = spec.get(o) ?? fail(`${objectRef(o)} has no ${key}`);
      ctx.changes.detach(o, c as unknown as Component);
    }
    return json({ ref: objectRef(o), removed: key });
  },
};

// ---- behaviours and scripts

function findBehaviour(o: GameObject, type: string, index = 0): Behaviour {
  const all = o.behaviours.filter((b) => b.typeName === type);
  if (!all.length) fail(`${objectRef(o)} has no ${type}. It has: ${o.behaviours.map((b) => b.typeName).join(', ') || 'no behaviours'}`);
  return all[index] ?? fail(`${objectRef(o)} has ${all.length} ${type}${all.length > 1 ? 's' : ''}; index ${index} is out of range`);
}

function setParams(ctx: ToolContext, b: Behaviour, params: { name: string; value: number }[] | undefined): void {
  if (!params) return;
  const names = b.paramNames();
  for (const { name, value } of params) {
    if (!names.includes(name)) {
      fail(`${b.typeName} has no parameter "${name}". ${names.length ? `Its parameters: ${names.join(', ')}` : 'It has no number parameters (public number fields of the class)'}.`);
    }
    const before = b.getParam(name);
    b.setParam(name, value);
    ctx.changes.custom(() => b.setParam(name, value), () => {
      if (before !== undefined) b.setParam(name, before);
    });
  }
}

const addBehaviour: AgentTool = {
  name: 'add_behaviour',
  description:
    'Attaches a behaviour to an object: a script of the project (by name) or a built-in one (' + Object.keys(BEHAVIOURS).join(', ') + '). ' +
    'Behaviours run while the game plays. params sets its number parameters (a script’s public number fields).',
  input: object({ object: OBJECT, behaviour: string('Script or built-in behaviour name'), params: PARAMS, enabled: boolean('Enabled (default true)') }, ['object', 'behaviour']),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    const name = String(input.behaviour);
    const lib = ctx.host.scene.scripts;
    const asset = lib.get(name);
    let b: Behaviour;
    if (asset && !asset.ctor && asset.exports) return fail(`"${name}" is a module (it has no default export), not a behaviour to attach.`);
    if (asset) b = asset.create();
    else if (name in BEHAVIOURS) b = createBehaviour(name);
    else {
      return fail(
        `There's no script or built-in behaviour "${name}". Scripts: ${lib.scripts.map((s) => s.name).join(', ') || 'none'}; built-in: ${Object.keys(BEHAVIOURS).join(', ')}. Write a script with write_script first.`,
      );
    }
    if (input.enabled === false) b.enabled = false;
    ctx.changes.attach(o, b);
    setParams(ctx, b, input.params as { name: string; value: number }[] | undefined);
    return json({ ref: objectRef(o), added: describeBehaviour(b) });
  },
};

const updateBehaviour: AgentTool = {
  name: 'update_behaviour',
  description: "Changes a behaviour's number parameters or enables/disables it. index picks one when the object has several of that type.",
  input: object(
    { object: OBJECT, behaviour: string('Script or built-in behaviour name'), index: integer('Which one of that type (0 = first)', 0), params: PARAMS, enabled: boolean('Enabled') },
    ['object', 'behaviour'],
  ),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    const b = findBehaviour(o, String(input.behaviour), input.index as number | undefined);
    if (typeof input.enabled === 'boolean') ctx.changes.set(b, 'enabled', input.enabled);
    setParams(ctx, b, input.params as { name: string; value: number }[] | undefined);
    return json({ ref: objectRef(o), updated: describeBehaviour(b) });
  },
};

const removeBehaviour: AgentTool = {
  name: 'remove_behaviour',
  description: 'Detaches a behaviour or script from an object.',
  input: object({ object: OBJECT, behaviour: string('Script or built-in behaviour name'), index: integer('Which one of that type (0 = first)', 0) }, ['object', 'behaviour']),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const o = target(ctx, input.object);
    const b = findBehaviour(o, String(input.behaviour), input.index as number | undefined);
    ctx.changes.detach(o, b);
    return json({ ref: objectRef(o), removed: b.typeName });
  },
};

const SCRIPT_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

const writeScript: AgentTool = {
  name: 'write_script',
  description:
    'Creates or replaces a script (TypeScript) and compiles it. A script is one class: `import { Script, input, vec3 } from \'messier\'; ' +
    'export default class Name extends Script { speed = 2; update(dt: number, time: number) { … } }`. Public number fields are parameters ' +
    'set per object (add_behaviour params). Hooks: awake, start, update(dt, time), fixedUpdate(dt), lateUpdate(dt), onEnable, onDisable, ' +
    'onDestroy, onCollisionEnter/Exit(collision), onTriggerEnter/Exit(other). this.object is the object; this.scene, this.find(name). ' +
    'Imports come from \'messier\' and from other scripts by file name (\'./Name\'). Source that does not compile is not kept: the errors come back, fix them and write again.',
  input: object({ name: string('Script name: a class name such as PlayerController'), source: string('The whole TypeScript file') }, ['name', 'source']),
  mutates: true,
  scoped: false,
  async run(input, ctx) {
    const name = String(input.name);
    if (!SCRIPT_NAME.test(name)) fail('A script name is letters, digits and underscores, starting with a letter (it becomes the file name)');
    const r = await ctx.host.writeScript(name, String(input.source), ctx.changes);
    const out = { script: name, created: r.created, compiled: !r.rolledBack, ...(r.problems.length ? { problems: r.problems } : {}) };
    if (r.rolledBack) return { text: `The script did not compile, so it was not ${r.created ? 'created' : 'changed'}. ${JSON.stringify(out)}`, isError: true };
    return json(out);
  },
};

const deleteScript: AgentTool = {
  name: 'delete_script',
  description: 'Deletes a script and detaches it from the objects that use it. The editor asks the user first.',
  input: object({ name: string('The script name') }, ['name']),
  mutates: true,
  scoped: false,
  confirm(input, host) {
    const asset = host.scene.scripts.get(String(input.name));
    if (!asset) return null;
    let uses = 0;
    host.scene.traverse((o) => void (uses += o.behaviours.filter((b) => b instanceof Script && b.asset === asset).length));
    return `Delete the script ${asset.name}.ts${uses ? ` (used by ${uses} object${uses > 1 ? 's' : ''} in this scene)` : ''}?`;
  },
  async run(input, ctx) {
    const name = String(input.name);
    if (!ctx.host.scene.scripts.get(name)) fail(`There's no script "${name}"`);
    const notes = await ctx.host.deleteScript(name, ctx.changes);
    return json({ deleted: name, ...(notes.length ? { notes } : {}) });
  },
};

// ---- the scene

const setSceneSettings: AgentTool = {
  name: 'set_scene_settings',
  description:
    'Changes the scene environment: ambient light, background, exposure, shadows, the sky (a flat color, a gradient that also lights the ' +
    'scene, or a panorama image), post-processing (antialiasing, bloom), fog and gravity.',
  input: object({
    ...fieldsSchema(SCENE_FIELDS),
    sky: object(fieldsSchema(SKY_SPEC), [], 'Sky settings'),
    post: object(fieldsSchema(POST_SPEC), [], 'Post-processing settings'),
    fog: object(fieldsSchema(FOG_SPEC), [], 'Distance and height fog'),
    gravity: VEC3('Gravity in m/s² (default [0, -9.81, 0])'),
  }),
  mutates: true,
  scoped: true,
  run(input, ctx) {
    const scene = ctx.host.scene;
    const c = ctx.changes;
    const s = scene as unknown as Record<string, unknown>;
    for (const f of SCENE_FIELDS) if (input[f.key] !== undefined) c.set(s, f.key, input[f.key]);
    const sky = input.sky as Json | undefined;
    if (sky) {
      for (const f of SKY_SPEC) {
        if (sky[f.key] === undefined) continue;
        if (f.kind === 'texture') c.set(scene.sky, 'texture', textureOf(ctx, String(sky[f.key])));
        else c.set(scene.sky as unknown as Record<string, unknown>, f.key, sky[f.key]);
      }
    }
    const post = input.post as Json | undefined;
    if (post) for (const f of POST_SPEC) if (post[f.key] !== undefined) c.set(scene.post as unknown as Record<string, unknown>, f.key, post[f.key]);
    const fog = input.fog as Json | undefined;
    if (fog) for (const f of FOG_SPEC) if (fog[f.key] !== undefined) c.set(scene.fog as unknown as Record<string, unknown>, f.key, fog[f.key]);
    if (input.gravity) c.set(scene.physics, 'gravity', [...(input.gravity as Vec3)] as Vec3);
    const notes: string[] = [];
    if (scene.sky.mode === 'image' && !scene.sky.texture) notes.push('the sky mode is image but it has no texture, so it shows the gradient');
    return json({ updated: Object.keys(input), ...(notes.length ? { notes } : {}) });
  },
};

/** The tools every host has, in the order they're offered. */
export const SCENE_TOOLS: readonly AgentTool[] = [
  getScene,
  getObjects,
  findObjectsTool,
  listAssets,
  readScript,
  createObject,
  createObjects,
  createPrefab,
  applyPrefab,
  placeAsset,
  duplicateObjects,
  deleteObjects,
  updateObject,
  setTransform,
  setMesh,
  ...COMPONENTS.map(componentTool),
  removeComponent,
  addBehaviour,
  updateBehaviour,
  removeBehaviour,
  writeScript,
  deleteScript,
  setSceneSettings,
  ...INPUT_TOOLS,
  ...AUDIO_TOOLS,
  ...LAYER_TOOLS,
  ...QUALITY_TOOLS,
  ...NAVIGATION_TOOLS,
  ...ANIMATION_TOOLS,
];
