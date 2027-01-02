import type { Behaviour } from '../engine/behaviours';
import { quat, type Vec3 } from '../engine/math';
import { AudioSource } from '../engine/audioSource';
import { MeshRenderer } from '../engine/meshRenderer';
import { Animator } from '../engine/animator';
import { Image2D, Shape2D, Text2D } from '../engine/shapes2d';
import { Script } from '../engine/scripting';
import type { GameObject, Scene } from '../engine/scene';
import type { ResourceRef } from '../engine/mesh';
import { COMPONENTS, FOG_SPEC, POST_SPEC, SCENE_FIELDS, SKY_SPEC } from './fields';

// How agents see a scene: objects are addressed by path (child names from the top level, `Player/Body`; `Cube[1]` is
// the second sibling named Cube) or by id (`#12`, stable while the scene stays loaded), and described as plain JSON
// with numbers rounded, so results stay small and readable.

/** Names an asset by id (for meshes and textures that come from imported files). */
export type AssetNamer = (id: string) => string | null;

/** What a tool call acts on, from its input, to show people: an object, a name or a list of either. */
export function inputTarget(input: Record<string, unknown>): string | undefined {
  const list = Array.isArray(input.objects) ? input.objects.map((o: unknown) => (typeof o === 'string' ? o : String((o as { name?: unknown } | null)?.name ?? ''))).join(', ') : undefined;
  return [input.object, input.name, input.asset, list].find((v): v is string => typeof v === 'string' && v !== '');
}

/** The path of `obj` from the scene's top level, or `#id` when names can't spell it (a '/' in a name). */
export function objectRef(obj: GameObject): string {
  const parts: string[] = [];
  for (let o: GameObject | null = obj; o?.parent; o = o.parent) {
    if (o.name.includes('/') || !o.name) return `#${obj.id}`;
    const same = o.parent.children.filter((c) => c.name === o!.name);
    parts.unshift(same.length > 1 ? `${o.name}[${same.indexOf(o)}]` : o.name);
  }
  return parts.join('/');
}

/**
 * Finds an object by path, `#id`, or (when nothing has that path) a name only one object in the scene has. Returns an
 * error message for the model when there's no such object.
 */
export function findObject(scene: Scene, ref: string): GameObject | string {
  const r = ref.trim();
  if (!r) return 'No object given';
  const id = /^#(\d+)$/.exec(r);
  if (id) {
    const found = scene.find((o) => o.id === Number(id[1]));
    return found ?? `There's no object #${id[1]} in the scene (ids change when the scene reloads; look it up again with get_scene)`;
  }
  const byPath = resolvePath(scene.root, r);
  if (Array.isArray(byPath)) return `${byPath.length} objects match "${r}": ${byPath.slice(0, 8).map(objectRef).join(', ')}. Use one of these paths.`;
  if (byPath) return byPath;
  const named: GameObject[] = [];
  scene.traverse((o) => void (o.name === r && named.push(o)));
  if (named.length === 1) return named[0];
  if (named.length > 1) return `${named.length} objects are named "${r}": ${named.slice(0, 8).map(objectRef).join(', ')}. Use one of these paths.`;
  const top = scene.root.children.slice(0, 20).map((o) => objectRef(o));
  return `There's no object "${r}". ${top.length ? `Top-level objects: ${top.join(', ')}${scene.root.children.length > 20 ? ', …' : ''}.` : 'The scene is empty.'} Use get_scene or find_objects.`;
}

/** The object at `path`, null when there's none, or the candidates when a step names several siblings. */
function resolvePath(root: GameObject, path: string): GameObject | GameObject[] | null {
  let o: GameObject = root;
  for (const segment of path.split('/')) {
    if (!segment) continue;
    const named = o.children.filter((c) => c.name === segment);
    if (named.length > 1) return named;
    let next: GameObject | undefined = named[0];
    const indexed = /^(.*)\[(\d+)\]$/.exec(segment);
    if (indexed && !next) next = o.children.filter((c) => c.name === indexed[1])[Number(indexed[2])];
    if (!next) return null;
    o = next;
  }
  return o === root ? null : o;
}

/** Rounds for display: 4 decimals, no -0. */
export function round(v: number): number {
  const r = Math.round(v * 1e4) / 1e4;
  return r === 0 ? 0 : r;
}

const roundAll = (v: readonly number[]) => v.map(round);

function plain(v: unknown): unknown {
  if (typeof v === 'number') return round(v);
  if (Array.isArray(v)) return v.map(plain);
  return v;
}

function refName(ref: ResourceRef | null | undefined, assetName: AssetNamer): string | null {
  if (!ref) return null;
  if ('primitive' in ref) return ref.primitive;
  return `${assetName(ref.asset) ?? ref.asset}#${ref.index}`;
}

/** Short tags for an object's components: `mesh:cube`, `light:spot`, `rigidBody:static`, `script:Player`… */
export function componentTags(o: GameObject, assetName: AssetNamer): string[] {
  const tags: string[] = [];
  if (o.mesh) tags.push(`mesh:${refName(o.mesh.ref, assetName) ?? o.mesh.name}`);
  if (o.material) tags.push('material');
  if (o.light) tags.push(`light:${o.light.type}`);
  if (o.camera) tags.push('camera');
  if (o.rigidBody) tags.push(`rigidBody:${o.rigidBody.type}${o.rigidBody.isTrigger ? ',trigger' : ''}`);
  for (const spec of COMPONENTS) {
    if (['material', 'light', 'camera', 'rigidBody'].includes(spec.key)) continue;
    const c = spec.get(o);
    if (!c) continue;
    if (c instanceof Shape2D) tags.push(`shape2d:${c.shape}${c.space === 'screen' ? ',screen' : ''}`);
    else if (c instanceof Image2D) tags.push(`image2d${c.space === 'screen' ? ':screen' : ''}`);
    else if (c instanceof Text2D) tags.push(`text2d${c.space === 'screen' ? ':screen' : ''}`);
    else tags.push(spec.key);
  }
  for (const b of o.behaviours) tags.push(b instanceof Script ? `script:${b.typeName}` : b.typeName);
  if (o.prefab) tags.push(`prefab:${assetName(o.prefab) ?? o.prefab}`);
  return tags;
}

export interface OverviewOptions {
  /** List only this object's descendants. */
  under?: GameObject | null;
  /** Levels below the top (or below `under`) to list; deeper objects are counted, not listed. */
  depth?: number;
  limit?: number;
}

/** The scene's settings and its objects, one entry each in hierarchy order (as many as `limit`). */
export function describeScene(scene: Scene, name: string, assetName: AssetNamer, opts: OverviewOptions = {}): Record<string, unknown> {
  const limit = opts.limit ?? 200;
  const maxDepth = opts.depth ?? Infinity;
  const objects: Record<string, unknown>[] = [];
  let total = 0;
  let hidden = 0;
  const visit = (o: GameObject, depth: number) => {
    total++;
    if (depth > maxDepth || objects.length >= limit) hidden++;
    else {
      const entry: Record<string, unknown> = { ref: objectRef(o), id: o.id };
      const tags = componentTags(o, assetName);
      if (tags.length) entry.components = tags;
      entry.position = roundAll(o.transform.position);
      if (!o.activeSelf) entry.active = false;
      if (o.children.length && depth === maxDepth) entry.children = o.children.length;
      objects.push(entry);
    }
    for (const c of o.children) visit(c, depth + 1);
  };
  const tops = opts.under ? opts.under.children : scene.root.children;
  for (const o of tops) visit(o, 0);
  const out: Record<string, unknown> = { scene: name };
  if (!opts.under) out.settings = describeSettings(scene, assetName);
  else out.under = objectRef(opts.under);
  out.objectCount = total;
  out.objects = objects;
  if (hidden) out.notListed = `${hidden} more object${hidden > 1 ? 's' : ''} (deeper or past the limit): use get_scene with under/depth/limit, or find_objects`;
  return out;
}

export function describeSettings(scene: Scene, assetName: AssetNamer): Record<string, unknown> {
  const s = scene as unknown as Record<string, unknown>;
  const settings: Record<string, unknown> = {};
  for (const f of SCENE_FIELDS) settings[f.key] = plain(s[f.key]);
  const sky: Record<string, unknown> = {};
  for (const f of SKY_SPEC) if (!f.extra) sky[f.key] = plain((scene.sky as unknown as Record<string, unknown>)[f.key]);
  if (scene.sky.texture) sky.texture = refName(scene.sky.texture.ref, assetName) ?? scene.sky.texture.name;
  settings.sky = sky;
  const post: Record<string, unknown> = {};
  for (const f of POST_SPEC) post[f.key] = plain((scene.post as unknown as Record<string, unknown>)[f.key]);
  settings.post = post;
  const fog: Record<string, unknown> = {};
  for (const f of FOG_SPEC) fog[f.key] = plain((scene.fog as unknown as Record<string, unknown>)[f.key]);
  settings.fog = fog;
  settings.gravity = roundAll(scene.physics.gravity);
  return settings;
}

/** Everything about one object: transform, every component's fields, behaviours and its children. */
export function describeObject(o: GameObject, assetName: AssetNamer): Record<string, unknown> {
  const t = o.transform;
  const d: Record<string, unknown> = { ref: objectRef(o), id: o.id, name: o.name };
  if (!o.activeSelf) d.active = false;
  else if (!o.activeInHierarchy) d.activeInHierarchy = false;
  d.parent = o.parent && o.parent.parent ? objectRef(o.parent) : null;
  d.position = roundAll(t.position);
  d.rotation = roundAll(quat.toEulerDeg(t.rotation));
  d.scale = roundAll(t.scale);
  const world: Vec3 = o.worldPosition();
  if (o.parent?.parent) d.worldPosition = roundAll(world);
  if (o.mesh) {
    d.mesh = refName(o.mesh.ref, assetName) ?? `${o.mesh.name} (made at runtime)`;
    d.castShadows = o.castShadows;
    if (o.getComponent(MeshRenderer)?.lod) d.lod = true;
  }
  for (const spec of COMPONENTS) {
    const c = spec.get(o) as Record<string, unknown> | null;
    if (!c) continue;
    const fields: Record<string, unknown> = {};
    for (const f of spec.fields) {
      if (!f.extra) fields[f.key] = plain(c[f.key]);
      else if (f.kind === 'texture') {
        const tex = (c as Record<string, { ref: ResourceRef | null; name: string } | null>)[f.key];
        if (tex) fields[f.key] = refName(tex.ref, assetName) ?? tex.name;
      } else if (f.kind === 'numbers') {
        const v = c[f.key] as number[];
        if (v.length) fields[f.key] = roundAll(v);
      } else if (f.kind === 'strings') {
        fields[f.key] = [...(c[f.key] as string[])];
      } else if (f.kind === 'string') {
        if (c[f.key]) fields[f.key] = c[f.key];
      } else if (f.kind === 'sound' && c instanceof AudioSource && c.clip) {
        const ref = c.clip.ref;
        fields.clip = ref && 'asset' in ref ? (assetName(ref.asset) ?? ref.asset) : c.clip.name;
      }
    }
    if ('enabled' in c && c.enabled === false) fields.enabled = false;
    if (c instanceof Animator) fields.clips = c.clips.map((clip) => clip.name);
    d[spec.key] = fields;
  }
  const behaviours = o.behaviours;
  if (behaviours.length) d.behaviours = behaviours.map((b) => describeBehaviour(b));
  if (o.prefab) d.prefab = o.prefabMissing ? `${o.prefab} (missing)` : (assetName(o.prefab) ?? o.prefab);
  if (o.groups.size) d.groups = [...o.groups];
  if (o.children.length) {
    d.children = o.children.slice(0, 50).map(objectRef);
    if (o.children.length > 50) d.moreChildren = o.children.length - 50;
  }
  return d;
}

export function describeBehaviour(b: Behaviour): Record<string, unknown> {
  const out: Record<string, unknown> = b instanceof Script ? { script: b.typeName } : { type: b.typeName };
  if (!b.enabled) out.enabled = false;
  const params: Record<string, number> = {};
  for (const name of b.paramNames()) {
    const v = b.getParam(name);
    if (v !== undefined) params[name] = round(v);
  }
  if (Object.keys(params).length) out.params = params;
  if (b instanceof Script) {
    const asset = b.asset;
    if (b.error) out.error = `${b.error.message}${b.error.line ? ` (line ${b.error.line})` : ''}`;
    else if (asset && !asset.ctor) out.error = `the script doesn't compile${asset.compileError ? `: ${asset.compileError.message}` : ''}`;
  }
  return out;
}

/** Objects whose name contains `name` (case-insensitive) and that have every listed component or behaviour. */
export function findObjects(scene: Scene, query: { name?: string; component?: string; behaviour?: string; limit?: number }, assetName: AssetNamer): Record<string, unknown>[] {
  const needle = query.name?.toLowerCase();
  const out: Record<string, unknown>[] = [];
  const limit = query.limit ?? 100;
  scene.traverse((o) => {
    if (out.length >= limit) return false;
    if (needle && !o.name.toLowerCase().includes(needle)) return;
    if (query.component && !hasComponent(o, query.component)) return;
    if (query.behaviour && !o.behaviours.some((b) => b.typeName === query.behaviour)) return;
    out.push({ ref: objectRef(o), id: o.id, components: componentTags(o, assetName) });
  });
  return out;
}

export function hasComponent(o: GameObject, key: string): boolean {
  if (key === 'mesh') return !!o.mesh;
  if (key === 'behaviour') return o.behaviours.length > 0;
  return !!COMPONENTS.find((c) => c.key === key)?.get(o);
}

