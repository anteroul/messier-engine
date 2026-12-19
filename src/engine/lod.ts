import { Mesh } from './mesh';
import { MeshRenderer } from './meshRenderer';
import type { GameObject } from './scene';
import { compactMesh, simplifyLevels } from './simplify';

// Levels of detail: coarser copies of a mesh (simplify.ts) drawn in its place as it gets small on screen. A chain is
// built while the scene loads (prepareLods()), or else the first time a renderer with `lod` on draws the mesh, and
// shared by every renderer of it; it isn't saved, since the simplifier is deterministic.

/** Coarser levels a chain can have, each about half the triangles of the one before. */
export const LOD_LEVELS = 3;
/** Meshes with fewer triangles than this get no chain: there's nothing worth saving. */
export const LOD_MIN_TRIANGLES = 64;
/**
 * The screen size where level 1 takes over: the bounding sphere's radius over the distance, times the projection's
 * cot(fov / 2), roughly the share of half the screen's height it covers. Each further level at half of that.
 */
export const LOD_SCREEN_SIZE = 0.25;

const chains = new WeakMap<Mesh, readonly Mesh[]>();

/**
 * The mesh's coarser levels, built on first use: up to LOD_LEVELS, each kept only when it has at most three quarters
 * of the triangles of the level before (a cube, all hard edges, gets none). Skinned and morphing meshes get none:
 * their per-vertex weights would have to follow the collapses.
 */
export function meshLods(mesh: Mesh): readonly Mesh[] {
  let chain = chains.get(mesh);
  if (chain) return chain;
  const levels: Mesh[] = [];
  if (!mesh.skin && !mesh.morph && mesh.triangleCount >= LOD_MIN_TRIANGLES) {
    const targets = Array.from({ length: LOD_LEVELS }, (_, i) => Math.floor(mesh.triangleCount / 2 ** (i + 1)));
    let previous = mesh.triangleCount;
    for (const [i, r] of simplifyLevels(mesh.vertices, mesh.indices, targets).entries()) {
      const count = r.indices.length / 3;
      if (count > previous * 0.75 || count === 0) break;
      const c = compactMesh(mesh.vertices, r.indices);
      const level = new Mesh(`${mesh.name} LOD${i + 1}`, c.vertices, c.indices);
      // Culled and placed by the base mesh's box, so a level never pops out of view before the base would.
      level.boundsMin = [...mesh.boundsMin];
      level.boundsMax = [...mesh.boundsMax];
      levels.push(level);
      previous = count;
    }
  }
  chain = levels;
  chains.set(mesh, chain);
  return chain;
}

/**
 * The level (0: the mesh itself) for a screen size (see LOD_SCREEN_SIZE), given the level drawn last: it only moves
 * once the size is a tenth of a level past the boundary, so an object sitting on one doesn't flicker.
 */
export function lodLevel(screenSize: number, levels: number, current: number): number {
  if (levels <= 0 || !(screenSize > 0)) return Math.min(current, levels);
  // Continuous level: 0 above LOD_SCREEN_SIZE, then one more each halving.
  const x = Math.max(0, Math.log2(LOD_SCREEN_SIZE / screenSize) + 1);
  const wanted = Math.min(levels, Math.floor(x));
  if (wanted > current && x < current + 1 + 0.1) return Math.min(current, levels);
  if (wanted < current && x > current - 0.1) return Math.min(current, levels);
  return wanted;
}

/**
 * Builds the chains of every mesh under `root` whose renderer has `lod` on (active or not: a pool object turned on
 * later shouldn't stop a frame), so the first frame that draws them doesn't stop for it. Scene loads call it
 * (ProjectResources.instantiate(), the editor after it opens a scene). It yields between meshes, so a loading bar keeps
 * moving.
 */
export async function prepareLods(root: GameObject): Promise<void> {
  const meshes = new Set<Mesh>();
  root.traverse((o) => {
    for (const c of o.components) if (c instanceof MeshRenderer && c.lod && c.mesh && !chains.has(c.mesh)) meshes.add(c.mesh);
  });
  let first = true;
  for (const mesh of meshes) {
    if (!first) await new Promise((r) => setTimeout(r, 0));
    first = false;
    meshLods(mesh);
  }
}
