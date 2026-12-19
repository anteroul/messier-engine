import { check, eq } from './harness';
import { compactMesh, simplifyMesh } from '@root/src/engine/simplify.ts';
import { createCube, createPlane, createSphere, createTorus } from '@root/src/engine/primitives.ts';
import type { Mesh } from '@root/src/engine/mesh.ts';

// The quadric simplifier behind levels of detail: triangle counts, borders and seams kept, no flips, determinism.

const simplify = (m: Mesh, targetTriangles: number, maxError?: number) => simplifyMesh(m.vertices, m.indices, { targetTriangles, maxError });

/** Undirected edges used by exactly one triangle, as position pairs (so a seam's duplicate vertices don't count). */
function borderEdges(vertices: Float32Array, indices: Uint32Array): string[] {
  const pos = (i: number) => `${vertices[i * 8]},${vertices[i * 8 + 1]},${vertices[i * 8 + 2]}`;
  const uses = new Map<string, number>();
  for (let t = 0; t < indices.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = pos(indices[t + e]), b = pos(indices[t + ((e + 1) % 3)]);
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  return [...uses].filter(([, n]) => n === 1).map(([k]) => k).sort();
}

/** Signed volume of a closed mesh (its triangles' tetrahedra from the origin). */
function volume(vertices: Float32Array, indices: Uint32Array): number {
  let v = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]].map((i) => [vertices[i * 8], vertices[i * 8 + 1], vertices[i * 8 + 2]]);
    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
  }
  return v;
}

/**
 * The smallest cosine between a kept triangle's normal and the surface's outward direction at its center: below 0 is a
 * flipped triangle.
 */
function worstFacing(m: Mesh, indices: Uint32Array, outward: (c: number[]) => number[]): number {
  const v = m.vertices;
  let worst = 1;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
    const u = [0, 1, 2].map((k) => v[b * 8 + k] - v[a * 8 + k]), w = [0, 1, 2].map((k) => v[c * 8 + k] - v[a * 8 + k]);
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const l = Math.hypot(...n);
    if (l < 1e-12) continue;
    const o = outward([0, 1, 2].map((k) => (v[a * 8 + k] + v[b * 8 + k] + v[c * 8 + k]) / 3));
    worst = Math.min(worst, (n[0] * o[0] + n[1] * o[1] + n[2] * o[2]) / (l * Math.hypot(...o)));
  }
  return worst;
}
const fromCenter = (c: number[]) => c;
// A torus around the y axis: outward from the nearest point of its core circle.
const fromCore = (radius: number) => (c: number[]) => {
  const r = Math.hypot(c[0], c[2]) || 1;
  return [c[0] - (c[0] / r) * radius, c[1], c[2] - (c[2] / r) * radius];
};

// ---- a sphere: down to the target, the same volume roughly, facing outward, deterministic
{
  const sphere = createSphere(1, 64, 32);
  const half = simplify(sphere, sphere.triangleCount / 2);
  const quarter = simplify(sphere, sphere.triangleCount / 8);
  check('a sphere simplifies down to the target', half.indices.length / 3 <= sphere.triangleCount / 2 && quarter.indices.length / 3 <= sphere.triangleCount / 8,
    `${sphere.triangleCount} → ${half.indices.length / 3}, ${quarter.indices.length / 3}`);
  const v0 = volume(sphere.vertices, sphere.indices), v1 = volume(sphere.vertices, quarter.indices);
  check('…keeping its volume within a few percent at an eighth of the triangles', Math.abs(v1 / v0 - 1) < 0.05, `${v0} → ${v1}`);
  check('…with no triangle flipped inward', worstFacing(sphere, quarter.indices, fromCenter) > 0, `${worstFacing(sphere, quarter.indices, fromCenter)}`);
  check('…and no crack: a closed mesh stays closed (its UV seam kept)', borderEdges(sphere.vertices, quarter.indices).length === borderEdges(sphere.vertices, sphere.indices).length);
  eq('the same input gives the same triangles', [...simplify(sphere, 500).indices].join(), [...simplify(sphere, 500).indices].join());
  check('the reported error grows as it simplifies further', quarter.error > half.error && quarter.error < 0.1, `${half.error} ${quarter.error}`);
  const capped = simplify(sphere, 0, 0.002);
  check('maxError stops it before the target', capped.indices.length / 3 > sphere.triangleCount / 8 && capped.error <= 0.002, `${capped.indices.length / 3} ${capped.error}`);
}

// ---- a flat grid: its border stays exactly as it was, and its middle collapses to almost nothing
{
  const plane = createPlane(10, 32);
  const r = simplify(plane, 8);
  eq('a grid\'s border edges stay where they were (no cracks against neighbours)', borderEdges(plane.vertices, r.indices).length > 0 &&
    borderEdges(plane.vertices, r.indices).every((e) => e.split('|').every((p) => p.split(',').some((c, k) => k !== 1 && Math.abs(Math.abs(+c) - 5) < 1e-6))), true);
  check('…while its flat middle goes with no error', r.indices.length / 3 < plane.triangleCount / 4 && r.error < 1e-6, `${plane.triangleCount} → ${r.indices.length / 3}, ${r.error}`);
}

// ---- a cube: hard edges are seams, so nothing can move and it stays a cube
{
  const cube = createCube(1);
  const r = simplify(cube, 2);
  eq('a cube keeps all 12 triangles: every corner is a hard-edge seam', r.indices.length / 3, 12);
}

// ---- compaction
{
  const torus = createTorus(1, 0.3, 48, 24);
  const r = simplify(torus, 300);
  const c = compactMesh(torus.vertices, r.indices);
  const used = new Set(r.indices);
  check('compacting drops unused vertices and keeps the triangles', c.vertices.length / 8 === used.size && c.indices.length === r.indices.length &&
    Math.abs(volume(c.vertices, c.indices) - volume(torus.vertices, r.indices)) < 1e-9);
  check('a torus (genus 1) simplifies without opening', borderEdges(torus.vertices, r.indices).length === borderEdges(torus.vertices, torus.indices).length,
    `${borderEdges(torus.vertices, torus.indices).length} → ${borderEdges(torus.vertices, r.indices).length}`);
  check('…with no triangle flipped inward', worstFacing(torus, r.indices, fromCore(1)) > 0, `${worstFacing(torus, r.indices, fromCore(1))}`);
}
