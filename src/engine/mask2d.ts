import { insideClip, rectClipPlanes, type Batch2D, type ClipPlane } from './draw2d';
import type { Scene } from './scene';
import { Renderer2D, type Space2D } from './shapes2d';
import type { Transform } from './transform';

// Masks: a Mask2D cuts the 2D drawn by its object and everything under it (in its own space) to its rectangle, for
// scrolling lists, inventories and panels whose content slides out of view. Masks nest (the content is cut by every
// one above it). Clipping happens on the CPU, triangle by triangle (Batch2D.clipFrom), so a mask can be rotated, and
// world-space ones work too; clicks and HUD picking skip what a mask hides.

/** Fields saved with a scene. Keep in sync with clone(). */
export const MASK2D_FIELDS = ['space', 'anchor', 'width', 'height'] as const;

type Mask2DInit = Partial<Pick<Mask2D, (typeof MASK2D_FIELDS)[number]>>;

/**
 * A rectangle centered on its object that the 2D of the object and its descendants (in the same space) is cut to.
 * It draws nothing itself.
 */
export class Mask2D extends Renderer2D {
  /** Size in local units (meters in world space, pixels in screen space). */
  width = 1;
  height = 1;

  constructor(init: Mask2DInit = {}) {
    super();
    Object.assign(this, init);
  }

  build(_batch: Batch2D): void {}

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }
}

/**
 * The masks over each 2D renderer, as clip planes in its batch's target space (world units, or CSS pixels with y
 * down), for one view size. Remembered per transform until `reset()`, so a frame works each chain out once.
 */
export class Clip2D {
  private readonly cache: [Map<Transform, ClipPlane[] | null>, Map<Transform, ClipPlane[] | null>] = [new Map(), new Map()];
  private readonly m = new Float32Array(16);
  private width = 0;
  private height = 0;
  private any = false;

  /** Starts over for a frame of a scene in a view `width` × `height` CSS pixels. */
  reset(scene: Scene | null, width: number, height: number): void {
    this.cache[0].clear();
    this.cache[1].clear();
    this.width = width;
    this.height = height;
    this.any = !!scene && scene.query(Mask2D).length > 0;
  }

  /** The planes that cut `r` (null: none). */
  planes(r: Renderer2D): ClipPlane[] | null {
    return this.any ? this.of(r.transform, r.space) : null;
  }

  /** Whether a point of `r`'s target space isn't hidden by a mask. */
  shows(r: Renderer2D, x: number, y: number, z = 0): boolean {
    const p = this.planes(r);
    return !p || insideClip(p, x, y, z);
  }

  private of(t: Transform, space: Space2D): ClipPlane[] | null {
    const map = this.cache[space === 'screen' ? 1 : 0];
    const known = map.get(t);
    if (known !== undefined) return known;
    let out = t.parent ? this.of(t.parent, space) : null;
    for (const c of t.gameObject.components) {
      if (!(c instanceof Mask2D) || !c.enabled || c.space !== space) continue;
      const [x0, y0, x1, y1] = c.localBounds();
      const planes = rectClipPlanes(c.targetMatrix(this.width, this.height, this.m), x0, y0, x1, y1);
      out = out ? [...out, ...planes] : planes;
    }
    map.set(t, out);
    return out;
  }
}
