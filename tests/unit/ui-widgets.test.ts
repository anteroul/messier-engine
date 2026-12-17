import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { input } from '@root/src/engine/input.ts';
import { Batch2D, VERTEX2D_FLOATS, insideClip, rectClipPlanes, rectPoints } from '@root/src/engine/draw2d.ts';
import { fontAtlas } from '@root/src/engine/font.ts';
import { Image2D, fillRect, Text2D } from '@root/src/engine/shapes2d.ts';
import { Clip2D, Mask2D } from '@root/src/engine/mask2d.ts';
import { Button, Dropdown, ProgressBar, Slider, TextField, Toggle, layoutUI, ui, updateUI } from '@root/src/engine/gameUI.ts';
import { Texture } from '@root/src/engine/material.ts';
import { pickScreen2D } from '@root/src/engine/raycast.ts';
import { applySceneData, serializeScene, sceneAssetIds } from '@root/src/engine/serialize.ts';
import { renameLayer2DInData } from '@root/src/engine/layers2D.ts';

// Masks and clipping, nine-sliced, flipped and filled images, widget skins, the progress bar, the text field and the
// dropdown. Views are 800 × 600 CSS pixels; screen space is y up from the anchor (the middle by default).

const W = 800, H = 600;
input.setView(null, W, H);
const tex = (w: number, h: number, name = 'img') => new Texture({ width: w, height: h } as ImageBitmap, name);

/** The x, y of every vertex of a batch. */
const points = (b: Batch2D) => {
  const out: [number, number][] = [];
  for (let i = 0; i < b.length; i += VERTEX2D_FLOATS) out.push([b.data[i], b.data[i + 1]]);
  return out;
};
const bounds = (b: Batch2D) => {
  const p = points(b);
  return [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))];
};

function frame(scene: Scene, scripts?: () => void): void {
  input.beginFrame();
  layoutUI(scene);
  updateUI(scene);
  scripts?.();
  input.endFrame();
}

const named = (scene: Scene, name: string) => scene.find((o) => o.name === name)!;

function fresh(): Scene {
  ui.reset();
  input.reset();
  return new Scene();
}

/** Mouse click at a view point (CSS pixels, y down), over two frames. */
function click(scene: Scene, x: number, y: number): void {
  input.mouseMove(x, y, 0, 0);
  input.mouseButtons(1);
  frame(scene);
  input.mouseButtons(0);
  frame(scene);
}

// ---- clipping triangles
{
  const b = new Batch2D();
  b.fillConvex(rectPoints(0, 0, 10, 10), [1, 0, 0, 1]);
  const image = tex(4, 4);
  b.image(image, 0, 0, 10, 10, 0, 1, 1, 0, [1, 1, 1, 1]);
  b.clipFrom(0, rectClipPlanes(null, 2, 3, 6, 8));
  near('clipped to the rectangle', bounds(b), [2, 3, 6, 8], 1e-5);
  check('every vertex inside', points(b).every(([x, y]) => x >= 2 - 1e-5 && x <= 6 + 1e-5 && y >= 3 - 1e-5 && y <= 8 + 1e-5));
  // The image's uv runs 0…1 across x: x = 2 → u = 0.2.
  let uAt2 = -1;
  for (let i = 0; i < b.length; i += VERTEX2D_FLOATS) if (Math.abs(b.data[i] - 2) < 1e-5 && b.data[i + 9] === -2) uAt2 = b.data[i + 3];
  near('texture coordinates interpolated at the cut', uAt2, 0.2, 1e-5);
  const imageRun = b.runs.find((r) => r.texture === image)!;
  const firstImageVertex = (() => {
    for (let i = 0; i < b.vertexCount; i++) if (b.data[i * VERTEX2D_FLOATS + 9] === -2) return i;
    return -1;
  })();
  eq('the image run moved with its vertices', imageRun.first, firstImageVertex);

  const c = new Batch2D();
  c.fillConvex(rectPoints(0, 0, 1, 1), [1, 1, 1, 1]);
  c.image(image, 0, 0, 1, 1, 0, 0, 1, 1, [1, 1, 1, 1]);
  c.clipFrom(0, rectClipPlanes(null, 5, 5, 6, 6));
  check('clipped away entirely: no vertices, no texture runs left behind', c.vertexCount === 0 && c.runs.every((r) => r.first === 0));

  const flat = rectClipPlanes(null, 0, 0, 0, 5);
  check('a rectangle flattened to nothing hides everything', !insideClip(flat, 0, 0));
  // Rotated 45°: the corner (1.4, 0) of a 2 × 2 square is outside, (0.9, 0) inside.
  const c45 = Math.SQRT1_2;
  const rot = new Float32Array([c45, c45, 0, 0, -c45, c45, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const planes = rectClipPlanes(rot, -1, -1, 1, 1);
  check('rotated rectangles clip along their own edges', insideClip(planes, 0.9, 0) && insideClip(planes, 1.4, 0) && !insideClip(planes, 1.5, 0));
}

// ---- nine-slice, flips and fills
{
  const t = tex(30, 30);
  const b = new Batch2D();
  b.slicedImage(t, 0, 0, 100, 60, [0, 0, 1, 1], [1, 1, 1, 1], [10, 10, 10, 10]);
  eq('nine quads', b.vertexCount, 54);
  const xs = [...new Set(points(b).map((p) => Math.round(p[0] * 1000) / 1000))].sort((a, c) => a - c);
  eq('the corners keep their size', xs, [0, 10, 90, 100]);
  // The first quad is the bottom-left corner: u 0 → 1/3, v 1 → 2/3 (v down the image).
  near('corner texture coordinates', [b.data[3], b.data[4], b.data[2 * VERTEX2D_FLOATS + 3], b.data[2 * VERTEX2D_FLOATS + 4]], [0, 1, 1 / 3, 2 / 3]);

  const small = new Batch2D();
  small.slicedImage(t, 0, 0, 10, 10, [0, 0, 1, 1], [1, 1, 1, 1], [10, 10, 10, 10]);
  const sx = [...new Set(points(small).map((p) => Math.round(p[0] * 1000) / 1000))].sort((a, c) => a - c);
  eq('borders larger than the size shrink to fit (no middle)', sx, [0, 5, 10]);

  const flipped = new Batch2D();
  flipped.slicedImage(t, 0, 0, 10, 10, [0, 0, 1, 1], [1, 1, 1, 1], [0, 0, 0, 0], 1, true, false);
  near('flip X swaps u', [flipped.data[3], flipped.data[VERTEX2D_FLOATS + 3]], [1, 0]);

  const im = new Image2D({ width: 2, height: 2, fill: 0.5, fillOrigin: 'left' });
  const fb = new Batch2D();
  im.build(fb);
  near('a half filled image from the left', bounds(fb), [-1, -1, 0, 1], 1e-5);
  im.fillOrigin = 'top';
  im.fill = 0.25;
  const fb2 = new Batch2D();
  im.build(fb2);
  near('a quarter from the top', bounds(fb2), [-1, 0.5, 1, 1], 1e-5);
  eq('fillRect from the right', fillRect(0, 0, 10, 4, 0.3, 'right'), [7, 0, 10, 4]);
  im.fill = 0;
  const none = new Batch2D();
  im.build(none);
  eq('nothing filled draws nothing', none.vertexCount, 0);
}

// ---- masks: drawing, picking, clicks
{
  const scene = fresh();
  const area = scene.add(new GameObject('Area'));
  area.attachComponent(new Mask2D({ space: 'screen', width: 200, height: 100 }));
  const inside = area.add(new GameObject('Inside'));
  inside.attachComponent(new Image2D({ space: 'screen', width: 100, height: 40 }));
  const half = area.add(new GameObject('Half'));
  half.transform.position = [100, 0, 0];
  const button = half.attachComponent(new Button({ width: 100, height: 40 }));
  const outside = scene.add(new GameObject('Outside'));
  outside.transform.position = [0, 200, 0];
  outside.attachComponent(new Image2D({ space: 'screen', width: 50, height: 50 }));

  const clip = new Clip2D();
  clip.reset(scene, W, H);
  check('the mask cuts its descendants', clip.planes(inside.getComponent(Image2D)!) !== null && clip.planes(button) !== null);
  check('and nothing outside it', clip.planes(outside.getComponent(Image2D)!) === null);
  // The button spans x 50…150 from the middle: 450…550 in the view; the mask ends at 500.
  check('a point the mask hides', !clip.shows(button, 550, 300) && clip.shows(button, 490, 300));

  const b = new Batch2D();
  const start = b.vertexCount;
  b.matrix = button.targetMatrix(W, H);
  button.build(b);
  b.matrix = null;
  b.clipFrom(start, clip.planes(button)!);
  near('drawn only up to the mask', bounds(b)[2], 500, 1e-3);

  let clicks = 0;
  button.clicked.connect(() => clicks++);
  click(scene, 550, 300);
  eq('a click where the mask hides the button misses it', clicks, 0);
  click(scene, 460, 300);
  eq('a click on its visible part hits it', clicks, 1);
  eq('HUD picking skips the hidden part too', pickScreen2D(scene, 550, 300, W, H)?.gameObject.name ?? null, null);

  // Nested: an inner mask further cuts.
  const inner = inside.attachComponent(new Mask2D({ space: 'screen', width: 20, height: 20 }));
  const deep = inside.add(new GameObject('Deep'));
  deep.attachComponent(new Image2D({ space: 'screen', width: 300, height: 300 }));
  clip.reset(scene, W, H);
  check('masks nest', clip.shows(deep.getComponent(Image2D)!, 400, 300) && !clip.shows(deep.getComponent(Image2D)!, 420, 300));
  inner.enabled = false;
  clip.reset(scene, W, H);
  check('a disabled mask cuts nothing', clip.shows(deep.getComponent(Image2D)!, 420, 300) && !clip.shows(deep.getComponent(Image2D)!, 520, 300));
  const world = scene.add(new GameObject('World'));
  world.attachComponent(new Image2D({ width: 10, height: 10 }));
  area.add(world);
  clip.reset(scene, W, H);
  check('a screen mask leaves world-space 2D alone', clip.planes(world.getComponent(Image2D)!) === null);
}

// ---- widget images
{
  const t = tex(16, 16, 'skin');
  const b = new Batch2D();
  const button = new Button({ image: t, imageBorder: [4, 4, 4, 4], text: '' });
  button.build(b);
  check('a button with an image draws it nine-sliced', b.runs.some((r) => r.texture === t) && b.vertexCount === 54);
  const plain = new Batch2D();
  new Button({ text: '' }).build(plain);
  check('without one, its rounded rectangle', plain.runs.every((r) => r.texture === null));
  const toggle = new Toggle({ checked: true, text: '', image: t, checkImage: tex(8, 8, 'check') });
  const tb = new Batch2D();
  toggle.build(tb);
  eq('a toggle shows its box and check images', tb.runs.map((r) => r.texture?.name ?? null).filter(Boolean), ['skin', 'check']);
  const slider = new Slider({ value: 0.25, fillImage: t, handleImage: tex(8, 8, 'knob') });
  const sb = new Batch2D();
  slider.build(sb);
  check('a slider shows its fill and handle images', sb.runs.some((r) => r.texture?.name === 'knob') && sb.runs.some((r) => r.texture === t));
}

// ---- progress bar
{
  const bar = new ProgressBar({ value: 30, min: 0, max: 120, width: 200, height: 20, cornerRadius: 0 });
  near('fraction', bar.fraction, 0.25);
  const b = new Batch2D();
  bar.build(b);
  // Two rectangles: the track (6 vertices), then the fill cut to a quarter.
  const fill = new Batch2D();
  fill.data.set(b.data.subarray(6 * VERTEX2D_FLOATS, b.length));
  fill.length = b.length - 6 * VERTEX2D_FLOATS;
  near('the fill is cut at the value, from the left', bounds(fill), [-100, -10, -50, 10], 1e-4);
  bar.fillOrigin = 'bottom';
  bar.value = 60;
  const up = new Batch2D();
  bar.build(up);
  const fillUp = new Batch2D();
  fillUp.data.set(up.data.subarray(6 * VERTEX2D_FLOATS, up.length));
  fillUp.length = up.length - 6 * VERTEX2D_FLOATS;
  near('or from the bottom', bounds(fillUp), [-100, -10, 100, 0], 1e-4);
  bar.value = -5;
  const empty = new Batch2D();
  bar.build(empty);
  eq('empty: only the track', empty.vertexCount, 6);
  const scene = fresh();
  scene.add(new GameObject('Bar')).attachComponent(new ProgressBar());
  input.mouseMove(400, 300, 0, 0);
  input.mouseButtons(1);
  let gameSaw = false;
  frame(scene, () => (gameSaw = input.pressed('MouseLeft')));
  input.mouseButtons(0);
  frame(scene);
  check('a progress bar takes no clicks', gameSaw);
}

// ---- text field
{
  const scene = fresh();
  const obj = scene.add(new GameObject('Name'));
  const field = obj.attachComponent(new TextField({ width: 240, height: 40, maxLength: 8 }));
  let changes: string[] = [];
  let submitted = '';
  field.changed.connect((t) => changes.push(t));
  field.submitted.connect((t) => (submitted = t));
  check('before a click, no typing is wanted', !input.wantsTextInput);
  click(scene, 400, 300);
  check('a click gives it the keyboard', ui.focused === field && input.wantsTextInput);

  input.typeText('Hi there');
  frame(scene);
  eq('typing goes in, and changed fires', [field.text, changes.at(-1)], ['Hi there', 'Hi there']);
  input.typeText('!!');
  frame(scene);
  eq('maxLength stops it', field.text, 'Hi there');
  input.typeKey('Home');
  input.typeKey('ArrowRight');
  input.typeKey('ArrowRight');
  input.typeKey('Backspace');
  input.typeText('!');
  frame(scene);
  eq('the caret moves and Backspace erases before it', [field.text, field.caret], ['H! there', 2]);
  input.typeKey('End');
  input.typeKey('Backspace');
  input.typeKey('Delete');
  frame(scene);
  eq('End, then Backspace; Delete at the end does nothing', field.text, 'H! ther');

  // The game gets no keys meanwhile; Space types (it doesn't submit) and Enter submits.
  changes = [];
  input.keyDown('KeyW');
  input.keyDown('Space');
  input.typeText(' ');
  let gameKeys = true;
  frame(scene, () => (gameKeys = input.pressed('KeyW') || input.isDown('Space')));
  check('scripts get no keys while it has the keyboard', !gameKeys && submitted === '' && field.text === 'H! ther ');
  input.keyUp('KeyW');
  input.keyUp('Space');
  input.keyDown('Enter');
  frame(scene);
  input.keyUp('Enter');
  eq('Enter submits', submitted, 'H! ther ');
  input.keyDown('Escape');
  let cancelled = false;
  const off = ui.cancelled.connect(() => (cancelled = true));
  frame(scene);
  input.keyUp('Escape');
  off();
  check('Esc lets go of it (and no menu hears it)', ui.focused === null && !input.wantsTextInput && !cancelled);
  input.typeText('lost');
  frame(scene);
  eq('no typing reaches it afterwards', field.text, 'H! ther ');

  click(scene, 400, 300);
  check('clicked again, it has the keyboard', input.wantsTextInput);
  click(scene, 50, 50);
  check('a click beside it lets go', ui.focused === null && !input.wantsTextInput);

  // Clicking puts the caret at the nearest gap.
  field.text = 'abcd';
  const adv = (s: string) => [...s].reduce((n, ch) => n + fontAtlas.glyph(ch, { family: 'sans-serif', bold: false }).advance * field.fontSize, 0);
  const left = 400 - 120 + field.fontSize * 0.5;
  click(scene, left + adv('ab') + 0.4, 300);
  eq('the caret goes where the click landed', field.caret, 2);
  ui.focus(null);
  frame(scene);
  ui.focus(field);
  frame(scene);
  eq('moving the focus to it puts the caret at the end', field.caret, 4);
  field.password = true;
  const pb = new Batch2D();
  field.build(pb);
  check('a password draws (dots) like text', pb.vertexCount > 0);
  ui.focus(null);
  frame(scene);
}

// ---- dropdown
{
  const scene = fresh();
  const obj = scene.add(new GameObject('Difficulty'));
  const dd = obj.attachComponent(new Dropdown({ options: ['Easy', 'Normal', 'Hard'], width: 200, height: 30 }));
  const below = scene.add(new GameObject('Below'));
  below.transform.position = [0, -45, 0];
  const covered = below.attachComponent(new Button({ width: 200, height: 30 }));
  let coveredClicks = 0;
  covered.clicked.connect(() => coveredClicks++);
  const picks: [number, string][] = [];
  dd.changed.connect((i, o) => picks.push([i, o]));

  click(scene, 400, 300);
  check('a click opens the list', dd.isOpen && dd._popupOpen());
  // Rows are 30 tall below the box (which ends at y 315 in the view): Normal is 345…375.
  click(scene, 400, 360);
  eq('a click on an option picks it, over the button under the list', [dd.value, dd.selected, picks, coveredClicks], [1, 'Normal', [[1, 'Normal']], 0]);
  check('and closes the list', !dd.isOpen);
  click(scene, 400, 300);
  input.mouseMove(700, 100, 0, 0);
  input.mouseButtons(1);
  let gameSaw = true;
  frame(scene, () => (gameSaw = input.pressed('MouseLeft')));
  input.mouseButtons(0);
  frame(scene);
  check('a press elsewhere closes it and goes nowhere', !dd.isOpen && !gameSaw && picks.length === 1);

  ui.focus(dd);
  input.keyDown('Enter');
  frame(scene);
  input.keyUp('Enter');
  check('submitting with the focus opens it', dd.isOpen);
  input.keyDown('ArrowDown');
  frame(scene);
  input.keyUp('ArrowDown');
  input.keyDown('Enter');
  frame(scene);
  input.keyUp('Enter');
  eq('down, then submit picks the next one', [dd.value, dd.isOpen, ui.focused === dd], [2, false, true]);
  input.keyDown('Enter');
  frame(scene);
  input.keyUp('Enter');
  let cancelled = false;
  ui.cancelled.connect(() => (cancelled = true));
  input.keyDown('Escape');
  frame(scene);
  input.keyUp('Escape');
  check('Esc closes the list without cancelling the menu', !dd.isOpen && !cancelled);
  ui.focus(null);

  input.mouseMove(400, 300, 0, 0);
  frame(scene);
  click(scene, 400, 300);
  input.mouseMove(400, 390, 0, 0);
  frame(scene);
  const b = new Batch2D();
  dd._buildPopup(b);
  check('the open list draws its rows', b.vertexCount > 0 && dd.isOpen);
  click(scene, 400, 300);
}

// ---- saving
{
  const scene = new Scene();
  const t = tex(8, 8, 'skin');
  t.ref = { asset: 'skin-id', index: 0 };
  const panel = scene.add(new GameObject('Panel'));
  panel.attachComponent(new Image2D({ space: 'screen', texture: t, border: [3, 4, 5, 6], borderScale: 2, flipX: true, fill: 0.4, fillOrigin: 'top' }));
  panel.attachComponent(new Mask2D({ space: 'screen', width: 120, height: 80 }));
  panel.add(new GameObject('Bar')).attachComponent(new ProgressBar({ value: 3, max: 4, fillOrigin: 'right', fillImage: t, imageBorder: [1, 1, 1, 1] }));
  panel.add(new GameObject('Field')).attachComponent(new TextField({ text: 'Ann', placeholder: 'Name', maxLength: 12, password: true, image: t }));
  panel.add(new GameObject('Pick')).attachComponent(new Dropdown({ options: ['a', 'b'], value: 1, layer: 'UI' }));
  panel.add(new GameObject('Go')).attachComponent(new Button({ image: t, imageBorder: [2, 2, 2, 2] }));
  panel.add(new GameObject('Check')).attachComponent(new Toggle({ checkImage: t }));
  panel.add(new GameObject('Volume')).attachComponent(new Slider({ handleImage: t }));
  const warnings: string[] = [];
  const data = serializeScene(scene, warnings);
  eq('no warnings', warnings, []);
  check('images count as used assets', sceneAssetIds(data).has('skin-id'));
  const back = new Scene();
  applySceneData(back, data, { mesh: () => null, texture: (r) => ('asset' in r && r.asset === 'skin-id' ? t : null) }, warnings);
  eq('loads without warnings', warnings, []);
  const p = named(back, 'Panel');
  const im = p.getComponent(Image2D)!;
  eq('image fields', [im.border, im.borderScale, im.flipX, im.fill, im.fillOrigin, im.texture === t], [[3, 4, 5, 6], 2, true, 0.4, 'top', true]);
  const m = p.getComponent(Mask2D)!;
  eq('mask', [m.space, m.width, m.height], ['screen', 120, 80]);
  const bar = named(back, 'Bar').getComponent(ProgressBar)!;
  eq('progress bar', [bar.value, bar.max, bar.fillOrigin, bar.fillImage === t, bar.imageBorder], [3, 4, 'right', true, [1, 1, 1, 1]]);
  const field = named(back, 'Field').getComponent(TextField)!;
  eq('text field', [field.text, field.placeholder, field.maxLength, field.image === t], ['Ann', 'Name', 12, true]);
  // Checked apart: CodeQL takes any logged `password` value for a secret, though this one is the dots mode.
  check('text field: password mode', field.password === true);
  const pick = named(back, 'Pick').getComponent(Dropdown)!;
  eq('dropdown', [pick.options, pick.value, pick.layer], [['a', 'b'], 1, 'UI']);
  check('widget images', named(back, 'Go').getComponent(Button)!.image === t && named(back, 'Check').getComponent(Toggle)!.checkImage === t &&
    named(back, 'Volume').getComponent(Slider)!.handleImage === t);
  const copy = pick.clone();
  check('clones copy the options', copy.options.join() === 'a,b' && copy.options !== pick.options);
  const quiet = new Scene();
  quiet.add(new GameObject('x')).attachComponent(new Image2D());
  quiet.add(new GameObject('y')).attachComponent(new Button());
  const [qi, qb] = serializeScene(quiet).objects as { image2d?: object; button?: object }[];
  eq('new fields at their defaults stay out of saved data', [Object.keys(qi.image2d!).filter((k) => ['border', 'borderScale', 'flipX', 'flipY', 'fill', 'fillOrigin'].includes(k)), 'imageBorder' in qb.button!], [[], false]);

  const doc = { objects: [{ image2d: { layer: 'FX' } }, { rigidBody: { layer: 3 } }, { prefab: 'p', overrides: { a: { 'text2d.layer': 'FX' } } }] };
  eq('renaming a layer in saved data: fields and overrides', [renameLayer2DInData(doc, 'FX', 'Effects'), JSON.stringify(doc)], [
    2, JSON.stringify({ objects: [{ image2d: { layer: 'Effects' } }, { rigidBody: { layer: 3 } }, { prefab: 'p', overrides: { a: { 'text2d.layer': 'Effects' } } }] }),
  ]);
}
