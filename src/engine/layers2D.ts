import { Transform } from './transform';

// 2D layers: a project's named, ordered draw layers for 2D (backgrounds, the game's sprites, effects, the HUD…). A 2D
// renderer draws in the layer its `layer` names, over every lower layer, and within one layer by `order`, then by the
// hierarchy. A project keeps its list in project.json ("layers2D", left out while it's the default one); the hosts
// (the editor, the player, `messier run`, the CLI session) hand it to setLayers2D() when they load a project.

/** The layer 2D renderers start in. Every list has it, since it's the field's default. */
export const DEFAULT_LAYER_2D = 'Default';

/** The layers of a project that hasn't set its own, bottom to top. */
export const DEFAULT_LAYERS_2D: readonly string[] = ['Background', DEFAULT_LAYER_2D, 'Foreground', 'UI'];

let current: readonly string[] = DEFAULT_LAYERS_2D;
let indices = new Map(current.map((n, i) => [n, i]));

/**
 * The list as a project may keep it: names trimmed, empty ones and repeats dropped, and 'Default' put first when it's
 * missing. Problems are pushed to `warnings` when given.
 */
export function normalizeLayers2D(names: readonly unknown[], warnings?: string[]): string[] {
  const out: string[] = [];
  for (const raw of names) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) warnings?.push('project.json: skipped a 2D layer without a name');
    else if (out.includes(name)) warnings?.push(`project.json: the 2D layer "${name}" is listed twice; the first one is used`);
    else out.push(name);
  }
  if (!out.includes(DEFAULT_LAYER_2D)) out.unshift(DEFAULT_LAYER_2D);
  return out;
}

/** Reads the "layers2D" part of project.json (missing: the default list). */
export function readLayers2D(json: unknown, warnings: string[] = []): string[] {
  if (json === undefined || json === null) return [...DEFAULT_LAYERS_2D];
  if (!Array.isArray(json)) {
    warnings.push('project.json: "layers2D" should be a list of layer names, bottom to top');
    return [...DEFAULT_LAYERS_2D];
  }
  return normalizeLayers2D(json, warnings);
}

/** The project's layers for project.json: left out while they're the default ones. */
export function layers2DJSON(names: readonly string[]): string[] | undefined {
  return sameLayers(names, DEFAULT_LAYERS_2D) ? undefined : [...names];
}

export function sameLayers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

/** What's wrong with a new layer name in `names` (for the editor and agents), or null. */
export function layerNameProblem(name: string, names: readonly string[]): string | null {
  if (!name.trim()) return 'A layer needs a name';
  if (name !== name.trim()) return `"${name}" starts or ends with a space`;
  if (names.includes(name)) return `There's already a layer called "${name}"`;
  return null;
}

/** Makes `names` (bottom to top) the layers 2D renderers sort by; an empty list means the default ones. */
export function setLayers2D(names: readonly string[]): void {
  current = names.length ? normalizeLayers2D(names) : DEFAULT_LAYERS_2D;
  indices = new Map(current.map((n, i) => [n, i]));
}

/** The layers in use, bottom to top. */
export function layers2D(): readonly string[] {
  return current;
}

/** Where a layer is in the list, bottom first. A name that isn't listed draws in the 'Default' layer. */
export function layer2DIndex(name: string): number {
  return indices.get(name) ?? indices.get(DEFAULT_LAYER_2D)!;
}

let rankVersion = -1;
const ranks = new Map<Transform, number>();

/**
 * A transform's place in a depth-first walk of its hierarchy: parents before their children, siblings in order. Only
 * comparable within one hierarchy (a scene). Numbered again after any change of parent or sibling order.
 */
export function hierarchyRank(t: Transform): number {
  if (rankVersion !== Transform._hierarchyVersion) {
    rankVersion = Transform._hierarchyVersion;
    ranks.clear();
  }
  let rank = ranks.get(t);
  if (rank === undefined) {
    let n = 0;
    const stack: Transform[] = [t.root];
    while (stack.length) {
      const x = stack.pop()!;
      ranks.set(x, n++);
      const c = x.children;
      for (let i = c.length - 1; i >= 0; i--) stack.push(c[i]);
    }
    rank = ranks.get(t)!;
  }
  return rank;
}

/**
 * Renames the 2D layer `from` to `to` in saved scene or prefab data, in place: renderers' `layer` fields and prefab
 * overrides of them (`<component>.layer`). Returns how many it changed. Physics layers are numbers, so they're safe.
 */
export function renameLayer2DInData(data: unknown, from: string, to: string): number {
  let n = 0;
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) visit(x);
    } else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const [k, x] of Object.entries(o)) {
        if ((k === 'layer' || k.endsWith('.layer')) && x === from) {
          o[k] = to;
          n++;
        } else if (x && typeof x === 'object') visit(x);
      }
    }
  };
  visit(data);
  return n;
}
