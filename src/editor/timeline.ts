// The timeline panel: a dope sheet for the clips of the selected object's Animator (or its nearest ancestor's).
//
// While it's open in the Scene view (not during Play), it previews the clip at the playhead with Animator.preview(),
// so the viewport and inspector show that pose. Anything that reads the scene to keep it (autosave, prefabs, copies,
// Play) goes through suspend(), which puts the rest pose back for the duration.
//
// Only .anim clips can be edited ("Make editable" copies a model's clip into one). Every edit builds a new clip from
// an EditClip (src/agent/clipEditing.ts), writes it to the asset and is one undo step.
//
// Record mode keys what changes: after each preview it remembers every animatable value under the animator, and once
// values have differed from that for a moment (and no pointer is held), it keys them at the playhead. Inspector
// fields don't all go through the undo history, so watching the values is the one way that catches every edit. A
// property keyed for the first time also gets a key at 0 with its value from before the edit, so the rest of the clip
// doesn't jump.
//
// Onion skinning draws outlines of the pose a few frames before and after the playhead (onionSkin.ts). Keys copied
// with Ctrl+C keep their objects' paths and times relative to the earliest, so Ctrl+V pastes them at the playhead,
// in this clip or another.

import {
  AnimationClip,
  Animator,
  Behaviour,
  animatableProperties,
  bindField,
  draw2d,
  readProperty,
  relativePath,
  resolvePath,
  writeProperty,
  type AnimationEvent,
  type GameObject,
  type Interpolation,
  type OverlayBuilder,
  type Point2,
  type Vec4,
} from '../engine';
import { ContextMenu, type MenuEntry } from './contextMenu';
import {
  copyKeys, findChannel, fromEdit, keyTime, moveKeys, pasteKeys, removeKeys, setInterpolation, setKey, snapTime, toEdit, type CopiedKey, type EditClip, type KeyRef,
} from '../agent/clipEditing';
import { captureOnion, drawOnion, movedShapes, type OnionShape } from './onionSkin';
import { el } from './ui';
import type { Editor } from './editor';

const NAME_WIDTH = 200;
/** Room before frame 0 in each lane, so a key there isn't half under the name column (mirrors .tl-lane's margin). */
const LANE_PAD = 8;
const MIN_PPS = 20;
const MAX_PPS = 1200;
/** Seconds values must stay put (and no pointer held) before record mode keys them. */
const RECORD_SETTLE = 0.25;
const INTERPOLATIONS: Interpolation[] = ['linear', 'step', 'cubic'];
const ONION_BEFORE: Vec4 = [1, 0.45, 0.3, 1];
const ONION_AFTER: Vec4 = [0.3, 0.75, 1, 1];
const ONION_STEPS = [1, 2, 3, 5, 10, 15];

/** Copied keys, kept across clips and animators. */
let clipboard: CopiedKey[] = [];

interface Ghost {
  before: boolean;
  /** 1 for the nearest ghost on its side. */
  depth: number;
  shapes: OnionShape[];
}

interface Drag {
  refs: KeyRef[];
  startX: number;
  base: EditClip;
  dt: number;
}

export class TimelinePanel {
  readonly root = el('section', { id: 'timeline-panel', 'aria-label': 'Timeline', tabindex: 0 });
  private readonly bar = el('div', { class: 'tl-bar' });
  private readonly body = el('div', { class: 'tl-body' });
  private readonly playhead = el('div', { class: 'tl-playhead' });
  private readonly timeLabel = el('span', { class: 'tl-time' });
  private readonly hint = el('span', { class: 'tl-hint' });

  private animator: Animator | null = null;
  private clipName = '';
  private time = 0;
  private playing = false;
  private recording = false;
  private pps = 160;
  private selection: KeyRef[] = [];
  private readonly collapsed = new Set<string>();
  /** What the playhead shows: the clip, or a dragged copy of it. */
  private shown: AnimationClip | null = null;
  private previewing = false;
  private needsPose = true;
  private drag: Drag | null = null;
  private dirty = true;
  // Record mode: the values the last preview left, and how long a difference from them has held.
  private snapshot = new Map<string, number[]>();
  private pending = '';
  private settle = 0;
  private pointerHeld = false;
  // Onion skinning: ghosts `onionCount` deep on each side, `onionStep` frames apart (nearest first).
  private onion = false;
  private onionCount = 2;
  private onionStep = 5;
  private ghosts: Ghost[] = [];
  private ghostView = '';

  constructor(private readonly editor: Editor) {
    this.root.hidden = true;
    this.root.append(this.bar, this.body);
    this.root.addEventListener('keydown', (e) => this.onKey(e));
    this.body.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      this.setZoom(this.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
    }, { passive: false });
    window.addEventListener('pointerdown', () => (this.pointerHeld = true), true);
    window.addEventListener('pointerup', () => (this.pointerHeld = false), true);
    window.addEventListener('pointercancel', () => (this.pointerHeld = false), true);
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  /** The animator whose clips the panel shows, or null. */
  get target(): Animator | null {
    return this.animator;
  }

  /** Whether record mode is keying edits to the target's objects. */
  get isRecording(): boolean {
    return this.recording && this.previewing;
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.root.hidden = !visible;
    if (!visible) {
      this.playing = this.recording = false;
      this.stopPreview();
    }
    this.dirty = this.needsPose = true;
  }

  /** The clip being shown, or null. */
  get clip(): AnimationClip | null {
    return this.animator?.getClip(this.clipName) ?? this.animator?.clips[0] ?? null;
  }

  /** Whether `clip` comes from an .anim asset (so it can be edited). */
  private editable(clip: AnimationClip | null): boolean {
    return !!clip && !!this.editor.project.animationAsset(clip);
  }

  // ---- preview

  /** Puts the rest pose back (keys what record mode has pending first). */
  stopPreview(): void {
    if (this.previewing) {
      this.flushRecording();
      this.animator?.endPreview();
    }
    this.previewing = false;
    this.needsPose = true;
  }

  /** Runs `fn` with the objects in their rest pose (for anything that keeps the scene), then previews again. */
  suspend<T>(fn: () => T): T {
    if (!this.previewing || !this.animator) return fn();
    this.flushRecording();
    this.animator.endPreview();
    try {
      return fn();
    } finally {
      // The rest pose is what preview() captures again, so the next pose is the same.
      if (this.animator && this.shown) this.animator.preview(this.shown, this.time);
      this.takeSnapshot();
    }
  }

  /** After undo or redo: what's in the objects now is the new baseline, not an edit to record. */
  historyMoved(): void {
    this.needsPose = true;
    this.dirty = true;
    this.pending = '';
  }

  private active(): boolean {
    const ed = this.editor;
    return this.visible && !ed.engine.playing && ed.view === 'scene' && !!this.animator && !!this.clip;
  }

  // ---- per frame

  update(dt: number): void {
    if (!this.visible) return;
    this.retarget();
    if (!this.active()) {
      if (this.previewing) this.stopPreview();
      if (this.dirty) this.render();
      return;
    }
    const clip = this.clip!;
    if (this.playing && !this.drag) {
      const d = clip.duration;
      this.time = d > 0 ? (this.time + dt) % d : 0;
      this.needsPose = true;
    }
    if (!this.drag) this.shown = clip;
    const view = this.viewSize().join('x');
    if (this.onion && view !== this.ghostView) this.needsPose = true; // screen-space ghosts follow the viewport
    if (this.needsPose) {
      this.needsPose = false;
      this.ghostView = view;
      this.ghosts = this.onion ? this.captureGhosts(this.shown ?? clip) : [];
      this.previewing = this.animator!.preview(this.shown ?? clip, this.time);
      this.takeSnapshot();
    } else if (this.recording && !this.playing) {
      this.watchRecording(dt);
    }
    if (this.dirty) this.render();
    this.placePlayhead();
  }

  // ---- onion skinning

  private viewSize(): [number, number] {
    const c = this.editor.engine.renderer.canvas;
    return [c.clientWidth, c.clientHeight];
  }

  /** Poses the clip at each ghost's time and keeps what moved there (the caller previews the playhead after). */
  private captureGhosts(clip: AnimationClip): Ghost[] {
    const a = this.animator!;
    const [w, h] = this.viewSize();
    if (!a.preview(clip, this.time)) return [];
    const current = captureOnion(a.gameObject, w, h);
    const out: Ghost[] = [];
    for (let i = 1; i <= this.onionCount; i++) {
      for (const before of [true, false]) {
        const t = this.time + (before ? -i : i) * this.onionStep / clip.frameRate;
        if (t < -1e-6 || t > clip.duration + 1e-6) continue;
        a.preview(clip, t);
        out.push({ before, depth: i, shapes: movedShapes(captureOnion(a.gameObject, w, h), current) });
      }
    }
    // Farthest first, so nearer ghosts draw over them.
    return out.reverse();
  }

  /** Draws the onion skin into the viewport's overlay (and screen-space ghosts into the HUD). */
  drawOnionSkin(overlay: OverlayBuilder): void {
    if (!this.onion || !this.previewing || !this.active()) return;
    for (const g of this.ghosts) {
      // Fainter the farther from the playhead.
      const base = g.before ? ONION_BEFORE : ONION_AFTER;
      const color: Vec4 = [base[0], base[1], base[2], 0.8 * (1 - (g.depth - 1) / (this.onionCount + 1))];
      drawOnion(g.shapes, color, overlay, (pts: Point2[], closed: boolean) => draw2d.polyline(pts, color, 1.25, closed));
    }
  }

  /** Follows the selection to the animator on it or above it; keeps the last one when nothing is selected. */
  private retarget(): void {
    const sel = this.editor.selected;
    let next: Animator | null = this.animator;
    if (sel) {
      next = null;
      for (let o: GameObject | null = sel; o && !next; o = o.parent) next = o.getComponent(Animator);
    }
    if (next && (!next.attached || next.gameObject.scene !== this.editor.scene)) next = null;
    if (this.animator && (!this.animator.attached || this.animator.gameObject.scene !== this.editor.scene)) {
      // Removed (or a scene load replaced it): nothing to put back.
      this.previewing = false;
      this.animator = null;
    }
    if (next === this.animator) return;
    this.stopPreview();
    this.animator = next;
    this.clipName = next?.clip || next?.clips[0]?.name || '';
    this.time = 0;
    this.selection = [];
    this.playing = false;
    this.dirty = this.needsPose = true;
  }

  // ---- record mode

  private takeSnapshot(): void {
    this.snapshot.clear();
    this.pending = '';
    this.settle = 0;
    if (!this.recording || !this.animator) return;
    const root = this.animator.gameObject;
    const v: number[] = [];
    const visit = (o: GameObject) => {
      const path = relativePath(root, o) ?? '';
      for (const p of animatableProperties(o)) if (readProperty(o, p, v)) this.snapshot.set(`${path}\n${p}`, [...v]);
      for (const c of o.children) visit(c);
    };
    visit(root);
  }

  /** Properties whose value differs from the snapshot, with their current values. */
  private changes(): Map<string, number[]> {
    const out = new Map<string, number[]>();
    const root = this.animator?.gameObject;
    if (!root) return out;
    const v: number[] = [];
    for (const [key, before] of this.snapshot) {
      const [path, property] = key.split('\n');
      const obj = resolvePath(root, path);
      if (!obj || !readProperty(obj, property, v)) continue;
      if (!sameValue(property, before, v)) out.set(key, [...v]);
    }
    return out;
  }

  private watchRecording(dt: number): void {
    const changes = this.changes();
    if (!changes.size) {
      this.pending = '';
      return;
    }
    const sig = JSON.stringify([...changes]);
    if (sig !== this.pending) {
      this.pending = sig;
      this.settle = 0;
      return;
    }
    this.settle += dt;
    if (this.settle >= RECORD_SETTLE && !this.pointerHeld) this.recordChanges(changes);
  }

  private flushRecording(): void {
    if (!this.recording || !this.previewing || !this.editable(this.clip)) return;
    const changes = this.changes();
    if (changes.size) this.recordChanges(changes);
  }

  private recordChanges(changes: Map<string, number[]>): void {
    const clip = this.clip;
    const root = this.animator?.gameObject;
    if (!clip || !root || !this.editable(clip)) return;
    const e = toEdit(clip);
    const t = snapTime(this.time, clip.frameRate);
    const restore: [GameObject, string, number[]][] = [];
    for (const [key, value] of changes) {
      const [path, property] = key.split('\n');
      const obj = resolvePath(root, path);
      const before = this.snapshot.get(key);
      if (!obj || !before) continue;
      const stepped = property === 'active' || !!bindField(obj, property)?.stepped;
      if (findChannel(e, path, property) < 0 && t > 0) setKey(e, path, property, 0, before, stepped);
      setKey(e, path, property, t, value, stepped);
      restore.push([obj, property, before]);
    }
    const frame = Math.round(t * clip.frameRate);
    // Undo and redo both start from the values before the edit: the clip's pose (or, for a property the clip doesn't
    // animate, that value) is what shows afterwards, and a new channel binds with it as its rest value.
    this.commit(`Record ${restore.length} key${restore.length > 1 ? 's' : ''} at frame ${frame}`, e, () => {
      for (const [obj, property, before] of restore) writeProperty(obj, property, before);
    });
  }

  // ---- edits

  /** Replaces the clip with one built from `e` (one undo step). `before` runs ahead of each swap (record mode). */
  private commit(label: string, e: EditClip, before?: () => void, select?: KeyRef[]): void {
    const old = this.clip;
    const asset = old && this.editor.project.animationAsset(old);
    if (!old || !asset) return;
    const next = fromEdit(e);
    const oldSelection = this.selection;
    const apply = (c: AnimationClip, sel: KeyRef[]) => {
      before?.();
      this.editor.project.writeAnimation(asset, c);
      this.selection = sel;
      this.shown = null;
      this.dirty = this.needsPose = true;
    };
    apply(next, select ?? []);
    this.editor.history.push({ label, undo: () => apply(old, oldSelection), redo: () => apply(next, select ?? []) });
  }

  private edit(): EditClip | null {
    const clip = this.clip;
    return clip && this.editable(clip) ? toEdit(clip) : null;
  }

  private deleteSelected(): void {
    const e = this.edit();
    if (!e || !this.selection.length) return;
    removeKeys(e, this.selection);
    this.commit(`Delete ${this.selection.length} key${this.selection.length > 1 ? 's' : ''}`, e);
  }

  /** Copies the selected keys (and, to cut, deletes them). */
  private copySelected(cut = false): void {
    const clip = this.clip;
    if (!clip || !this.selection.length) return;
    clipboard = copyKeys(toEdit(clip), this.selection);
    const n = this.selection.length;
    if (cut) {
      const e = this.edit();
      if (!e) return;
      removeKeys(e, this.selection);
      this.commit(`Cut ${n} key${n > 1 ? 's' : ''}`, e);
    }
    this.editor.notify(`${cut ? 'Cut' : 'Copied'} ${n} key${n > 1 ? 's' : ''}`);
  }

  /** Pastes copied keys with the earliest at the playhead; they become the selection. */
  private paste(): void {
    const e = this.edit();
    if (!e || !clipboard.length) return;
    const refs = pasteKeys(e, clipboard, this.time);
    const skipped = clipboard.length - refs.length;
    if (skipped) this.editor.notify(`${skipped} key${skipped > 1 ? 's don\'t' : ' doesn\'t'} fit the property ${skipped > 1 ? 'they were' : 'it was'} copied onto`, 'error');
    if (!refs.length) return;
    this.commit(`Paste ${refs.length} key${refs.length > 1 ? 's' : ''} at frame ${Math.round(this.time * e.frameRate)}`, e, undefined, refs);
  }

  /** Whether the panel has keys to paste into the clip shown. */
  get canPaste(): boolean {
    return clipboard.length > 0 && this.editable(this.clip);
  }

  /** Keys a property of the object at `path` at the playhead with its current value. */
  private keyProperty(path: string, property: string): void {
    const e = this.edit();
    const root = this.animator?.gameObject;
    const obj = root && resolvePath(root, path);
    const v: number[] = [];
    if (!e || !obj || !readProperty(obj, property, v)) return;
    const stepped = property === 'active' || !!bindField(obj, property)?.stepped;
    const ref = setKey(e, path, property, snapTime(this.time, e.frameRate), v, stepped);
    this.commit(`Key ${property}`, e, undefined, [ref]);
  }

  private setChannelsInterpolation(channels: number[], interpolation: Interpolation): void {
    const e = this.edit();
    if (!e) return;
    for (const c of channels) setInterpolation(e, c, interpolation);
    this.commit(`Interpolation ${interpolation}`, e, undefined, this.selection);
  }

  private removeChannels(channels: number[]): void {
    const e = this.edit();
    if (!e) return;
    const refs = channels.flatMap((ci) => e.channels[ci].times.map((_t, key) => ({ channel: ci, key })));
    removeKeys(e, refs);
    this.commit('Remove property', e);
  }

  private editMarkers(label: string, fn: (e: EditClip) => boolean): void {
    const e = this.edit();
    if (e && fn(e)) this.commit(label, e, undefined, this.selection);
  }

  private async newClip(): Promise<void> {
    const ed = this.editor;
    const obj = this.animator?.gameObject ?? ed.selected;
    if (!obj) {
      ed.notify('Select an object to animate', 'error');
      return;
    }
    const name = prompt('Name of the new clip', this.animator?.clips.length ? `${obj.name} ${this.animator.clips.length + 1}` : obj.name);
    if (!name) return;
    if (this.animator?.getClip(name)) {
      ed.notify(`${obj.name} already has a clip named ${name}`, 'error');
      return;
    }
    const clip = new AnimationClip(name, [], { frameRate: 30 });
    await ed.project.createAnimationAsset(clip);
    ed.addAnimationClip(obj, clip);
    this.animator = null; // retarget picks the (maybe new) animator up again
    this.retarget();
    this.clipName = name;
    this.dirty = this.needsPose = true;
  }

  /** Copies a model's clip into an .anim asset and uses that copy instead (same name, so states keep working). */
  private async makeEditable(): Promise<void> {
    const clip = this.clip;
    const obj = this.animator?.gameObject;
    if (!clip || !obj) return;
    const copy = new AnimationClip(clip.name, clip.channels.map((c) => ({ ...c, times: c.times.slice(), values: c.values.slice() })), {
      labels: clip.labels, events: clip.events, frameRate: clip.frameRate,
    });
    await this.editor.project.createAnimationAsset(copy);
    this.editor.addAnimationClip(obj, copy);
    this.dirty = this.needsPose = true;
  }

  // ---- input

  private onKey(e: KeyboardEvent): void {
    if ((e.target as HTMLElement).closest('input, select, textarea')) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ['KeyC', 'KeyX', 'KeyV'].includes(e.code)) {
      if (e.code === 'KeyV') this.paste();
      else this.copySelected(e.code === 'KeyX');
      e.preventDefault();
      e.stopPropagation();
    } else if (e.code === 'Delete' || e.code === 'Backspace') {
      if (this.selection.length) this.deleteSelected();
      e.preventDefault();
      e.stopPropagation();
    } else if (e.code === 'Escape' && this.selection.length) {
      this.selection = [];
      this.dirty = true;
      e.stopPropagation();
    }
  }

  private setTime(t: number): void {
    const clip = this.clip;
    this.time = clip ? snapTime(t, clip.frameRate) : 0;
    this.needsPose = true;
  }

  private setZoom(pps: number): void {
    this.pps = Math.min(MAX_PPS, Math.max(MIN_PPS, pps));
    this.dirty = true;
  }

  private timeAt(clientX: number, lane: HTMLElement): number {
    return Math.max(0, (clientX - lane.getBoundingClientRect().left) / this.pps);
  }

  private scrub(e: PointerEvent, lane: HTMLElement): void {
    e.preventDefault();
    this.root.focus({ preventScroll: true }); // preventDefault keeps focus away, and Ctrl+V pastes here
    this.playing = false;
    this.setTime(this.timeAt(e.clientX, lane));
    const move = (m: PointerEvent) => this.setTime(this.timeAt(m.clientX, lane));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      this.dirty = true;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  private startKeyDrag(e: PointerEvent, refs: KeyRef[]): void {
    const base = this.edit();
    if (!base || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    this.root.focus({ preventScroll: true });
    const has = (r: KeyRef) => this.selection.some((s) => s.channel === r.channel && s.key === r.key);
    if (e.shiftKey) {
      this.selection = refs.every(has) ? this.selection.filter((s) => !refs.some((r) => r.channel === s.channel && r.key === s.key)) : [...this.selection, ...refs.filter((r) => !has(r))];
      this.dirty = true;
      return;
    }
    if (!refs.every(has)) this.selection = refs;
    this.dirty = true;
    const drag: Drag = { refs: this.selection, startX: e.clientX, base, dt: 0 };
    this.drag = drag;
    const fps = base.frameRate;
    const move = (m: PointerEvent) => {
      const dt = Math.round(((m.clientX - drag.startX) / this.pps) * fps) / fps;
      if (dt === drag.dt) return;
      drag.dt = dt;
      const e2 = structuredClone(drag.base);
      moveKeys(e2, drag.refs, dt);
      this.shown = fromEdit(e2);
      this.needsPose = true;
      this.dirty = true;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      this.drag = null;
      this.shown = null;
      if (drag.dt === 0) {
        this.dirty = this.needsPose = true;
        return;
      }
      const e2 = structuredClone(drag.base);
      const moved = moveKeys(e2, drag.refs, drag.dt);
      this.commit(`Move ${drag.refs.length} key${drag.refs.length > 1 ? 's' : ''}`, e2, undefined, moved);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---- drawing

  private placePlayhead(): void {
    const x = NAME_WIDTH + LANE_PAD + this.time * this.pps;
    this.playhead.style.transform = `translateX(${x}px)`;
    const clip = this.clip;
    const t = clip ? `frame ${Math.round(this.time * clip.frameRate)} · ${this.time.toFixed(2)} s` : '';
    if (this.timeLabel.textContent !== t) this.timeLabel.textContent = t;
  }

  private render(): void {
    this.dirty = false;
    this.renderBar();
    const a = this.animator;
    const clip = this.clip;
    if (!a || !clip) {
      this.body.replaceChildren(el('p', {
        class: 'hint tl-empty',
        text: a ? 'This animator has no clips. ＋ Clip makes one.' : 'Select an object to animate. ＋ Clip gives it an animator and a clip.',
      }));
      return;
    }
    const shown = this.shown ?? clip;
    const fps = clip.frameRate;
    const span = Math.max(shown.duration + 1, 2);
    const width = Math.ceil(span * this.pps) + 40;
    const lane = (cls: string, children: HTMLElement[] = []) => {
      const l = el('div', { class: `tl-lane ${cls}` }, children);
      l.style.width = `${width}px`;
      return l;
    };

    // Ruler: ticks every few frames, labels above them.
    const step = tickFrames(this.pps / fps);
    const ticks: HTMLElement[] = [];
    for (let f = 0; f / fps <= span; f += step) {
      const tick = el('span', { class: 'tl-tick', text: String(f) });
      tick.style.left = `${(f / fps) * this.pps}px`;
      ticks.push(tick);
    }
    for (const l of shown.labels) ticks.push(this.marker('tl-label', l.name, l.time, () => this.labelMenu(l.name, l.time)));
    const ruler = lane('tl-ruler', ticks);
    ruler.title = 'Drag to scrub. Right-click to add a label or an event.';
    ruler.addEventListener('pointerdown', (e) => e.button === 0 && this.scrub(e, ruler));
    ruler.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.rulerMenu(snapTime(this.timeAt(e.clientX, ruler), fps), e.clientX, e.clientY);
    });
    const rows: HTMLElement[] = [this.row(el('span', { class: 'tl-name tl-ruler-name', text: 'Frame' }), ruler, 'tl-row-ruler')];

    if (shown.events.length) {
      const events = lane('tl-events', shown.events.map((ev) => {
        const handled = this.hasHandler(ev.name);
        const m = this.marker(`tl-event${handled ? '' : ' tl-warn'}`, ev.name, ev.time, () => this.eventMenu(ev));
        m.title = `${ev.name}${ev.arg !== undefined ? `(${JSON.stringify(ev.arg)})` : ''} at frame ${Math.round(ev.time * fps)}` +
          (handled ? '' : `\nNo behaviour on ${this.animator!.gameObject.name} has a method named ${ev.name}: only animationEvent will see it.`);
        return m;
      }));
      rows.push(this.row(el('span', { class: 'tl-name', text: 'Events' }), events, 'tl-row-events'));
    }

    // Objects, each with its properties.
    const isSelected = (ci: number, k: number) => this.selection.some((s) => s.channel === ci && s.key === k);
    const groups = new Map<string, number[]>();
    shown.channels.forEach((c, ci) => groups.set(c.path, [...(groups.get(c.path) ?? []), ci]));
    for (const [path, channels] of groups) {
      const open = !this.collapsed.has(path);
      const name = path ? path.slice(path.lastIndexOf('/') + 1) : a.gameObject.name;
      const toggle = el('button', { class: 'tl-toggle', text: open ? '▾' : '▸', title: path || '(the animator\'s object)' });
      toggle.addEventListener('click', () => {
        if (open) this.collapsed.add(path);
        else this.collapsed.delete(path);
        this.dirty = true;
      });
      const label = el('span', { class: 'tl-name tl-object' }, [toggle, el('span', { text: name })]);
      label.addEventListener('click', (e) => {
        if (e.target === toggle) return;
        const o = resolvePath(a.gameObject, path);
        if (o) this.editor.select(o);
      });
      // A summary key per distinct time: dragging it moves every key at that time.
      const times = [...new Set(channels.flatMap((ci) => Array.from(shown.channels[ci].times)))].sort((x, y) => x - y);
      const summary = times.map((t) => {
        const refs = channels.flatMap((ci) => {
          const k = Array.from(shown.channels[ci].times).indexOf(t);
          return k >= 0 ? [{ channel: ci, key: k }] : [];
        });
        return this.key(t, refs, refs.every((r) => isSelected(r.channel, r.key)), 'tl-key-summary', channels);
      });
      rows.push(this.row(label, lane('tl-group', summary), 'tl-row-group'));
      if (!open) continue;
      for (const ci of channels) {
        const c = shown.channels[ci];
        const keys = Array.from(c.times, (t, k) => this.key(t, [{ channel: ci, key: k }], isSelected(ci, k), `tl-${c.interpolation}`, [ci]));
        const l = lane('tl-channel', keys);
        l.title = 'Double-click to key this property at the playhead';
        l.addEventListener('dblclick', (e) => {
          this.setTime(this.timeAt(e.clientX, l));
          this.keyProperty(c.path, c.property);
        });
        const n = el('span', { class: 'tl-name tl-property', text: c.property, title: `${c.property} (${c.interpolation})` });
        n.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          this.channelMenu([ci], e.clientX, e.clientY);
        });
        rows.push(this.row(n, l, 'tl-row-channel'));
      }
    }
    if (!shown.channels.length) {
      rows.push(el('p', {
        class: 'hint tl-empty',
        text: this.editable(clip)
          ? 'No keys yet. Turn on ● Rec and move or edit an object under the animator, or use ＋ Property.'
          : 'This clip comes from a model. Make it editable to change it.',
      }));
    }
    this.body.replaceChildren(...rows, this.playhead);
    this.placePlayhead();
  }

  private row(name: HTMLElement, lane: HTMLElement, cls: string): HTMLElement {
    return el('div', { class: `tl-row ${cls}` }, [name, lane]);
  }

  private key(t: number, refs: KeyRef[], selected: boolean, cls: string, channels: number[]): HTMLElement {
    const k = el('span', { class: `tl-key ${cls}${selected ? ' selected' : ''}` });
    k.style.left = `${t * this.pps}px`;
    k.title = `Frame ${Math.round(t * (this.clip?.frameRate ?? 30))}`;
    k.addEventListener('pointerdown', (e) => this.startKeyDrag(e, refs));
    k.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!refs.every((r) => this.selection.some((s) => s.channel === r.channel && s.key === r.key))) this.selection = refs;
      this.dirty = true;
      this.channelMenu(channels, e.clientX, e.clientY, true);
    });
    return k;
  }

  private marker(cls: string, text: string, t: number, menu: () => MenuEntry[]): HTMLElement {
    const m = el('span', { class: `tl-marker ${cls}`, text });
    m.style.left = `${t * this.pps}px`;
    m.addEventListener('pointerdown', (e) => e.stopPropagation());
    m.addEventListener('click', () => this.setTime(t));
    m.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ContextMenu.open(menu(), e.clientX, e.clientY);
    });
    return m;
  }

  private hasHandler(name: string): boolean {
    const a = this.animator;
    if (!a || name.startsWith('_') || name in Behaviour.prototype) return false;
    return a.gameObject.getComponents(Behaviour).some((b) => typeof (b as unknown as Record<string, unknown>)[name] === 'function');
  }

  private renderBar(): void {
    const a = this.animator;
    const clip = this.clip;
    const editable = this.editable(clip);
    const btn = (text: string, title: string, onClick: () => void, cls = '') => {
      const b = el('button', { class: `btn btn-small ${cls}`, text, title });
      b.addEventListener('click', onClick);
      return b;
    };
    const target = el('span', { class: 'tl-target', text: a ? a.gameObject.name : 'No animator' });
    const items: HTMLElement[] = [target];
    if (a?.clips.length) {
      const select = el('select', { class: 'tl-clip', title: 'Clip' }, a.clips.map((c) => el('option', { value: c.name, text: c.name })));
      select.value = clip?.name ?? '';
      select.addEventListener('change', () => {
        this.stopPreview();
        this.clipName = select.value;
        this.selection = [];
        this.time = 0;
        this.dirty = this.needsPose = true;
      });
      items.push(select);
    }
    items.push(btn('＋ Clip', 'New .anim clip on this object', () => void this.newClip()));
    if (clip && !editable) items.push(btn('Make editable', 'Copy this model clip into an .anim asset and use the copy', () => void this.makeEditable()));
    if (clip) {
      items.push(
        el('span', { class: 'tl-sep' }),
        btn('⏮', 'To the start', () => {
          this.playing = false;
          this.setTime(0);
        }),
        btn(this.playing ? '⏸' : '▶', this.playing ? 'Pause' : 'Play the clip (in the editor; scripts don\'t run)', () => {
          this.playing = !this.playing;
          if (this.playing) this.recording = false;
          this.dirty = true;
        }, this.playing ? 'active' : ''),
        this.timeLabel,
      );
      const rec = btn('● Rec', editable ? 'Record: edits to objects under the animator become keys at the playhead' : 'Make the clip editable to record', () => {
        this.recording = !this.recording;
        if (this.recording) this.playing = false;
        this.takeSnapshot();
        this.dirty = true;
      }, `tl-rec${this.recording ? ' active' : ''}`);
      rec.disabled = !editable;
      const onion = btn('◐ Onion', 'Onion skin: outline the poses a few frames before (red) and after (blue) the playhead', () => {
        this.onion = !this.onion;
        this.dirty = this.needsPose = true;
      }, `tl-onion${this.onion ? ' active' : ''}`);
      items.push(rec, onion);
      if (this.onion) {
        const count = el('select', { class: 'tl-onion-count', title: 'Ghosts on each side' }, [1, 2, 3, 4].map((n) => el('option', { value: String(n), text: `×${n}` })));
        count.value = String(this.onionCount);
        count.addEventListener('change', () => {
          this.onionCount = Number(count.value);
          this.needsPose = true;
        });
        const step = el('select', { class: 'tl-onion-step', title: 'Frames between ghosts' }, ONION_STEPS.map((n) => el('option', { value: String(n), text: `${n} f` })));
        step.value = String(this.onionStep);
        step.addEventListener('change', () => {
          this.onionStep = Number(step.value);
          this.needsPose = true;
        });
        items.push(count, step);
      }
      if (editable) {
        const add = btn('＋ Property', 'Key a property of the selected object at the playhead', () => this.propertyMenu(add));
        items.push(add);
      }
    }
    this.hint.textContent = this.recording ? 'Recording: changes become keys' : '';
    items.push(this.hint, el('span', { class: 'tl-spacer' }), btn('✕', 'Close the timeline (T)', () => this.editor.toggleTimeline(false)));
    this.bar.replaceChildren(...items);
    this.root.classList.toggle('recording', this.recording);
    document.body.classList.toggle('timeline-recording', this.recording && this.visible);
  }

  // ---- menus

  private propertyMenu(anchor: HTMLElement): void {
    const a = this.animator;
    const obj = this.editor.selected ?? a?.gameObject;
    const clip = this.clip;
    if (!a || !obj || !clip) return;
    const path = relativePath(a.gameObject, obj);
    if (path === null) {
      this.editor.notify(`${obj.name} isn't under ${a.gameObject.name}, so this animator can't animate it`, 'error');
      return;
    }
    const used = new Set(clip.channels.filter((c) => c.path === path).map((c) => c.property));
    const entries: MenuEntry[] = animatableProperties(obj).filter((p) => !used.has(p)).map((p) => ({ label: p, action: () => this.keyProperty(path, p) }));
    const r = anchor.getBoundingClientRect();
    ContextMenu.open(entries.length ? entries : [{ label: 'Every property is animated', enabled: () => false, action: () => {} }], r.left, r.bottom);
  }

  private channelMenu(channels: number[], x: number, y: number, keys = false): void {
    const e = this.edit();
    if (!e) return;
    const current = new Set(channels.map((c) => e.channels[c]?.interpolation));
    const entries: MenuEntry[] = INTERPOLATIONS.map((i) => ({
      label: i[0].toUpperCase() + i.slice(1),
      checked: () => current.size === 1 && current.has(i),
      action: () => this.setChannelsInterpolation(channels, i),
    }));
    entries.push('separator');
    if (keys) {
      entries.push(
        { label: 'Copy keys', shortcut: 'Mod+C', action: () => this.copySelected() },
        { label: 'Cut keys', shortcut: 'Mod+X', action: () => this.copySelected(true) },
        { label: 'Paste at playhead', shortcut: 'Mod+V', enabled: () => this.canPaste, action: () => this.paste() },
        { label: 'Delete keys', shortcut: 'Delete', action: () => this.deleteSelected() },
      );
    } else entries.push({ label: 'Remove property', action: () => this.removeChannels(channels) });
    ContextMenu.open(entries, x, y);
  }

  private rulerMenu(t: number, x: number, y: number): void {
    if (!this.editable(this.clip)) return;
    ContextMenu.open([
      {
        label: 'Paste keys here',
        shortcut: 'Mod+V',
        enabled: () => this.canPaste,
        action: () => {
          this.setTime(t);
          this.paste();
        },
      },
      'separator',
      {
        label: 'Add label here…',
        action: () => {
          const name = prompt('Label name (gotoAndPlay goes to it)');
          if (name) this.editMarkers(`Add label ${name}`, (e) => (e.labels.push({ name, time: t }), true));
        },
      },
      {
        label: 'Add event here…',
        action: () => {
          const name = prompt('Event name (the method it calls on the object\'s scripts)');
          if (name) this.editMarkers(`Add event ${name}`, (e) => (e.events.push({ name, time: t }), true));
        },
      },
    ], x, y);
  }

  private labelMenu(name: string, time: number): MenuEntry[] {
    const find = (e: EditClip) => e.labels.findIndex((l) => l.name === name && l.time === time);
    return [
      {
        label: 'Rename…',
        action: () => {
          const next = prompt('Label name', name);
          if (next) this.editMarkers('Rename label', (e) => find(e) >= 0 && ((e.labels[find(e)].name = next), true));
        },
      },
      { label: 'Move to playhead', action: () => this.editMarkers('Move label', (e) => find(e) >= 0 && ((e.labels[find(e)].time = this.time), true)) },
      { label: 'Delete label', action: () => this.editMarkers('Delete label', (e) => find(e) >= 0 && (e.labels.splice(find(e), 1), true)) },
    ];
  }

  private eventMenu(ev: AnimationEvent): MenuEntry[] {
    const find = (e: EditClip) => e.events.findIndex((x) => x.name === ev.name && x.time === ev.time);
    return [
      {
        label: 'Rename…',
        action: () => {
          const next = prompt('Event name', ev.name);
          if (next) this.editMarkers('Rename event', (e) => find(e) >= 0 && ((e.events[find(e)].name = next), true));
        },
      },
      {
        label: 'Argument…',
        action: () => {
          const raw = prompt('Argument passed to the method (a number or text; empty for none)', ev.arg === undefined ? '' : String(ev.arg));
          if (raw === null) return;
          const arg = raw.trim() === '' ? undefined : Number.isFinite(Number(raw)) ? Number(raw) : raw;
          this.editMarkers('Event argument', (e) => {
            const i = find(e);
            if (i < 0) return false;
            if (arg === undefined) delete e.events[i].arg;
            else e.events[i].arg = arg;
            return true;
          });
        },
      },
      { label: 'Move to playhead', action: () => this.editMarkers('Move event', (e) => find(e) >= 0 && ((e.events[find(e)].time = this.time), true)) },
      { label: 'Delete event', action: () => this.editMarkers('Delete event', (e) => find(e) >= 0 && (e.events.splice(find(e), 1), true)) },
    ];
  }

  /** Test hook: the time of the selected keys. */
  selectedKeyTimes(): number[] {
    const clip = this.clip;
    return clip ? this.selection.map((r) => keyTime(toEdit(clip), r)) : [];
  }
}

/** Frames between ruler ticks, so ticks are at least ~48 px apart. */
function tickFrames(pxPerFrame: number): number {
  for (const f of [1, 2, 5, 10, 15, 30, 60, 120, 300, 600]) if (f * pxPerFrame >= 48) return f;
  return 1200;
}

function sameValue(property: string, a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  if (property === 'rotation') return Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) > 1 - 1e-7;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 1e-5 * Math.max(1, Math.abs(a[i]))) return false;
  return true;
}
