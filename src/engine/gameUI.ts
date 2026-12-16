import { Component } from './component';
import { ellipsePoints, rectPoints, type Batch2D } from './draw2d';
import { fontAtlas, layoutText, type TextAlign, type TextLayout } from './font';
import { input } from './input';
import type { Mat4, Vec4 } from './math';
import type { GameObject, Scene } from './scene';
import { compare2D, Renderer2D } from './shapes2d';
import { Signal } from './signal';

// Game UI: widgets that draw themselves like Shape2D and Text2D (screen space by default, scaled by the scene's
// `uiHeight`), and the `ui` system that hands them the pointer, touches, the keyboard and gamepads while the scene
// runs. Each finger is a pointer of its own, so a virtual stick and a button work at once. A press that lands on a
// widget is taken from the game: `input.consume('MouseLeft')` for the mouse, `TouchPoint.ui` for a finger. The keyboard
// and gamepads move the focus between widgets (arrows, the D-pad or the left stick), press the focused one (Enter,
// Space, A / ✕) and cancel (Esc, B / ○, `ui.cancelled`). `Layout2D` stacks its children in a row or a column.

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
] as const;

type ButtonInit = Partial<Pick<Button, (typeof BUTTON_FIELDS)[number]>>;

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
    batch.fillConvex(rectPoints(x0, y0, x1, y1, Math.min(this.cornerRadius, this.width / 2, this.height / 2)), faded(bg, k));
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
      color: [...this.color], textColor: [...this.textColor], action: this.action,
    });
    b.enabled = this.enabled;
    return b;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const TOGGLE_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'text', 'fontSize', 'checked', 'width', 'height', 'color', 'textColor', 'checkColor',
] as const;

type ToggleInit = Partial<Pick<Toggle, (typeof TOGGLE_FIELDS)[number]>>;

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
    batch.fillConvex(rectPoints(x0, y0, x0 + box, y0 + box, box * 0.2), faded(bg, k));
    if (this.checked) {
      const m = box * 0.24;
      batch.fillConvex(rectPoints(x0 + m, y0 + m, x0 + box - m, y0 + box - m, box * 0.1), faded(this.checkColor, k));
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
      textColor: [...this.textColor], checkColor: [...this.checkColor],
    });
    t.enabled = this.enabled;
    return t;
  }
}

/** Fields saved with a scene. Keep in sync with clone(). */
export const SLIDER_FIELDS = [
  'space', 'anchor', 'layer', 'order', 'interactable', 'value', 'min', 'max', 'step', 'width', 'height', 'color', 'fillColor', 'handleColor',
] as const;

type SliderInit = Partial<Pick<Slider, (typeof SLIDER_FIELDS)[number]>>;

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
    batch.fillConvex(rectPoints(x0, -bar / 2, x1, bar / 2, round), this.color);
    if (fx > x0 + 0.5) batch.fillConvex(rectPoints(x0, -bar / 2, Math.max(fx, x0 + Math.min(this.width, 2 * round)), bar / 2, round), this.fillColor);
    if (on) {
      const hover = this._hovered || this.focused || this._pressed;
      batch.fillConvex(ellipsePoints(fx, 0, r, r, 32), hover ? mix(this.handleColor, ACCENT, 0.25) : this.handleColor);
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
      fillColor: [...this.fillColor], handleColor: [...this.handleColor],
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
  private readonly m = new Float32Array(16);

  /** Gives a widget the focus (null: none). A widget that can't take it is ignored. */
  focus(widget: Widget2D | null): void {
    this.focused = widget && widget.focusable && widget.interactable ? widget : null;
  }

  /** Whether the mouse is over a widget, or a pointer holds one: a game can skip its own clicks then. */
  get pointerOverUI(): boolean {
    return !!this.hovered || this.held.size > 0;
  }

  /** The topmost interactable widget at a point of the view (CSS pixels, y down), or null. */
  widgetAt(scene: Scene, x: number, y: number): Widget2D | null {
    const [w, h] = input.viewSize;
    let best: Widget2D | null = null;
    for (const wd of scene.query(Widget2D)) {
      if (!wd.interactable || wd.space !== 'screen' || (best && compare2D(wd, best) < 0)) continue;
      const local = this.toLocal(wd, x, y, w, h);
      if (local && inside(wd, local)) best = wd; // ties: later ones draw on top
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
  }

  /** One frame: pointers, then the keyboard and gamepads. */
  update(scene: Scene): void {
    const live = new Set(scene.query(Widget2D));
    if (this.focused && (!live.has(this.focused) || !this.focused.interactable)) this.focused = null;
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

    this.keys(scene, live, w, h);
  }

  private pointer(scene: Scene, id: PointerId, x: number, y: number, began: boolean, down: boolean, w: number, h: number): void {
    let wd = this.held.get(id) ?? null;
    if (began && !wd) {
      wd = this.widgetAt(scene, x, y);
      if (wd) {
        this.held.set(id, wd);
        // The game doesn't get this press; the pointer leaves the keyboard focus.
        if (id === 'mouse') input.consume('MouseLeft');
        else input.claimTouch(id);
        this.focused = null;
        const p = this.toLocal(wd, x, y, w, h) ?? [0, 0];
        wd._pointerDown(p[0], p[1]);
      }
    }
    if (!wd) return;
    const p = this.toLocal(wd, x, y, w, h);
    if (p) wd._pointerMove(p[0], p[1]);
    if (!down) {
      this.held.delete(id);
      wd._pointerUp(p?.[0] ?? NaN, p?.[1] ?? NaN, !!p && inside(wd, p));
    }
  }

  private keys(scene: Scene, live: Set<Widget2D>, w: number, h: number): void {
    const f = this.focused;
    if (!f) return;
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
    if (input.pressed(...SUBMIT)) {
      taken.push(...SUBMIT);
      this.focused?._submit();
    }
    if (input.pressed(...CANCEL)) {
      taken.push(...CANCEL);
      this.cancelled.emit();
    }
    // The game doesn't also get the keys the UI used.
    for (const c of taken) if (input.pressed(c)) input.consume(c);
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
    return !!p && inside(wd, p);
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

function inside(wd: Widget2D, [u, v]: [number, number]): boolean {
  const [x0, y0, x1, y1] = wd.localBounds();
  return u >= x0 && u <= x1 && v >= y0 && v <= y1;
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
