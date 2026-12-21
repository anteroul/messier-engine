import { Component } from './component';
import type { Mat4, Vec4 } from './math';
import { ellipsePoints, rectPoints, regularPolygonPoints, type Batch2D, type Point2 } from './draw2d';
import { fontAtlas, layoutText, TEXT_ALIGNS, TEXT_BASELINES, type TextAlign, type TextBaseline, type TextLayout } from './font';
import { DEFAULT_LAYER_2D, hierarchyRank, layer2DIndex } from './layers2D';
import type { Texture } from './material';

/**
 * Where a 2D renderer draws. `world`: on its object's local XY plane (facing +Z), in world units, depth tested
 * against the scene. `screen`: over the viewport like a HUD, in CSS pixels from `anchor` with +Y up, ignoring the
 * camera; the object's transform still places, rotates and scales it (its Z is ignored).
 */
export type Space2D = 'world' | 'screen';
export const SPACES_2D: readonly Space2D[] = ['world', 'screen'];

export type Anchor2D = 'top-left' | 'top' | 'top-right' | 'left' | 'center' | 'right' | 'bottom-left' | 'bottom' | 'bottom-right';
export const ANCHORS_2D: readonly Anchor2D[] = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'];

/**
 * How much screen-space 2D is scaled in a `viewWidth` × `viewHeight` view, for a scene's `uiHeight` and `uiWidth`
 * (0: that axis doesn't limit it). With both, the smaller factor wins, so a UI laid out for that size fits on both axes
 * (a landscape layout on a portrait phone shrinks to the phone's width). Neither: not scaled at all.
 */
export function uiScale(uiHeight: number, viewHeight: number, uiWidth = 0, viewWidth = 0): number {
  const byHeight = uiHeight > 0 && viewHeight > 0 && Number.isFinite(uiHeight) ? viewHeight / uiHeight : Infinity;
  const byWidth = uiWidth > 0 && viewWidth > 0 && Number.isFinite(uiWidth) ? viewWidth / uiWidth : Infinity;
  const k = Math.min(byHeight, byWidth);
  return k === Infinity ? 1 : k;
}

/** Viewport point (CSS pixels, y down) of a screen anchor. */
export function anchorPoint(anchor: Anchor2D, width: number, height: number): [number, number] {
  const x = anchor.endsWith('left') ? 0 : anchor.endsWith('right') ? width : width / 2;
  const y = anchor.startsWith('top') ? 0 : anchor.startsWith('bottom') ? height : height / 2;
  return [x, y];
}

/** Base of the 2D components: Shape2D, Image2D and Text2D. Colors are display-space RGBA (like CSS), not linear. */
export abstract class Renderer2D extends Component {
  space: Space2D = 'world';
  /** Screen space: the viewport point the object's position is measured from. */
  anchor: Anchor2D = 'center';
  /** The 2D layer it draws in (the project's list, `layers2D()`): higher layers draw on top, within the same space. */
  layer = DEFAULT_LAYER_2D;
  /** Draw order within its layer: higher draws on top. */
  order = 0;

  /** Appends this renderer's triangles to `batch`, whose matrix is already set to the local → target transform. */
  abstract build(batch: Batch2D): void;

  /** Local-space bounds (x0, y0, x1, y1) of what build() draws. */
  abstract localBounds(): [number, number, number, number];

  /** Whether it has a popup open (a dropdown's list), drawn over all other 2D of its space by `_buildPopup()`. */
  _popupOpen(): boolean {
    return false;
  }

  /** Appends the open popup's triangles, after everything else; the batch matrix is set as for build(). */
  _buildPopup(_batch: Batch2D): void {}

  /**
   * The local → target matrix: the world matrix in world space; for screen space, the world matrix's XY mapped to
   * viewport pixels from the anchor (y flipped to point down), scaled by the scene's `uiHeight` and `uiWidth`. `out` is
   * overwritten.
   */
  targetMatrix(viewWidth: number, viewHeight: number, out: Mat4 = new Float32Array(16)): Mat4 {
    const w = this.transform.worldMatrix;
    out.set(w);
    if (this.space === 'screen') {
      const [ax, ay] = anchorPoint(this.anchor, viewWidth, viewHeight);
      const scene = this.attached ? this.gameObject.scene : null;
      const k = uiScale(scene?.uiHeight ?? 0, viewHeight, scene?.uiWidth ?? 0, viewWidth);
      for (const c of [0, 4, 12]) {
        out[c] = w[c] * k;
        out[c + 1] = -w[c + 1] * k;
      }
      out[12] += ax;
      out[13] += ay;
      out[2] = out[6] = out[14] = 0;
    }
    return out;
  }
}

/**
 * Compares two 2D renderers of one space and scene by drawing order (negative: `a` draws first, under `b`): by layer,
 * then `order`, then the hierarchy (parents under their children, earlier siblings under later ones).
 */
export function compare2D(a: Renderer2D, b: Renderer2D): number {
  return layer2DIndex(a.layer) - layer2DIndex(b.layer) || a.order - b.order || hierarchyRank(a.transform) - hierarchyRank(b.transform);
}

export type ShapeKind2D = 'rectangle' | 'ellipse' | 'polygon' | 'path';
export const SHAPE_KINDS_2D: readonly ShapeKind2D[] = ['rectangle', 'ellipse', 'polygon', 'path'];

/** Fields saved with a scene (`points` is saved separately because its length varies). Keep in sync with clone(). */
export const SHAPE2D_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'shape', 'width', 'height', 'cornerRadius', 'sides', 'closed', 'filled', 'fillColor', 'strokeWidth', 'strokeColor',
] as const;

type Shape2DInit = Partial<Pick<Shape2D, (typeof SHAPE2D_FIELDS)[number] | 'points'>>;

/**
 * A filled and/or outlined 2D shape centered on its object: a (rounded) rectangle, an ellipse, a regular polygon, or a
 * path through `points`.
 */
export class Shape2D extends Renderer2D {
  shape: ShapeKind2D = 'rectangle';
  /** Size in local units (meters in world space, pixels in screen space). */
  width = 1;
  height = 1;
  /** Rectangle: corner radius. */
  cornerRadius = 0;
  /** Polygon: number of sides. */
  sides = 6;
  /** Path: flat list of local x, y coordinates. */
  points: number[] = [];
  /** Path: join the last point back to the first (open paths are only stroked). */
  closed = true;
  filled = true;
  fillColor: Vec4 = [1, 1, 1, 1];
  /** Outline width in local units; 0 = no outline. */
  strokeWidth = 0;
  strokeColor: Vec4 = [0, 0, 0, 1];

  constructor(init: Shape2DInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** The shape's outline in local coordinates. */
  outline(): Point2[] {
    const hw = this.width / 2, hh = this.height / 2;
    switch (this.shape) {
      case 'ellipse':
        return ellipsePoints(0, 0, hw, hh, 64);
      case 'polygon':
        return regularPolygonPoints(0, 0, hw, hh, this.sides);
      case 'path': {
        const pts: Point2[] = [];
        for (let i = 0; i + 1 < this.points.length; i += 2) pts.push([this.points[i], this.points[i + 1]]);
        return pts;
      }
      default:
        return rectPoints(-hw, -hh, hw, hh, this.cornerRadius);
    }
  }

  build(batch: Batch2D): void {
    const pts = this.outline();
    const closed = this.shape !== 'path' || this.closed;
    if (this.filled && closed) {
      if (this.shape === 'path') batch.fillPolygon(pts, this.fillColor);
      else batch.fillConvex(pts, this.fillColor);
    }
    if (this.strokeWidth > 0) batch.stroke(pts, closed, this.strokeWidth, this.strokeColor);
  }

  localBounds(): [number, number, number, number] {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of this.outline()) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    if (x0 > x1) return [0, 0, 0, 0];
    const s = this.strokeWidth > 0 ? this.strokeWidth / 2 : 0;
    return [x0 - s, y0 - s, x1 + s, y1 + s];
  }
}

/** Fields saved with a scene (`texture` is saved separately, as a ref). Keep in sync with clone(). */
export const IMAGE2D_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'width', 'height', 'color', 'region', 'preserveAspect', 'border', 'borderScale', 'flipX', 'flipY', 'fill',
  'fillOrigin',
] as const;

/** The side a partly filled image or bar fills from. */
export type FillOrigin = 'left' | 'right' | 'bottom' | 'top';
export const FILL_ORIGINS: readonly FillOrigin[] = ['left', 'right', 'bottom', 'top'];

/** The part of the rectangle (x0, y0)–(x1, y1) a `fraction` (0…1) filled from `origin` covers. */
export function fillRect(x0: number, y0: number, x1: number, y1: number, fraction: number, origin: FillOrigin): [number, number, number, number] {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 1;
  switch (origin) {
    case 'right':
      return [x1 - (x1 - x0) * f, y0, x1, y1];
    case 'bottom':
      return [x0, y0, x1, y0 + (y1 - y0) * f];
    case 'top':
      return [x0, y1 - (y1 - y0) * f, x1, y1];
    default:
      return [x0, y0, x0 + (x1 - x0) * f, y1];
  }
}

type Image2DInit = Partial<Pick<Image2D, (typeof IMAGE2D_FIELDS)[number] | 'texture'>>;

/**
 * An image (or a region of one, like a sprite sheet frame) on a rectangle centered on its object, times `color`.
 * Without a texture it's a plain rectangle of `color`. Images are drawn as display colors, like the rest of 2D.
 */
export class Image2D extends Renderer2D {
  texture: Texture | null = null;
  /** Size in local units (meters in world space, pixels in screen space). */
  width = 1;
  height = 1;
  /** Multiplies the image (display-space RGBA). */
  color: Vec4 = [1, 1, 1, 1];
  /** The part of the image shown: x, y, width, height as fractions of the image, from its top-left corner. */
  region: Vec4 = [0, 0, 1, 1];
  /** Fits the image inside width × height at its own aspect ratio instead of stretching it. */
  preserveAspect = false;
  /**
   * Nine-slice borders in image pixels (left, bottom, right, top; all 0: none): the corners keep their size and the
   * edges and middle stretch, for panels and frames of any size.
   */
  border: Vec4 = [0, 0, 0, 0];
  /** Local units per image pixel of the border (1: a pixel per pixel in screen space). */
  borderScale = 1;
  /** Mirrors the image left to right. */
  flipX = false;
  /** Mirrors the image top to bottom. */
  flipY = false;
  /** How much of it is shown, 0…1, from `fillOrigin`: a health bar or a loading bar (1: all of it). */
  fill = 1;
  fillOrigin: FillOrigin = 'left';

  constructor(init: Image2DInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** Half the drawn size: width × height, or the image's aspect fitted inside it. */
  private halfSize(): [number, number] {
    let w = this.width, h = this.height;
    const t = this.texture;
    if (this.preserveAspect && t && t.source.width > 0 && t.source.height > 0) {
      const aspect = Math.abs((t.source.width * this.region[2]) / (t.source.height * this.region[3]));
      if (Number.isFinite(aspect) && aspect > 0) {
        if (w / h > aspect) w = h * aspect;
        else h = w / aspect;
      }
    }
    return [w / 2, h / 2];
  }

  build(batch: Batch2D): void {
    const [hw, hh] = this.halfSize();
    if (this.fill <= 0) return;
    const start = batch.vertexCount;
    if (!this.texture) batch.fillConvex(rectPoints(-hw, -hh, hw, hh), this.color);
    else batch.slicedImage(this.texture, -hw, -hh, hw, hh, this.region, this.color, this.border, this.borderScale, this.flipX, this.flipY);
    if (this.fill < 1) batch.clipLocal(start, ...fillRect(-hw, -hh, hw, hh, this.fill, this.fillOrigin));
  }

  localBounds(): [number, number, number, number] {
    const [hw, hh] = this.halfSize();
    return [-hw, -hh, hw, hh];
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const TEXT2D_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'text', 'fontSize', 'fontFamily', 'bold', 'color', 'align', 'verticalAlign', 'lineHeight', 'maxWidth',
  'outlineWidth', 'outlineColor',
] as const;

type Text2DInit = Partial<Pick<Text2D, (typeof TEXT2D_FIELDS)[number]>>;

/** Text drawn with a distance-field font, so it stays sharp at any size. */
export class Text2D extends Renderer2D {
  text = 'Text';
  /** Em size in local units (meters in world space, pixels in screen space). */
  fontSize = 0.5;
  /** CSS font family, e.g. 'sans-serif', 'serif', 'monospace' or 'Georgia, serif'. */
  fontFamily = 'sans-serif';
  bold = false;
  color: Vec4 = [1, 1, 1, 1];
  /** Which side of each line is at the object's origin. */
  align: TextAlign = 'center';
  /** Which side of the text block is at the object's origin. */
  verticalAlign: TextBaseline = 'middle';
  /** Line spacing as a multiple of the font size. */
  lineHeight = 1.2;
  /** Wraps at spaces to fit this width in local units; 0 = no wrapping. */
  maxWidth = 0;
  /** Outline width in local units; 0 = none. Reaches up to about 0.15 × fontSize. */
  outlineWidth = 0;
  outlineColor: Vec4 = [0, 0, 0, 1];

  private _layout: TextLayout | null = null;
  private _layoutKey = '';

  constructor(init: Text2DInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** The current layout, cached until a field that affects it (or the font atlas) changes. */
  layout(): TextLayout {
    const align = TEXT_ALIGNS.includes(this.align) ? this.align : 'left';
    const verticalAlign = TEXT_BASELINES.includes(this.verticalAlign) ? this.verticalAlign : 'top';
    const key = [fontAtlas.generation, this.text, this.fontSize, this.fontFamily, this.bold, align, verticalAlign, this.lineHeight, this.maxWidth].join('\u0001');
    if (!this._layout || key !== this._layoutKey) {
      this._layout = layoutText(String(this.text), {
        size: this.fontSize,
        family: this.fontFamily,
        bold: this.bold,
        align,
        verticalAlign,
        lineHeight: this.lineHeight,
        maxWidth: this.maxWidth,
      });
      this._layoutKey = key;
    }
    return this._layout;
  }

  build(batch: Batch2D): void {
    batch.text(this.layout(), this.fontSize, this.color, this.outlineWidth, this.outlineColor);
  }

  localBounds(): [number, number, number, number] {
    const l = this.layout();
    if (l.minX > l.maxX) return [0, l.minY, 0, l.maxY];
    const o = Math.max(0, this.outlineWidth);
    return [l.minX - o, l.minY - o, l.maxX + o, l.maxY + o];
  }
}
