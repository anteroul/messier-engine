import { Component } from './component';
import { ellipsePoints, rectPoints, type Batch2D } from './draw2d';
import { fontAtlas, layoutText, type TextAlign, type TextLayout } from './font';
import { input, type TextEdit } from './input';
import { Clip2D } from './mask2d';
import type { Texture } from './material';
import type { Mat4, Vec4 } from './math';
import type { GameObject, Scene } from './scene';
import { compare2D, fillRect, Renderer2D, type FillOrigin } from './shapes2d';
import { Signal } from './signal';
import { Time } from './time';

// Game UI: widgets that draw themselves like Shape2D and Text2D (screen space by default, scaled by the scene's
// `uiHeight`), and the `ui` system that hands them the pointer, touches, the keyboard and gamepads while the scene
// runs. Each finger is a pointer of its own, so a virtual stick and a button work at once. A press that lands on a
// widget is taken from the game: `input.consume('MouseLeft')` for the mouse, `TouchPoint.ui` for a finger. The keyboard
// and gamepads move the focus between widgets (arrows, the D-pad or the left stick), press the focused one (Enter,
// Space, A / ✕) and cancel (Esc, B / ○, `ui.cancelled`). A focused TextField takes the keyboard's typing instead
// (`input.textInput`). An open Dropdown's list draws over everything and takes the next press. Widgets can wear images
// (nine-sliced by `imageBorder`) instead of their drawn shapes. `Layout2D` stacks its children in a row or a column.

/** The UI's accent: focus rings, checks, slider fills. */
const ACCENT: Vec4 = [0.13, 0.83, 0.93, 1];

const mix = (c: Readonly<Vec4>, to: Readonly<Vec4>, t: number): Vec4 => [
  c[0] + (to[0] - c[0]) * t,
  c[1] + (to[1] - c[1]) * t,
  c[2] + (to[2] - c[2]) * t,
  c[3],
];
const WHITE: Vec4 = [1, 1, 1, 1];
const BLACK: Vec4 = [0, 0, 0, 1];
const faded = (c: Readonly<Vec4>, k: number): Vec4 => [c[0], c[1], c[2], c[3] * k];

/** A batch matrix moved by (dx, dy) in local units: for parts of a widget drawn off its center. */
function shifted(m: Mat4 | null, dx: number, dy: number, out: Mat4): Mat4 {
  if (!m) {
    out.fill(0);
    out[0] = out[5] = out[10] = out[15] = 1;
    out[12] = dx;
    out[13] = dy;
    return out;
  }
  out.set(m);
  out[12] = m[0] * dx + m[4] * dy + m[12];
  out[13] = m[1] * dx + m[5] * dy + m[13];
  out[14] = m[2] * dx + m[6] * dy + m[14];
  return out;
}

const FULL_IMAGE: Vec4 = [0, 0, 1, 1];

/**
 * A widget's background over (x0, y0)–(x1, y1): its `image` nine-sliced by `border` (image pixels, a local unit each)
 * times `color`, or without one a rectangle of `color` with rounded corners.
 */
function skin(batch: Batch2D, image: Texture | null, x0: number, y0: number, x1: number, y1: number, color: Readonly<Vec4>, border: Readonly<Vec4>, radius: number): void {
  if (image) batch.slicedImage(image, x0, y0, x1, y1, FULL_IMAGE, color, border);
  else batch.fillConvex(rectPoints(x0, y0, x1, y1, Math.max(0, Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2))), color);
}

/** A text layout cached until what shapes it changes (or the font atlas starts over). */
class CachedText {
  private layout: TextLayout | null = null;
  private key = '';

  get(text: string, size: number, bold: boolean, align: TextAlign): TextLayout {
    const key = `${fontAtlas.generation}\u0001${text}\u0001${size}\u0001${bold}\u0001${align}`;
    if (!this.layout || key !== this.key) {
      this.layout = layoutText(text, { size, family: 'sans-serif', bold, align, verticalAlign: 'middle', lineHeight: 1.2, maxWidth: 0 });
      this.key = key;
    }
    return this.layout;
  }
}

/**
 * Base of the UI widgets: a box centered on its object that takes the pointer (and, for most, the focus). Draws in
 * screen space unless set otherwise; local units are pixels there (before the scene's `uiHeight` scaling).
 */
export abstract class Widget2D extends Renderer2D {
  /** Takes clicks, drags and the focus; when off, it's drawn dimmed and ignored. */
  interactable = true;

  /** A pointer is over it (the mouse; fingers don't hover). */
  _hovered = false;
  /** Held down by a pointer. */
  _pressed = false;

  constructor() {
    super();
    this.space = 'screen';
  }

  /** Whether the keyboard and gamepads can move the focus to it. */
  get focusable(): boolean {
    return true;
  }

  /** The widget has the keyboard and gamepad focus (`ui.focused`). */
  get focused(): boolean {
    return ui.focused === this;
  }

  /** A pointer went down on it, at a local point. */
  _pointerDown(_x: number, _y: number): void {
    this._pressed = true;
  }

  /** The pointer that went down on it moved (it keeps it until it's let go, inside or not). */
  _pointerMove(_x: number, _y: number): void {}

  /** That pointer was let go: `inside` when over the widget. */
  _pointerUp(_x: number, _y: number, _inside: boolean): void {
    this._pressed = false;
  }

  /** Enter, Space or A / ✕ while it has the focus. */
  _submit(): void {}

  /** Esc or B / ○ while it has the focus: true when it used it (an open dropdown closes), else `ui.cancelled` fires. */
  _cancel(): boolean {
    return false;
  }

  /** The mouse is over it, at a local point (every frame it's hovered). */
  _pointerHover(_x: number, _y: number): void {}

  /** Whether a local point is on it: its bounds (and an open dropdown's list). */
  _hit(u: number, v: number): boolean {
    const [x0, y0, x1, y1] = this.localBounds();
    return u >= x0 && u <= x1 && v >= y0 && v <= y1;
  }

  /** Whether it takes typed text while it has the focus (Space types, left and right move a caret, scripts get no keys). */
  get _takesText(): boolean {
    return false;
  }

  /** This update's typing (`input.textInput`), while it has the focus and takes text. */
  _type(_edits: readonly TextEdit[]): void {}

  /** It got the focus. */
  _focus(): void {}

  /** It lost the focus. */
  _blur(): void {}

  /** An arrow (dx, dy: -1, 0 or 1; y up) while it has the focus. True when it used it (a slider's left and right). */
  _adjust(_dx: number, _dy: number): boolean {
    return false;
  }

  /** The focus ring, around `bounds`. */
  protected drawFocus(batch: Batch2D, radius: number): void {
    if (!this.focused) return;
    const [x0, y0, x1, y1] = this.localBounds();
    batch.stroke(rectPoints(x0 - 3, y0 - 3, x1 + 3, y1 + 3, radius + 3), true, 2, ACCENT);
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const BUTTON_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'text', 'fontSize', 'bold', 'width', 'height', 'cornerRadius', 'color', 'textColor', 'action',
  'imageBorder',
] as const;
/** Image fields, saved separately as refs. */
export const BUTTON_IMAGES = ['image'] as const;

type ButtonInit = Partial<Pick<Button, (typeof BUTTON_FIELDS)[number] | (typeof BUTTON_IMAGES)[number]>>;

/**
 * A button with a label. `clicked` fires when it's clicked or tapped (let go over it), or pressed with the keyboard or
 * a gamepad while it has the focus. With an `action`, it also holds that input action while pressed, so it works as an
 * on-screen control: `input.pressed('jump')` sees a tap on a button whose action is `jump`.
 */
export class Button extends Widget2D {
  text = 'Button';
  fontSize = 18;
  bold = true;
  width = 160;
  height = 44;
  cornerRadius = 8;
  /** Background, display-space RGBA. It lightens under the mouse and darkens while pressed. */
  color: Vec4 = [0.16, 0.18, 0.21, 0.92];
  textColor: Vec4 = [1, 1, 1, 1];
  /** An input action held while the button is (empty: none). */
  action = '';
  /** An image drawn instead of the rounded rectangle, times `color` (set the color white to show it as it is). */
  image: Texture | null = null;
  /** Nine-slice borders of its images, in image pixels (left, bottom, right, top; all 0: stretched whole). */
  imageBorder: Vec4 = [0, 0, 0, 0];
  readonly clicked = new Signal<[]>();

  private readonly _label = new CachedText();

  constructor(init: ButtonInit = {}) {
    super();
    Object.assign(this, init);
  }

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }

  build(batch: Batch2D): void {
    const on = this.interactable;
    let bg = this.color;
    if (on && this._pressed) bg = mix(bg, BLACK, 0.25);
    else if (on && (this._hovered || this.focused)) bg = mix(bg, WHITE, 0.14);
    const k = on ? 1 : 0.45;
    const [x0, y0, x1, y1] = this.localBounds();
    skin(batch, this.image, x0, y0, x1, y1, faded(bg, k), this.imageBorder, this.cornerRadius);
    if (this.text) batch.text(this._label.get(String(this.text), this.fontSize, this.bold, 'center'), this.fontSize, faded(this.textColor, k));
    this.drawFocus(batch, this.cornerRadius);
  }

  _pointerDown(x: number, y: number): void {
    super._pointerDown(x, y);
    if (this.action) input.pressAction(this.action);
  }

  _pointerUp(x: number, y: number, inside: boolean): void {
    super._pointerUp(x, y, inside);
    if (this.action) input.releaseAction(this.action);
    if (inside) this.clicked.emit();
  }

  _submit(): void {
    if (this.action) {
      input.pressAction(this.action);
      input.releaseAction(this.action);
    }
    this.clicked.emit();
  }

  clone(): Button {
    const b = new Button({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, interactable: this.interactable, text: this.text,
      fontSize: this.fontSize, bold: this.bold, width: this.width, height: this.height, cornerRadius: this.cornerRadius,
      color: [...this.color], textColor: [...this.textColor], action: this.action, image: this.image, imageBorder: [...this.imageBorder],
    });
    b.enabled = this.enabled;
    return b;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const TOGGLE_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'text', 'fontSize', 'checked', 'width', 'height', 'color', 'textColor', 'checkColor',
  'imageBorder',
] as const;
/** Image fields, saved separately as refs. */
export const TOGGLE_IMAGES = ['image', 'checkImage'] as const;

type ToggleInit = Partial<Pick<Toggle, (typeof TOGGLE_FIELDS)[number] | (typeof TOGGLE_IMAGES)[number]>>;

/** A checkbox with a label: clicking it (or submitting it with the focus) flips `checked` and fires `changed`. */
export class Toggle extends Widget2D {
  text = 'Toggle';
  fontSize = 16;
  checked = false;
  width = 160;
  height = 28;
  /** The box, display-space RGBA. */
  color: Vec4 = [0.16, 0.18, 0.21, 0.92];
  textColor: Vec4 = [1, 1, 1, 1];
  checkColor: Vec4 = [...ACCENT];
  /** The box's image instead of the rounded square, times `color`. */
  image: Texture | null = null;
  /** The check mark's image instead of the inner square, times `checkColor`. */
  checkImage: Texture | null = null;
  /** Nine-slice borders of its images, in image pixels (left, bottom, right, top; all 0: stretched whole). */
  imageBorder: Vec4 = [0, 0, 0, 0];
  readonly changed = new Signal<[checked: boolean]>();

  private readonly _label = new CachedText();
  private readonly _m = new Float32Array(16);

  constructor(init: ToggleInit = {}) {
    super();
    Object.assign(this, init);
  }

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }

  build(batch: Batch2D): void {
    const on = this.interactable;
    const k = on ? 1 : 0.45;
    const box = this.height;
    const x0 = -this.width / 2, y0 = -this.height / 2;
    const bg = on && (this._hovered || this.focused) ? mix(this.color, WHITE, 0.14) : this.color;
    skin(batch, this.image, x0, y0, x0 + box, y0 + box, faded(bg, k), this.imageBorder, box * 0.2);
    if (this.checked) {
      if (this.checkImage) batch.slicedImage(this.checkImage, x0, y0, x0 + box, y0 + box, FULL_IMAGE, faded(this.checkColor, k));
      else {
        const m = box * 0.24;
        batch.fillConvex(rectPoints(x0 + m, y0 + m, x0 + box - m, y0 + box - m, box * 0.1), faded(this.checkColor, k));
      }
    }
    if (this.text) {
      const matrix = batch.matrix;
      batch.matrix = shifted(matrix, x0 + box + this.fontSize * 0.5, 0, this._m);
      batch.text(this._label.get(String(this.text), this.fontSize, false, 'left'), this.fontSize, faded(this.textColor, k));
      batch.matrix = matrix;
    }
    this.drawFocus(batch, box * 0.2);
  }

  _pointerUp(x: number, y: number, inside: boolean): void {
    super._pointerUp(x, y, inside);
    if (inside) this.flip();
  }

  _submit(): void {
    this.flip();
  }

  private flip(): void {
    this.checked = !this.checked;
    this.changed.emit(this.checked);
  }

  clone(): Toggle {
    const t = new Toggle({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, interactable: this.interactable, text: this.text,
      fontSize: this.fontSize, checked: this.checked, width: this.width, height: this.height, color: [...this.color],
      textColor: [...this.textColor], checkColor: [...this.checkColor], image: this.image, checkImage: this.checkImage,
      imageBorder: [...this.imageBorder],
    });
    t.enabled = this.enabled;
    return t;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const SLIDER_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'value', 'min', 'max', 'step', 'width', 'height', 'color', 'fillColor', 'handleColor',
  'imageBorder',
] as const;
/** Image fields, saved separately as refs. */
export const SLIDER_IMAGES = ['image', 'fillImage', 'handleImage'] as const;

type SliderInit = Partial<Pick<Slider, (typeof SLIDER_FIELDS)[number] | (typeof SLIDER_IMAGES)[number]>>;

/**
 * A value between `min` and `max` on a bar: dragged along it, or moved with left and right while it has the focus,
 * firing `changed`. Not interactable, it's a progress bar (no handle): set `value` from a script.
 */
export class Slider extends Widget2D {
  value = 0.5;
  min = 0;
  max = 1;
  /** Values snap to multiples of this from `min` (0: any value). */
  step = 0;
  width = 200;
  height = 24;
  /** The track, display-space RGBA. */
  color: Vec4 = [0.16, 0.18, 0.21, 0.92];
  fillColor: Vec4 = [...ACCENT];
  handleColor: Vec4 = [1, 1, 1, 1];
  /** The track's image, times `color`. */
  image: Texture | null = null;
  /** The filled part's image (cut at the value, not squeezed), times `fillColor`. */
  fillImage: Texture | null = null;
  /** The handle's image instead of the disc, times `handleColor`. */
  handleImage: Texture | null = null;
  /** Nine-slice borders of its images, in image pixels (left, bottom, right, top; all 0: stretched whole). */
  imageBorder: Vec4 = [0, 0, 0, 0];
  readonly changed = new Signal<[value: number]>();

  constructor(init: SliderInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** Where the value sits, 0…1. */
  get fraction(): number {
    const span = this.max - this.min;
    return span > 0 ? Math.min(1, Math.max(0, (this.value - this.min) / span)) : 0;
  }

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }

  build(batch: Batch2D): void {
    const on = this.interactable;
    const x0 = -this.width / 2, x1 = this.width / 2;
    // The handle's room at either end, when there is one.
    const r = on ? this.height / 2 : 0;
    const bar = on ? this.height * 0.36 : this.height;
    const t0 = x0 + r, t1 = x1 - r;
    const fx = t0 + (t1 - t0) * this.fraction;
    const round = bar / 2;
    skin(batch, this.image, x0, -bar / 2, x1, bar / 2, this.color, this.imageBorder, round);
    if (this.fillImage) {
      const start = batch.vertexCount;
      skin(batch, this.fillImage, x0, -bar / 2, x1, bar / 2, this.fillColor, this.imageBorder, round);
      batch.clipLocal(start, x0, -bar / 2, fx, bar / 2);
    } else if (fx > x0 + 0.5) {
      batch.fillConvex(rectPoints(x0, -bar / 2, Math.max(fx, x0 + Math.min(this.width, 2 * round)), bar / 2, round), this.fillColor);
    }
    if (on) {
      const hover = this._hovered || this.focused || this._pressed;
      const color = hover ? mix(this.handleColor, ACCENT, 0.25) : this.handleColor;
      if (this.handleImage) batch.slicedImage(this.handleImage, fx - r, -r, fx + r, r, FULL_IMAGE, color);
      else batch.fillConvex(ellipsePoints(fx, 0, r, r, 32), color);
    }
    this.drawFocus(batch, this.height / 2);
  }

  /** Sets the value (clamped and snapped), firing `changed` when it changes. */
  setValue(v: number): void {
    let next = Math.min(Math.max(this.min, this.max), Math.max(Math.min(this.min, this.max), Number.isFinite(v) ? v : this.min));
    if (this.step > 0) next = Math.min(this.max, this.min + Math.round((next - this.min) / this.step) * this.step);
    if (next === this.value) return;
    this.value = next;
    this.changed.emit(next);
  }

  _pointerDown(x: number, y: number): void {
    super._pointerDown(x, y);
    this.drag(x);
  }

  _pointerMove(x: number): void {
    this.drag(x);
  }

  _adjust(dx: number): boolean {
    if (!dx) return false;
    const step = this.step > 0 ? this.step : (this.max - this.min) / 20;
    this.setValue(this.value + dx * step);
    return true;
  }

  private drag(x: number): void {
    const r = this.height / 2;
    const span = this.width - 2 * r;
    const t = span > 0 ? (x + this.width / 2 - r) / span : 0;
    this.setValue(this.min + Math.min(1, Math.max(0, t)) * (this.max - this.min));
  }

  clone(): Slider {
    const s = new Slider({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, interactable: this.interactable, value: this.value,
      min: this.min, max: this.max, step: this.step, width: this.width, height: this.height, color: [...this.color],
      fillColor: [...this.fillColor], handleColor: [...this.handleColor], image: this.image, fillImage: this.fillImage, handleImage: this.handleImage,
      imageBorder: [...this.imageBorder],
    });
    s.enabled = this.enabled;
    return s;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const STICK_FIELDS = ['space', 'anchor', 'layer', 'order', 'interactable', 'radius', 'action', 'color', 'knobColor'] as const;

type StickInit = Partial<Pick<VirtualStick, (typeof STICK_FIELDS)[number]>>;

/**
 * An on-screen joystick for touch screens: dragging its knob presses its input `action` (a vector such as the
 * built-in `move`, or an axis) by how far it's pushed, y up. Usually anchored to a bottom corner.
 */
export class VirtualStick extends Widget2D {
  /** The base's radius; the knob goes as far as its edge. */
  radius = 60;
  action = 'move';
  color: Vec4 = [1, 1, 1, 0.16];
  knobColor: Vec4 = [1, 1, 1, 0.55];

  /** Where the knob is pushed, -1…1 each way (y up). */
  readonly knob: [number, number] = [0, 0];

  constructor(init: StickInit = {}) {
    super();
    this.anchor = 'bottom-left';
    Object.assign(this, init);
  }

  get focusable(): boolean {
    return false;
  }

  localBounds(): [number, number, number, number] {
    return [-this.radius, -this.radius, this.radius, this.radius];
  }

  build(batch: Batch2D): void {
    const r = Math.max(0, this.radius);
    const k = this.interactable ? 1 : 0.45;
    batch.fillConvex(ellipsePoints(0, 0, r, r, 48), faded(this.color, k));
    const kr = r * 0.42;
    const pressed = this._pressed ? 1 : 0.8;
    batch.fillConvex(ellipsePoints(this.knob[0] * r, this.knob[1] * r, kr, kr, 32), faded(this.knobColor, k * pressed));
  }

  _pointerDown(x: number, y: number): void {
    super._pointerDown(x, y);
    this._pointerMove(x, y);
  }

  _pointerMove(x: number, y: number): void {
    const r = Math.max(1e-6, this.radius);
    let kx = x / r, ky = y / r;
    const len = Math.hypot(kx, ky);
    if (len > 1) {
      kx /= len;
      ky /= len;
    }
    this.knob[0] = kx;
    this.knob[1] = ky;
    if (this.action) input.pressAction(this.action, kx, ky);
  }

  _pointerUp(x: number, y: number, inside: boolean): void {
    super._pointerUp(x, y, inside);
    this.knob[0] = this.knob[1] = 0;
    if (this.action) input.releaseAction(this.action);
  }

  clone(): VirtualStick {
    const s = new VirtualStick({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, interactable: this.interactable, radius: this.radius,
      action: this.action, color: [...this.color], knobColor: [...this.knobColor],
    });
    s.enabled = this.enabled;
    return s;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const PROGRESS_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'value', 'min', 'max', 'fillOrigin', 'width', 'height', 'cornerRadius', 'color', 'fillColor', 'imageBorder',
] as const;
/** Image fields, saved separately as refs. */
export const PROGRESS_IMAGES = ['image', 'fillImage'] as const;

type ProgressInit = Partial<Pick<ProgressBar, (typeof PROGRESS_FIELDS)[number] | (typeof PROGRESS_IMAGES)[number]>>;

/**
 * A bar filled from `fillOrigin` by where `value` sits between `min` and `max`: health, loading, a cooldown. It only
 * shows a value (set it from a script) and takes no input. The fill is cut, not squeezed, so its image keeps its shape.
 */
export class ProgressBar extends Renderer2D {
  value = 0.5;
  min = 0;
  max = 1;
  /** The side it fills from. */
  fillOrigin: FillOrigin = 'left';
  width = 200;
  height = 16;
  cornerRadius = 8;
  /** The empty bar, display-space RGBA. */
  color: Vec4 = [0.16, 0.18, 0.21, 0.92];
  fillColor: Vec4 = [...ACCENT];
  /** The empty bar's image, times `color`. */
  image: Texture | null = null;
  /** The fill's image, times `fillColor`. */
  fillImage: Texture | null = null;
  /** Nine-slice borders of its images, in image pixels (left, bottom, right, top; all 0: stretched whole). */
  imageBorder: Vec4 = [0, 0, 0, 0];

  constructor(init: ProgressInit = {}) {
    super();
    this.space = 'screen';
    Object.assign(this, init);
  }

  /** How full it is, 0…1. */
  get fraction(): number {
    const span = this.max - this.min;
    return span !== 0 && Number.isFinite(span) ? Math.min(1, Math.max(0, (this.value - this.min) / span)) : 0;
  }

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }

  build(batch: Batch2D): void {
    const [x0, y0, x1, y1] = this.localBounds();
    skin(batch, this.image, x0, y0, x1, y1, this.color, this.imageBorder, this.cornerRadius);
    const f = this.fraction;
    if (f <= 0) return;
    const start = batch.vertexCount;
    skin(batch, this.fillImage, x0, y0, x1, y1, this.fillColor, this.imageBorder, this.cornerRadius);
    if (f < 1) batch.clipLocal(start, ...fillRect(x0, y0, x1, y1, f, this.fillOrigin));
  }

  clone(): ProgressBar {
    const p = new ProgressBar({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, value: this.value, min: this.min, max: this.max,
      fillOrigin: this.fillOrigin, width: this.width, height: this.height, cornerRadius: this.cornerRadius, color: [...this.color],
      fillColor: [...this.fillColor], image: this.image, fillImage: this.fillImage, imageBorder: [...this.imageBorder],
    });
    p.enabled = this.enabled;
    return p;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const TEXT_FIELD_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'text', 'placeholder', 'maxLength', 'password', 'fontSize', 'width', 'height', 'cornerRadius',
  'color', 'textColor', 'placeholderColor', 'imageBorder',
] as const;
/** Image fields, saved separately as refs. */
export const TEXT_FIELD_IMAGES = ['image'] as const;

type TextFieldInit = Partial<Pick<TextField, (typeof TEXT_FIELD_FIELDS)[number] | (typeof TEXT_FIELD_IMAGES)[number]>>;

/** The font text fields and dropdowns use. */
const UI_FONT = { family: 'sans-serif', bold: false };

/**
 * A one-line box to type text into (a name, a chat message, a code). Clicking it (or moving the focus to it) gives it
 * the keyboard: typing goes in at the caret, left / right / Home / End move it, Backspace and Delete erase, and the
 * game's scripts get no keys meanwhile. `changed` fires on every edit, `submitted` on Enter; Esc lets go of it. On a
 * touch screen the built game shows the keyboard when it's tapped.
 */
export class TextField extends Widget2D {
  text = '';
  /** Shown, dimmed, while the text is empty. */
  placeholder = 'Type here…';
  /** The most characters it takes (0: any number). */
  maxLength = 0;
  /** Shows a dot for each character. */
  password = false;
  fontSize = 18;
  width = 240;
  height = 40;
  cornerRadius = 6;
  /** The box, display-space RGBA. */
  color: Vec4 = [0.1, 0.11, 0.13, 0.92];
  textColor: Vec4 = [1, 1, 1, 1];
  placeholderColor: Vec4 = [1, 1, 1, 0.4];
  /** The box's image instead of the rounded rectangle, times `color`. */
  image: Texture | null = null;
  /** Nine-slice borders of its image, in image pixels (left, bottom, right, top; all 0: stretched whole). */
  imageBorder: Vec4 = [0, 0, 0, 0];
  readonly changed = new Signal<[text: string]>();
  readonly submitted = new Signal<[text: string]>();

  /** Where typing goes, in characters from the start. */
  private _caret = 0;
  /** How far the text is moved left so the caret stays in the box. */
  private _scroll = 0;
  /** When the caret last moved (it blinks from then on). */
  private _blink = 0;
  private readonly _label = new CachedText();
  private readonly _m = new Float32Array(16);

  constructor(init: TextFieldInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** Where typing goes, in characters from the start (clamped to the text). */
  get caret(): number {
    return Math.min(Math.max(0, this._caret), Array.from(this.text).length);
  }
  set caret(i: number) {
    this._caret = Number.isFinite(i) ? Math.round(i) : 0;
    this._blink = Time.unscaledTime;
  }

  get _takesText(): boolean {
    return true;
  }

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }

  private get pad(): number {
    return Math.max(0, Math.min(this.fontSize * 0.5, this.width / 4));
  }

  /** The characters as drawn (dots for a password). */
  private shown(): string[] {
    const chars = Array.from(this.text);
    return this.password ? chars.map(() => '•') : chars;
  }

  /** How far from the text's start each caret position is, in local units. */
  private stops(): number[] {
    const out = [0];
    let x = 0;
    for (const ch of this.shown()) out.push((x += fontAtlas.glyph(ch, UI_FONT).advance * this.fontSize));
    return out;
  }

  build(batch: Batch2D): void {
    const on = this.interactable;
    const k = on ? 1 : 0.45;
    const [x0, y0, x1, y1] = this.localBounds();
    const bg = on && (this._hovered || this.focused) ? mix(this.color, WHITE, this.focused ? 0.08 : 0.04) : this.color;
    skin(batch, this.image, x0, y0, x1, y1, faded(bg, k), this.imageBorder, this.cornerRadius);
    const left = x0 + this.pad, right = x1 - this.pad;
    const stops = this.stops();
    const caret = this.caret;
    // Keep the caret in view, and no blank past the end of a long text.
    const room = Math.max(0, right - left);
    const end = stops[stops.length - 1];
    if (stops[caret] - this._scroll > room) this._scroll = stops[caret] - room;
    if (stops[caret] < this._scroll) this._scroll = stops[caret];
    this._scroll = Math.max(0, Math.min(this._scroll, end - room));
    const start = batch.vertexCount;
    const matrix = batch.matrix;
    batch.matrix = shifted(matrix, left - this._scroll, 0, this._m);
    if (this.text) batch.text(this._label.get(this.shown().join(''), this.fontSize, false, 'left'), this.fontSize, faded(this.textColor, k));
    else if (this.placeholder && !this.focused) {
      batch.text(this._label.get(String(this.placeholder), this.fontSize, false, 'left'), this.fontSize, faded(this.placeholderColor, k));
    }
    batch.matrix = matrix;
    // The caret: on for half a second, off for half, from its last move.
    if (this.focused && on && (Time.unscaledTime - this._blink) % 1 < 0.5) {
      const x = left - this._scroll + stops[caret];
      const h = this.fontSize * 0.6;
      batch.fillConvex(rectPoints(x - 0.75, -h, x + 0.75, h), this.textColor);
    }
    batch.clipLocal(start, left - 1, y0, right + 1, y1);
    this.drawFocus(batch, this.cornerRadius);
  }

  _pointerDown(x: number, y: number): void {
    super._pointerDown(x, y);
    // The caret goes to the nearest gap between characters.
    const stops = this.stops();
    const at = x - (-this.width / 2 + this.pad) + this._scroll;
    let best = 0;
    for (let i = 1; i < stops.length; i++) if (Math.abs(stops[i] - at) < Math.abs(stops[best] - at)) best = i;
    this.caret = best;
  }

  _focus(): void {
    // Tabbing in puts the caret at the end; a click put it where it landed.
    if (!this._pressed) this.caret = Array.from(this.text).length;
  }

  _adjust(dx: number): boolean {
    // Left and right move the caret (through the typing), so they don't move the focus.
    return dx !== 0;
  }

  _type(edits: readonly TextEdit[]): void {
    const chars = Array.from(this.text);
    let caret = this.caret;
    for (const e of edits) {
      if ('text' in e) {
        let add = Array.from(e.text.replace(/[\r\n\t]/g, ''));
        if (this.maxLength > 0) add = add.slice(0, Math.max(0, this.maxLength - chars.length));
        chars.splice(caret, 0, ...add);
        caret += add.length;
      } else if (e.key === 'Backspace') {
        if (caret > 0) chars.splice(--caret, 1);
      } else if (e.key === 'Delete') {
        chars.splice(caret, 1);
      } else if (e.key === 'ArrowLeft') caret = Math.max(0, caret - 1);
      else if (e.key === 'ArrowRight') caret = Math.min(chars.length, caret + 1);
      else if (e.key === 'Home') caret = 0;
      else if (e.key === 'End') caret = chars.length;
    }
    this.caret = caret;
    const next = chars.join('');
    if (next === this.text) return;
    this.text = next;
    this.changed.emit(next);
  }

  _submit(): void {
    this.submitted.emit(this.text);
  }

  clone(): TextField {
    const t = new TextField({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, interactable: this.interactable, text: this.text,
      placeholder: this.placeholder, maxLength: this.maxLength, password: this.password, fontSize: this.fontSize, width: this.width,
      height: this.height, cornerRadius: this.cornerRadius, color: [...this.color], textColor: [...this.textColor],
      placeholderColor: [...this.placeholderColor], image: this.image, imageBorder: [...this.imageBorder],
    });
    t.enabled = this.enabled;
    return t;
  }
}

/** Fields saved with a scene (`options` is saved separately because its length varies). Keep in sync with clone(). */
export const DROPDOWN_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'value', 'fontSize', 'width', 'height', 'cornerRadius', 'color', 'textColor', 'imageBorder',
] as const;
/** Image fields, saved separately as refs. */
export const DROPDOWN_IMAGES = ['image'] as const;

type DropdownInit = Partial<Pick<Dropdown, (typeof DROPDOWN_FIELDS)[number] | (typeof DROPDOWN_IMAGES)[number] | 'options'>>;

/**
 * A box showing one of its `options`: clicking it (or submitting it with the focus) opens the list below it, over
 * everything else; clicking an option (or moving to it with up / down and submitting) picks it and fires `changed`.
 * A press anywhere else, or Esc, closes the list.
 */
export class Dropdown extends Widget2D {
  options: string[] = ['Option 1', 'Option 2', 'Option 3'];
  /** The index of the option shown. */
  value = 0;
  fontSize = 16;
  width = 200;
  height = 36;
  cornerRadius = 6;
  /** The box and the list, display-space RGBA. */
  color: Vec4 = [0.16, 0.18, 0.21, 0.96];
  textColor: Vec4 = [1, 1, 1, 1];
  /** The box's image instead of the rounded rectangle, times `color`. */
  image: Texture | null = null;
  /** Nine-slice borders of its image, in image pixels (left, bottom, right, top; all 0: stretched whole). */
  imageBorder: Vec4 = [0, 0, 0, 0];
  readonly changed = new Signal<[index: number, option: string]>();

  private _open = false;
  /** The option under the mouse or the arrows, while open. */
  private _highlight = -1;
  private readonly _box = new CachedText();
  private _labels: CachedText[] = [];
  private readonly _m = new Float32Array(16);

  constructor(init: DropdownInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** The option shown ('' when `value` isn't one). */
  get selected(): string {
    return this.options[this.value] ?? '';
  }

  get isOpen(): boolean {
    return this._open;
  }

  /** Opens the list (`ui` closes it on a press elsewhere). */
  open(): void {
    if (!this.options.length) return;
    this._open = true;
    this._highlight = Math.min(Math.max(0, this.value), this.options.length - 1);
  }

  close(): void {
    this._open = false;
    this._highlight = -1;
  }

  /** Shows option `index`, firing `changed` when that's a change. */
  select(index: number): void {
    const i = Math.round(index);
    if (!(i >= 0 && i < this.options.length) || i === this.value) return;
    this.value = i;
    this.changed.emit(i, this.options[i]);
  }

  localBounds(): [number, number, number, number] {
    return [-this.width / 2, -this.height / 2, this.width / 2, this.height / 2];
  }

  /** The option row at a local height, while open (-1: none). */
  private rowAt(u: number, v: number): number {
    if (!this._open || Math.abs(u) > this.width / 2) return -1;
    const i = Math.floor((-this.height / 2 - v) / this.height);
    return i >= 0 && i < this.options.length ? i : -1;
  }

  private label(i: number): CachedText {
    return (this._labels[i] ??= new CachedText());
  }

  _hit(u: number, v: number): boolean {
    return super._hit(u, v) || this.rowAt(u, v) >= 0;
  }

  _popupOpen(): boolean {
    return this._open && this.options.length > 0;
  }

  build(batch: Batch2D): void {
    const on = this.interactable;
    const k = on ? 1 : 0.45;
    const [x0, y0, x1, y1] = this.localBounds();
    const bg = on && (this._hovered || this.focused || this._open) ? mix(this.color, WHITE, 0.1) : this.color;
    skin(batch, this.image, x0, y0, x1, y1, faded(bg, k), this.imageBorder, this.cornerRadius);
    const pad = Math.min(this.fontSize * 0.6, this.width / 4);
    // ▾ at the right.
    const a = this.fontSize * 0.3, cx = x1 - pad - a;
    batch.fillConvex([[cx - a, a * 0.5], [cx + a, a * 0.5], [cx, -a * 0.6]], faded(this.textColor, k * 0.8));
    const start = batch.vertexCount;
    const matrix = batch.matrix;
    batch.matrix = shifted(matrix, x0 + pad, 0, this._m);
    batch.text(this._box.get(this.selected, this.fontSize, false, 'left'), this.fontSize, faded(this.textColor, k));
    batch.matrix = matrix;
    batch.clipLocal(start, x0 + pad, y0, cx - a - pad * 0.5, y1);
    this.drawFocus(batch, this.cornerRadius);
  }

  _buildPopup(batch: Batch2D): void {
    const w = this.width / 2, h = this.height, top = -h / 2, n = this.options.length;
    const pad = Math.min(this.fontSize * 0.6, this.width / 4);
    batch.fillConvex(rectPoints(-w, top - n * h, w, top, Math.min(this.cornerRadius, h / 2)), mix(this.color, BLACK, 0.15));
    const matrix = batch.matrix;
    for (let i = 0; i < n; i++) {
      const y = top - (i + 0.5) * h;
      if (i === this._highlight) batch.fillConvex(rectPoints(-w + 3, y - h / 2 + 2, w - 3, y + h / 2 - 2, 4), faded(ACCENT, 0.35));
      else if (i === this.value) batch.fillConvex(rectPoints(-w + 3, y - h / 2 + 2, w - 3, y + h / 2 - 2, 4), [1, 1, 1, 0.08]);
      const start = batch.vertexCount;
      batch.matrix = shifted(matrix, -w + pad, y, this._m);
      batch.text(this.label(i).get(String(this.options[i]), this.fontSize, false, 'left'), this.fontSize, this.textColor);
      batch.matrix = matrix;
      batch.clipLocal(start, -w + pad, y - h / 2, w - pad, y + h / 2);
    }
  }

  _pointerHover(x: number, y: number): void {
    if (this._open) this._highlight = this.rowAt(x, y);
  }

  _pointerUp(x: number, y: number, inside: boolean): void {
    super._pointerUp(x, y, inside);
    if (!inside) return;
    const row = this.rowAt(x, y);
    if (row >= 0) {
      this.select(row);
      this.close();
    } else if (this._open) this.close();
    else this.open();
  }

  _submit(): void {
    if (!this._open) return this.open();
    this.select(this._highlight);
    this.close();
  }

  _adjust(_dx: number, dy: number): boolean {
    if (!this._open) return false;
    if (dy) this._highlight = Math.min(this.options.length - 1, Math.max(0, this._highlight - dy));
    return true;
  }

  _cancel(): boolean {
    if (!this._open) return false;
    this.close();
    return true;
  }

  _blur(): void {
    this.close();
  }

  clone(): Dropdown {
    const d = new Dropdown({
      space: this.space, anchor: this.anchor, layer: this.layer, order: this.order, interactable: this.interactable, options: [...this.options],
      value: this.value, fontSize: this.fontSize, width: this.width, height: this.height, cornerRadius: this.cornerRadius, color: [...this.color],
      textColor: [...this.textColor], image: this.image, imageBorder: [...this.imageBorder],
    });
    d.enabled = this.enabled;
    return d;
  }
}

export type LayoutDirection = 'column' | 'row';
export const LAYOUT_DIRECTIONS: readonly LayoutDirection[] = ['column', 'row'];
export type LayoutAlign = 'start' | 'center' | 'end';
export const LAYOUT_ALIGNS: readonly LayoutAlign[] = ['start', 'center', 'end'];

/** Fields saved with a scene. Keep in sync with clone(). */
export const LAYOUT2D_FIELDS = ['direction', 'spacing', 'align'] as const;

type LayoutInit = Partial<Pick<Layout2D, (typeof LAYOUT2D_FIELDS)[number]>>;

/**
 * Stacks the object's children that draw in 2D: a `column` from the top down or a `row` from the left, `spacing`
 * apart and centered on the object together; `align` lines them up across (left / top for `start`). It sets their
 * positions every frame, in the editor too, so a child added or resized takes its place.
 */
export class Layout2D extends Component {
  direction: LayoutDirection = 'column';
  spacing = 8;
  align: LayoutAlign = 'center';

  constructor(init: LayoutInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** Places the children now (`layoutUI()` calls it every frame). */
  arrange(): void {
    const items: { o: GameObject; b: [number, number, number, number] }[] = [];
    for (const o of this.gameObject.children) {
      if (!o.activeSelf) continue;
      const r = o.getComponent(Renderer2D);
      if (!r || !r.enabled) continue;
      const [x0, y0, x1, y1] = r.localBounds();
      const [sx, sy] = o.transform.scale;
      items.push({ o, b: [x0 * sx, y0 * sy, x1 * sx, y1 * sy] });
    }
    if (!items.length) return;
    const column = this.direction !== 'row';
    const main = (b: number[]) => (column ? b[3] - b[1] : b[2] - b[0]);
    const cross = (b: number[]) => (column ? b[2] - b[0] : b[3] - b[1]);
    const gap = Number.isFinite(this.spacing) ? this.spacing : 0;
    const total = items.reduce((n, i) => n + main(i.b), 0) + gap * (items.length - 1);
    const widest = Math.max(...items.map((i) => cross(i.b)));
    // Down the column (+Y is up) or along the row.
    let at = column ? total / 2 : -total / 2;
    for (const { o, b } of items) {
      const size = main(b);
      const c = column ? at - size / 2 : at + size / 2;
      at += column ? -(size + gap) : size + gap;
      const extent = cross(b);
      const along = this.align === 'start' ? (column ? -widest / 2 + extent / 2 : widest / 2 - extent / 2)
        : this.align === 'end' ? (column ? widest / 2 - extent / 2 : -widest / 2 + extent / 2) : 0;
      // The bounds' own center may be off the object's origin (left-aligned text).
      const [ox, oy] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
      const p = o.transform.position;
      const x = (column ? along : c) - ox, y = (column ? c : along) - oy;
      if (p[0] !== x || p[1] !== y) o.transform.position = [x, y, p[2]];
    }
  }

  clone(): Layout2D {
    const l = new Layout2D({ direction: this.direction, spacing: this.spacing, align: this.align });
    l.enabled = this.enabled;
    return l;
  }
}

/** A pointer: the mouse, or a finger by its id. */
type PointerId = 'mouse' | number;

const NAV: [codes: string[], dx: number, dy: number][] = [
  [['ArrowUp', 'GamepadDpadUp', 'GamepadLeftStickUp'], 0, 1],
  [['ArrowDown', 'GamepadDpadDown', 'GamepadLeftStickDown'], 0, -1],
  [['ArrowLeft', 'GamepadDpadLeft', 'GamepadLeftStickLeft'], -1, 0],
  [['ArrowRight', 'GamepadDpadRight', 'GamepadLeftStickRight'], 1, 0],
];
const SUBMIT = ['Enter', 'NumpadEnter', 'Space', 'GamepadSouth'];
const CANCEL = ['Escape', 'GamepadEast'];

/**
 * The UI's input: which widget each pointer holds, which one the mouse is over, and which one has the keyboard and
 * gamepad focus. `updateUI()` runs it every frame while the scene runs, before the scripts' updates.
 */
export class UISystem {
  /** The widget the keyboard and gamepads act on: set it when a menu opens (`ui.focus(button)`). */
  focused: Widget2D | null = null;
  /** Esc or B / ○ while a widget had the focus: close the menu. */
  readonly cancelled = new Signal<[]>();
  private readonly held = new Map<PointerId, Widget2D>();
  private hovered: Widget2D | null = null;
  /** The widget whose focus hooks ran last (scripts may set `focused` directly). */
  private hadFocus: Widget2D | null = null;
  private readonly m = new Float32Array(16);
  private readonly clip = new Clip2D();

  /** Gives a widget the focus (null: none). A widget that can't take it is ignored. */
  focus(widget: Widget2D | null): void {
    this.focused = widget && widget.focusable && widget.interactable ? widget : null;
    this.syncFocus();
  }

  /** Whether the mouse is over a widget, or a pointer holds one: a game can skip its own clicks then. */
  get pointerOverUI(): boolean {
    return !!this.hovered || this.held.size > 0;
  }

  /**
   * The topmost interactable widget at a point of the view (CSS pixels, y down), or null. An open dropdown's list is
   * over everything; a part of a widget a mask hides isn't there.
   */
  widgetAt(scene: Scene, x: number, y: number): Widget2D | null {
    const [w, h] = input.viewSize;
    this.clip.reset(scene, w, h);
    for (const wd of scene.query(Widget2D)) {
      if (!wd._popupOpen() || !wd.interactable || wd.space !== 'screen') continue;
      const local = this.toLocal(wd, x, y, w, h);
      if (local && wd._hit(local[0], local[1])) return wd;
    }
    let best: Widget2D | null = null;
    for (const wd of scene.query(Widget2D)) {
      if (!wd.interactable || wd.space !== 'screen' || (best && compare2D(wd, best) < 0)) continue;
      const local = this.toLocal(wd, x, y, w, h);
      if (local && wd._hit(local[0], local[1]) && this.clip.shows(wd, x, y)) best = wd; // ties: later ones draw on top
    }
    return best;
  }

  /** Forgets every pointer, hover and the focus (a scene starting over). */
  reset(): void {
    for (const wd of this.held.values()) wd._pressed = false;
    this.held.clear();
    if (this.hovered) this.hovered._hovered = false;
    this.hovered = null;
    this.focused = null;
    this.syncFocus();
  }

  /** Runs the focus hooks when the focus moved, and asks the host for typed text while a text field has it. */
  private syncFocus(): void {
    const f = this.focused, was = this.hadFocus;
    if (f === was) return;
    this.hadFocus = f;
    was?._blur();
    f?._focus();
    // Only text fields change it, so a script that wants text itself keeps it while buttons take the focus.
    if (was?._takesText || f?._takesText) input.wantsTextInput = !!f?._takesText;
  }

  /** One frame: pointers, then the keyboard and gamepads. */
  update(scene: Scene): void {
    const live = new Set(scene.query(Widget2D));
    if (this.focused && (!live.has(this.focused) || !this.focused.interactable)) this.focused = null;
    this.syncFocus();
    for (const [id, wd] of this.held) {
      if (live.has(wd) && wd.interactable) continue;
      wd._pointerUp(NaN, NaN, false);
      this.held.delete(id);
    }
    const [w, h] = input.viewSize;

    // Every finger is a pointer of its own; the mouse only while no finger is down (the first one acts as it too).
    const touches = input.touches;
    if (touches.length) {
      for (const t of touches) this.pointer(scene, t.id, t.position[0], t.position[1], t.began, !t.ended, w, h);
    } else {
      const [x, y] = input.mousePosition;
      const held = input.isDown('MouseLeft') || input.isConsumed('MouseLeft');
      this.pointer(scene, 'mouse', x, y, input.pressed('MouseLeft'), held, w, h);
    }
    // Fingers that are gone let go of what they held.
    for (const [id, wd] of this.held) {
      if (id === 'mouse' ? touches.length === 0 : touches.some((t) => t.id === id)) continue;
      wd._pointerUp(NaN, NaN, false);
      this.held.delete(id);
    }

    // The mouse hovers; a finger doesn't.
    let over: Widget2D | null = null;
    if (!touches.length && input.mouseOver) {
      const [x, y] = input.mousePosition;
      const holding = this.held.get('mouse');
      over = holding ? (this.isInside(holding, x, y, w, h) ? holding : null) : this.widgetAt(scene, x, y);
    }
    if (over !== this.hovered) {
      if (this.hovered) this.hovered._hovered = false;
      if (over) over._hovered = true;
      this.hovered = over;
    }
    if (over) {
      const p = this.toLocal(over, ...input.mousePosition, w, h);
      if (p) over._pointerHover(p[0], p[1]);
    }

    this.keys(scene, live, w, h);
    this.syncFocus();
  }

  private pointer(scene: Scene, id: PointerId, x: number, y: number, began: boolean, down: boolean, w: number, h: number): void {
    let wd = this.held.get(id) ?? null;
    if (began && !wd) {
      const hit = this.widgetAt(scene, x, y);
      const take = () => (id === 'mouse' ? input.consume('MouseLeft') : input.claimTouch(id));
      // An open list closes on a press anywhere else, which does nothing more.
      const open = scene.query(Widget2D).find((o) => o._popupOpen());
      if (open && hit !== open) {
        open._cancel();
        take();
        return;
      }
      wd = hit;
      if (wd) {
        this.held.set(id, wd);
        // The game doesn't get this press; the pointer leaves the keyboard focus, or gives it to a text field.
        take();
        this.focused = wd._takesText ? wd : null;
        this.syncFocus();
        const p = this.toLocal(wd, x, y, w, h) ?? [0, 0];
        wd._pointerDown(p[0], p[1]);
      } else if (this.focused?._takesText) {
        // A press beside a text field lets go of it.
        this.focused = null;
        this.syncFocus();
      }
    }
    if (!wd) return;
    const p = this.toLocal(wd, x, y, w, h);
    if (p) wd._pointerMove(p[0], p[1]);
    if (!down) {
      this.held.delete(id);
      wd._pointerUp(p?.[0] ?? NaN, p?.[1] ?? NaN, !!p && wd._hit(p[0], p[1]));
    }
  }

  private keys(scene: Scene, live: Set<Widget2D>, w: number, h: number): void {
    const f = this.focused;
    if (!f) return;
    const text = f._takesText;
    if (text && input.textInput.length) f._type(input.textInput);
    const taken: string[] = [];
    for (const [codes, dx, dy] of NAV) {
      if (!input.pressed(...codes)) continue;
      taken.push(...codes);
      if (!f._adjust(dx, dy)) this.move(scene, live, dx, dy, w, h);
    }
    if (input.pressed('Tab')) {
      taken.push('Tab');
      this.next(live, input.isDown('ShiftLeft', 'ShiftRight') ? -1 : 1);
    }
    // Space types in a text field.
    const submit = text ? SUBMIT.filter((c) => c !== 'Space') : SUBMIT;
    if (input.pressed(...submit)) {
      taken.push(...submit);
      this.focused?._submit();
    }
    if (input.pressed(...CANCEL)) {
      taken.push(...CANCEL);
      // An open list closes, a text field lets go; otherwise the menu hears it.
      if (!f._cancel()) {
        if (text) this.focused = null;
        else this.cancelled.emit();
      }
    }
    // The game doesn't also get the keys the UI used, nor any key while a text field has the keyboard.
    for (const c of taken) if (input.pressed(c)) input.consume(c);
    if (text && this.focused === f) input._consumeKeys();
  }

  /** Moves the focus to the nearest widget that way (by their centers on the screen). */
  private move(scene: Scene, live: Set<Widget2D>, dx: number, dy: number, w: number, h: number): void {
    const from = this.focused!;
    const [fx, fy] = this.center(from, w, h);
    let best: Widget2D | null = null;
    let bestScore = Infinity;
    for (const wd of scene.query(Widget2D)) {
      if (wd === from || !live.has(wd) || !wd.focusable || !wd.interactable || wd.space !== 'screen') continue;
      const [cx, cy] = this.center(wd, w, h);
      // Screen y points down; the arrows' y up.
      const ax = cx - fx, ay = fy - cy;
      const along = ax * dx + ay * dy;
      if (along <= 1) continue;
      const score = along + 2 * Math.abs(ax * dy - ay * dx);
      if (score < bestScore) {
        bestScore = score;
        best = wd;
      }
    }
    if (best) this.focused = best;
  }

  /** Tab: the next focusable widget in the scene's order. */
  private next(live: Set<Widget2D>, by: number): void {
    const list = [...live].filter((wd) => wd.focusable && wd.interactable && wd.space === 'screen');
    if (!list.length) return;
    const i = this.focused ? list.indexOf(this.focused) : -1;
    this.focused = list[(i + by + list.length) % list.length];
  }

  private center(wd: Widget2D, w: number, h: number): [number, number] {
    const m = wd.targetMatrix(w, h, this.m);
    const [x0, y0, x1, y1] = wd.localBounds();
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return [m[0] * cx + m[4] * cy + m[12], m[1] * cx + m[5] * cy + m[13]];
  }

  private isInside(wd: Widget2D, x: number, y: number, w: number, h: number): boolean {
    const p = this.toLocal(wd, x, y, w, h);
    return !!p && wd._hit(p[0], p[1]);
  }

  /** A view point (CSS pixels, y down) in a widget's local units, or null when its matrix can't be inverted. */
  private toLocal(wd: Widget2D, x: number, y: number, w: number, h: number): [number, number] | null {
    const m = wd.targetMatrix(w, h, this.m);
    const det = m[0] * m[5] - m[1] * m[4];
    if (Math.abs(det) < 1e-12) return null;
    const dx = x - m[12], dy = y - m[13];
    return [(m[5] * dx - m[4] * dy) / det, (m[0] * dy - m[1] * dx) / det];
  }
}

/** The UI's input, shared: `import { ui } from 'messier'`. */
export const ui = new UISystem();

/** Places every `Layout2D`'s children. `Engine.step` calls it every frame, in the editor too. */
export function layoutUI(scene: Scene): void {
  for (const l of scene.query(Layout2D)) l.arrange();
}

/** Hands the frame's input to the widgets: `Engine.step` calls it while playing, before the scripts' updates. */
export function updateUI(scene: Scene): void {
  ui.update(scene);
}
