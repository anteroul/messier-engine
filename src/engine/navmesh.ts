import type { Vec3 } from './math';

// Navigation meshes, baked the way Recast does it, then cut into rectangles for path finding:
//  1. Triangles are rasterized into a heightfield: columns of solid spans, each marked walkable when its top came from
//     a triangle no steeper than maxSlope (rcRasterizeTriangles, rcAddSpan).
//  2. Filters: a low obstacle on a walkable floor can be stepped onto, spans at ledges (a drop deeper than a step) and
//     under too-low ceilings aren't walkable (rcFilter*).
//  3. The open space above each walkable span becomes a cell of the compact heightfield, connected to a neighbour cell
//     in each of the four directions when the step between them is climbable and there's headroom for the agent.
//  4. Obstacles that carve are cut out; the walkable area is eroded by the agent's radius (a chamfer distance field
//     from its boundary), so a path that keeps to it keeps the agent clear of walls; islands too small to stand on go.
//  5. The cells left are grouped into rectangles of connected cells, greedily. Neighbouring rectangles share portals.
// Paths: A* over the rectangles (through the portals' midpoints), then the funnel algorithm pulls the string through
// the portals. The compact heightfield is kept, so carving obstacles again (an obstacle moved) redoes only 4 and 5.
// Nothing here knows about scenes or components; navigation.ts feeds it triangles and drives agents with it.

export interface NavMeshSettings {
  /** How close agents come to walls (meters). */
  agentRadius: number;
  /** Headroom an agent needs (meters). */
  agentHeight: number;
  /** Steepest walkable slope (degrees). */
  maxSlope: number;
  /** Highest step an agent climbs (meters). */
  stepHeight: number;
  /** Width of the voxels the scene is measured in (meters): smaller follows the geometry closer and bakes slower. */
  cellSize: number;
  /** Height of the voxels (meters). */
  cellHeight: number;
  /** Walkable areas smaller than this (square meters) are dropped: tops of props, gaps between them. */
  minIslandArea: number;
}

export const NAV_DEFAULTS: Readonly<NavMeshSettings> = Object.freeze({
  agentRadius: 0.4,
  agentHeight: 1.8,
  maxSlope: 45,
  stepHeight: 0.4,
  cellSize: 0.2,
  cellHeight: 0.1,
  minIslandArea: 1,
});

/** A shape cut out of the walkable area (a NavMeshObstacle that carves), in world space. Obstacles stand upright. */
export interface CarveShape {
  shape: 'box' | 'cylinder';
  center: Vec3;
  /** The box's axes (unit vectors); a cylinder stands along world Y. */
  axes: [Vec3, Vec3, Vec3];
  /** The box's half extents; a cylinder's half height is `half[1]`. */
  half: Vec3;
  /** A cylinder's radius. */
  radius: number;
}

export interface NavPath {
  /** Corners from the start to the end, on the navmesh. */
  points: Vec3[];
  /** The end couldn't be reached: the path goes as near to it as it can. */
  partial: boolean;
  /** Length along the points (meters). */
  length: number;
}

export interface NavHit {
  /** The line left the walkable area. */
  hit: boolean;
  /** Where it left it, or the end of the line. */
  point: Vec3;
  /** How far along the line that is (0–1). */
  fraction: number;
  /** The edge's outward normal where it hit (horizontal), else zero. */
  normal: Vec3;
}

/** A place on the navmesh: a cell (`span`) and a point in it. */
export interface NavLocation {
  span: number;
  point: Vec3;
}

export interface NavMeshStats {
  /** Walkable area (square meters). */
  area: number;
  /** Separate walkable areas: agents can't get from one to another. */
  islands: number;
  /** Rectangles the area is cut into. */
  pieces: number;
  /** Grid columns measured. */
  columns: number;
  /** Time the bake (or carve) took (milliseconds). */
  ms: number;
}

/** Order of the four neighbours: −x, +z, +x, −z (Recast's). */
const DIR_X = [-1, 0, 1, 0];
const DIR_Z = [0, 1, 0, -1];
const NO_CEILING = 1 << 30;
const MAX_COLUMNS = 4_000_000;

/** The heightfield's grid and its compact cells: what a carve starts again from. */
interface Field {
  settings: NavMeshSettings;
  ox: number;
  oy: number;
  oz: number;
  cs: number;
  ch: number;
  width: number;
  depth: number;
  boundsMin: Vec3;
  boundsMax: Vec3;
  /** Headroom, step and radius in voxels. */
  walkableHeight: number;
  walkableClimb: number;
  walkableRadius: number;
  /** First cell of each column, and how many it has. */
  cellStart: Int32Array;
  cellCount: Uint16Array;
  spanX: Int32Array;
  spanZ: Int32Array;
  /** Floor of each cell in voxels, its height in meters (at the cell's center), and the headroom above it in voxels. */
  floorQ: Int32Array;
  floorY: Float32Array;
  clear: Int32Array;
  /** Neighbour cell in each direction (4 per cell), or −1. */
  conn: Int32Array;
  count: number;
  warnings: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Rasterization

/** Solid spans in linked lists per column, in growable typed arrays. */
class SpanPool {
  min = new Int32Array(4096);
  max = new Int32Array(4096);
  area = new Uint8Array(4096);
  y = new Float32Array(4096);
  next = new Int32Array(4096);
  private count = 0;
  private free = -1;

  alloc(): number {
    if (this.free >= 0) {
      const i = this.free;
      this.free = this.next[i];
      return i;
    }
    if (this.count === this.min.length) this.grow();
    return this.count++;
  }

  release(i: number): void {
    this.next[i] = this.free;
    this.free = i;
  }

  private grow(): void {
    const n = this.min.length * 2;
    this.min = grown(this.min, new Int32Array(n));
    this.max = grown(this.max, new Int32Array(n));
    this.area = grown(this.area, new Uint8Array(n));
    this.y = grown(this.y, new Float32Array(n));
    this.next = grown(this.next, new Int32Array(n));
  }
}

/** `to` holding `from`'s values at its start. */
function grown<T extends Int32Array | Uint8Array | Float32Array>(from: T, to: T): T {
  to.set(from);
  return to;
}

/** Adds a span to a column, merging it with the spans it overlaps (rcAddSpan). */
function addSpan(pool: SpanPool, heads: Int32Array, col: number, smin: number, smax: number, area: number, y: number, mergeThr: number): void {
  const s = pool.alloc();
  pool.min[s] = smin;
  pool.max[s] = smax;
  pool.area[s] = area;
  pool.y[s] = y;
  pool.next[s] = -1;
  let prev = -1;
  let cur = heads[col];
  while (cur !== -1) {
    if (pool.min[cur] > pool.max[s]) break;
    if (pool.max[cur] < pool.min[s]) {
      prev = cur;
      cur = pool.next[cur];
      continue;
    }
    if (pool.min[cur] < pool.min[s]) pool.min[s] = pool.min[cur];
    if (pool.max[cur] > pool.max[s]) {
      pool.max[s] = pool.max[cur];
      pool.y[s] = pool.y[cur];
    } else if (pool.max[cur] === pool.max[s]) {
      pool.y[s] = Math.max(pool.y[s], pool.y[cur]);
    }
    // Tops close together: walkable if either is (a floor under a thin walkable plate stays walkable).
    if (Math.abs(pool.max[s] - pool.max[cur]) <= mergeThr) pool.area[s] = Math.max(pool.area[s], pool.area[cur]);
    const next = pool.next[cur];
    pool.release(cur);
    if (prev !== -1) pool.next[prev] = next;
    else heads[col] = next;
    cur = next;
  }
  if (prev !== -1) {
    pool.next[s] = pool.next[prev];
    pool.next[prev] = s;
  } else {
    pool.next[s] = heads[col];
    heads[col] = s;
  }
}

/**
 * Splits a convex polygon (`n` points, xyz) by the plane `axis = x`: the part below goes to `below`, the rest to
 * `above` (Recast's dividePoly). Returns both point counts.
 */
function dividePoly(src: Float64Array, n: number, below: Float64Array, above: Float64Array, x: number, axis: number): [number, number] {
  const d = DIVIDE_D;
  for (let i = 0; i < n; i++) d[i] = x - src[i * 3 + axis];
  let m = 0;
  let k = 0;
  for (let i = 0, j = n - 1; i < n; j = i, i++) {
    const ina = d[j] >= 0;
    const inb = d[i] >= 0;
    if (ina !== inb) {
      const s = d[j] / (d[j] - d[i]);
      for (let c = 0; c < 3; c++) {
        const v = src[j * 3 + c] + (src[i * 3 + c] - src[j * 3 + c]) * s;
        below[m * 3 + c] = v;
        above[k * 3 + c] = v;
      }
      m++;
      k++;
      if (d[i] > 0) {
        for (let c = 0; c < 3; c++) below[m * 3 + c] = src[i * 3 + c];
        m++;
      } else if (d[i] < 0) {
        for (let c = 0; c < 3; c++) above[k * 3 + c] = src[i * 3 + c];
        k++;
      }
    } else {
      if (d[i] >= 0) {
        for (let c = 0; c < 3; c++) below[m * 3 + c] = src[i * 3 + c];
        m++;
        if (d[i] !== 0) continue;
      }
      for (let c = 0; c < 3; c++) above[k * 3 + c] = src[i * 3 + c];
      k++;
    }
  }
  return [m, k];
}

const DIVIDE_D = new Float64Array(12);

/** Builds the compact heightfield from world-space triangles (9 numbers each). */
function buildField(tris: ArrayLike<number>, requested: NavMeshSettings): Field | null {
  const warnings: string[] = [];
  const triCount = Math.floor(tris.length / 9);
  const bmin: Vec3 = [Infinity, Infinity, Infinity];
  const bmax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triCount * 9; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = tris[i + c];
      if (!Number.isFinite(v)) continue;
      if (v < bmin[c]) bmin[c] = v;
      if (v > bmax[c]) bmax[c] = v;
    }
  }
  if (!(bmin[0] <= bmax[0])) return null;

  const settings = sanitize(requested);
  let cs = settings.cellSize;
  const extentX = bmax[0] - bmin[0];
  const extentZ = bmax[2] - bmin[2];
  if ((extentX / cs + 1) * (extentZ / cs + 1) > MAX_COLUMNS) {
    cs = Math.ceil((Math.sqrt((extentX * extentZ) / MAX_COLUMNS) + 0.01) * 100) / 100;
    warnings.push(`The area is large for a cell size of ${settings.cellSize} m: baked with ${cs} m cells instead`);
    settings.cellSize = cs;
  }
  const ch = settings.cellHeight;
  const width = Math.max(1, Math.ceil(extentX / cs));
  const depth = Math.max(1, Math.ceil(extentZ / cs));
  const walkableHeight = Math.max(1, Math.ceil(settings.agentHeight / ch));
  const walkableClimb = Math.max(0, Math.floor(settings.stepHeight / ch));
  const walkableRadius = Math.max(0, Math.ceil(settings.agentRadius / cs - 1e-6));
  const slopeRise = (2 * cs * Math.tan((Math.min(settings.maxSlope, 85) * Math.PI) / 180)) / ch;
  if (walkableClimb < slopeRise - 1e-6) {
    warnings.push(
      `Step height ${settings.stepHeight} m is low for ${cs} m cells: slopes near ${settings.maxSlope}° may not connect (raise the step height or lower the cell size)`,
    );
  }
  const walkableCos = Math.cos((settings.maxSlope * Math.PI) / 180);
  const heightLimit = Math.ceil((bmax[1] - bmin[1]) / ch) + walkableHeight + 2;

  // 1. Rasterize: clip each triangle into rows, each row into cells, and add a span per cell (rcRasterizeTriangle).
  // Four buffers take turns: what's left of the triangle, the current row, the current cell and what's left of the row.
  const pool = new SpanPool();
  const heads = new Int32Array(width * depth).fill(-1);
  let bufIn = new Float64Array(7 * 3);
  let bufRow = new Float64Array(7 * 3);
  let bufCell = new Float64Array(7 * 3);
  let bufRest = new Float64Array(7 * 3);
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
    const bx = tris[o + 3], by = tris[o + 4], bz = tris[o + 5];
    const cx = tris[o + 6], cy = tris[o + 7], cz = tris[o + 8];
    if (![ax, ay, az, bx, by, bz, cx, cy, cz].every(Number.isFinite)) continue;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-12) continue;
    const area = ny / nl > walkableCos ? 1 : 0;
    const sloped = Math.abs(ny) > 1e-6 * nl;
    const z0 = Math.max(-1, Math.min(depth - 1, Math.floor((Math.min(az, bz, cz) - bmin[2]) / cs)));
    const z1 = Math.max(0, Math.min(depth - 1, Math.floor((Math.max(az, bz, cz) - bmin[2]) / cs)));
    bufIn[0] = ax; bufIn[1] = ay; bufIn[2] = az;
    bufIn[3] = bx; bufIn[4] = by; bufIn[5] = bz;
    bufIn[6] = cx; bufIn[7] = cy; bufIn[8] = cz;
    let nIn = 3;
    for (let z = z0; z <= z1; z++) {
      const [nRow, nLeft] = dividePoly(bufIn, nIn, bufRow, bufCell, bmin[2] + (z + 1) * cs, 2);
      [bufIn, bufCell] = [bufCell, bufIn];
      nIn = nLeft;
      if (nRow < 3 || z < 0) continue;
      let minX = bufRow[0];
      let maxX = bufRow[0];
      for (let i = 1; i < nRow; i++) {
        minX = Math.min(minX, bufRow[i * 3]);
        maxX = Math.max(maxX, bufRow[i * 3]);
      }
      let x0 = Math.floor((minX - bmin[0]) / cs);
      let x1 = Math.floor((maxX - bmin[0]) / cs);
      if (x1 < 0 || x0 >= width) continue;
      x0 = Math.max(-1, Math.min(width - 1, x0));
      x1 = Math.max(0, Math.min(width - 1, x1));
      let nRowLeft = nRow;
      for (let x = x0; x <= x1; x++) {
        const [nCell, nRest] = dividePoly(bufRow, nRowLeft, bufCell, bufRest, bmin[0] + (x + 1) * cs, 0);
        [bufRow, bufRest] = [bufRest, bufRow];
        nRowLeft = nRest;
        if (nCell < 3 || x < 0) continue;
        let ymin = bufCell[1];
        let ymax = bufCell[1];
        for (let i = 1; i < nCell; i++) {
          ymin = Math.min(ymin, bufCell[i * 3 + 1]);
          ymax = Math.max(ymax, bufCell[i * 3 + 1]);
        }
        const smin = Math.max(0, Math.min(heightLimit, Math.floor((ymin - bmin[1]) / ch)));
        const smax = Math.max(smin + 1, Math.min(heightLimit, Math.ceil((ymax - bmin[1]) / ch)));
        // The surface's height at the cell's center, so heights between cells interpolate exactly on ramps.
        const px = bmin[0] + (x + 0.5) * cs;
        const pz = bmin[2] + (z + 0.5) * cs;
        const y = sloped ? Math.min(ymax, Math.max(ymin, ay - (nx * (px - ax) + nz * (pz - az)) / ny)) : ymax;
        addSpan(pool, heads, x + z * width, smin, smax, area, y, walkableClimb);
      }
    }
  }

  // 2. Filters.
  filterLowHangingObstacles(pool, heads, walkableClimb);
  filterLedges(pool, heads, width, depth, walkableHeight, walkableClimb);
  filterLowHeight(pool, heads, walkableHeight);

  // 3. The compact heightfield.
  let count = 0;
  for (let c = 0; c < heads.length; c++) for (let s = heads[c]; s !== -1; s = pool.next[s]) if (pool.area[s]) count++;
  const cellStart = new Int32Array(width * depth);
  const cellCount = new Uint16Array(width * depth);
  const spanX = new Int32Array(count);
  const spanZ = new Int32Array(count);
  const floorQ = new Int32Array(count);
  const floorY = new Float32Array(count);
  const clear = new Int32Array(count);
  let idx = 0;
  for (let z = 0; z < depth; z++) {
    for (let x = 0; x < width; x++) {
      const col = x + z * width;
      cellStart[col] = idx;
      let n = 0;
      for (let s = heads[col]; s !== -1; s = pool.next[s]) {
        if (!pool.area[s]) continue;
        const next = pool.next[s];
        floorQ[idx] = pool.max[s];
        floorY[idx] = pool.y[s];
        clear[idx] = (next !== -1 ? pool.min[next] : NO_CEILING) - pool.max[s];
        spanX[idx] = x;
        spanZ[idx] = z;
        idx++;
        n++;
      }
      cellCount[col] = n;
    }
  }
  const conn = new Int32Array(count * 4).fill(-1);
  for (let i = 0; i < count; i++) {
    const x = spanX[i];
    const z = spanZ[i];
    for (let dir = 0; dir < 4; dir++) {
      const nx = x + DIR_X[dir];
      const nz = z + DIR_Z[dir];
      if (nx < 0 || nz < 0 || nx >= width || nz >= depth) continue;
      const ncol = nx + nz * width;
      const end = cellStart[ncol] + cellCount[ncol];
      for (let j = cellStart[ncol]; j < end; j++) {
        const bot = Math.max(floorQ[i], floorQ[j]);
        const top = Math.min(floorQ[i] + clear[i], floorQ[j] + clear[j]);
        if (top - bot >= walkableHeight && Math.abs(floorQ[j] - floorQ[i]) <= walkableClimb) {
          conn[i * 4 + dir] = j;
          break;
        }
      }
    }
  }
  return {
    settings,
    ox: bmin[0],
    oy: bmin[1],
    oz: bmin[2],
    cs,
    ch,
    width,
    depth,
    boundsMin: bmin,
    boundsMax: bmax,
    walkableHeight,
    walkableClimb,
    walkableRadius,
    cellStart,
    cellCount,
    spanX,
    spanZ,
    floorQ,
    floorY,
    clear,
    conn,
    count,
    warnings,
  };
}

function sanitize(s: NavMeshSettings): NavMeshSettings {
  const num = (v: number, fallback: number, min: number, max: number) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
  return {
    agentRadius: num(s.agentRadius, NAV_DEFAULTS.agentRadius, 0, 50),
    agentHeight: num(s.agentHeight, NAV_DEFAULTS.agentHeight, 0.05, 100),
    maxSlope: num(s.maxSlope, NAV_DEFAULTS.maxSlope, 0, 89),
    stepHeight: num(s.stepHeight, NAV_DEFAULTS.stepHeight, 0, 50),
    cellSize: num(s.cellSize, NAV_DEFAULTS.cellSize, 0.01, 10),
    cellHeight: num(s.cellHeight, NAV_DEFAULTS.cellHeight, 0.01, 10),
    minIslandArea: num(s.minIslandArea, NAV_DEFAULTS.minIslandArea, 0, 1e9),
  };
}

/** A non-walkable span just above a walkable one, within a step, can be stepped onto: curbs, stair noses. */
function filterLowHangingObstacles(pool: SpanPool, heads: Int32Array, climb: number): void {
  for (let c = 0; c < heads.length; c++) {
    let prevWalkable = false;
    let prevArea = 0;
    let prevMax = 0;
    for (let s = heads[c]; s !== -1; s = pool.next[s]) {
      const walkable = pool.area[s] !== 0;
      if (!walkable && prevWalkable && Math.abs(pool.max[s] - prevMax) <= climb) pool.area[s] = prevArea;
      prevWalkable = walkable;
      prevArea = pool.area[s];
      prevMax = pool.max[s];
    }
  }
}

/** Walkable spans at a drop deeper than a step, or where the neighbours' floors differ by more than one, aren't. */
function filterLedges(pool: SpanPool, heads: Int32Array, width: number, depth: number, walkableHeight: number, climb: number): void {
  const ledge: number[] = [];
  for (let z = 0; z < depth; z++) {
    for (let x = 0; x < width; x++) {
      for (let s = heads[x + z * width]; s !== -1; s = pool.next[s]) {
        if (!pool.area[s]) continue;
        const bot = pool.max[s];
        const top = pool.next[s] !== -1 ? pool.min[pool.next[s]] : NO_CEILING;
        let minh = NO_CEILING;
        let asmin = bot;
        let asmax = bot;
        for (let dir = 0; dir < 4; dir++) {
          const nx = x + DIR_X[dir];
          const nz = z + DIR_Z[dir];
          if (nx < 0 || nz < 0 || nx >= width || nz >= depth) {
            minh = Math.min(minh, -climb - bot);
            continue;
          }
          const first = heads[nx + nz * width];
          // From below everything up to the column's first span.
          let nbot = -climb;
          let ntop = first !== -1 ? pool.min[first] : NO_CEILING;
          if (Math.min(top, ntop) - Math.max(bot, nbot) > walkableHeight) minh = Math.min(minh, nbot - bot);
          for (let n = first; n !== -1; n = pool.next[n]) {
            nbot = pool.max[n];
            ntop = pool.next[n] !== -1 ? pool.min[pool.next[n]] : NO_CEILING;
            if (Math.min(top, ntop) - Math.max(bot, nbot) > walkableHeight) {
              minh = Math.min(minh, nbot - bot);
              if (Math.abs(nbot - bot) <= climb) {
                asmin = Math.min(asmin, nbot);
                asmax = Math.max(asmax, nbot);
              }
            }
          }
        }
        if (minh < -climb || asmax - asmin > climb) ledge.push(s);
      }
    }
  }
  for (const s of ledge) pool.area[s] = 0;
}

/** Walkable spans without the agent's headroom above them aren't. */
function filterLowHeight(pool: SpanPool, heads: Int32Array, walkableHeight: number): void {
  for (let c = 0; c < heads.length; c++) {
    for (let s = heads[c]; s !== -1; s = pool.next[s]) {
      const top = pool.next[s] !== -1 ? pool.min[pool.next[s]] : NO_CEILING;
      if (top - pool.max[s] <= walkableHeight) pool.area[s] = 0;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Carving, erosion, islands, rectangles

function carve(f: Field, walk: Uint8Array, shapes: readonly CarveShape[]): void {
  const h = f.cs / 2;
  for (const o of shapes) {
    let extX: number, extZ: number, bottom: number, top: number;
    if (o.shape === 'cylinder') {
      extX = extZ = o.radius;
      bottom = o.center[1] - o.half[1];
      top = o.center[1] + o.half[1];
    } else {
      const [a, b, c] = o.axes;
      extX = o.half[0] * Math.abs(a[0]) + o.half[1] * Math.abs(b[0]) + o.half[2] * Math.abs(c[0]);
      extZ = o.half[0] * Math.abs(a[2]) + o.half[1] * Math.abs(b[2]) + o.half[2] * Math.abs(c[2]);
      const extY = o.half[0] * Math.abs(a[1]) + o.half[1] * Math.abs(b[1]) + o.half[2] * Math.abs(c[1]);
      bottom = o.center[1] - extY;
      top = o.center[1] + extY;
    }
    const x0 = Math.max(0, Math.floor((o.center[0] - extX - f.ox) / f.cs));
    const x1 = Math.min(f.width - 1, Math.floor((o.center[0] + extX - f.ox) / f.cs));
    const z0 = Math.max(0, Math.floor((o.center[2] - extZ - f.oz) / f.cs));
    const z1 = Math.min(f.depth - 1, Math.floor((o.center[2] + extZ - f.oz) / f.cs));
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        const cx = f.ox + (x + 0.5) * f.cs;
        const cz = f.oz + (z + 0.5) * f.cs;
        if (!overlapsCell(o, cx, cz, h)) continue;
        const col = x + z * f.width;
        const end = f.cellStart[col] + f.cellCount[col];
        for (let i = f.cellStart[col]; i < end; i++) {
          const y = f.floorY[i];
          // It's in the way if any of it is between the floor and the agent's head.
          if (top > y + 1e-3 && bottom < y + f.settings.agentHeight) walk[i] = 0;
        }
      }
    }
  }
}

/** Whether a carve shape's footprint overlaps the square cell at (cx, cz) with half size h (separating axes). */
function overlapsCell(o: CarveShape, cx: number, cz: number, h: number): boolean {
  const dx = cx - o.center[0];
  const dz = cz - o.center[2];
  if (o.shape === 'cylinder') {
    const qx = Math.max(-h, Math.min(h, -dx)) + dx;
    const qz = Math.max(-h, Math.min(h, -dz)) + dz;
    return qx * qx + qz * qz <= o.radius * o.radius;
  }
  const [a, , c] = o.axes;
  const extX = o.half[0] * Math.abs(a[0]) + o.half[2] * Math.abs(c[0]);
  const extZ = o.half[0] * Math.abs(a[2]) + o.half[2] * Math.abs(c[2]);
  if (Math.abs(dx) > h + extX || Math.abs(dz) > h + extZ) return false;
  const la = Math.hypot(a[0], a[2]);
  const lc = Math.hypot(c[0], c[2]);
  if (la > 1e-6 && Math.abs(dx * a[0] + dz * a[2]) / la > o.half[0] * la + (h * (Math.abs(a[0]) + Math.abs(a[2]))) / la) return false;
  if (lc > 1e-6 && Math.abs(dx * c[0] + dz * c[2]) / lc > o.half[2] * lc + (h * (Math.abs(c[0]) + Math.abs(c[2]))) / lc) return false;
  return true;
}

/** Removes cells within the agent's radius of the walkable area's edge (rcErodeWalkableArea). */
function erode(f: Field, walk: Uint8Array): void {
  const thr = f.walkableRadius * 2;
  if (thr <= 0) return;
  const n = f.count;
  const conn = f.conn;
  const dist = new Uint8Array(n).fill(255);
  for (let i = 0; i < n; i++) {
    if (!walk[i]) {
      dist[i] = 0;
      continue;
    }
    for (let dir = 0; dir < 4; dir++) {
      const j = conn[i * 4 + dir];
      if (j < 0 || !walk[j]) {
        dist[i] = 0;
        break;
      }
    }
  }
  const relax = (i: number, j: number, cost: number) => {
    if (j >= 0 && dist[j] + cost < dist[i]) dist[i] = dist[j] + cost;
  };
  // Forward: from −x, −x−z, −z, +x−z. Backward: from +x, +x+z, +z, −x+z. Cells are stored by z, then x.
  for (let i = 0; i < n; i++) {
    const a = conn[i * 4 + 0];
    if (a >= 0) {
      relax(i, a, 2);
      relax(i, conn[a * 4 + 3], 3);
    }
    const b = conn[i * 4 + 3];
    if (b >= 0) {
      relax(i, b, 2);
      relax(i, conn[b * 4 + 2], 3);
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    const a = conn[i * 4 + 2];
    if (a >= 0) {
      relax(i, a, 2);
      relax(i, conn[a * 4 + 1], 3);
    }
    const b = conn[i * 4 + 1];
    if (b >= 0) {
      relax(i, b, 2);
      relax(i, conn[b * 4 + 0], 3);
    }
  }
  for (let i = 0; i < n; i++) if (dist[i] < thr) walk[i] = 0;
}

/** Numbers the walkable cells' connected areas (−1: not walkable), dropping ones smaller than the minimum. */
function islands(f: Field, walk: Uint8Array): { island: Int32Array; count: number } {
  const n = f.count;
  const island = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  const minCells = f.settings.minIslandArea / (f.cs * f.cs);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!walk[i] || island[i] >= 0) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    island[i] = count;
    while (head < tail) {
      const c = queue[head++];
      for (let dir = 0; dir < 4; dir++) {
        const j = f.conn[c * 4 + dir];
        if (j >= 0 && walk[j] && island[j] < 0) {
          island[j] = count;
          queue[tail++] = j;
        }
      }
    }
    if (tail < minCells) {
      for (let k = 0; k < tail; k++) {
        walk[queue[k]] = 0;
        island[queue[k]] = -1;
      }
    } else {
      count++;
    }
  }
  return { island, count };
}

// ---------------------------------------------------------------------------------------------------------------
// The baked navmesh

/**
 * A baked navigation mesh: the walkable area for one kind of agent, in world space, and path finding over it. Made by
 * `bakeNavMesh()`; never changes afterwards (carving makes a new one).
 */
export class NavMeshData {
  readonly settings: Readonly<NavMeshSettings>;
  readonly stats: NavMeshStats;
  readonly warnings: readonly string[];
  /** The geometry's bounds (world space). */
  readonly boundsMin: Readonly<Vec3>;
  readonly boundsMax: Readonly<Vec3>;
  /** The obstacles cut out of it. */
  readonly carved: readonly CarveShape[];

  private readonly f: Field;
  private readonly walk: Uint8Array;
  private readonly island: Int32Array;
  private readonly rectOf: Int32Array;
  /** Per rectangle: its cells' grid bounds, and its cells in rows (z, then x) from `rectSpanStart`. */
  private readonly rx0: Int32Array;
  private readonly rz0: Int32Array;
  private readonly rx1: Int32Array;
  private readonly rz1: Int32Array;
  private readonly rectSpanStart: Int32Array;
  private readonly rectSpans: Int32Array;
  /** Per rectangle, its portals from `linkStart[r]` to `linkStart[r + 1]`: the rectangle on the other side, the portal's
   * left and right ends (x, z) seen going through it, and its midpoint (x, y, z). */
  private readonly linkStart: Int32Array;
  private readonly linkRect: Int32Array;
  private readonly linkSeg: Float64Array;
  private readonly linkMid: Float64Array;
  /** Edges of the walkable area (x, y, z, x, y, z each), for drawing. */
  private readonly edgeList: Float32Array;
  private readonly walkList: Int32Array;
  private search: Search | null = null;
  private debug: { triangles: Float32Array; edges: Float32Array } | null = null;

  constructor(field: Field, carved: readonly CarveShape[], startMs: number) {
    this.f = field;
    this.settings = Object.freeze({ ...field.settings });
    this.boundsMin = field.boundsMin;
    this.boundsMax = field.boundsMax;
    this.carved = carved;
    const walk = new Uint8Array(field.count).fill(1);
    carve(field, walk, carved);
    erode(field, walk);
    const isl = islands(field, walk);
    this.walk = walk;
    this.island = isl.island;
    let walkable = 0;
    for (let i = 0; i < field.count; i++) if (walk[i]) walkable++;
    this.walkList = new Int32Array(walkable);
    for (let i = 0, k = 0; i < field.count; i++) if (walk[i]) this.walkList[k++] = i;

    // Rectangles: grow each from its first free cell, along +x, then row by row along +z while the whole row is free,
    // walkable and connected to the row before.
    const rectOf = new Int32Array(field.count).fill(-1);
    const x0s: number[] = [], z0s: number[] = [], x1s: number[] = [], z1s: number[] = [], starts: number[] = [], spans: number[] = [];
    const { conn, cellStart, cellCount, width, depth } = field;
    const free = (j: number) => j >= 0 && walk[j] === 1 && rectOf[j] < 0;
    for (let z = 0; z < depth; z++) {
      for (let x = 0; x < width; x++) {
        const col = x + z * width;
        const end = cellStart[col] + cellCount[col];
        for (let s = cellStart[col]; s < end; s++) {
          if (!free(s)) continue;
          const first = [s];
          for (let cur = s; ; ) {
            const n = conn[cur * 4 + 2];
            if (!free(n)) break;
            first.push(n);
            cur = n;
          }
          const w = first.length;
          const rows = [first];
          for (;;) {
            const prev = rows[rows.length - 1];
            const next: number[] = [];
            for (let k = 0; k < w; k++) {
              const n = conn[prev[k] * 4 + 1];
              if (!free(n) || (k > 0 && conn[next[k - 1] * 4 + 2] !== n)) break;
              next.push(n);
            }
            if (next.length < w) break;
            rows.push(next);
          }
          const r = x0s.length;
          x0s.push(x);
          z0s.push(z);
          x1s.push(x + w - 1);
          z1s.push(z + rows.length - 1);
          starts.push(spans.length);
          for (const rowSpans of rows) {
            for (const j of rowSpans) {
              rectOf[j] = r;
              spans.push(j);
            }
          }
        }
      }
    }
    this.rectOf = rectOf;
    this.rx0 = Int32Array.from(x0s);
    this.rz0 = Int32Array.from(z0s);
    this.rx1 = Int32Array.from(x1s);
    this.rz1 = Int32Array.from(z1s);
    starts.push(spans.length);
    this.rectSpanStart = Int32Array.from(starts);
    this.rectSpans = Int32Array.from(spans);

    // Portals: runs of each rectangle's edge cells that connect to the same neighbouring rectangle. Runs that connect
    // to nothing are the walkable area's edges.
    const R = x0s.length;
    const linkStart = new Int32Array(R + 1);
    const linkRect: number[] = [];
    const seg: number[] = [];
    const mid: number[] = [];
    const edges: number[] = [];
    const { ox, oz, cs } = field;
    for (let r = 0; r < R; r++) {
      linkStart[r] = linkRect.length;
      const w = this.rx1[r] - this.rx0[r] + 1;
      const h = this.rz1[r] - this.rz0[r] + 1;
      const base = this.rectSpanStart[r];
      for (let dir = 0; dir < 4; dir++) {
        const along = dir === 0 || dir === 2 ? h : w;
        const cellAt = (t: number): number =>
          dir === 0 ? this.rectSpans[base + t * w] : dir === 2 ? this.rectSpans[base + t * w + w - 1] : dir === 3 ? this.rectSpans[base + t] : this.rectSpans[base + (h - 1) * w + t];
        const other = (t: number): number => {
          const n = conn[cellAt(t) * 4 + dir];
          return n >= 0 && walk[n] ? rectOf[n] : -1;
        };
        let t = 0;
        while (t < along) {
          const nr = other(t);
          let u = t;
          while (u + 1 < along && other(u + 1) === nr) u++;
          // The run's ends on the grid's corners: the edge's fixed coordinate, and t..u+1 along it.
          const fixed = dir === 0 ? this.rx0[r] : dir === 2 ? this.rx1[r] + 1 : dir === 3 ? this.rz0[r] : this.rz1[r] + 1;
          const startAlong = (dir === 0 || dir === 2 ? this.rz0[r] : this.rx0[r]) + t;
          const endAlong = (dir === 0 || dir === 2 ? this.rz0[r] : this.rx0[r]) + u + 1;
          const px = (a: number) => (dir === 0 || dir === 2 ? ox + fixed * cs : ox + a * cs);
          const pz = (a: number) => (dir === 0 || dir === 2 ? oz + a * cs : oz + fixed * cs);
          const sx = px(startAlong), sz = pz(startAlong), ex = px(endAlong), ez = pz(endAlong);
          if (nr >= 0) {
            // Left is the end on the left going through it (+x and −z: the far end; −x and +z: the near one).
            const farLeft = dir === 2 || dir === 3;
            linkRect.push(nr);
            if (farLeft) seg.push(ex, ez, sx, sz);
            else seg.push(sx, sz, ex, ez);
            const mx = (sx + ex) / 2;
            const mz = (sz + ez) / 2;
            const midCell = cellAt(Math.min(u, Math.floor((t + u + 1) / 2)));
            mid.push(mx, this.heightAt(midCell, mx, mz), mz);
          } else {
            edges.push(sx, this.heightAt(cellAt(t), sx, sz), sz, ex, this.heightAt(cellAt(u), ex, ez), ez);
          }
          t = u + 1;
        }
      }
    }
    linkStart[R] = linkRect.length;
    this.linkStart = linkStart;
    this.linkRect = Int32Array.from(linkRect);
    this.linkSeg = Float64Array.from(seg);
    this.linkMid = Float64Array.from(mid);
    this.edgeList = Float32Array.from(edges);
    this.warnings = field.warnings;
    this.stats = {
      area: walkable * field.cs * field.cs,
      islands: isl.count,
      pieces: R,
      columns: field.width * field.depth,
      ms: performance.now() - startMs,
    };
  }

  /** The same navmesh with other obstacles cut out (an obstacle moved). Much quicker than baking again. */
  carve(shapes: readonly CarveShape[]): NavMeshData {
    return new NavMeshData(this.f, shapes.length ? shapes.slice() : CARVE_NONE, performance.now());
  }

  /** Cells of the grid along x and z, and their size. */
  get grid(): { width: number; depth: number; cellSize: number; cellHeight: number; origin: Vec3 } {
    const f = this.f;
    return { width: f.width, depth: f.depth, cellSize: f.cs, cellHeight: f.ch, origin: [f.ox, f.oy, f.oz] };
  }

  /** Whether two navmeshes number their cells the same (one is the other carved again). */
  sharesCellsWith(other: NavMeshData): boolean {
    return this.f === other.f;
  }

  /** Whether a cell is walkable (cells stay numbered the same across carves). */
  isWalkable(span: number): boolean {
    return span >= 0 && span < this.f.count && this.walk[span] === 1;
  }

  /** The connected walkable area a cell belongs to (−1: none). Points in different islands can't reach each other. */
  islandOf(span: number): number {
    return span >= 0 && span < this.f.count ? this.island[span] : -1;
  }

  /** The height of the navmesh at (x, z) near a cell: interpolated between neighbouring cells' centers. */
  heightAt(span: number, x: number, z: number): number {
    const f = this.f;
    const cx = f.ox + (f.spanX[span] + 0.5) * f.cs;
    const cz = f.oz + (f.spanZ[span] + 0.5) * f.cs;
    const fx = Math.max(-1, Math.min(1, (x - cx) / f.cs));
    const fz = Math.max(-1, Math.min(1, (z - cz) / f.cs));
    const dx = fx >= 0 ? 2 : 0;
    const dz = fz >= 0 ? 1 : 3;
    const conn = f.conn;
    const Y = f.floorY;
    const h0 = Y[span];
    const sx = conn[span * 4 + dx];
    const sz = conn[span * 4 + dz];
    const hx = sx >= 0 ? Y[sx] : h0;
    const hz = sz >= 0 ? Y[sz] : h0;
    let sxz = sx >= 0 ? conn[sx * 4 + dz] : -1;
    if (sxz < 0 && sz >= 0) sxz = conn[sz * 4 + dx];
    const hxz = sxz >= 0 ? Y[sxz] : hx + hz - h0;
    const ax = Math.abs(fx);
    const az = Math.abs(fz);
    return (h0 + (hx - h0) * ax) * (1 - az) + (hz + (hxz - hz) * ax) * az;
  }

  /**
   * The nearest place on the navmesh to `point` within `maxDistance` (meters, measured in 3D), or null. A point on a
   * floor finds that floor, not one above or below it.
   */
  locate(point: Readonly<Vec3>, maxDistance = 2): NavLocation | null {
    const f = this.f;
    const cs = f.cs;
    const gx = Math.floor((point[0] - f.ox) / cs);
    const gz = Math.floor((point[2] - f.oz) / cs);
    const rings = Math.ceil(maxDistance / cs) + 1;
    let best = -1;
    let bestD = Infinity;
    let bx = 0;
    let bz = 0;
    const visit = (x: number, z: number) => {
      if (x < 0 || z < 0 || x >= f.width || z >= f.depth) return;
      const col = x + z * f.width;
      const end = f.cellStart[col] + f.cellCount[col];
      for (let i = f.cellStart[col]; i < end; i++) {
        if (!this.walk[i]) continue;
        const x0 = f.ox + x * cs;
        const z0 = f.oz + z * cs;
        const qx = Math.max(x0, Math.min(x0 + cs, point[0]));
        const qz = Math.max(z0, Math.min(z0 + cs, point[2]));
        const qy = this.heightAt(i, qx, qz);
        const d = Math.hypot(point[0] - qx, point[1] - qy, point[2] - qz);
        if (d < bestD) {
          bestD = d;
          best = i;
          bx = qx;
          bz = qz;
        }
      }
    };
    for (let r = 0; r <= rings; r++) {
      if (r === 0) visit(gx, gz);
      else {
        for (let d = -r; d <= r; d++) {
          visit(gx + d, gz - r);
          visit(gx + d, gz + r);
        }
        for (let d = -r + 1; d <= r - 1; d++) {
          visit(gx - r, gz + d);
          visit(gx + r, gz + d);
        }
      }
      // Cells further out are at least r cells away across.
      if (best >= 0 && bestD <= r * cs) break;
    }
    if (best < 0 || bestD > maxDistance) return null;
    return { span: best, point: [bx, this.heightAt(best, bx, bz), bz] };
  }

  /**
   * The shortest path from `start` to `end`, both looked up within `maxDistance` of the navmesh, or null when either
   * isn't near it. An end that can't be reached gives a partial path to the nearest place that can.
   */
  findPath(start: Readonly<Vec3>, end: Readonly<Vec3>, maxDistance = 2): NavPath | null {
    const a = this.locate(start, maxDistance);
    const b = this.locate(end, maxDistance);
    if (!a || !b) return null;
    return this.pathBetween(a, b);
  }

  /** A path between two located points (see findPath). */
  pathBetween(a: NavLocation, b: NavLocation): NavPath {
    const ra = this.rectOf[a.span];
    const rb = this.rectOf[b.span];
    if (ra === rb) return makePath([a.point, b.point], false);
    const R = this.rx0.length;
    const s = (this.search ??= new Search(R));
    const id = s.begin();
    const f = this.f;
    const [ex, ey, ez] = b.point;
    const rectDistance = (r: number) => {
      const x0 = f.ox + this.rx0[r] * f.cs, x1 = f.ox + (this.rx1[r] + 1) * f.cs;
      const z0 = f.oz + this.rz0[r] * f.cs, z1 = f.oz + (this.rz1[r] + 1) * f.cs;
      return Math.hypot(Math.max(x0 - ex, 0, ex - x1), Math.max(z0 - ez, 0, ez - z1));
    };
    const h0 = Math.hypot(ex - a.point[0], ey - a.point[1], ez - a.point[2]);
    s.open(ra, id, 0, h0, a.point[0], a.point[1], a.point[2], -1, -1);
    s.heap.push(ra, h0);
    let best = ra;
    let bestDistance = rectDistance(ra);
    let found = false;
    let budget = R * 8 + 64;
    while (s.heap.size > 0 && budget-- > 0) {
      const [cur, fCur] = s.heap.pop();
      if (fCur > s.f[cur] + 1e-9) continue; // a stale entry
      if (cur === rb) {
        found = true;
        break;
      }
      for (let l = this.linkStart[cur]; l < this.linkStart[cur + 1]; l++) {
        const nb = this.linkRect[l];
        const mx = this.linkMid[l * 3], my = this.linkMid[l * 3 + 1], mz = this.linkMid[l * 3 + 2];
        const g = s.g[cur] + Math.hypot(mx - s.px[cur], my - s.py[cur], mz - s.pz[cur]);
        if (s.stamp[nb] === id && g >= s.g[nb] - 1e-9) continue;
        const fn = g + Math.hypot(ex - mx, ey - my, ez - mz);
        s.open(nb, id, g, fn, mx, my, mz, cur, l);
        s.heap.push(nb, fn);
        const d = rectDistance(nb);
        if (d < bestDistance - 1e-9) {
          bestDistance = d;
          best = nb;
        }
      }
    }
    const target = found ? rb : best;
    let endPoint: Vec3 = [ex, ey, ez];
    if (!found) {
      // As near to the end as the reachable rectangle goes.
      const x0 = f.ox + this.rx0[target] * f.cs, x1 = f.ox + (this.rx1[target] + 1) * f.cs;
      const z0 = f.oz + this.rz0[target] * f.cs, z1 = f.oz + (this.rz1[target] + 1) * f.cs;
      const eps = f.cs * 1e-3;
      const px = Math.max(x0 + eps, Math.min(x1 - eps, ex));
      const pz = Math.max(z0 + eps, Math.min(z1 - eps, ez));
      endPoint = [px, this.heightAt(this.cellIn(target, px, pz), px, pz), pz];
    }
    const links: number[] = [];
    for (let r = target; s.parent[r] >= 0 && r !== ra; r = s.parent[r]) links.push(s.parentLink[r]);
    links.reverse();
    return makePath(this.funnel(a.point, endPoint, links, ra), !found);
  }

  /** Pulls a string from `start` to `end` through the portals of `links` (the simple stupid funnel algorithm). */
  private funnel(start: Vec3, end: Vec3, links: number[], firstRect: number): Vec3[] {
    const n = links.length + 2;
    const lx = new Float64Array(n), lz = new Float64Array(n), rx = new Float64Array(n), rz = new Float64Array(n);
    lx[0] = rx[0] = start[0];
    lz[0] = rz[0] = start[2];
    for (let i = 0; i < links.length; i++) {
      const o = links[i] * 4;
      lx[i + 1] = this.linkSeg[o];
      lz[i + 1] = this.linkSeg[o + 1];
      rx[i + 1] = this.linkSeg[o + 2];
      rz[i + 1] = this.linkSeg[o + 3];
    }
    lx[n - 1] = rx[n - 1] = end[0];
    lz[n - 1] = rz[n - 1] = end[2];
    // Which rectangle each portal leads out of, for the heights of corners on it.
    const rectBefore = [firstRect];
    for (const l of links) rectBefore.push(this.linkRect[l]);

    const points: Vec3[] = [start.slice() as Vec3];
    // cross > 0: c is to the left of a→b, as left and right are set up for the portals.
    const cross = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number) => (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
    const same = (ax: number, az: number, bx: number, bz: number) => (ax - bx) ** 2 + (az - bz) ** 2 < 1e-12;
    let apx = start[0], apz = start[2];
    let lpx = start[0], lpz = start[2];
    let rpx = start[0], rpz = start[2];
    let apex = 0, left = 0, right = 0;
    const corner = (x: number, z: number, portal: number) => {
      const r = rectBefore[Math.min(portal, rectBefore.length - 1)];
      points.push([x, this.heightAt(this.cellIn(r, x, z), x, z), z]);
    };
    for (let i = 1; i < n && points.length < 4096; i++) {
      // The right side narrows the funnel, or crosses over the left: the left is a corner.
      if (cross(apx, apz, rpx, rpz, rx[i], rz[i]) >= 0) {
        if (same(apx, apz, rpx, rpz) || cross(apx, apz, lpx, lpz, rx[i], rz[i]) < 0) {
          rpx = rx[i];
          rpz = rz[i];
          right = i;
        } else {
          corner(lpx, lpz, left);
          apx = rpx = lpx;
          apz = rpz = lpz;
          apex = right = left;
          i = apex;
          continue;
        }
      }
      if (cross(apx, apz, lpx, lpz, lx[i], lz[i]) <= 0) {
        if (same(apx, apz, lpx, lpz) || cross(apx, apz, rpx, rpz, lx[i], lz[i]) > 0) {
          lpx = lx[i];
          lpz = lz[i];
          left = i;
        } else {
          corner(rpx, rpz, right);
          apx = lpx = rpx;
          apz = lpz = rpz;
          apex = left = right;
          i = apex;
          continue;
        }
      }
    }
    // Corners that landed on the same spot (and on the end) count once.
    const out: Vec3[] = [];
    for (const p of points) if (!out.length || !same(p[0], p[2], out[out.length - 1][0], out[out.length - 1][2])) out.push(p);
    if (out.length > 1 && same(end[0], end[2], out[out.length - 1][0], out[out.length - 1][2])) out.pop();
    out.push(end.slice() as Vec3);
    return out;
  }

  /** The cell of rectangle `r` nearest to (x, z). */
  private cellIn(r: number, x: number, z: number): number {
    const f = this.f;
    const gx = Math.max(this.rx0[r], Math.min(this.rx1[r], Math.floor((x - f.ox) / f.cs)));
    const gz = Math.max(this.rz0[r], Math.min(this.rz1[r], Math.floor((z - f.oz) / f.cs)));
    const w = this.rx1[r] - this.rx0[r] + 1;
    return this.rectSpans[this.rectSpanStart[r] + (gz - this.rz0[r]) * w + (gx - this.rx0[r])];
  }

  /**
   * Walks a straight line over the navmesh from a located start toward `end` (x and z; heights follow the floor), and
   * tells where it leaves the walkable area, if it does.
   */
  raycast(from: NavLocation, end: Readonly<Vec3>): NavHit {
    const f = this.f;
    const cs = f.cs;
    let span = from.span;
    const sx = from.point[0], sz = from.point[2];
    const dx = end[0] - sx, dz = end[2] - sz;
    let gx = f.spanX[span], gz = f.spanZ[span];
    const stepX = dx > 0 ? 1 : -1;
    const stepZ = dz > 0 ? 1 : -1;
    const tDeltaX = dx !== 0 ? cs / Math.abs(dx) : Infinity;
    const tDeltaZ = dz !== 0 ? cs / Math.abs(dz) : Infinity;
    let tMaxX = dx !== 0 ? (f.ox + (gx + (dx > 0 ? 1 : 0)) * cs - sx) / dx : Infinity;
    let tMaxZ = dz !== 0 ? (f.oz + (gz + (dz > 0 ? 1 : 0)) * cs - sz) / dz : Infinity;
    const at = (t: number, s: number): Vec3 => {
      const x = sx + dx * t, z = sz + dz * t;
      return [x, this.heightAt(s, x, z), z];
    };
    for (let guard = 0; guard < 1_000_000; guard++) {
      const t = Math.min(tMaxX, tMaxZ);
      if (t >= 1) return { hit: false, point: at(1, span), fraction: 1, normal: [0, 0, 0] };
      const viaX = tMaxX <= tMaxZ;
      const viaZ = tMaxZ <= tMaxX;
      const dirX = stepX > 0 ? 2 : 0;
      const dirZ = stepZ > 0 ? 1 : 3;
      let next = -1;
      let normal: Vec3 = viaX ? [-stepX, 0, 0] : [0, 0, -stepZ];
      if (viaX && viaZ) {
        // Through a corner: either way round will do.
        const a = this.step(span, dirX);
        const b = this.step(span, dirZ);
        next = a >= 0 ? this.step(a, dirZ) : -1;
        if (next < 0 && b >= 0) next = this.step(b, dirX);
        if (next < 0) normal = a < 0 ? [-stepX, 0, 0] : [0, 0, -stepZ];
      } else {
        next = this.step(span, viaX ? dirX : dirZ);
      }
      if (next < 0) return { hit: true, point: at(t, span), fraction: t, normal };
      span = next;
      if (viaX) {
        gx += stepX;
        tMaxX += tDeltaX;
      }
      if (viaZ) {
        gz += stepZ;
        tMaxZ += tDeltaZ;
      }
    }
    return { hit: true, point: at(0, from.span), fraction: 0, normal: [0, 0, 0] };
  }

  /** The walkable neighbour of a cell in a direction, or −1. */
  private step(span: number, dir: number): number {
    const n = this.f.conn[span * 4 + dir];
    return n >= 0 && this.walk[n] ? n : -1;
  }

  /**
   * Moves from a located point toward `to` (x and z) over the navmesh, sliding along its edges, and returns where it
   * ends up: the way agents move.
   */
  moveAlong(from: NavLocation, to: Readonly<Vec3>): NavLocation {
    const f = this.f;
    const cs = f.cs;
    const eps = cs * 1e-3;
    let span = from.span;
    let x = from.point[0];
    let z = from.point[2];
    // Along x, cell by cell; then along z from where that got to. Each stops at an edge it can't cross.
    for (let axis = 0; axis < 2; axis++) {
      const target = axis === 0 ? to[0] : to[2];
      for (let guard = 0; guard < 100_000; guard++) {
        const pos = axis === 0 ? x : z;
        const g = axis === 0 ? f.spanX[span] : f.spanZ[span];
        const origin = axis === 0 ? f.ox : f.oz;
        if (target > pos) {
          const edge = origin + (g + 1) * cs;
          if (target < edge) {
            if (axis === 0) x = target;
            else z = target;
            break;
          }
          const n = this.step(span, axis === 0 ? 2 : 1);
          if (n < 0) {
            if (axis === 0) x = Math.max(pos, edge - eps);
            else z = Math.max(pos, edge - eps);
            break;
          }
          span = n;
          if (axis === 0) x = edge;
          else z = edge;
        } else if (target < pos) {
          const edge = origin + g * cs;
          if (target >= edge) {
            if (axis === 0) x = target;
            else z = target;
            break;
          }
          const n = this.step(span, axis === 0 ? 0 : 3);
          if (n < 0) {
            if (axis === 0) x = Math.min(pos, edge + eps);
            else z = Math.min(pos, edge + eps);
            break;
          }
          span = n;
          // Just over the edge, so the position maps to the new cell.
          if (axis === 0) x = edge - eps * 0.5;
          else z = edge - eps * 0.5;
        } else {
          break;
        }
      }
    }
    return { span, point: [x, this.heightAt(span, x, z), z] };
  }

  /** A random walkable point (uniform over the area), or within `radius` of a located point and reachable from it. */
  randomPoint(random: () => number = Math.random, near?: NavLocation, radius = Infinity): Vec3 | null {
    const f = this.f;
    let span: number;
    if (!near) {
      if (!this.walkList.length) return null;
      span = this.walkList[Math.min(this.walkList.length - 1, Math.floor(random() * this.walkList.length))];
    } else {
      const isl = this.island[near.span];
      if (isl < 0) return null;
      const r = Math.min(radius, Math.max(f.width, f.depth) * f.cs);
      const cx = near.point[0], cz = near.point[2];
      const x0 = Math.max(0, Math.floor((cx - r - f.ox) / f.cs)), x1 = Math.min(f.width - 1, Math.floor((cx + r - f.ox) / f.cs));
      const z0 = Math.max(0, Math.floor((cz - r - f.oz) / f.cs)), z1 = Math.min(f.depth - 1, Math.floor((cz + r - f.oz) / f.cs));
      const candidates: number[] = [];
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const col = x + z * f.width;
          const end = f.cellStart[col] + f.cellCount[col];
          for (let i = f.cellStart[col]; i < end; i++) {
            if (this.island[i] !== isl) continue;
            const px = f.ox + (x + 0.5) * f.cs, pz = f.oz + (z + 0.5) * f.cs;
            if ((px - cx) ** 2 + (pz - cz) ** 2 <= r * r) candidates.push(i);
          }
        }
      }
      if (!candidates.length) return null;
      span = candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))];
    }
    const x = f.ox + (f.spanX[span] + random()) * f.cs;
    const z = f.oz + (f.spanZ[span] + random()) * f.cs;
    return [x, this.heightAt(span, x, z), z];
  }

  /**
   * Triangles covering the walkable area and lines along its edges (x, y, z per vertex), lifted a little off the floor,
   * for drawing. Flat rectangles are two triangles; others follow their cells.
   */
  debugGeometry(lift = 0.03, maxTriangles = 200_000): { triangles: Float32Array; edges: Float32Array } {
    if (this.debug) return this.debug;
    const f = this.f;
    const out: number[] = [];
    const quad = (s: number, x0: number, z0: number, x1: number, z1: number, flatY: number | null) => {
      const y = (x: number, z: number) => (flatY ?? this.heightAt(s, x, z)) + lift;
      const a = [x0, y(x0, z0), z0], b = [x1, y(x1, z0), z0], c = [x1, y(x1, z1), z1], d = [x0, y(x0, z1), z1];
      out.push(...a, ...d, ...c, ...a, ...c, ...b);
    };
    for (let r = 0; r < this.rx0.length && out.length < maxTriangles * 9; r++) {
      const from = this.rectSpanStart[r], to = this.rectSpanStart[r + 1];
      let lo = Infinity, hi = -Infinity;
      for (let k = from; k < to; k++) {
        lo = Math.min(lo, f.floorY[this.rectSpans[k]]);
        hi = Math.max(hi, f.floorY[this.rectSpans[k]]);
      }
      const x0 = f.ox + this.rx0[r] * f.cs, x1 = f.ox + (this.rx1[r] + 1) * f.cs;
      const z0 = f.oz + this.rz0[r] * f.cs, z1 = f.oz + (this.rz1[r] + 1) * f.cs;
      if (hi - lo < 0.02) quad(this.rectSpans[from], x0, z0, x1, z1, (lo + hi) / 2);
      else {
        for (let k = from; k < to; k++) {
          const s = this.rectSpans[k];
          const cx = f.ox + f.spanX[s] * f.cs, cz = f.oz + f.spanZ[s] * f.cs;
          quad(s, cx, cz, cx + f.cs, cz + f.cs, null);
        }
      }
    }
    const edges = Float32Array.from(this.edgeList);
    for (let i = 1; i < edges.length; i += 3) edges[i] += lift;
    this.debug = { triangles: Float32Array.from(out), edges };
    return this.debug;
  }
}

const CARVE_NONE: readonly CarveShape[] = Object.freeze([]);

/** A* bookkeeping per navmesh, reused between searches (a stamp tells this search's nodes from older ones). */
class Search {
  readonly g: Float64Array;
  readonly f: Float64Array;
  readonly px: Float64Array;
  readonly py: Float64Array;
  readonly pz: Float64Array;
  readonly parent: Int32Array;
  readonly parentLink: Int32Array;
  readonly stamp: Uint32Array;
  readonly heap = new MinHeap();
  private id = 0;

  constructor(n: number) {
    this.g = new Float64Array(n);
    this.f = new Float64Array(n);
    this.px = new Float64Array(n);
    this.py = new Float64Array(n);
    this.pz = new Float64Array(n);
    this.parent = new Int32Array(n);
    this.parentLink = new Int32Array(n);
    this.stamp = new Uint32Array(n);
  }

  begin(): number {
    this.heap.clear();
    if (++this.id >= 0xffffffff) {
      this.stamp.fill(0);
      this.id = 1;
    }
    return this.id;
  }

  open(r: number, id: number, g: number, f: number, x: number, y: number, z: number, parent: number, link: number): void {
    this.stamp[r] = id;
    this.g[r] = g;
    this.f[r] = f;
    this.px[r] = x;
    this.py[r] = y;
    this.pz[r] = z;
    this.parent[r] = parent;
    this.parentLink[r] = link;
  }
}

class MinHeap {
  private ids: number[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  clear(): void {
    this.ids.length = this.keys.length = 0;
  }

  push(id: number, key: number): void {
    const ids = this.ids, keys = this.keys;
    let i = ids.length;
    ids.push(id);
    keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p];
      keys[i] = keys[p];
      i = p;
    }
    ids[i] = id;
    keys[i] = key;
  }

  pop(): [number, number] {
    const ids = this.ids, keys = this.keys;
    const top: [number, number] = [ids[0], keys[0]];
    const lastId = ids.pop()!;
    const lastKey = keys.pop()!;
    const n = ids.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        if (l >= n) break;
        const r = l + 1;
        const c = r < n && keys[r] < keys[l] ? r : l;
        if (keys[c] >= lastKey) break;
        ids[i] = ids[c];
        keys[i] = keys[c];
        i = c;
      }
      ids[i] = lastId;
      keys[i] = lastKey;
    }
    return top;
  }
}

function makePath(points: Vec3[], partial: boolean): NavPath {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1], points[i][2] - points[i - 1][2]);
  return { points, partial, length };
}

/**
 * Bakes a navmesh from world-space triangles (9 numbers each: three corners), cutting out `obstacles`. Returns null when
 * there are no triangles.
 */
export function bakeNavMesh(triangles: ArrayLike<number>, settings: Partial<NavMeshSettings> = {}, obstacles: readonly CarveShape[] = []): NavMeshData | null {
  const t0 = performance.now();
  const field = buildField(triangles, { ...NAV_DEFAULTS, ...settings });
  return field ? new NavMeshData(field, obstacles.length ? obstacles.slice() : CARVE_NONE, t0) : null;
}
