import { check, eq, near } from './harness';
import { bakeNavMesh, type CarveShape, type NavMeshData } from '@root/src/engine/navmesh.ts';

// The navmesh baker and its queries, on hand-made geometry (world-space triangles).

type V = [number, number, number];

/** A horizontal quad facing up, from (x0, z0) to (x1, z1) at height y. */
function quad(out: number[], x0: number, z0: number, x1: number, z1: number, y: number): void {
  out.push(x0, y, z0, x0, y, z1, x1, y, z1, x0, y, z0, x1, y, z1, x1, y, z0);
}

/** A solid box's twelve triangles (top facing up). */
function box(out: number[], [x0, y0, z0]: V, [x1, y1, z1]: V): void {
  quad(out, x0, z0, x1, z1, y1);
  out.push(x0, y0, z0, x1, y0, z1, x0, y0, z1, x0, y0, z0, x1, y0, z0, x1, y0, z1); // bottom, facing down
  const side = (a: V, b: V, c: V, d: V) => out.push(...a, ...b, ...c, ...a, ...c, ...d);
  side([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
  side([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  side([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
  side([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
}

/** A ramp along +x from (x0, y0) to (x1, y1), z0..z1 wide, as a thin sloped quad. */
function ramp(out: number[], x0: number, y0: number, x1: number, y1: number, z0: number, z1: number): void {
  out.push(x0, y0, z0, x0, y0, z1, x1, y1, z1, x0, y0, z0, x1, y1, z1, x1, y1, z0);
}

const flat = (p: V | undefined) => (p ? [p[0], p[2]] : null);
const xz = (a: V, b: V) => Math.hypot(a[0] - b[0], a[2] - b[2]);

// ---- an open floor: one walkable area, straight paths, eroded edges
{
  const t: number[] = [];
  quad(t, -10, -10, 10, 10, 0);
  const nav = bakeNavMesh(t)!;
  check('bakes a floor', !!nav && nav.stats.islands === 1, JSON.stringify(nav?.stats));
  // The edge loses a ledge cell and the agent's radius (two cells): 18.8 m across.
  near('walkable area: the floor less its edge', nav.stats.area, 18.8 * 18.8, 1);
  check('a flat floor is one piece', nav.stats.pieces === 1, String(nav.stats.pieces));
  const path = nav.findPath([-5, 0, -5], [6, 0, 4])!;
  eq('a straight path is its two ends', path.points.map(flat), [[-5, -5], [6, 4]]);
  near('its length', path.length, Math.hypot(11, 9), 1e-6);
  check('complete', !path.partial);
  const off = nav.locate([0, 0, 9.8], 0.1);
  check('the edge itself is not walkable (the radius)', off === null);
  const snapped = nav.locate([0, 0.5, 9.95], 2)!;
  check('a point near the edge snaps inside it', snapped && snapped.point[2] < 9.45 && snapped.point[2] > 9.3 && Math.abs(snapped.point[1]) < 1e-6, JSON.stringify(snapped?.point));
  check('heights are the floor\'s', Math.abs(nav.locate([3, 0.2, 3])!.point[1]) < 1e-6);
  check('nothing far from it', nav.locate([0, 10, 0], 2) === null && nav.findPath([0, 0, 0], [50, 0, 0]) === null);
}

// ---- a wall with a gap: the path goes through the gap
const wallLevel = (gap: boolean) => {
  const t: number[] = [];
  quad(t, -10, -10, 10, 10, 0);
  if (gap) {
    box(t, [-10, 0, -0.2], [3, 2, 0.2]);
    box(t, [5, 0, -0.2], [10, 2, 0.2]);
  } else {
    box(t, [-10, 0, -0.2], [10, 2, 0.2]);
  }
  return bakeNavMesh(t)!;
};
{
  const nav = wallLevel(true);
  check('the floor stays one area through the gap', nav.stats.islands === 1, JSON.stringify(nav.stats));
  const path = nav.findPath([0, 0, -5], [0, 0, 5])!;
  check('complete', !path.partial);
  const corners = path.points.slice(1, -1);
  check('it bends round the end of the wall, through the gap', corners.length >= 1 && corners.every((p) => p[0] >= 3.3 && p[0] <= 4.0 && Math.abs(p[2]) <= 0.7), JSON.stringify(corners));
  check('longer than straight through', path.length > 10.5 && path.length < 10 + 2 * 3.7, String(path.length));
  // Every segment stays on the navmesh.
  let clear = true;
  for (let i = 1; i < path.points.length; i++) {
    const from = nav.locate(path.points[i - 1], 0.05)!;
    const hit = nav.raycast(from, path.points[i]);
    if (hit.hit && hit.fraction < 0.999) clear = false;
  }
  check('and every leg of it is walkable', clear);
}
{
  const nav = wallLevel(false);
  check('a wall all the way across makes two areas', nav.stats.islands === 2, JSON.stringify(nav.stats));
  const path = nav.findPath([0, 0, -5], [2, 0, 5])!;
  check('a path to the other side is partial', path.partial, JSON.stringify(path));
  const end = path.points[path.points.length - 1];
  check('and ends at the wall, as near as it gets', end[2] < -0.2 && end[2] > -1 && Math.abs(end[0] - 2) < 0.01, JSON.stringify(end));
}

// ---- slopes and steps
{
  const t: number[] = [];
  quad(t, -10, -6, 10, 6, 0);
  // A walkable ramp (about 27°) up to a platform 2 m high, and a steep one (60°) up to another.
  ramp(t, 0, 0, 4, 2, -5, -1);
  box(t, [4, 0, -5], [9, 2, -1]);
  ramp(t, 0, 0, 1.155, 2, 1, 5);
  box(t, [1.155, 0, 1], [9, 2, 5]);
  const nav = bakeNavMesh(t)!;
  const up = nav.findPath([-5, 0, -3], [7, 2, -3])!;
  check('a ramp under the slope limit leads up', !up.partial && Math.abs(up.points[up.points.length - 1][1] - 2) < 1e-3, JSON.stringify(up));
  const mid = nav.locate([2, 1, -3])!;
  near('heights follow the ramp', mid.point[1], 1, 0.06);
  const steep = nav.findPath([-5, 0, 3], [7, 2, 3])!;
  check('a steeper one doesn\'t', steep.partial, JSON.stringify(steep));
}
const stairs = (rise: number) => {
  const t: number[] = [];
  quad(t, -6, -4, 0, 4, 0);
  for (let i = 1; i <= 5; i++) box(t, [(i - 1) * 0.6, 0, -4], [i * 0.6, rise * i, 4]);
  box(t, [3, 0, -4], [8, rise * 5, 4]);
  return bakeNavMesh(t)!;
};
{
  const low = stairs(0.3);
  const path = low.findPath([-4, 0, 0], [6, 1.5, 0]);
  check('steps lower than the step height are climbed', !!path && !path.partial && low.stats.islands === 1, JSON.stringify(low.stats));
  const high = stairs(0.6);
  check('higher ones aren\'t', high.findPath([-4, 0, 0], [6, 3, 0])!.partial);
}

// ---- levels above one another: a bridge over the floor
{
  const t: number[] = [];
  quad(t, -10, -10, 10, 10, 0);
  box(t, [-2, 3, -6], [2, 3.2, 6]); // the deck, 3 m up
  ramp(t, -9, 0, -2, 3.2, -6, -4); // up to its −x end from the floor
  const nav = bakeNavMesh(t)!;
  const under = nav.locate([0, 0, 0])!;
  const over = nav.locate([0, 3.3, 0])!;
  check('a point under the bridge is on the floor, one on it on the deck', Math.abs(under.point[1]) < 1e-3 && Math.abs(over.point[1] - 3.2) < 1e-3, JSON.stringify([under.point, over.point]));
  const below = nav.findPath([0, 0, -8], [0, 0, 8])!;
  check('a path along the floor passes under it', !below.partial && below.points.every((p) => p[1] < 0.5), JSON.stringify(below.points));
  const onto = nav.findPath([0, 0, -8], [0, 3.2, 2])!;
  check('and one onto it goes round by the ramp', !onto.partial && onto.points.some((p) => p[0] < -3), JSON.stringify(onto.points));
}

// ---- low ceilings
{
  const t: number[] = [];
  quad(t, -10, -10, 10, 10, 0);
  box(t, [-2, 1.4, -2], [2, 1.6, 2]); // 1.4 m of headroom: less than the agent's 1.8
  const nav = bakeNavMesh(t)!;
  const loc = nav.locate([0, 0, 0], 1)!;
  check('the floor under a low ceiling is left out', loc === null || Math.abs(loc.point[0]) > 1.9 || Math.abs(loc.point[2]) > 1.9, JSON.stringify(loc?.point));
}

// ---- obstacles that carve, and carving again
{
  const t: number[] = [];
  quad(t, -10, -10, 10, 10, 0);
  const crate = (x: number): CarveShape => ({ shape: 'box', center: [x, 0.5, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], half: [1, 0.5, 1], radius: 0 });
  const nav = bakeNavMesh(t, {}, [crate(0)])!;
  check('a carved obstacle leaves a hole', nav.locate([0, 0, 0], 0.5) === null && nav.stats.area < 18.8 * 18.8 - 6);
  const around = nav.findPath([-5, 0, 0], [5, 0, 0])!;
  check('paths go round it', !around.partial && around.points.length > 2 && around.points.slice(1, -1).every((p) => Math.abs(p[2]) >= 1.39), JSON.stringify(around.points));
  const moved = nav.carve([crate(6)]);
  check('carving again moves the hole', moved.locate([0, 0, 0], 0.1) !== null && moved.locate([6, 0, 0], 0.5) === null);
  eq('a carve keeps cells numbered the same', moved.locate([3, 0, 3])!.span, nav.locate([3, 0, 3])!.span);
  const cyl = nav.carve([{ shape: 'cylinder', center: [0, 1, 5], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], half: [0, 1, 0], radius: 1 }]);
  check('cylinders carve round holes', cyl.locate([0, 0, 5], 0.2) === null && cyl.locate([1.1, 0, 6.1], 0.05) !== null);
  const high = nav.carve([{ ...crate(0), center: [0, 2.5, 0] }]);
  check('one above the agent\'s head doesn\'t', high.locate([0, 0, 0], 0.05) !== null);
}

// ---- raycasts, sliding moves, random points
{
  const nav = wallLevel(true);
  const from = nav.locate([0, 0, -5])!;
  const hit = nav.raycast(from, [0, 0, 5]);
  check('a raycast into the wall hits it where the radius keeps agents off it', hit.hit && Math.abs(hit.point[2] + 0.6) < 1e-6 && hit.normal[2] === -1, JSON.stringify(hit));
  const miss = nav.raycast(from, [-5, 0, -8]);
  check('and one along the floor doesn\'t', !miss.hit && miss.fraction === 1 && xz(miss.point, [-5, 0, -8]) < 1e-9);
  const slid = nav.moveAlong(nav.locate([-2, 0, -1])!, [-1, 0, 2]);
  check('a move into the wall slides along it', slid.point[0] === -1 && slid.point[2] < -0.6 && slid.point[2] > -0.7, JSON.stringify(slid.point));
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let ok = true;
  for (let i = 0; i < 200; i++) {
    const p = nav.randomPoint(rnd)!;
    const l = nav.locate(p, 0.01);
    if (!l) ok = false;
  }
  check('random points are on the navmesh', ok);
  const two = wallLevel(false);
  const startSide = two.locate([0, 0, -5])!;
  let same = true;
  for (let i = 0; i < 100; i++) {
    const p = two.randomPoint(rnd, startSide, 4)!;
    if (!p || p[2] > -0.2 || xz(p, startSide.point) > 4.15) same = false;
  }
  check('random points near one stay within reach of it', same);
}

// ---- the same input bakes the same
{
  const a = wallLevel(true);
  const b = wallLevel(true);
  const pa = a.findPath([-7, 0, -6], [8, 0, 7])!;
  const pb = b.findPath([-7, 0, -6], [8, 0, 7])!;
  check('baking is deterministic', a.stats.pieces === b.stats.pieces && JSON.stringify(pa.points) === JSON.stringify(pb.points));
  const geo = a.debugGeometry();
  check('it gives geometry to draw', geo.triangles.length > 0 && geo.triangles.length % 9 === 0 && geo.edges.length % 6 === 0 && geo.edges.length > 0);
  check('nothing to bake from: null', bakeNavMesh([]) === null);
}

void (null as unknown as NavMeshData);
