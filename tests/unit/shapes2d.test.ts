import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Batch2D, Draw2D, VERTEX2D_FLOATS, rectPoints, toColor, triangulate, type Point2 } from '@root/src/engine/draw2d.ts';
import { FontAtlas, SDF_EDGE, SDF_EM, coverageToSDF, fontAtlas, layoutText, outlineThreshold, type GlyphRasterizer } from '@root/src/engine/font.ts';
import { Image2D, Shape2D, Text2D, anchorPoint, compare2D } from '@root/src/engine/shapes2d.ts';
import { DEFAULT_LAYERS_2D, hierarchyRank, layer2DIndex, layerNameProblem, layers2D, setLayers2D } from '@root/src/engine/layers2D.ts';
import { Button, ui } from '@root/src/engine/gameUI.ts';
import { input } from '@root/src/engine/input.ts';
import { Texture } from '@root/src/engine/material.ts';
import { pickScreen2D, raycastScene, worldBounds } from '@root/src/engine/raycast.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';

/** Every glyph is a solid box 0.5 em wide and 0.7 em tall with a 0.6 em advance; spaces are blank. */
const boxes: GlyphRasterizer = {
  glyph(ch, _font, px, pad) {
    const adv = 0.6 * px;
    if (ch === ' ') return { width: 0, height: 0, coverage: [], originX: 0, originY: 0, advance: adv };
    const w = Math.round(0.5 * px), h = Math.round(0.7 * px);
    const W = w + pad * 2, H = h + pad * 2;
    const cov = new Float32Array(W * H);
    for (let y = pad; y < pad + h; y++) for (let x = pad; x < pad + w; x++) cov[y * W + x] = 1;
    return { width: W, height: H, coverage: cov, originX: pad, originY: pad + h, advance: adv };
  },
  metrics: (_f, px) => ({ ascent: 0.8 * px, descent: 0.2 * px }),
};

/** Sum of triangle areas (positions only) in a batch. */
function area(b: Batch2D): number {
  let a = 0;
  const d = b.data;
  for (let i = 0; i < b.length; i += VERTEX2D_FLOATS * 3) {
    const ax = d[i], ay = d[i + 1], bx = d[i + VERTEX2D_FLOATS], by = d[i + VERTEX2D_FLOATS + 1];
    const cx = d[i + VERTEX2D_FLOATS * 2], cy = d[i + VERTEX2D_FLOATS * 2 + 1];
    a += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2;
  }
  return a;
}

// ---- colors
eq('hex color', toColor('#ff8000'), [1, 128 / 255, 0, 1]);
eq('short hex with alpha', toColor('#f008'), [1, 0, 0, 136 / 255]);
eq('rgb array gets alpha 1', toColor([0.1, 0.2, 0.3]), [0.1, 0.2, 0.3, 1]);
eq('bad hex falls back', toColor('#zz', [0, 0, 0, 1]), [0, 0, 0, 1]);

// ---- tessellation
{
  const b = new Batch2D();
  b.fillConvex(rectPoints(0, 0, 4, 2), [1, 1, 1, 1]);
  near('rect fill area', area(b), 8);
  b.reset();
  b.fillConvex(rectPoints(0, 0, 4, 2, 0.5), [1, 1, 1, 1]);
  near('rounded rect area', area(b), 8 - (4 - Math.PI) * 0.25, 0.01);
  b.reset();
  // An L shape (concave): 3 unit squares.
  const L: Point2[] = [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]];
  eq('L triangulates into 4 triangles', triangulate(L).length, 12);
  b.fillPolygon(L, [1, 1, 1, 1]);
  near('concave fill area', area(b), 3);
  b.reset();
  // Clockwise input works too.
  b.fillPolygon([...L].reverse(), [1, 1, 1, 1]);
  near('clockwise fill area', area(b), 3);
  b.reset();
  b.stroke(rectPoints(0, 0, 4, 2), true, 0.2, [1, 1, 1, 1]);
  // Ring between a 4.2×2.2 and a 3.8×1.8 rectangle.
  near('closed stroke area', area(b), 4.2 * 2.2 - 3.8 * 1.8, 1e-4);
  b.reset();
  b.stroke([[0, 0], [10, 0]], false, 2, [1, 1, 1, 1]);
  near('open stroke area', area(b), 20, 1e-4);
  b.reset();
  b.fillConvex(rectPoints(0, 0, 1, 1), [1, 1, 1, 0]);
  eq('transparent fill is skipped', b.length, 0);
  b.matrix = new Float32Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 5, 0, 1, 1]);
  b.triangle([1, 1], [0, 0], [0, 0], [1, 1, 1, 1]);
  near('batch matrix maps points', [b.data[0], b.data[1], b.data[2]], [7, 2, 1]);
}

// ---- distance field
{
  const W = 30;
  const cov = new Float32Array(W * W);
  for (let y = 10; y < 20; y++) for (let x = 10; x < 20; x++) cov[y * W + x] = 1;
  const sdf = coverageToSDF(cov, W, W);
  const at = (x: number, y: number) => sdf[y * W + x] / 255;
  check('sdf inside above edge', at(15, 15) > SDF_EDGE, String(at(15, 15)));
  check('sdf outside below edge', at(5, 15) < SDF_EDGE && at(0, 0) < at(8, 15), `${at(5, 15)} ${at(0, 0)} ${at(8, 15)}`);
  check('sdf edge near threshold', Math.abs((at(9, 15) + at(10, 15)) / 2 - SDF_EDGE) < 0.06, `${at(9, 15)} ${at(10, 15)}`);
  check('outline threshold below edge', outlineThreshold(0.05) < SDF_EDGE && outlineThreshold(10) === 0.02);
}

// ---- layout
{
  const atlas = new FontAtlas();
  atlas.setRasterizer(null);
  const est = layoutText('ab', { size: 10, family: 'x', bold: false, align: 'left', verticalAlign: 'top', lineHeight: 1.2, maxWidth: 0 }, atlas);
  check('no rasterizer: no glyph quads, estimated width', est.glyphs.length === 0 && est.maxX > 0);

  atlas.setRasterizer(boxes);
  const opts = { size: 10, family: 'sans-serif', bold: false, align: 'left' as const, verticalAlign: 'top' as const, lineHeight: 1.5, maxWidth: 0 };
  const l = layoutText('ab c', opts, atlas);
  eq('glyph quads skip spaces', l.glyphs.length, 3);
  near('line width', [l.minX, l.maxX], [0, 24]);
  near('top-aligned block', [l.maxY, l.minY], [0, -10]);
  near('first baseline', l.glyphs[0].y, -8);
  const g = l.glyphs[0].glyph;
  near('glyph quad (em)', [g.x0, g.x1, g.y1 - g.y0], [-10 / SDF_EM, 24 / SDF_EM + 20 / SDF_EM - 10 / SDF_EM, (34 + 20) / SDF_EM], 1e-6);
  check('glyph uv inside atlas', g.u0 >= 0 && g.u1 <= 1 && g.v1 >= 0 && g.v0 <= 1 && g.u1 > g.u0 && g.v0 > g.v1);
  check('atlas has data', atlas.data.some((v) => v > 0));

  const two = layoutText('ab\ncd', { ...opts, align: 'center', verticalAlign: 'middle' }, atlas);
  eq('two lines', two.lines, 2);
  near('middle-aligned block is centered', two.maxY + two.minY, 0, 1e-6);
  near('center-aligned line', [two.minX, two.maxX], [-6, 6]);
  near('second line one line height lower', two.glyphs[0].y - two.glyphs[2].y, 15);

  const wrapped = layoutText('aa bb cc', { ...opts, maxWidth: 25 }, atlas);
  eq('wraps at spaces', wrapped.lines, 3);
  const right = layoutText('abc', { ...opts, align: 'right', verticalAlign: 'bottom' }, atlas);
  near('right/bottom aligned', [right.maxX, right.minY], [0, 0]);

  const cached = atlas.glyph('a', { family: 'sans-serif', bold: false });
  check('glyphs are cached', cached === g);
  check('bold is a separate glyph', atlas.glyph('a', { family: 'sans-serif', bold: true }) !== g);
}

// ---- components
fontAtlas.setRasterizer(boxes);
{
  const scene = new Scene();
  const panel = new GameObject('Panel');
  const shape = panel.addComponent(Shape2D, { width: 2, height: 1, strokeWidth: 0.2 });
  panel.transform.position = [0, 1, 0];
  scene.add(panel);
  scene.updateMatrices();
  near('shape bounds include the outline', shape.localBounds(), [-1.1, -0.6, 1.1, 0.6]);
  const b = worldBounds(panel)!;
  near('world bounds of a 2D shape', [...b.min, ...b.max], [-1.1, 0.4, 0, 1.1, 1.6, 0]);
  const hit = raycastScene(scene, { origin: [0.5, 1.2, 5], dir: [0, 0, -1] });
  check('raycast hits a world 2D shape', hit?.object === panel && Math.abs(hit.distance - 5) < 1e-6, String(hit?.distance));
  check('raycast misses beside it', raycastScene(scene, { origin: [3, 1, 5], dir: [0, 0, -1] }) === null);

  const tri = new Shape2D({ shape: 'polygon', sides: 3, width: 2, height: 2 });
  near('polygon points up', tri.outline()[0], [0, 1], 1e-9);
  const path = new Shape2D({ shape: 'path', points: [0, 0, 1, 0, 1, 1, 9] });
  eq('path ignores a dangling coordinate', path.outline().length, 3);

  // Screen space: pixels from the anchor, y up.
  eq('anchor points', [anchorPoint('top-left', 800, 600), anchorPoint('center', 800, 600), anchorPoint('bottom-right', 800, 600)], [[0, 0], [400, 300], [800, 600]]);
  const hud = new GameObject('HUD');
  const label = hud.addComponent(Text2D, { space: 'screen', anchor: 'top-right', text: 'abc', fontSize: 20, align: 'right', verticalAlign: 'top' });
  hud.transform.position = [-10, -10, 0];
  scene.add(hud);
  scene.updateMatrices();
  const m = label.targetMatrix(800, 600);
  near('screen matrix places origin from anchor', [m[12], m[13], m[14]], [790, 10, 0]);
  near('screen matrix flips y', [m[0], m[5]], [1, -1]);
  check('pick HUD text', pickScreen2D(scene, 780, 20, 800, 600) === label);
  check('pick misses outside', pickScreen2D(scene, 700, 20, 800, 600) === null);
  check('layout is cached', label.layout() === label.layout());
  const before = label.layout();
  label.text = 'abcd';
  check('layout rebuilds after an edit', label.layout() !== before && label.layout().glyphs.length === 4);

  const copy = hud.clone();
  const t2 = copy.getComponent(Text2D)!;
  check('text clone', t2 !== label && t2.text === 'abcd' && t2.space === 'screen' && t2.color !== label.color);

  // Save and load.
  path.fillColor = [0.1, 0.2, 0.3, 0.4];
  const holder = new GameObject('Path');
  holder.attachComponent(path);
  scene.add(holder);
  const data = serializeScene(scene);
  const loaded = new Scene();
  const warnings: string[] = [];
  applySceneData(loaded, JSON.parse(JSON.stringify(data)), { mesh: () => null, texture: () => null }, warnings);
  eq('2D round trip', JSON.stringify(serializeScene(loaded)) === JSON.stringify(data) && warnings.length === 0, true);
  const lp = loaded.findByName('Path')!.getComponent(Shape2D)!;
  eq('path points saved', lp.points, [0, 0, 1, 0, 1, 1]);
  const lt = loaded.findByName('HUD')!.getComponent(Text2D)!;
  check('text fields saved', lt.text === 'abcd' && lt.anchor === 'top-right' && lt.fontSize === 20);
  const bad = JSON.parse(JSON.stringify(data));
  bad.objects[1].text2d.anchor = 'nowhere';
  bad.objects[1].text2d.align = 7;
  bad.objects[0].shape2d.shape = 'blob';
  const fixed = new Scene();
  applySceneData(fixed, bad, { mesh: () => null, texture: () => null });
  const ft = fixed.findByName('HUD')!.getComponent(Text2D)!;
  check('bad 2D values keep defaults', ft.anchor === 'center' && ft.align === 'center' && fixed.findByName('Panel')!.getComponent(Shape2D)!.shape === 'rectangle');
}

// ---- immediate mode
{
  const d = new Draw2D();
  d.rect(10, 10, 100, 50, { fill: '#ff0000' });
  near('draw2d rect area', area(d.batch), 5000);
  const n = d.batch.length;
  d.rect(0, 0, 10, 10, { stroke: '#fff' });
  check('stroke-only rect has no fill', area(d.batch) - 5000 < 100 && d.batch.length > n);
  d.clear();
  d.text('ab', 100, 50, { size: 10, outlineWidth: 1 });
  eq('text with outline: 2 glyphs twice', d.batch.vertexCount, 24);
  // Glyphs are y up internally, flipped into y-down pixels below the top-left point.
  const ys: number[] = [];
  for (let i = 0; i < d.batch.length; i += VERTEX2D_FLOATS) ys.push(d.batch.data[i + 1]);
  check('text drawn below its top', Math.min(...ys) >= 50 - 3 && Math.max(...ys) <= 50 + 12, `${Math.min(...ys)}..${Math.max(...ys)}`);
  near('measureText', [d.measureText('ab', { size: 10 }).width], [12]);
}

// ---- images
{
  const tex = (w: number, h: number, name = 'img') => new Texture({ width: w, height: h } as ImageBitmap, name);
  const wide = tex(200, 100);
  const im = new Image2D({ texture: wide, width: 4, height: 4 });
  eq('image stretches to its size', im.localBounds(), [-2, -2, 2, 2]);
  im.preserveAspect = true;
  eq('keep aspect fits a wide image', im.localBounds(), [-2, -1, 2, 1]);
  im.region = [0, 0, 0.25, 1]; // a 50 × 100 frame
  eq('keep aspect uses the region', im.localBounds(), [-1, -2, 1, 2]);
  im.texture = null;
  eq('no texture: the box', im.localBounds(), [-2, -2, 2, 2]);

  const b = new Batch2D();
  const plain = new Image2D({ width: 2, height: 2 });
  plain.build(b);
  check('no texture: a solid rectangle, no texture runs', b.vertexCount === 6 && b.runs.length === 0);
  near('solid rectangle area', area(b), 4);
  b.reset();
  const other = tex(8, 8, 'other');
  const sprite = new Image2D({ texture: wide, region: [0.5, 0.25, 0.5, 0.5] });
  sprite.build(b);
  b.fillConvex(rectPoints(0, 0, 1, 1), [1, 1, 1, 1]); // solid: no run of its own
  sprite.build(b);
  new Image2D({ texture: other }).build(b);
  fontAtlas.setRasterizer(boxes);
  b.text(layoutText('a', { size: 1, family: 'sans-serif', bold: false, align: 'left', verticalAlign: 'top', lineHeight: 1, maxWidth: 0 }), 1, [1, 1, 1, 1]);
  eq('runs change only with the texture', b.runs.map((r) => [r.first, r.texture?.name ?? 'atlas']), [[0, 'img'], [18, 'other'], [24, 'atlas']]);
  // Top-left corner of the quad (local -x, +y) shows the region's top-left texel.
  const uvAt = (x: number, y: number) => {
    for (let i = 0; i < 6 * VERTEX2D_FLOATS; i += VERTEX2D_FLOATS) if (b.data[i] === x && b.data[i + 1] === y) return [b.data[i + 3], b.data[i + 4]];
    return null;
  };
  eq('region maps to the corners', [uvAt(-0.5, 0.5), uvAt(0.5, -0.5)], [[0.5, 0.25], [1, 0.75]]);
  check('image vertices are marked as images', b.data[VERTEX2D_FLOATS - 1] === -2);
  b.reset();
  check('reset drops the runs', b.runs.length === 0);

  const d = new Draw2D();
  d.image(other, 10, 20, 30, 40, { color: '#ff000080' });
  const v = d.batch.data;
  check('draw2d.image: top-left at its point, y down', v[0] === 10 && v[1] === 20 && v[3] === 0 && v[4] === 0 && d.batch.vertexCount === 6);
  near('draw2d.image tint', [v[5], v[6], v[8]], [1, 0, 128 / 255]);

  // Saved with a ref to its image asset; a missing image is a warning.
  wide.ref = { asset: 'pics', index: 0 };
  const scene = new Scene();
  const o = new GameObject('Sprite');
  o.attachComponent(new Image2D({ texture: wide, space: 'screen', anchor: 'bottom', width: 64, height: 32, color: [1, 0.5, 0.5, 1], region: [0, 0, 0.5, 1], preserveAspect: true }));
  scene.add(o);
  const data = serializeScene(scene);
  eq('image texture saved as a ref', (data.objects[0] as any).image2d.texture, { asset: 'pics', index: 0 });
  const loaded = new Scene();
  const warnings: string[] = [];
  applySceneData(loaded, JSON.parse(JSON.stringify(data)), { mesh: () => null, texture: (r) => ('asset' in r && r.asset === 'pics' ? wide : null) }, warnings);
  const li = loaded.findByName('Sprite')!.getComponent(Image2D)!;
  check('image round trip', JSON.stringify(serializeScene(loaded)) === JSON.stringify(data) && warnings.length === 0 && li.texture === wide);
  const missing: string[] = [];
  applySceneData(new Scene(), JSON.parse(JSON.stringify(data)), { mesh: () => null, texture: () => null }, missing);
  check('missing image warns', missing.some((w) => w.includes('image not found')), missing.join('; '));
  const copy = li.clone() as Image2D;
  check('clone shares the image, copies the arrays', copy.texture === wide && copy.region !== li.region && copy.region[2] === 0.5);
}

// ---- layers: by layer, then order, then the hierarchy (parents under their children, earlier siblings under later)
{
  eq('the default layers', [...layers2D()], ['Background', 'Default', 'Foreground', 'UI']);
  const scene = new Scene();
  const box = (name: string, init: Partial<Shape2D> = {}, parent?: GameObject) => {
    const o = new GameObject(name);
    o.attachComponent(new Shape2D({ space: 'screen', anchor: 'top-left', width: 100, height: 100, ...init }));
    o.transform.position = [50, -50, 0];
    if (parent) {
      parent.add(o);
      o.transform.position = [0, 0, 0];
    } else scene.add(o);
    return o.getComponent(Shape2D)!;
  };
  const hud = box('HUD', { layer: 'UI' });
  const back = box('Back', { layer: 'Background', order: 50 });
  const plain = box('Plain');
  const front = box('Front', { order: 1 });
  const child = box('Child', {}, plain.gameObject);
  // Added to the scene before its parent's shape: the hierarchy decides, not the order of registration.
  const late = new GameObject('Late');
  scene.add(late);
  const lateChild = box('LateChild', {}, late);
  const lateShape = late.addComponent(Shape2D, { space: 'screen', anchor: 'top-left', width: 100, height: 100 });
  late.transform.position = [50, -50, 0];
  scene.updateMatrices();
  const sorted = [...scene.query(Shape2D)].sort(compare2D).map((r) => r.gameObject.name);
  eq('drawing order', sorted, ['Back', 'Plain', 'Child', 'Late', 'LateChild', 'Front', 'HUD']);
  check('the topmost one is picked', pickScreen2D(scene, 50, 50, 800, 600) === hud);
  hud.layer = 'Background';
  check('a lower layer is picked under a higher one', pickScreen2D(scene, 50, 50, 800, 600) === front);
  hud.layer = 'Nowhere';
  eq('a layer that isn\'t one draws as Default', layer2DIndex('Nowhere'), layer2DIndex('Default'));
  check('so its order and the hierarchy decide', compare2D(hud, front) < 0 && compare2D(hud, child) < 0 && compare2D(back, hud) < 0);
  scene.add(lateChild.gameObject);
  check('moving in the hierarchy changes the order', compare2D(lateChild, front) < 0 && compare2D(lateShape, lateChild) < 0 && hierarchyRank(lateChild.transform) > hierarchyRank(front.transform));

  // The project's own list.
  setLayers2D(['Sky', 'Default', 'HUD']);
  back.layer = 'HUD';
  check('a project list reorders', compare2D(front, back) < 0 && layer2DIndex('Sky') === 0);
  setLayers2D(['Sky']);
  eq('Default is always there', [...layers2D()], ['Default', 'Sky']);
  setLayers2D([]);
  eq('an empty list is the default one', [...layers2D()], [...DEFAULT_LAYERS_2D]);
  eq('layer names', [layerNameProblem('', ['Default']), layerNameProblem(' x', []), layerNameProblem('Default', ['Default']), layerNameProblem('Sky', ['Default'])], [
    'A layer needs a name', '" x" starts or ends with a space', 'There\'s already a layer called "Default"', null,
  ]);

  // Widgets take clicks by the same order.
  const ok = new GameObject('Ok');
  const button = ok.addComponent(Button, { anchor: 'top-left', width: 100, height: 100, layer: 'Background' });
  ok.transform.position = [50, -50, 0];
  const cover = new GameObject('Cover');
  const coverButton = cover.addComponent(Button, { anchor: 'top-left', width: 100, height: 100 });
  cover.transform.position = [50, -50, 0];
  scene.add(cover);
  scene.add(ok);
  scene.updateMatrices();
  input.setView(null, 800, 600);
  check('a widget in a higher layer gets the click', ui.widgetAt(scene, 50, 50) === coverButton);
  button.layer = 'UI';
  check('even when added before it', ui.widgetAt(scene, 50, 50) === button && button.clone().layer === 'UI');

  // Saved only when it isn't Default.
  const data = serializeScene(scene) as any;
  const byName = (n: string) => data.objects.find((o: any) => o.name === n);
  check('layer saved when set', byName('Back').shape2d.layer === 'HUD' && byName('Ok').button.layer === 'UI' && !('layer' in byName('Front').shape2d));
  const loaded = new Scene();
  applySceneData(loaded, JSON.parse(JSON.stringify(data)), { mesh: () => null, texture: () => null });
  check('layers round trip', JSON.stringify(serializeScene(loaded)) === JSON.stringify(data) && loaded.findByName('HUD')!.getComponent(Shape2D)!.layer === 'Nowhere');
  const blank = JSON.parse(JSON.stringify(data));
  blank.objects[0].shape2d.layer = ' ';
  const fixed = new Scene();
  applySceneData(fixed, blank, { mesh: () => null, texture: () => null });
  eq('a blank layer loads as Default', fixed.root.children[0].getComponent(Shape2D)!.layer, 'Default');
}

// ---- draw2d layers, and appending batches
{
  const tex = new Texture({ width: 2, height: 2 } as ImageBitmap, 'tex');
  const a = new Batch2D(), b = new Batch2D();
  a.image(tex, 0, 0, 1, 1, 0, 0, 1, 1, [1, 1, 1, 1]);
  b.fillConvex(rectPoints(0, 0, 1, 1), [1, 0, 0, 1]);
  b.image(tex, 0, 0, 1, 1, 0, 0, 1, 1, [1, 1, 1, 1]);
  a.append(b);
  eq('append copies the vertices', [a.vertexCount, a.data[6 * VERTEX2D_FLOATS + 5]], [18, 1]);
  eq('and the texture changes, back to the atlas where it starts', a.runs.map((r) => [r.first, r.texture?.name ?? null]), [[0, 'tex'], [6, null], [12, 'tex']]);

  const d = new Draw2D();
  const ui1 = d.layer('UI'), ui2 = d.layer('UI').layer('UI', 2);
  check('layer drawers are kept per layer and order', d.layer('UI') === ui1 && ui2 !== ui1 && ui2._order === 2 && d._parts.length === 2);
  d.width = 640;
  check('they share the viewport size', ui2.width === 640);
  ui1.rect(0, 0, 10, 10);
  d.rect(0, 0, 10, 10);
  d.clear();
  check('clear empties them too', ui1.batch.length === 0 && d.batch.length === 0);
}
