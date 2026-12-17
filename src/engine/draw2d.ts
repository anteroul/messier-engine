import type { Mat4, Vec3, Vec4 } from './math';
import { fontAtlas, layoutText, outlineThreshold, SDF_EDGE, type FontAtlas, type TextAlign, type TextBaseline, type TextLayout } from './font';
import type { Texture } from './material';

// CPU tessellation of 2D shapes and text into one vertex stream, plus the immediate-mode `draw2d` API for HUDs.
// Shapes are filled and stroked as triangles (the main pass's MSAA smooths their edges); glyphs are quads that sample
// the font atlas's distance field; images are quads that sample their own texture, so a stream is drawn in runs, one
// per texture change.

/** Floats per 2D vertex: position(3) + uv(2) + color(4) + threshold(1). Threshold < 0 = solid, else SDF edge. */
export const VERTEX2D_FLOATS = 10;
/** The threshold of a solid triangle's vertices. */
const SOLID = -1;
/** The threshold of an image's vertices: the color times the texture. Mirrored in shape2d.wgsl. */
const IMAGE = -2;

/** From vertex `first` on, a stream samples `texture` (null: the font atlas), until the next run. */
export interface Run2D {
  first: number;
  texture: Texture | null;
}

export type Point2 = readonly [number, number];

/**
 * A color for 2D drawing: display-space RGB(A) 0…1 (like CSS colors, not linear like materials), or a CSS hex string
 * ('#rgb', '#rrggbb', '#rrggbbaa').
 */
export type Color2D = Readonly<Vec4> | Readonly<Vec3> | string;

export function toColor(c: Color2D | undefined, fallback: Readonly<Vec4> = [1, 1, 1, 1]): Vec4 {
  if (c === undefined) return [...fallback] as Vec4;
  if (typeof c !== 'string') return [c[0], c[1], c[2], c.length > 3 ? (c as Vec4)[3] : 1];
  let h = c.replace('#', '');
  if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join('');
  const v = parseInt(h, 16);
  if (!/^[0-9a-f]+$/i.test(h) || (h.length !== 6 && h.length !== 8)) return [...fallback] as Vec4;
  if (h.length === 6) return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255, 1];
  return [((v >>> 24) & 255) / 255, ((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

// ---- outlines --------------------------------------------------------------------------------------------------

/** Rectangle outline, optionally with rounded corners (radius clamped to half the shorter side). */
export function rectPoints(x0: number, y0: number, x1: number, y1: number, radius = 0, cornerSegments = 8): Point2[] {
  const r = Math.max(0, Math.min(radius, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2));
  const lx = Math.min(x0, x1), hx = Math.max(x0, x1), ly = Math.min(y0, y1), hy = Math.max(y0, y1);
  if (r <= 0) return [[lx, ly], [hx, ly], [hx, hy], [lx, hy]];
  const pts: Point2[] = [];
  const corners: [number, number, number][] = [[hx - r, ly + r, -90], [hx - r, hy - r, 0], [lx + r, hy - r, 90], [lx + r, ly + r, 180]];
  for (const [cx, cy, start] of corners) {
    for (let i = 0; i <= cornerSegments; i++) {
      const a = ((start + (90 * i) / cornerSegments) * Math.PI) / 180;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
  }
  return pts;
}

export function ellipsePoints(cx: number, cy: number, rx: number, ry: number, segments = 64): Point2[] {
  const pts: Point2[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return pts;
}

/** Regular polygon inscribed in the ellipse, with a vertex pointing up (+y). */
export function regularPolygonPoints(cx: number, cy: number, rx: number, ry: number, sides: number): Point2[] {
  const n = Math.max(3, Math.min(256, Math.round(sides)));
  const pts: Point2[] = [];
  for (let i = 0; i < n; i++) {
    const a = Math.PI / 2 + (i / n) * Math.PI * 2;
    pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return pts;
}

function signedArea(pts: readonly Point2[]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  return a / 2;
}

/** Triangle indices of a simple polygon (convex or not) by ear clipping. Degenerate input gives fewer triangles. */
export function triangulate(pts: readonly Point2[]): number[] {
  const n = pts.length;
  const out: number[] = [];
  if (n < 3) return out;
  const idx = Array.from({ length: n }, (_, i) => i);
  if (signedArea(pts) < 0) idx.reverse();
  const cross = (a: Point2, b: Point2, c: Point2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (p: Point2, a: Point2, b: Point2, c: Point2) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  let guard = n * n;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = pts[ia], b = pts[ib], c = pts[ic];
      const cr = cross(a, b, c);
      if (cr < 0) continue;
      if (cr === 0) {
        // Collinear: drop the middle point.
        idx.splice(i, 1);
        clipped = true;
        break;
      }
      let ear = true;
      for (const j of idx) {
        if (j === ia || j === ib || j === ic) continue;
        if (inside(pts[j], a, b, c)) {
          ear = false;
          break;
        }
      }
      if (!ear) continue;
      out.push(ia, ib, ic);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // self-intersecting: give up on the rest
  }
  if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
  return out;
}

// ---- clipping --------------------------------------------------------------------------------------------------

/** A half-space of a batch's target space: what has nx·x + ny·y + nz·z + d ≥ 0 is kept. */
export type ClipPlane = readonly [nx: number, ny: number, nz: number, d: number];

/** Keeps nothing (a mask flattened to nothing hides what it clips). */
const NOTHING: ClipPlane = [0, 0, 0, -1];

/**
 * The planes that keep what's over the local rectangle (x0, y0)–(x1, y1) once mapped by `m` (local → target, null:
 * identity): one through each edge, standing on the rectangle's plane, so world-space content in front of or behind
 * it is cut along the same lines.
 */
export function rectClipPlanes(m: Mat4 | null, x0: number, y0: number, x1: number, y1: number): ClipPlane[] {
  const at = (x: number, y: number): Vec3 =>
    m ? [m[0] * x + m[4] * y + m[12], m[1] * x + m[5] * y + m[13], m[2] * x + m[6] * y + m[14]] : [x, y, 0];
  const lx = Math.min(x0, x1), hx = Math.max(x0, x1), ly = Math.min(y0, y1), hy = Math.max(y0, y1);
  const corners = [at(lx, ly), at(hx, ly), at(hx, hy), at(lx, hy)];
  const ex = m ? [m[0], m[1], m[2]] : [1, 0, 0], ey = m ? [m[4], m[5], m[6]] : [0, 1, 0];
  // The rectangle's normal.
  const n = [ex[1] * ey[2] - ex[2] * ey[1], ex[2] * ey[0] - ex[0] * ey[2], ex[0] * ey[1] - ex[1] * ey[0]];
  if (Math.hypot(n[0], n[1], n[2]) < 1e-12 || hx - lx <= 0 || hy - ly <= 0) return [NOTHING];
  const c = at((lx + hx) / 2, (ly + hy) / 2);
  const out: ClipPlane[] = [];
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4];
    const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let px = n[1] * e[2] - n[2] * e[1], py = n[2] * e[0] - n[0] * e[2], pz = n[0] * e[1] - n[1] * e[0];
    const len = Math.hypot(px, py, pz);
    if (len < 1e-12) return [NOTHING];
    px /= len;
    py /= len;
    pz /= len;
    // Pointing in, toward the center.
    if (px * (c[0] - a[0]) + py * (c[1] - a[1]) + pz * (c[2] - a[2]) < 0) {
      px = -px;
      py = -py;
      pz = -pz;
    }
    out.push([px, py, pz, -(px * a[0] + py * a[1] + pz * a[2])]);
  }
  return out;
}

/** Whether a target-space point is kept by every plane. */
export function insideClip(planes: readonly ClipPlane[], x: number, y: number, z = 0): boolean {
  for (const p of planes) if (p[0] * x + p[1] * y + p[2] * z + p[3] < -1e-6) return false;
  return true;
}

// ---- batch -----------------------------------------------------------------------------------------------------

/**
 * Growable 2D vertex stream. Points are given in a local 2D frame and mapped through `matrix` (local x, y, 0 → the
 * batch's target space: world units for world-space batches, CSS pixels with y down for screen-space ones).
 */
export class Batch2D {
  data = new Float32Array(4096);
  length = 0;
  /** Local → target transform, column-major; null = identity. */
  matrix: Mat4 | null = null;
  /** Texture changes, in vertex order; before the first one, the font atlas. Solid triangles don't care. */
  readonly runs: Run2D[] = [];

  get vertexCount(): number {
    return this.length / VERTEX2D_FLOATS;
  }

  reset(): void {
    this.length = 0;
    this.matrix = null;
    this.runs.length = 0;
  }

  /** Makes the vertices from `first` on (default: those that follow) sample `texture` (null: the font atlas). */
  private bind(texture: Texture | null, first = this.vertexCount): void {
    const runs = this.runs, last = runs[runs.length - 1];
    if ((last?.texture ?? null) === texture) return;
    if (last?.first === first) last.texture = texture;
    else runs.push({ first, texture });
  }

  /** Appends another batch's vertices (already in this batch's target space) and its texture changes. */
  append(other: Batch2D): void {
    if (!other.length) return;
    const base = this.vertexCount;
    // Its vertices before its first texture change sample the atlas.
    this.bind(null);
    for (const run of other.runs) this.bind(run.texture, base + run.first);
    this.reserve(other.length);
    this.data.set(other.data.subarray(0, other.length), this.length);
    this.length += other.length;
  }

  /**
   * Cuts the vertices from `start` on to the part every plane keeps (Sutherland–Hodgman per triangle, interpolating
   * texture coordinates and colors), moving the texture changes along with them.
   */
  clipFrom(start: number, planes: readonly ClipPlane[]): void {
    const F = VERTEX2D_FLOATS;
    const end = this.vertexCount;
    if (!planes.length || end <= start) return;
    const src = this.data.slice(start * F, end * F);
    this.length = start * F;
    const runs = this.runs;
    let ri = 0;
    while (ri < runs.length && runs[ri].first < start) ri++;
    let a = new Float32Array((3 + planes.length) * F), b = new Float32Array((3 + planes.length) * F);
    const side = (v: Float32Array, i: number, p: ClipPlane) => p[0] * v[i] + p[1] * v[i + 1] + p[2] * v[i + 2] + p[3];
    for (let t = 0; t < src.length; t += 3 * F) {
      const old = start + t / F;
      while (ri < runs.length && runs[ri].first <= old) runs[ri++].first = this.vertexCount;
      let all = true;
      for (const p of planes) {
        if (side(src, t, p) < 0 || side(src, t + F, p) < 0 || side(src, t + 2 * F, p) < 0) {
          all = false;
          break;
        }
      }
      if (all) {
        this.reserve(3 * F);
        this.data.set(src.subarray(t, t + 3 * F), this.length);
        this.length += 3 * F;
        continue;
      }
      a.set(src.subarray(t, t + 3 * F));
      let n = 3;
      for (const p of planes) {
        let m = 0;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          const di = side(a, i * F, p), dj = side(a, j * F, p);
          if (di >= 0) b.set(a.subarray(i * F, i * F + F), m++ * F);
          if ((di >= 0) !== (dj >= 0)) {
            const k = di / (di - dj), o = m++ * F;
            for (let f = 0; f < F; f++) b[o + f] = a[i * F + f] + (a[j * F + f] - a[i * F + f]) * k;
          }
        }
        [a, b] = [b, a];
        n = m;
        if (n < 3) break;
      }
      if (n < 3) continue;
      this.reserve((n - 2) * 3 * F);
      for (let i = 1; i < n - 1; i++) {
        this.data.set(a.subarray(0, F), this.length);
        this.data.set(a.subarray(i * F, i * F + 2 * F), this.length + F);
        this.length += 3 * F;
      }
    }
    while (ri < runs.length) runs[ri++].first = this.vertexCount;
    // Runs that lost all their vertices, and neighbours that now bind the same texture.
    let w = 0;
    for (let i = 0; i < runs.length; i++) {
      if (i + 1 < runs.length && runs[i + 1].first === runs[i].first) continue;
      if (w > 0 && runs[w - 1].texture === runs[i].texture) continue;
      runs[w++] = runs[i];
    }
    runs.length = w;
  }

  /** Cuts the vertices from `start` on to the local rectangle (x0, y0)–(x1, y1) under the current matrix. */
  clipLocal(start: number, x0: number, y0: number, x1: number, y1: number): void {
    this.clipFrom(start, rectClipPlanes(this.matrix, x0, y0, x1, y1));
  }

  private reserve(floats: number): void {
    if (this.length + floats <= this.data.length) return;
    let cap = this.data.length;
    while (cap < this.length + floats) cap *= 2;
    const next = new Float32Array(cap);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  private vertex(x: number, y: number, u: number, v: number, c: Readonly<Vec4>, t: number): void {
    const m = this.matrix, d = this.data;
    let o = this.length;
    if (m) {
      d[o++] = m[0] * x + m[4] * y + m[12];
      d[o++] = m[1] * x + m[5] * y + m[13];
      d[o++] = m[2] * x + m[6] * y + m[14];
    } else {
      d[o++] = x;
      d[o++] = y;
      d[o++] = 0;
    }
    d[o++] = u;
    d[o++] = v;
    d[o++] = c[0];
    d[o++] = c[1];
    d[o++] = c[2];
    d[o++] = c[3];
    d[o++] = t;
    this.length = o;
  }

  triangle(a: Point2, b: Point2, c: Point2, color: Readonly<Vec4>): void {
    this.reserve(3 * VERTEX2D_FLOATS);
    this.vertex(a[0], a[1], 0, 0, color, SOLID);
    this.vertex(b[0], b[1], 0, 0, color, SOLID);
    this.vertex(c[0], c[1], 0, 0, color, SOLID);
  }

  /**
   * A quad from (x0, y0) to (x1, y1) showing `texture` times `color`, with texture coordinates (u0, v0) at the first
   * corner and (u1, v1) at the second (v down the image).
   */
  image(texture: Texture, x0: number, y0: number, x1: number, y1: number, u0: number, v0: number, u1: number, v1: number, color: Readonly<Vec4>): void {
    if (color[3] <= 0) return;
    this.bind(texture);
    this.reserve(6 * VERTEX2D_FLOATS);
    this.vertex(x0, y0, u0, v0, color, IMAGE);
    this.vertex(x1, y0, u1, v0, color, IMAGE);
    this.vertex(x1, y1, u1, v1, color, IMAGE);
    this.vertex(x0, y0, u0, v0, color, IMAGE);
    this.vertex(x1, y1, u1, v1, color, IMAGE);
    this.vertex(x0, y1, u0, v1, color, IMAGE);
  }

  /**
   * An image (`region`: x, y, width, height as fractions of it from its top-left corner) over (x0, y0)–(x1, y1), local
   * units with y up. With a `border` (left, bottom, right, top, in image pixels) it's nine-sliced: the corners keep
   * their size, `scale` local units per image pixel (shrunk together when they don't fit), the edges stretch one way
   * and the middle both. `flipX` / `flipY` mirror it.
   */
  slicedImage(
    texture: Texture, x0: number, y0: number, x1: number, y1: number, region: Readonly<Vec4>, color: Readonly<Vec4>,
    border: Readonly<Vec4> = [0, 0, 0, 0], scale = 1, flipX = false, flipY = false,
  ): void {
    if (color[3] <= 0) return;
    const [u, v, du, dv] = region;
    const tw = texture.source.width, th = texture.source.height;
    const px = (n: number) => (Number.isFinite(n) ? Math.max(0, n) : 0);
    let [bl, bb, br, bt] = [px(border[0]), px(border[1]), px(border[2]), px(border[3])];
    if (!(tw > 0 && th > 0) || bl + bb + br + bt <= 0) {
      const [ua, ub] = flipX ? [u + du, u] : [u, u + du];
      const [va, vb] = flipY ? [v, v + dv] : [v + dv, v];
      this.image(texture, x0, y0, x1, y1, ua, va, ub, vb, color);
      return;
    }
    // Borders wider than the region shrink to fit it.
    const rw = Math.abs(du) * tw, rh = Math.abs(dv) * th;
    if (bl + br > rw) [bl, br] = [(bl * rw) / (bl + br), (br * rw) / (bl + br)];
    if (bb + bt > rh) [bb, bt] = [(bb * rh) / (bb + bt), (bt * rh) / (bb + bt)];
    const k = Number.isFinite(scale) ? Math.max(0, scale) : 1;
    // Mirrored, the left column shows the image's right border.
    let dl = (flipX ? br : bl) * k, dr = (flipX ? bl : br) * k, db = (flipY ? bt : bb) * k, dt = (flipY ? bb : bt) * k;
    const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
    if (dl + dr > w) [dl, dr] = [(dl * w) / (dl + dr), (dr * w) / (dl + dr)];
    if (db + dt > h) [db, dt] = [(db * h) / (db + dt), (dt * h) / (db + dt)];
    const lx = Math.min(x0, x1), hx = Math.max(x0, x1), ly = Math.min(y0, y1), hy = Math.max(y0, y1);
    const xs = [lx, lx + dl, hx - dr, hx], ys = [ly, ly + db, hy - dt, hy];
    const us = flipX ? [u + du, u + du - br / tw, u + bl / tw, u] : [u, u + bl / tw, u + du - br / tw, u + du];
    // v runs down the image; y up.
    const vs = flipY ? [v, v + bt / th, v + dv - bb / th, v + dv] : [v + dv, v + dv - bb / th, v + bt / th, v];
    for (let j = 0; j < 3; j++) {
      if (ys[j + 1] - ys[j] <= 1e-9) continue;
      for (let i = 0; i < 3; i++) {
        if (xs[i + 1] - xs[i] <= 1e-9) continue;
        this.image(texture, xs[i], ys[j], xs[i + 1], ys[j + 1], us[i], vs[j], us[i + 1], vs[j + 1], color);
      }
    }
  }

  /** Fills a convex polygon as a fan. */
  fillConvex(pts: readonly Point2[], color: Readonly<Vec4>): void {
    if (color[3] <= 0) return;
    for (let i = 1; i < pts.length - 1; i++) this.triangle(pts[0], pts[i], pts[i + 1], color);
  }

  /** Fills any simple polygon (concave too). */
  fillPolygon(pts: readonly Point2[], color: Readonly<Vec4>): void {
    if (color[3] <= 0) return;
    const tris = triangulate(pts);
    for (let i = 0; i < tris.length; i += 3) this.triangle(pts[tris[i]], pts[tris[i + 1]], pts[tris[i + 2]], color);
  }

  /** Strokes a polyline `width` wide, centered on it, with mitered joins (beveled past 4× the width) and butt ends. */
  stroke(input: readonly Point2[], closed: boolean, width: number, color: Readonly<Vec4>): void {
    if (width <= 0 || color[3] <= 0) return;
    // Drop repeated points, which have no direction.
    const pts: Point2[] = [];
    for (const p of input) {
      const q = pts[pts.length - 1];
      if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-9) pts.push(p);
    }
    if (closed && pts.length > 2) {
      const a = pts[0], b = pts[pts.length - 1];
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-9) pts.pop();
    }
    const n = pts.length;
    if (n < 2) return;
    const hw = width / 2;
    const normal = (a: Point2, b: Point2): [number, number] => {
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
      return [-dy / l, dx / l];
    };
    // Offset of each vertex's left (+) side.
    const offsets: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const hasPrev = closed || i > 0, hasNext = closed || i < n - 1;
      const n0 = hasPrev ? normal(pts[(i - 1 + n) % n], pts[i]) : null;
      const n1 = hasNext ? normal(pts[i], pts[(i + 1) % n]) : null;
      if (!n0 || !n1) {
        const nn = (n0 ?? n1)!;
        offsets.push([nn[0] * hw, nn[1] * hw]);
        continue;
      }
      let mx = n0[0] + n1[0], my = n0[1] + n1[1];
      const ml = Math.hypot(mx, my);
      if (ml < 1e-6) {
        offsets.push([n1[0] * hw, n1[1] * hw]);
        continue;
      }
      mx /= ml;
      my /= ml;
      const cos = mx * n1[0] + my * n1[1];
      const scale = Math.min(hw / Math.max(cos, 1e-6), hw * 4);
      offsets.push([mx * scale, my * scale]);
    }
    const segments = closed ? n : n - 1;
    for (let i = 0; i < segments; i++) {
      const j = (i + 1) % n;
      const a = pts[i], b = pts[j], oa = offsets[i], ob = offsets[j];
      const al: Point2 = [a[0] + oa[0], a[1] + oa[1]], ar: Point2 = [a[0] - oa[0], a[1] - oa[1]];
      const bl: Point2 = [b[0] + ob[0], b[1] + ob[1]], br: Point2 = [b[0] - ob[0], b[1] - ob[1]];
      this.triangle(al, ar, br, color);
      this.triangle(al, br, bl, color);
    }
  }

  /** Glyph quads of a layout. `threshold` is the distance-field edge (SDF_EDGE for the glyph itself). */
  glyphs(layout: TextLayout, size: number, color: Readonly<Vec4>, threshold = SDF_EDGE): void {
    if (color[3] <= 0 || size <= 0 || layout.glyphs.length === 0) return;
    this.bind(null);
    this.reserve(layout.glyphs.length * 6 * VERTEX2D_FLOATS);
    for (const { glyph: g, x, y } of layout.glyphs) {
      const x0 = x + g.x0 * size, x1 = x + g.x1 * size, y0 = y + g.y0 * size, y1 = y + g.y1 * size;
      this.vertex(x0, y0, g.u0, g.v0, color, threshold);
      this.vertex(x1, y0, g.u1, g.v0, color, threshold);
      this.vertex(x1, y1, g.u1, g.v1, color, threshold);
      this.vertex(x0, y0, g.u0, g.v0, color, threshold);
      this.vertex(x1, y1, g.u1, g.v1, color, threshold);
      this.vertex(x0, y1, g.u0, g.v1, color, threshold);
    }
  }

  /** Text with an optional outline (drawn first, `outlineWidth` in local units). */
  text(layout: TextLayout, size: number, color: Readonly<Vec4>, outlineWidth = 0, outlineColor: Readonly<Vec4> = [0, 0, 0, 1]): void {
    if (outlineWidth > 0 && size > 0) this.glyphs(layout, size, outlineColor, outlineThreshold(outlineWidth / size));
    this.glyphs(layout, size, color);
  }
}

// ---- immediate mode --------------------------------------------------------------------------------------------

export interface ShapeStyle2D {
  /** Fill color; omit for no fill (a stroke-only shape). Defaults to white when there's no stroke either. */
  fill?: Color2D;
  stroke?: Color2D;
  /** Outline width in pixels (default 1 when `stroke` is set). */
  strokeWidth?: number;
}

export interface ImageStyle2D {
  /** Multiplies the image (default white). */
  color?: Color2D;
  /** The part of the image drawn: x, y, width, height as fractions of it from its top-left corner (default all of it). */
  region?: Readonly<Vec4>;
}

export interface TextStyle2D {
  /** Pixels per em (default 16). */
  size?: number;
  color?: Color2D;
  font?: string;
  bold?: boolean;
  /** Which side of the text `x` is at (default 'left'). */
  align?: TextAlign;
  /** Which side of the text `y` is at (default 'top'). */
  baseline?: TextBaseline;
  lineHeight?: number;
  maxWidth?: number;
  outlineWidth?: number;
  outlineColor?: Color2D;
}

/**
 * Immediate-mode 2D drawing on top of the frame, for HUDs and debug drawing from scripts. Coordinates are CSS pixels
 * from the viewport's top-left corner, y down. Everything drawn during a frame (in update, lateUpdate…) is shown in
 * that frame and then cleared, so draw again every frame. `draw2d` draws over all screen-space 2D; `draw2d.layer()`
 * draws in a 2D layer instead, between the screen-space components.
 */
export class Draw2D {
  readonly batch = new Batch2D();
  private readonly flip = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  /** The drawer this one belongs to (itself for `draw2d`): it holds the viewport size and the layer drawers. */
  private readonly _root: Draw2D;
  private _width = 0;
  private _height = 0;
  /** Layer drawers, in the order they were first asked for (only on the root). */
  readonly _parts: Draw2D[] = [];

  /**
   * @param _layer the 2D layer it draws in (null: over everything)
   * @param _order its order within that layer: it draws over the layer's components of that order and lower
   */
  constructor(
    private readonly atlas: FontAtlas = fontAtlas,
    readonly _layer: string | null = null,
    readonly _order = 0,
    root?: Draw2D,
  ) {
    this._root = root ?? this;
  }

  /** Viewport size in CSS pixels, as of the last rendered frame. */
  get width(): number {
    return this._root._width;
  }
  set width(v: number) {
    this._root._width = v;
  }
  get height(): number {
    return this._root._height;
  }
  set height(v: number) {
    this._root._height = v;
  }

  /**
   * A drawer for the 2D layer `name` (the project's, see `layers2D()`): what it draws goes over that layer's
   * screen-space components of order `order` and lower, and under the rest. Cleared with `draw2d` after each frame.
   */
  layer(name: string, order = 0): Draw2D {
    const root = this._root;
    const n = String(name), o = Number.isFinite(order) ? order : 0;
    let d = root._parts.find((x) => x._layer === n && x._order === o);
    if (!d) root._parts.push((d = new Draw2D(root.atlas, n, o, root)));
    return d;
  }

  /** Drops everything drawn so far this frame, in its layers too (the engine does this after each frame). */
  clear(): void {
    this.batch.reset();
    for (const d of this._parts) d.batch.reset();
  }

  private shape(pts: Point2[], style: ShapeStyle2D, convex: boolean): void {
    const b = this.batch;
    b.matrix = null;
    const fill = style.fill !== undefined || style.stroke === undefined ? toColor(style.fill) : null;
    if (fill) convex ? b.fillConvex(pts, fill) : b.fillPolygon(pts, fill);
    if (style.stroke !== undefined) b.stroke(pts, true, style.strokeWidth ?? 1, toColor(style.stroke));
  }

  rect(x: number, y: number, width: number, height: number, style: ShapeStyle2D = {}, radius = 0): void {
    this.shape(rectPoints(x, y, x + width, y + height, radius), style, true);
  }

  circle(cx: number, cy: number, radius: number, style: ShapeStyle2D = {}): void {
    this.ellipse(cx, cy, radius, radius, style);
  }

  ellipse(cx: number, cy: number, rx: number, ry: number, style: ShapeStyle2D = {}): void {
    const segments = Math.max(12, Math.min(128, Math.ceil(Math.max(rx, ry) * 0.75)));
    this.shape(ellipsePoints(cx, cy, rx, ry, segments), style, true);
  }

  /** Any simple polygon, given as [x, y] points. */
  polygon(points: readonly Point2[], style: ShapeStyle2D = {}): void {
    this.shape([...points], style, false);
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Color2D = '#fff', width = 1): void {
    this.polyline([[x1, y1], [x2, y2]], color, width);
  }

  polyline(points: readonly Point2[], color: Color2D = '#fff', width = 1, closed = false): void {
    this.batch.matrix = null;
    this.batch.stroke(points, closed, width, toColor(color));
  }

  /** `texture` (or a region of it) stretched over the rectangle whose top-left corner is at x, y. */
  image(texture: Texture, x: number, y: number, width: number, height: number, style: ImageStyle2D = {}): void {
    const [u, v, du, dv] = style.region ?? [0, 0, 1, 1];
    this.batch.matrix = null;
    this.batch.image(texture, x, y, x + width, y + height, u, v, u + du, v + dv, toColor(style.color));
  }

  private layout(str: string, s: TextStyle2D): TextLayout {
    return layoutText(
      str,
      {
        size: s.size ?? 16,
        family: s.font ?? 'sans-serif',
        bold: s.bold ?? false,
        align: s.align ?? 'left',
        verticalAlign: s.baseline ?? 'top',
        lineHeight: s.lineHeight ?? 1.2,
        maxWidth: s.maxWidth ?? 0,
      },
      this.atlas,
    );
  }

  text(str: string, x: number, y: number, style: TextStyle2D = {}): void {
    const layout = this.layout(String(str), style);
    const f = this.flip;
    f[12] = x;
    f[13] = y;
    this.batch.matrix = f;
    this.batch.text(layout, style.size ?? 16, toColor(style.color), style.outlineWidth ?? 0, toColor(style.outlineColor, [0, 0, 0, 1]));
    this.batch.matrix = null;
  }

  /** Size in pixels that text() would cover. */
  measureText(str: string, style: TextStyle2D = {}): { width: number; height: number } {
    const l = this.layout(String(str), style);
    return { width: Math.max(0, l.maxX - l.minX), height: l.maxY - l.minY };
  }
}

/** The engine's immediate-mode 2D layer (drawn over the frame, cleared after it). */
export const draw2d = new Draw2D();
