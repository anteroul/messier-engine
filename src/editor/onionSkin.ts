// Onion skinning for the timeline: outlines of what an animator's objects draw, captured at poses a few frames before
// and after the playhead, and drawn faded over the viewport. 2D shapes and text show their outlines, rigid meshes their
// boxes and skinned meshes their bones (a translucent render of every ghost is out of scope). No DOM here:
// tests/unit/clip-editing.test.ts captures under Node.

import { MeshRenderer, Renderer2D, Shape2D, boxCorners, type Component, type GameObject, type Mat4, type OverlayBuilder, type Point2, type Vec3, type Vec4 } from '../engine';

/** One renderer's outline: points in world space (x, y, z) or, for screen-space 2D, in CSS pixels (x, y). */
export interface OnionShape {
  source: Component;
  /** `loop` / `strip`: a closed or open polyline; `segments`: point pairs; `box`: 8 corners in boxCorners() order. */
  kind: 'loop' | 'strip' | 'segments' | 'box';
  screen: boolean;
  points: number[];
}

/** The outlines of every live renderer under `root` as posed now. `width` / `height` place screen-space 2D. */
export function captureOnion(root: GameObject, width: number, height: number): OnionShape[] {
  const out: OnionShape[] = [];
  const m: Mat4 = new Float32Array(16);
  const visit = (o: GameObject) => {
    if (!o.activeSelf) return;
    for (const c of o.components) {
      if (!c.enabled) continue;
      if (c instanceof Renderer2D) {
        c.targetMatrix(width, height, m);
        const screen = c.space === 'screen';
        let pts: Point2[];
        let closed = true;
        if (c instanceof Shape2D) {
          pts = c.outline();
          closed = c.shape !== 'path' || c.closed;
        } else {
          const [x0, y0, x1, y1] = c.localBounds();
          pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        }
        if (pts.length < 2) continue;
        const points: number[] = [];
        for (const [x, y] of pts) {
          if (screen) points.push(m[0] * x + m[4] * y + m[12], m[1] * x + m[5] * y + m[13]);
          else points.push(m[0] * x + m[4] * y + m[12], m[1] * x + m[5] * y + m[13], m[2] * x + m[6] * y + m[14]);
        }
        out.push({ source: c, kind: closed ? 'loop' : 'strip', screen, points });
      } else if (c instanceof MeshRenderer && c.mesh) {
        const joints = c.joints;
        if (joints.length) {
          // Bones: each joint to its parent, where that is a joint too.
          const set = new Set(joints);
          const points: number[] = [];
          for (const j of joints) {
            const p = j?.parent;
            if (!j || !p || !set.has(p)) continue;
            const a = p.worldMatrix, b = j.worldMatrix;
            points.push(a[12], a[13], a[14], b[12], b[13], b[14]);
          }
          if (points.length) out.push({ source: c, kind: 'segments', screen: false, points });
        } else {
          const w = o.worldMatrix;
          const points: number[] = [];
          for (const [x, y, z] of boxCorners(c.mesh.boundsMin, c.mesh.boundsMax)) {
            points.push(w[0] * x + w[4] * y + w[8] * z + w[12], w[1] * x + w[5] * y + w[9] * z + w[13], w[2] * x + w[6] * y + w[10] * z + w[14]);
          }
          out.push({ source: c, kind: 'box', screen: false, points });
        }
      }
    }
    for (const child of o.children) visit(child);
  };
  visit(root);
  return out;
}

/** `ghost` without the shapes that look the same in `current` (the parts the clip doesn't move at that time). */
export function movedShapes(ghost: readonly OnionShape[], current: readonly OnionShape[]): OnionShape[] {
  const now = new Map(current.map((s) => [s.source, s]));
  return ghost.filter((g) => {
    const c = now.get(g.source);
    if (!c || c.kind !== g.kind || c.screen !== g.screen || c.points.length !== g.points.length) return true;
    return g.points.some((v, i) => Math.abs(v - c.points[i]) > 1e-4 * Math.max(1, Math.abs(v)));
  });
}

/**
 * Draws shapes into the overlay (world space, over everything) and, through `screenLine`, the HUD (screen space).
 */
export function drawOnion(
  shapes: readonly OnionShape[], color: Readonly<Vec4>, overlay: OverlayBuilder, screenLine: (points: Point2[], closed: boolean) => void,
): void {
  for (const s of shapes) {
    if (s.screen) {
      const pts: Point2[] = [];
      for (let i = 0; i + 1 < s.points.length; i += 2) pts.push([s.points[i], s.points[i + 1]]);
      if (s.kind === 'segments') for (let i = 0; i + 1 < pts.length; i += 2) screenLine([pts[i], pts[i + 1]], false);
      else screenLine(pts, s.kind === 'loop');
      continue;
    }
    const pts: Vec3[] = [];
    for (let i = 0; i + 2 < s.points.length; i += 3) pts.push([s.points[i], s.points[i + 1], s.points[i + 2]]);
    if (s.kind === 'box') overlay.wireBox(pts, color, 1.25, true);
    else if (s.kind === 'segments') for (let i = 0; i + 1 < pts.length; i += 2) overlay.line(pts[i], pts[i + 1], color, 1.5, true);
    else overlay.polyline(pts, color, 1.25, true, s.kind === 'loop');
  }
}
