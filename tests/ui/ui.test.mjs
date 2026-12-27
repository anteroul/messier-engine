// Drives the real editor UI in headless Chromium (WebGPU) against a Vite dev
// server and checks editor state after each interaction. Screenshots go to
// tests/.out/. Run via `npm run test:ui` (see tests/ui/run.mjs).
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { startMockLLM } from './mockLLM.mjs';
import { startBridge } from '../../scripts/bridge-server.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OUT = process.env.OUT_DIR;
const URL = process.env.APP_URL;
let failures = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Files of a .zip (stored or deflated entries), by name. */
function unzip(buf) {
  const files = {};
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files[name] = method === 8 ? inflateRawSync(data) : data;
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return files;
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM,
  headless: 'new',
  args: ['--no-sandbox', '--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=vulkan', '--ignore-gpu-blocklist', '--window-size=1400,820',
    // Puppeteer's input events count as user gestures, but don't depend on that for sound.
    '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1400, height: 820 },
});
const page = await browser.newPage();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

await page.goto(URL, { waitUntil: 'networkidle0' });
await page.waitForFunction(() => window.editor && window.engine.scene.findByName('Lantern') && window.engine.scene.findByName('icosahedron'), { timeout: 15000 });
await sleep(500);

/** Viewport-page coordinates of a world point. */
const screenOf = (expr) =>
  page.evaluate((expr) => {
    const { engine } = window;
    const canvas = document.getElementById('gpu-canvas');
    const r = canvas.getBoundingClientRect();
    const p = new Function('engine', `return ${expr}`)(engine);
    const s = engine.camera.worldToScreen(p, canvas.clientWidth, canvas.clientHeight);
    return [r.left + s[0], r.top + s[1]];
  }, expr);
const state = (fn) => page.evaluate(fn);
/** Waits, checking every frame, until `fn` (run in the page with `arg`) is truthy: true, or false after `timeout` ms. */
const waitFor = (fn, timeout = 5000, arg) => page.waitForFunction(fn, { timeout, polling: 'raf' }, arg).then(() => true, () => false);
/**
 * Waits until `fn` (run in the page; no closure) reads the same for `frames` frames in a row, the engine stepping once a
 * frame: `{ value, settled }`, `settled` false if it was still changing after `timeout` ms.
 */
const steady = (fn, frames = 5, timeout = 5000) =>
  page.evaluate((src, frames, timeout) => new Promise((resolve) => {
    const read = new Function(`return (${src})()`);
    const start = performance.now();
    let value = read(), same = 0;
    const tick = () => {
      const v = read();
      same = v === value ? same + 1 : 0;
      value = v;
      if (same >= frames) resolve({ value, settled: true });
      else if (performance.now() - start > timeout) resolve({ value, settled: false });
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), fn.toString(), frames, timeout);

// --- Click-select
const [sx, sy] = await screenOf(`engine.scene.findByName('Plastic Sphere').worldPosition()`);
await page.mouse.click(sx, sy);
await sleep(100);
check('click selects object', (await state(() => window.editor.selected?.name)) === 'Plastic Sphere');
const inspectorText = await page.$eval('#inspector', (e) => e.innerText);
check('inspector shows transform + material', inspectorText.includes('Position') && inspectorText.includes('Roughness'));
check('hierarchy highlights selection', (await page.$eval('.tree-row.selected .tree-name', (e) => e.textContent)) === 'Plastic Sphere');

// --- Gizmo drag along X
const before = await state(() => [...window.editor.selected.transform.position]);
const handle = await screenOf(`(() => { const o = engine.scene.findByName('Plastic Sphere'); const c = o.worldPosition(); const s = engine.camera.worldPerPixel(c, document.getElementById('gpu-canvas').clientHeight) * 110 * 0.55; return [c[0] + s, c[1], c[2]]; })()`);
const target = await screenOf(`(() => { const o = engine.scene.findByName('Plastic Sphere'); const c = o.worldPosition(); const s = engine.camera.worldPerPixel(c, document.getElementById('gpu-canvas').clientHeight) * 110 * 0.55; return [c[0] + s + 1.5, c[1], c[2]]; })()`);
await page.mouse.move(handle[0], handle[1]);
await page.mouse.down();
for (let i = 1; i <= 10; i++) await page.mouse.move(handle[0] + ((target[0] - handle[0]) * i) / 10, handle[1] + ((target[1] - handle[1]) * i) / 10);
await page.mouse.up();
const after = await state(() => [...window.editor.selected.transform.position]);
const dx = after[0] - before[0];
check('gizmo drag moves along X', Math.abs(dx - 1.5) < 0.05 && Math.abs(after[1] - before[1]) < 1e-4 && Math.abs(after[2] - before[2]) < 1e-4, `dx=${dx.toFixed(3)}`);
const inspectorX = await page.$eval('#inspector .vec-field input', (e) => parseFloat(e.value));
check('inspector live-updates during drag', Math.abs(inspectorX - after[0]) < 1e-3, String(inspectorX));

// --- Undo / redo
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
const undone = await state(() => [...window.editor.selected.transform.position]);
check('undo restores position', Math.abs(undone[0] - before[0]) < 1e-5);
await page.keyboard.down('Control');
await page.keyboard.down('Shift');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Shift');
await page.keyboard.up('Control');
check('redo re-applies', Math.abs((await state(() => window.editor.selected.transform.position[0])) - after[0]) < 1e-5);

// --- Inspector numeric edit
const yInput = (await page.$$('#inspector .vec-field input'))[1];
await yInput.click({ clickCount: 3 });
await yInput.type('2.5');
await page.keyboard.press('Enter');
check('inspector edit sets Y', Math.abs((await state(() => window.editor.selected.transform.position[1])) - 2.5) < 1e-6);

// --- Material and light edits are undo steps; a slider drag or typing is one step
const materialDrag = await state(async () => {
  const mat = window.editor.selected.material;
  const before = mat.roughness;
  const slider = [...document.querySelectorAll('#inspector .row')].find((r) => r.querySelector('.row-label')?.textContent === 'Roughness').querySelector('input');
  for (const v of [0.2, 0.3, 0.4, 0.45]) {
    slider.value = String(v);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const edited = mat.roughness;
  const label = window.editor.history.undo()?.label;
  const undone = mat.roughness;
  window.editor.history.redo();
  return { before, edited, label, undone, redone: mat.roughness };
});
check('a slider drag on a material is one undo step', materialDrag.edited === 0.45 && materialDrag.label === 'Edit material roughness' && materialDrag.undone === materialDrag.before && materialDrag.redone === 0.45, JSON.stringify(materialDrag));
await state(() => window.editor.select(window.engine.scene.findByName('Sun')));
await sleep(100);
const sunBefore = await state(() => window.engine.scene.findByName('Sun').light.intensity);
const intensityInput = await page.evaluateHandle(() => [...document.querySelectorAll('#inspector .row')].find((r) => r.querySelector('.row-label')?.textContent === 'Intensity').querySelector('input'));
await intensityInput.click({ clickCount: 3 });
await intensityInput.type('7.5');
await page.keyboard.press('Enter');
const lightEdit = await state(() => {
  const light = window.engine.scene.findByName('Sun').light;
  const edited = light.intensity;
  const label = window.editor.history.undo()?.label;
  return { edited, label, undone: light.intensity };
});
check('typing a light intensity is one undo step', lightEdit.edited === 7.5 && lightEdit.label === 'Edit light intensity' && lightEdit.undone === sunBefore, JSON.stringify({ lightEdit, sunBefore }));
// Every other section's edits are undo steps too: a camera, a rigid body, the object's name, scene settings, parameters.
const editRow = (label, values, section = null) =>
  page.evaluate(
    ({ label, values, section }) => {
      const row = [...document.querySelectorAll('#inspector .row')].find(
        (r) => r.querySelector('.row-label')?.textContent === label && (!section || r.closest('.section')?.querySelector('.section-header > span')?.textContent === section),
      );
      const input = row?.querySelector('select, textarea, input');
      if (!input) return `no row ${label}`;
      for (const v of values) {
        input.value = String(v);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return window.editor.history.undo()?.label ?? null;
    },
    { label, values, section },
  );
const pick = async (name) => {
  await page.evaluate((name) => window.editor.select(name ? window.engine.scene.findByName(name) : null), name);
  await sleep(100);
};
const sectionUndo = {};
await pick('Main Camera');
const fovBefore = await state(() => window.engine.scene.findByName('Main Camera').camera.fovDeg);
sectionUndo.camera = [await editRow('Field of view', [40, 42, 45]), await state(() => window.engine.scene.findByName('Main Camera').camera.fovDeg) === fovBefore];
await pick('Ball');
sectionUndo.body = [await editRow('Type', ['kinematic']), await state(() => window.engine.scene.findByName('Ball').rigidBody.type)];
await pick('Torus');
sectionUndo.name = [await editRow('Name', ['Donut'], 'Object'), await state(() => window.engine.scene.findByName('Torus') !== null)];
await sleep(100);
sectionUndo.hierarchy = await state(() => [...document.querySelectorAll('.tree-name')].some((e) => e.textContent === 'Torus'));
await pick('Spinning Cube');
const speedBefore = await state(() => window.engine.scene.findByName('Spinning Cube').behaviours[0].params.speedY);
sectionUndo.param = [await editRow('speedY', [5]), await state(() => window.engine.scene.findByName('Spinning Cube').behaviours[0].params.speedY) === speedBefore];
await pick(null);
const exposureBefore = await state(() => window.engine.scene.exposure);
sectionUndo.scene = [await editRow('Exposure', [2, 2.5]), await state(() => window.engine.scene.exposure) === exposureBefore];
check(
  'edits in every inspector section are undo steps',
  JSON.stringify(sectionUndo) === JSON.stringify({
    camera: ['Edit camera field of view', true], body: ['Edit rigid body type', 'dynamic'], name: ['Edit object name', true], hierarchy: true,
    param: ['Edit parameter speedy', true], scene: ['Edit scene exposure', true],
  }),
  JSON.stringify(sectionUndo),
);
await state(() => window.editor.select(window.engine.scene.findByName('Plastic Sphere')));
await sleep(100);

// --- Rotate mode via keyboard + inspector rotation field
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.press('KeyE');
check('E switches to rotate', (await state(() => window.editor.gizmo.mode)) === 'rotate');
await page.keyboard.press('KeyW');

// --- Add menu
await page.click('.add-menu summary');
await page.click('[data-action="add-cube"]');
await sleep(100);
check('Add > Cube creates and selects', (await state(() => window.editor.selected?.name)) === 'Cube');
check('hierarchy lists new cube', (await page.$$eval('.tree-name', (els) => els.map((e) => e.textContent))).includes('Cube'));
check('menu closed after choice', (await page.$('details.menu[open]')) === null);

// --- Rigid body component: add via inspector, undo/redo
await page.click('#inspector .add-rigidbody');
await sleep(50);
check('add rigid body', (await state(() => window.editor.selected.rigidBody?.type)) === 'dynamic' && (await page.$eval('#inspector', (e) => e.innerText.includes('Mass'))));
await sleep(100);
await page.screenshot({ path: `${OUT}/ui-rigidbody.png` });
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
check('undo add rigid body', (await state(() => window.editor.selected.rigidBody)) === null);
await page.keyboard.down('Control');
await page.keyboard.press('KeyY');
await page.keyboard.up('Control');
check('redo add rigid body', (await state(() => !!window.editor.selected.rigidBody)));
await state(() => { window.editor.selected.transform.position[1] = 3; });

// --- Joint and trigger: add a joint from the inspector, switch it to a slider, mark the body a trigger
await page.select('#inspector select.add-behaviour', 'joint');
await sleep(50);
const jointSection = () => page.$$eval('#inspector .section-header', (els) => els.map((e) => e.textContent).includes('Joint✕'));
check('add a joint from the inspector', (await state(() => window.editor.selected.components.find((c) => 'motorForce' in c)?.type)) === 'hinge' && (await jointSection()));
await page.evaluate(() => {
  const select = [...document.querySelectorAll('#inspector .row')].find((r) => r.querySelector('.row-label')?.textContent === 'Type' && r.closest('.section')?.textContent.startsWith('Joint'))?.querySelector('select');
  select.value = 'slider';
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
await page.evaluate(() => {
  const box = [...document.querySelectorAll('#inspector .row')].find((r) => r.querySelector('.row-label')?.textContent === 'Trigger')?.querySelector('input');
  box.click();
});
await sleep(50);
const jointState = await state(() => {
  const o = window.editor.selected;
  const j = o.components.find((c) => 'motorForce' in c);
  return { type: j?.type, trigger: o.rigidBody?.isTrigger, limits: document.querySelector('#inspector')?.innerText.includes('Motor force') };
});
check('the joint becomes a slider with its rows, and the body a trigger', jointState.type === 'slider' && jointState.trigger === true && jointState.limits, JSON.stringify(jointState));
await page.evaluate(() => [...document.querySelectorAll('#inspector .section-header')].find((h) => h.textContent.startsWith('Joint'))?.scrollIntoView());
await sleep(50);
await page.screenshot({ path: `${OUT}/ui-joint.png` });
await page.$eval('#gpu-canvas', (e) => e.focus());
// The trigger and the joint's type are undo steps of their own, then the joint itself.
const jointUndo = [];
for (let i = 0; i < 3; i++) {
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  jointUndo.push(await state(() => {
    const o = window.editor.selected;
    return [o.rigidBody?.isTrigger, o.components.find((c) => 'motorForce' in c)?.type ?? null];
  }));
}
check('undo the trigger, the joint type, then the joint', JSON.stringify(jointUndo) === JSON.stringify([[false, 'slider'], [false, 'hinge'], [false, null]]), JSON.stringify(jointUndo));
await state(() => { window.editor.selected.rigidBody.isTrigger = false; });
await page.select('#inspector select.add-behaviour', 'character');
await sleep(50);
const characterAdded = await state(() => {
  const cc = window.editor.selected.components.find((c) => 'stepHeight' in c);
  return { radius: cc?.radius, height: cc?.height, warns: document.querySelector('#inspector')?.innerText.includes('will fight') };
});
check('add a character controller, fitted to the mesh (and warned about the rigid body)', characterAdded.radius === 0.5 && characterAdded.height === 1 && characterAdded.warns, JSON.stringify(characterAdded));
await page.evaluate(() => [...document.querySelectorAll('#inspector .section-header')].find((h) => h.textContent.startsWith('Character'))?.scrollIntoView());
await sleep(50);
await page.screenshot({ path: `${OUT}/ui-character.png` });
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
check('undo add character controller', (await state(() => window.editor.selected.components.some((c) => 'stepHeight' in c))) === false);
await page.select('#inspector select.add-behaviour', 'water');
await sleep(50);
const waterAdded = await state(() => {
  const w = window.editor.selected.components.find((c) => 'flow' in c);
  return { half: w?.halfExtents, rows: document.querySelector('#inspector')?.innerText.includes('Linear drag'), ccd: document.querySelector('#inspector')?.innerText.includes('Continuous (CCD)') };
});
check('add a water volume filling the mesh, and the CCD row shows', JSON.stringify(waterAdded.half) === '[0.5,0.5,0.5]' && waterAdded.rows && waterAdded.ccd, JSON.stringify(waterAdded));
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');

// --- Particles: ＋ Add → Particle System previews in the viewport (the renderer draws it), the inspector's rows follow
// the shape, the play copy starts by itself, and removing it from the inspector is undoable
await page.click('.add-menu summary');
await page.click('[data-action="add-particles"]');
await sleep(500);
const particles = await state(() => {
  const o = window.editor.selected;
  const ps = o?.components.find((c) => 'maxParticles' in c);
  return { name: o?.name, alive: ps?.particleCount ?? 0, drawn: window.engine.renderer.stats.particleSystems, rows: document.querySelector('#inspector')?.innerText.includes('Lifetime') };
});
check('＋ Add → Particle System: a fountain previewing in the viewport', particles.name === 'Particles' && particles.alive > 0 && particles.drawn >= 1 && particles.rows, JSON.stringify(particles));
await page.evaluate(() => {
  const select = [...document.querySelectorAll('#inspector .row')]
    .find((r) => r.querySelector('.row-label')?.textContent === 'Shape' && r.closest('.section')?.textContent.startsWith('Particle System'))?.querySelector('select');
  select.value = 'box';
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
await sleep(50);
const boxRows = await state(() => ({ shape: window.editor.selected.components.find((c) => 'maxParticles' in c)?.shape, text: document.querySelector('#inspector')?.innerText }));
check('the shape picks its rows', boxRows.shape === 'box' && boxRows.text.includes('Box size') && !boxRows.text.includes('Angle °'), boxRows.shape);
await page.evaluate(() => [...document.querySelectorAll('#inspector .section-header')].find((h) => h.textContent.startsWith('Particle System'))?.scrollIntoView());
await sleep(300);
await page.screenshot({ path: `${OUT}/ui-particles.png` });
await page.click('[data-action="play"]');
await sleep(300);
const fxPlaying = await state(() => {
  const ps = window.engine.scene.findByName('Particles')?.components.find((c) => 'maxParticles' in c);
  return { playing: window.engine.playing, emitting: ps?.isPlaying, drawn: window.engine.renderer.stats.particleSystems };
});
check('in Play the copy starts by itself (play on start)', fxPlaying.playing && fxPlaying.emitting && fxPlaying.drawn >= 1, JSON.stringify(fxPlaying));
await page.keyboard.press('Escape');
await sleep(100);
await state(() => window.editor.select(window.engine.scene.findByName('Particles')));
await sleep(50);
await page.evaluate(() => [...document.querySelectorAll('#inspector .section-header')].find((h) => h.textContent.startsWith('Particle System'))?.querySelector('button:last-child')?.click());
await sleep(50);
const fxRemoved = await state(() => !window.editor.selected.components.some((c) => 'maxParticles' in c));
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
const fxBack = await state(() => window.editor.selected.components.some((c) => 'maxParticles' in c));
check('✕ removes the particle system, undo brings it back', fxRemoved && fxBack);
await state(() => window.editor.deleteSelected());

// --- Navigation: ＋ Add → NavMesh Surface bakes the scene for the viewport while selected; an agent walks in Play
await page.click('.add-menu summary');
await page.click('[data-action="add-navmesh"]');
await sleep(400);
const navSurface = await state(() => {
  const s = window.editor.selected?.components.find((c) => 'agentRadius' in c);
  return { name: window.editor.selected?.name, area: s?.data?.stats.area ?? 0, stats: document.querySelector('#inspector .nav-stats')?.textContent ?? '' };
});
check('＋ Add → NavMesh Surface: baked and shown while selected', navSurface.name === 'NavMesh Surface' && navSurface.area > 20 && navSurface.stats.includes('m² walkable'), JSON.stringify(navSurface));
await page.screenshot({ path: `${OUT}/ui-navmesh.png` });
await page.click('.add-menu summary');
await page.click('[data-action="add-agent"]');
await sleep(100);
check('＋ Add → NavMesh Agent', (await state(() => window.editor.selected?.components.some((c) => 'stoppingDistance' in c))) === true);
await page.click('[data-action="play"]');
await sleep(200);
const walked = await page.evaluate(async () => {
  const scene = window.engine.scene;
  const o = scene.findByName('Agent');
  const agent = o.components.find((c) => 'stoppingDistance' in c);
  const from = agent.nextPosition;
  let target = null;
  for (const [dx, dz] of [[2.5, 0], [-2.5, 0], [0, 2.5], [0, -2.5]]) {
    const path = scene.navigation.findPath(from, [from[0] + dx, from[1], from[2] + dz]);
    if (path && !path.partial && path.length > 1.5) {
      target = path.points[path.points.length - 1];
      break;
    }
  }
  const ok = !!target && agent.setDestination(target);
  await new Promise((r) => setTimeout(r, 1500));
  const at = agent.nextPosition;
  return { ok, onMesh: agent.isOnNavMesh, left: target ? Math.hypot(at[0] - target[0], at[2] - target[2]) : -1, moved: Math.hypot(at[0] - from[0], at[2] - from[2]) };
});
check('in Play the agent walks where it is sent', walked.ok && walked.onMesh && walked.moved > 1 && walked.left < 0.3, JSON.stringify(walked));
await page.keyboard.press('Escape');
await sleep(100);
await state(() => {
  for (const name of ['Agent', 'NavMesh Surface']) {
    window.editor.select(window.engine.scene.findByName(name));
    window.editor.deleteSelected();
  }
});

// --- Scripts: create from the inspector, edit in the Scripts tab, attach
await page.click('.add-menu summary');
await page.click('[data-action="add-empty"]');
await sleep(50);
await page.select('#inspector select.add-behaviour', 'new-script');
await sleep(300);
const scriptState = () =>
  state(() => {
    const ed = window.editor;
    const s = ed.scripts.current;
    return { view: ed.view, name: s?.name, ok: !!s && s.diagnostics.length === 0, defaults: s?.defaults, status: document.querySelector('.script-status')?.textContent, badge: document.querySelector('.tab-badge')?.textContent };
  });
let ss = await scriptState();
check('new script opens Scripts tab', ss.view === 'scripts' && ss.name === 'EmptyScript' && (await state(() => document.querySelector('.view-tab.active')?.dataset.action)) === 'view-scripts', JSON.stringify(ss));
check('script template compiles', ss.ok && ss.status.includes('Compiled'), ss.status);
const templateSource = await state(() => document.querySelector('.code-input').value);
check('new script has empty start and update hooks', JSON.stringify(ss.defaults) === '{}' && templateSource.includes('start(): void {\n  }') && templateSource.includes('update(dt: number, time: number): void {\n  }'));
// The caret lives in the transparent textarea, so the highlight underneath must use the exact same font.
const fonts = await state(() => [document.querySelector('.code-input'), document.querySelector('.code-highlight code')].map((e) => getComputedStyle(e).font));
check('code highlight font matches textarea', fonts[0] === fonts[1], JSON.stringify(fonts));
/** Puts the caret at the end of the first line containing `text`. */
const caretAfter = (text) =>
  page.evaluate((text) => {
    const ta = document.querySelector('.code-input');
    ta.focus();
    const i = ta.value.indexOf('\n', ta.value.indexOf(text));
    ta.setSelectionRange(i, i);
  }, text);
const lineOf = (text) => state(() => document.querySelector('.code-input').value).then((v) => v.split('\n').find((l) => l.includes(text)));
await caretAfter('extends Script {');
await page.keyboard.press('Enter');
await page.keyboard.type('rise = 2;');
await caretAfter('update(dt: number, time: number): void {');
await page.keyboard.press('Enter');
await page.keyboard.type('this.object.transform.position[1] = time * this.rise;');
check('editor auto-indents', (await lineOf('rise = 2;')) === '  rise = 2;' && (await lineOf('time * this.rise')) === '    this.object.transform.position[1] = time * this.rise;', JSON.stringify(await lineOf('time * this.rise')));
await caretAfter('rise = 2;');
await page.keyboard.down('Control');
await page.keyboard.press('Slash');
await page.keyboard.up('Control');
const commented = await lineOf('rise = 2;');
await page.keyboard.down('Control');
await page.keyboard.press('Slash');
await page.keyboard.up('Control');
check('Ctrl+/ toggles comment', commented === '  // rise = 2;' && (await lineOf('rise = 2;')) === '  rise = 2;', commented);
await sleep(600);
ss = await scriptState();
check('edits compile live', ss.ok && JSON.stringify(ss.defaults) === '{"rise":2}', JSON.stringify(ss.defaults));
// A syntax error marks the line; the textarea's own undo (kept by execCommand) fixes it.
await caretAfter('rise = 2;');
await page.keyboard.type(')');
await sleep(600);
ss = await scriptState();
const errLine = await state(() => document.querySelector('.code-gutter .ln-error')?.textContent);
const riseLine = await state(() => document.querySelector('.code-input').value.split('\n').findIndex((l) => l.includes('rise = 2;')) + 1);
check('syntax error is marked', !ss.ok && ss.status.startsWith('✗') && ss.badge === '1' && errLine === String(riseLine), `${ss.status} gutter=${errLine} expected=${riseLine}`);
await page.screenshot({ path: `${OUT}/ui-scripts-error.png` });
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
await sleep(600);
ss = await scriptState();
check('undo in code editor', ss.ok && ss.badge === '' && (await lineOf('rise = 2;')) === '  rise = 2;', ss.status);
await page.screenshot({ path: `${OUT}/ui-scripts.png` });
// Find in the script (Ctrl+F): matches are counted and boxed, Enter steps through them, Esc goes back to the text.
const findState = () =>
  state(() => {
    const ta = document.querySelector('.code-input');
    return {
      open: !document.querySelector('.code-find').hidden,
      count: document.querySelector('.code-find-count').textContent,
      boxes: document.querySelectorAll('.code-find-match').length,
      current: document.querySelectorAll('.code-find-current').length,
      selected: ta.value.slice(ta.selectionStart, ta.selectionEnd),
      at: ta.selectionStart,
      focus: document.activeElement?.className ?? '',
    };
  });
await caretAfter('extends Script {');
await page.keyboard.down('Control');
await page.keyboard.press('KeyF');
await page.keyboard.up('Control');
await page.keyboard.type('rise');
let fs = await findState();
const firstRise = fs.at;
check('Ctrl+F finds in the script', fs.open && fs.focus.includes('code-find-input') && fs.count === '1 of 2' && fs.boxes === 2 && fs.current === 1 && fs.selected === 'rise', JSON.stringify(fs));
await page.screenshot({ path: `${OUT}/ui-scripts-find.png` });
await page.keyboard.press('Enter');
fs = await findState();
const stepped = fs.count === '2 of 2' && fs.at > firstRise;
await page.keyboard.press('Enter');
fs = await findState();
check('Enter steps through the matches and wraps', stepped && fs.count === '1 of 2' && fs.at === firstRise, JSON.stringify(fs));
await page.click('.code-find-wholeWord');
await page.click('.code-find-input', { clickCount: 3 });
await page.keyboard.type('ris');
fs = await findState();
check('whole word leaves out parts of words', fs.count === 'No results' && fs.boxes === 0, JSON.stringify(fs));
await page.click('.code-find-wholeWord');
await page.click('.code-find-regex');
await page.click('.code-find-input', { clickCount: 3 });
await page.keyboard.type('rise(');
fs = await findState();
const invalid = fs.count === 'Invalid pattern' && (await state(() => document.querySelector('.code-find-input').classList.contains('invalid')));
await page.keyboard.press('Backspace');
await page.click('.code-find-regex');
fs = await findState();
check('an invalid regular expression is reported, then searching goes on', invalid && fs.count.endsWith('of 2'), JSON.stringify(fs));
await page.keyboard.press('Escape');
fs = await findState();
check('Esc closes the find bar, back in the text on the match', !fs.open && fs.boxes === 0 && fs.focus.includes('code-input') && fs.selected === 'rise', JSON.stringify(fs));
// Search every script (Ctrl+Shift+F): matching lines replace the list; a click opens the script there.
await page.keyboard.down('Control');
await page.keyboard.down('Shift');
await page.keyboard.press('KeyF');
await page.keyboard.up('Shift');
await page.keyboard.up('Control');
await page.keyboard.type('TIME * this.rise');
const searched = await state(() => ({
  focus: document.activeElement?.classList.contains('code-search'),
  summary: document.querySelector('.script-list .code-results-summary')?.textContent,
  files: [...document.querySelectorAll('.code-result-file .script-row-name')].map((e) => e.textContent),
  marks: [...document.querySelectorAll('.code-result mark')].map((e) => e.textContent),
}));
check('Ctrl+Shift+F searches the code of every script', searched.focus && searched.summary === '1 result in 1 script' && searched.files.join() === 'EmptyScript.ts' && searched.marks.join() === 'time * this.rise', JSON.stringify(searched));
await page.screenshot({ path: `${OUT}/ui-scripts-search.png` });
await page.click('.code-result');
fs = await findState();
check('a search result opens its script on the match', fs.focus.includes('code-input') && fs.selected === 'time * this.rise' && (await state(() => window.editor.scripts.current?.name)) === 'EmptyScript', JSON.stringify(fs));
await page.focus('.code-search');
await page.keyboard.press('Escape');
const searchCleared = await state(() => ({ rows: document.querySelectorAll('.script-row').length, results: document.querySelectorAll('.code-result').length }));
check('Esc clears the search, the script list is back', searchCleared.rows > 1 && searchCleared.results === 0, JSON.stringify(searchCleared));
await page.keyboard.down('Control');
await page.keyboard.press('KeyE');
await page.keyboard.up('Control');
await sleep(100);
const inspectorScript = await page.$eval('#inspector', (e) => e.innerText);
check('Ctrl+E back to scene, script in inspector', (await state(() => window.editor.view)) === 'scene' && inspectorScript.includes('EmptyScript.ts') && inspectorScript.includes('rise'), inspectorScript.slice(-200));

// --- Add light, change type in inspector
await page.click('.add-menu summary');
await page.click('[data-action="add-point"]');
await sleep(50);
await page.select('#inspector select', 'spot');
await sleep(50);
check('light type change via inspector', (await state(() => window.editor.selected.light.type)) === 'spot' && (await page.$eval('#inspector', (e) => e.innerText.includes('Outer angle'))));

// --- Duplicate + delete + undo
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyD');
await page.keyboard.up('Control');
check('duplicate', (await state(() => window.editor.selected?.name)) === 'Point Light (1)');
await page.keyboard.press('Delete');
check('delete', (await state(() => !window.engine.scene.findByName('Point Light (1)'))));
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
check('undo delete', (await state(() => !!window.engine.scene.findByName('Point Light (1)'))));

// --- Hierarchy multi-selection and context menu
// Rows are rebuilt whenever the hierarchy changes, so find the row and its position right before each click.
const rowClick = async (name, opts = {}) => {
  const [x, y] = await page.evaluate((n) => {
    const r = [...document.querySelectorAll('.tree-row')].find((e) => e.querySelector('.tree-name').textContent === n);
    r.scrollIntoView({ block: 'nearest' });
    const b = r.getBoundingClientRect();
    return [b.left + 40, b.top + b.height / 2];
  }, name);
  if (opts.mod) await page.keyboard.down(opts.mod);
  await page.mouse.click(x, y, { button: opts.button ?? 'left' });
  if (opts.mod) await page.keyboard.up(opts.mod);
  await sleep(30);
};
const selNames = () => state(() => window.editor.selection.items.map((o) => o.name));
const menuItem = (label) => page.evaluateHandle((l) => [...document.querySelectorAll('.context-menu-item')].find((i) => i.querySelector('.context-menu-label').textContent === l), label);
const menuOpen = () => state(() => document.querySelectorAll('.context-menu').length);
const combo = async (key, ...mods) => {
  for (const m of mods) await page.keyboard.down(m);
  await page.keyboard.press(key);
  for (const m of mods.reverse()) await page.keyboard.up(m);
  await sleep(30);
};

await rowClick('Gold Sphere');
await rowClick('Torus', { mod: 'Control' });
check('ctrl+click adds to the selection', JSON.stringify(await selNames()) === '["Gold Sphere","Torus"]');
await rowClick('Floor');
await rowClick('Gold Sphere', { mod: 'Shift' });
check('shift+click selects a range', JSON.stringify(await selNames()) === '["Floor","Spinning Cube","Gold Sphere"]', JSON.stringify(await selNames()));
await rowClick('Spinning Cube', { button: 'right' });
check('right-click on a selected item keeps the multi-selection', (await menuOpen()) === 1 && (await selNames()).length === 3);
const menuState = await state(() => [...document.querySelectorAll('.context-menu-item')].map((i) => `${i.textContent}${i.getAttribute('aria-disabled') ? '!' : ''}`));
check('menu shows shortcuts and disables what does not apply', menuState.includes('UndoCtrl+Z') && menuState.includes('PasteCtrl+V!') && menuState.includes('✓Visible'), menuState.join(' | '));
await page.keyboard.press('Escape');
await sleep(30);
check('Esc closes the menu', (await menuOpen()) === 0);

await rowClick('Plastic Sphere', { button: 'right' });
check('right-click on an unselected item selects only it', JSON.stringify(await selNames()) === '["Plastic Sphere"]');
await (await menuItem('Duplicate')).click();
await sleep(30);
check('menu Duplicate', (await menuOpen()) === 0 && JSON.stringify(await selNames()) === '["Plastic Sphere (1)"]');
await combo('KeyZ', 'Control');
check('undo duplicate', (await state(() => !window.engine.scene.findByName('Plastic Sphere (1)'))) && JSON.stringify(await selNames()) === '["Plastic Sphere"]');

// Shortcuts while the hierarchy has focus (no menu): copy two objects, paste, undo.
await rowClick('Gold Sphere');
await rowClick('Torus', { mod: 'Control' });
await combo('KeyC', 'Control');
await combo('KeyV', 'Control');
check('ctrl+c / ctrl+v in the hierarchy', JSON.stringify(await selNames()) === '["Gold Sphere (1)","Torus (1)"]', JSON.stringify(await selNames()));
await combo('KeyZ', 'Control');
check('paste undoes in one step', (await state(() => !window.engine.scene.findByName('Gold Sphere (1)') && !window.engine.scene.findByName('Torus (1)'))));

// Visible toggle with a mixed selection shows all; one undo restores both.
await state(() => { window.engine.scene.findByName('Torus').visible = false; });
await rowClick('Gold Sphere', { button: 'right' });
check('mixed visibility shows an indeterminate mark', (await state(() => [...document.querySelectorAll('.context-menu-item')].find((i) => i.textContent.includes('Visible')).getAttribute('aria-checked'))) === 'mixed');
await (await menuItem('Visible')).click();
await sleep(30);
check('Visible on a mixed selection shows all', (await state(() => window.engine.scene.findByName('Torus').visible && window.engine.scene.findByName('Gold Sphere').visible)));
await combo('KeyZ', 'Control');
check('undo visibility', (await state(() => !window.engine.scene.findByName('Torus').visible && window.engine.scene.findByName('Gold Sphere').visible)));
await state(() => { window.engine.scene.findByName('Torus').visible = true; });

// Create over empty space (root) and keyboard navigation into the submenu.
const empty = await page.$eval('#hierarchy', (e) => { e.scrollTop = e.scrollHeight; const r = e.getBoundingClientRect(); return [r.left + 60, r.bottom - 12]; });
await sleep(30);
await page.mouse.click(empty[0], empty[1], { button: 'right' });
await sleep(30);
check('right-click on empty space opens the menu', (await menuOpen()) === 1);
// Walk down to Create; every stop must be an enabled item (disabled ones like Paste are skipped).
const visited = [];
let menuFocus = '';
for (let i = 0; i < 6 && menuFocus !== 'Create'; i++) {
  await page.keyboard.press('ArrowDown');
  const f = await state(() => ({ label: document.activeElement?.querySelector('.context-menu-label')?.textContent, disabled: document.activeElement?.getAttribute('aria-disabled') === 'true' }));
  visited.push(f);
  menuFocus = f.label;
}
check('arrow keys never stop on disabled items', visited.every((v) => !v.disabled), JSON.stringify(visited));
await page.keyboard.press('ArrowRight');
await page.keyboard.press('Enter'); // Empty
await sleep(30);
check('keyboard: arrows skip disabled items, Right opens Create, Enter picks Empty', menuFocus === 'Create' && (await state(() => window.editor.selected?.name === 'Empty' && window.editor.selected.parent === window.engine.scene.root)), String(menuFocus));
await combo('KeyZ', 'Control');

// --- Play mode runs behaviours and restores on stop
const rot0 = await state(() => [...window.engine.scene.findByName('Spinning Cube').transform.rotation]);
await page.click('[data-action="play"]');
await sleep(800);
const rot1 = await state(() => [...window.engine.scene.findByName('Spinning Cube').transform.rotation]);
check('play animates behaviours', rot0.some((v, i) => Math.abs(v - rot1[i]) > 1e-3));
const fallen = await state(() => window.engine.scene.findByName('Cube').transform.position[1]);
check('play simulates rigid bodies', Math.abs(fallen - 0.5) < 0.05, `y=${fallen.toFixed(3)}`);
await page.screenshot({ path: `${OUT}/ui-playing.png` });
check('play runs scripts', (await state(() => window.engine.scene.findByName('Empty').transform.position[1])) > 0.5);
check('play looks through the scene camera', (await state(() => window.engine.viewObject?.name)) === 'Main Camera');
// Engine.step runs a behaviour's tweens and timers while playing.
const tweened = await state(async () => {
  const obj = window.engine.scene.findByName('Spinning Cube');
  const b = obj.components.find((c) => typeof c.tween === 'function');
  let fired = false;
  b.tween(obj.transform, { scale: [2, 2, 2] }, 0.2, { ease: 'linear' });
  b.after(0.1, () => (fired = true));
  await new Promise((r) => setTimeout(r, 600));
  return { scale: [...obj.transform.scale], fired };
});
check('play runs a behaviour\'s tweens and timers', tweened.fired && tweened.scale.every((v) => Math.abs(v - 2) < 1e-6), JSON.stringify(tweened));
await page.click('[data-action="play"]');
await sleep(50);
check('stop returns to the editor camera', (await state(() => window.engine.viewObject)) === null);
const rot2 = await state(() => [...window.engine.scene.findByName('Spinning Cube').transform.rotation]);
check('stop restores transforms', rot0.every((v, i) => Math.abs(v - rot2[i]) < 1e-6));
check('stop restores rigid body pose', (await state(() => window.engine.scene.findByName('Cube').transform.position[1])) === 3);
check('stop restores scripted object', (await state(() => window.engine.scene.findByName('Empty').transform.position[1])) === 0);

// --- Play runs a copy: objects destroyed or created during Play come back / go away on Stop
await page.click('[data-action="play"]');
await sleep(100);
const duringPlay = await state(() => {
  const { engine } = window;
  const GO = engine.scene.root.constructor;
  GO.destroy(engine.scene.findByName('Torus'));
  GO.instantiate(engine.scene.findByName('Ball')).name = 'Spawned';
  return { editing: window.editor.scene === engine.scene };
});
await sleep(100);
const midPlay = await state(() => [!!window.engine.scene.findByName('Torus'), !!window.engine.scene.findByName('Spawned')]);
await page.click('[data-action="play"]');
await sleep(50);
const afterStop = await state(() => [!!window.engine.scene.findByName('Torus'), !!window.engine.scene.findByName('Spawned')]);
check('play runs on a copy that stop discards', duringPlay.editing && midPlay.join() === 'false,true' && afterStop.join() === 'true,false', JSON.stringify({ midPlay, afterStop }));

// --- Script runtime error: reported with its source line, behaviour paused, nothing on the console
await state(() => {
  const ed = window.editor;
  const s = ed.engine.scene.scripts.get('EmptyScript');
  s.source = s.source.replace('this.object.transform.position[1] = time * this.rise;', "if (time > 0.1) throw new Error('kaboom');");
  ed.compileScript(s);
});
await page.click('[data-action="play"]');
await sleep(500);
const rt = await state(() => {
  const s = window.engine.scene.scripts.get('EmptyScript');
  const d = s.diagnostics.find((x) => x.kind === 'runtime');
  const line = s.source.split('\n').findIndex((l) => l.includes('kaboom')) + 1;
  return { msg: d?.message, line: d?.line, expected: line, toast: [...document.querySelectorAll('.toast-error')].some((t) => t.textContent.includes('kaboom')) };
});
check('script runtime error reported', rt.msg === 'Error: kaboom' && rt.line === rt.expected && rt.toast, JSON.stringify(rt));
await page.click('[data-action="play"]');
await sleep(50);
check('play clears old runtime errors', await (async () => {
  await page.click('[data-action="play"]');
  await sleep(50);
  const fresh = await state(() => window.engine.scene.scripts.get('EmptyScript').diagnostics.length === 0);
  await page.click('[data-action="play"]');
  await sleep(50);
  return fresh;
})());

// --- Delete a script (detaches it) and undo from the Scripts tab
await page.click('[data-action="view-scripts"]');
await sleep(100);
await page.evaluate(() => [...document.querySelectorAll('.script-row')].find((r) => r.textContent.includes('EmptyScript'))?.click());
await sleep(50);
await page.click('.delete-script');
await sleep(50);
const afterDelete = await state(() => [!window.engine.scene.scripts.get('EmptyScript'), window.engine.scene.findByName('Empty').behaviours.length]);
await page.$eval('.script-list', (e) => e.focus());
await page.evaluate(() => document.activeElement?.blur());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
await sleep(50);
const afterUndo = await state(() => [!!window.engine.scene.scripts.get('EmptyScript'), window.engine.scene.findByName('Empty').behaviours.length]);
check('delete script detaches, undo restores', afterDelete[0] && afterDelete[1] === 0 && afterUndo[0] && afterUndo[1] === 1, JSON.stringify([afterDelete, afterUndo]));
await page.click('[data-action="view-scene"]');
await sleep(50);
/** The autosaved project manifest from IndexedDB (written about a second after a change). */
const autosaved = () =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('messier');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('kv').objectStore('kv').get('autosave');
          get.onsuccess = () => resolve(get.result ? JSON.parse(get.result.json) : null);
          get.onerror = () => reject(get.error);
        };
      }),
  );
await sleep(1500);
// The demo's own scripts, then those of its game scenes.
const DEMO_SCRIPTS = 'Hover,Carousel,LapFlash,Arcade,ArcadeLink,NeonRun,Topple,Starfall,GameManager,PlayerBall,FollowCamera,GemSpawner,Gem,Spark,Sentinel,ScorePips,ScoreHud';
check('scripts autosave', (await autosaved())?.scripts.map((x) => x.name).join() === `${DEMO_SCRIPTS},EmptyScript`);

// --- Keyboard input: during Play, keys drive scripts instead of editor shortcuts; Esc stops
await state(() => {
  const ed = window.editor;
  const s = ed.createScript('Walker', `import { Script, input } from 'messier';
export default class Walker extends Script {
  speed = 2;
  update(dt: number): void {
    const p = this.object.transform.position;
    this.object.transform.position = [p[0] + input.axis('horizontal') * this.speed * dt, p[1], p[2]];
  }
}
`);
  ed.compileScript(s);
  const o = ed.engine.scene.findByName('Empty');
  ed.addBehaviour(o, s.create());
  ed.setMode('translate');
});
await page.click('[data-action="play"]');
// Conditions, not fixed waits: frames come slowly on a busy machine.
await waitFor(() => window.engine.playing && document.activeElement?.id === 'gpu-canvas', 3000);
const focused = await state(() => document.activeElement?.id);
const emptyX = () => state(() => window.engine.scene.findByName('Empty').transform.position[0]);
const x0 = await emptyX();
await page.keyboard.down('KeyD');
await page.keyboard.press('KeyE'); // would switch the gizmo to rotate outside Play
// Held until the walker (2 m/s) has clearly moved, then let go: it stops.
const moved = await waitFor((x0) => window.engine.scene.findByName('Empty').transform.position[0] - x0 > 0.3, 5000, x0);
await page.keyboard.up('KeyD');
const stop = await steady(() => window.engine.scene.findByName('Empty').transform.position[0]);
const walk = { moved, x: stop.value, stopped: stop.settled, mode: await state(() => window.editor.gizmo.mode) };
check('play gives the viewport focus', focused === 'gpu-canvas', String(focused));
check('keys drive scripts during play', walk.moved && walk.stopped, JSON.stringify({ x0, ...walk }));
check('editor shortcuts off during play', walk.mode === 'translate', walk.mode);
await page.keyboard.press('Escape');
const stopped = await waitFor(() => !window.engine.playing, 3000);
check('Esc stops play', stopped && (await emptyX()) === x0);
await page.keyboard.press('KeyE');
check('shortcuts back after stop', (await state(() => window.editor.gizmo.mode)) === 'rotate');
await page.keyboard.press('KeyW');

// --- Mouse input: during Play, buttons (chords, Back), the wheel and the pointer reach scripts; Back doesn't navigate
await state(() => {
  const ed = window.editor;
  const s = ed.createScript('MouseProbe', `import { Script, input } from 'messier';
export default class MouseProbe extends Script {
  update(): void {
    const log = (globalThis as any).__mouse ??= { pressed: [], scroll: 0, moved: 0, ray: false, at: [0, 0] };
    for (const b of ['MouseLeft', 'MouseRight', 'MouseMiddle', 'MouseBack', 'MouseForward']) if (input.pressed(b)) log.pressed.push(b);
    log.scroll += input.scroll[1];
    log.moved += Math.abs(input.mouseDelta[0]) + Math.abs(input.mouseDelta[1]);
    log.ray ||= !!input.mouseRay();
    log.at = [...input.mousePosition];
    if (input.pressed('MouseLeft')) log.left = (log.left ?? 0) + 1;
    if (input.pressed('KeyL')) input.lockPointer();
    if (input.pressed('KeyU')) input.lockPointer(false);
    log.locked = input.pointerLocked;
  }
}
`);
  ed.compileScript(s);
  ed.addBehaviour(ed.engine.scene.findByName('Empty'), s.create());
});
await page.click('[data-action="play"]');
await sleep(50);
const url0 = page.url();
const playBox = await (await page.$('#gpu-canvas')).boundingBox();
const mx = playBox.x + playBox.width * 0.15, my = playBox.y + playBox.height * 0.2;
await page.mouse.move(mx - 20, my);
await page.mouse.move(mx, my);
await page.mouse.down({ button: 'right' });
await page.mouse.down({ button: 'middle' }); // a chord: no pointerdown, only a move with new buttons
await sleep(50);
await page.mouse.up({ button: 'middle' });
await page.mouse.up({ button: 'right' });
await page.mouse.down({ button: 'back' });
await page.mouse.up({ button: 'back' });
await page.mouse.wheel({ deltaY: -200 });
await sleep(150);
const mouse = await state(() => globalThis.__mouse);
check('mouse reaches scripts during play', mouse && ['MouseRight', 'MouseMiddle', 'MouseBack'].every((b) => mouse.pressed.includes(b)) &&
  Math.abs(mouse.scroll - 2) < 0.01 && mouse.moved > 0 && mouse.ray && Math.abs(mouse.at[0] - (mx - playBox.x)) < 1, JSON.stringify(mouse));
check('Back stays in the editor', page.url() === url0 && (await state(() => window.engine.playing)), page.url());
// Pointer lock: the first click locks it; clicks while it's locked (no capture then) still reach the script.
await page.keyboard.press('KeyL');
await sleep(50);
for (let i = 0; i < 3; i++) {
  await page.mouse.down();
  await sleep(60);
  await page.mouse.up();
  await sleep(60);
}
const locked = await state(() => ({ ...globalThis.__mouse, element: document.pointerLockElement?.id ?? null }));
check('a click locks the pointer for the game', locked.locked && locked.element === 'gpu-canvas', JSON.stringify(locked));
check('clicks reach the script while the pointer is locked', locked.left === 3, String(locked.left));
await page.keyboard.press('KeyU');
await sleep(50);
check('the script lets go of it', await state(() => !document.pointerLockElement && !globalThis.__mouse.locked));
await page.keyboard.press('Escape');
await sleep(50);
await state(() => delete globalThis.__mouse);

// --- Game UI: ＋ Add → Button makes a screen-space widget (no 3D gizmo); in Play a real click on it fires `clicked`,
// and the game's scripts (MouseProbe, from above) don't get that click
await page.click('.add-menu summary');
await page.click('[data-action="add-button"]');
await sleep(100);
check('＋ Add → Button: a screen-space widget, no 3D gizmo', await state(() => window.editor.selected?.name === 'Button' && window.editor.isScreenSpace(window.editor.selected)));
await page.click('[data-action="play"]');
await sleep(300);
await state(() => {
  delete globalThis.__mouse;
  const b = window.engine.scene.findByName('Button').components.find((c) => 'clicked' in c);
  window.__uiClicks = 0;
  b.clicked.connect(() => window.__uiClicks++);
});
const uiBox = await (await page.$('#gpu-canvas')).boundingBox();
await page.mouse.move(uiBox.x + uiBox.width / 2, uiBox.y + uiBox.height / 2);
await sleep(100);
await page.screenshot({ path: `${OUT}/ui-game-ui.png` });
await page.mouse.down();
await sleep(100);
await page.mouse.up();
await sleep(150);
const uiClick = await state(() => ({ clicks: window.__uiClicks, gameLeft: globalThis.__mouse?.left ?? 0 }));
check('in Play a click on it fires clicked, and the game doesn\'t see that click', uiClick.clicks === 1 && uiClick.gameLeft === 0, JSON.stringify(uiClick));
await page.keyboard.press('Escape');
await sleep(100);
await state(() => {
  window.editor.select(window.engine.scene.findByName('Button'));
  window.editor.deleteSelected();
  delete window.__uiClicks;
  delete globalThis.__mouse;
});

// --- ＋ Add → Scroll Area, Progress Bar, Dropdown and Text Field; in Play, typing into the text field goes through the
// page's hidden text box (bindTextInput), and Esc lets go of the field before a second one stops Play.
for (const action of ['add-scroll', 'add-progress', 'add-dropdown', 'add-text-field']) {
  await page.click('.add-menu summary');
  await page.click(`[data-action="${action}"]`);
  await sleep(80);
}
const widgets = await state(() => {
  const find = (n) => window.engine.scene.findByName(n);
  // Apart, so each can be seen (and the text field is in the middle).
  find('Scroll Area').transform.position = [-300, 0, 0];
  find('Progress Bar').transform.position = [0, 140, 0];
  find('Dropdown').transform.position = [0, 80, 0];
  const area = find('Scroll Area');
  return {
    selected: window.editor.selected?.name,
    sections: [...document.querySelectorAll('#inspector .section-header > span')].map((h) => h.textContent.trim()),
    // The mask: a width and height, no color.
    mask: area.components.some((c) => 'width' in c && !('color' in c)),
    lines: area.children[0]?.children.length,
  };
});
check('＋ Add → Scroll Area, Progress Bar, Dropdown, Text Field', widgets.selected === 'Text Field' && widgets.mask && widgets.lines === 10 &&
  widgets.sections.some((t) => t.includes('Text Field')), JSON.stringify(widgets));
await sleep(100);
await page.screenshot({ path: `${OUT}/ui-widgets.png` });
await page.click('[data-action="play"]');
await sleep(300);
const fieldBox = await (await page.$('#gpu-canvas')).boundingBox();
await page.mouse.click(fieldBox.x + fieldBox.width / 2, fieldBox.y + fieldBox.height / 2);
await sleep(150);
await page.keyboard.type('Adx');
await page.keyboard.press('Backspace');
await page.keyboard.type('a L');
await sleep(150);
const typed = await state(() => {
  const field = window.engine.scene.findByName('Text Field').components.find((c) => 'placeholder' in c);
  return { text: field.text, box: document.activeElement?.hasAttribute('data-game-text-input') ?? false, playing: window.engine.playing };
});
check('in Play a click on a text field takes typing, through the page\'s text box', typed.text === 'Ada L' && typed.box && typed.playing, JSON.stringify(typed));
await page.screenshot({ path: `${OUT}/ui-text-field.png` });
await page.keyboard.press('Escape');
await sleep(100);
const letGo = await state(() => ({ playing: window.engine.playing, box: document.activeElement?.hasAttribute('data-game-text-input') ?? false }));
check('Esc lets go of the field first', letGo.playing && !letGo.box, JSON.stringify(letGo));
await page.keyboard.press('Escape');
await sleep(100);
check('a second Esc stops Play', await state(() => !window.engine.playing));
await state(() => {
  for (const n of ['Text Field', 'Dropdown', 'Progress Bar', 'Scroll Area']) {
    window.editor.select(window.engine.scene.findByName(n));
    window.editor.deleteSelected();
  }
});

// --- Input actions: ☰ → Input… adds an action, binding a key and a gamepad button by pressing them. During Play a
// gamepad (a stand-in for the Gamepad API: headless Chromium has none) presses it and moves the stick, and fingers on
// the canvas reach input.touches, the first one also as the mouse.
await state(() => {
  const pad = {
    id: 'Test Pad (STANDARD GAMEPAD)', index: 0, connected: true, mapping: 'standard', timestamp: 0,
    buttons: Array.from({ length: 17 }, () => ({ value: 0, pressed: false, touched: false })), axes: [0, 0, 0, 0],
  };
  window.__pad = pad;
  window.__press = (i, on) => (pad.buttons[i] = { value: on ? 1 : 0, pressed: on, touched: on });
  Object.defineProperty(navigator, 'getGamepads', { value: () => [pad, null, null, null], configurable: true });
});
await page.click('.file-menu summary');
await page.click('[data-action="input-settings"]');
await sleep(100);
const dialog = await state(() => ({
  open: !document.getElementById('input-dialog').hidden,
  actions: [...document.querySelectorAll('#input-dialog .input-action')].map((b) => b.dataset.action),
  pads: document.querySelector('#input-dialog .input-pads').textContent,
}));
check('☰ → Input… lists the built-in actions and the gamepad', dialog.open && dialog.actions.join() === 'horizontal,vertical,move' && dialog.pads.includes('Test Pad'), JSON.stringify(dialog));
await page.type('#input-dialog .input-new input', 'jump');
await page.click('#input-dialog .input-new button');
await sleep(50);
await page.select('[data-action="jump"] .input-add', 'listen');
await sleep(50);
await page.keyboard.press('Space');
await sleep(50);
await page.select('[data-action="jump"] .input-add', 'listen');
await sleep(50);
await state(() => window.__press(0, true));
await sleep(150);
await state(() => window.__press(0, false));
const bound = await state(() => ({
  actions: window.editor.project.project.input.actions,
  chips: [...document.querySelectorAll('[data-action="jump"] .input-chip')].map((c) => c.title),
}));
check('pressing a key and a pad button binds them', JSON.stringify(bound.actions) === JSON.stringify([{ name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth'] }]) &&
  bound.chips.join() === 'Space,GamepadSouth', JSON.stringify(bound));
await page.screenshot({ path: `${OUT}/ui-input-actions.png` });
await page.keyboard.press('Escape');
await sleep(50);
check('Esc closes the dialog', await state(() => document.getElementById('input-dialog').hidden));

// ☰ → Audio Mixer…: a bus added, muted; an Audio Source offers it.
await page.click('.file-menu summary');
await page.click('[data-action="mixer-settings"]');
await sleep(100);
await page.type('#mixer-dialog .input-new input', 'music');
await page.click('#mixer-dialog .input-new button');
await sleep(50);
await page.click('[data-bus="music"] input[type="checkbox"]');
await sleep(50);
const mixer = await state(() => ({ buses: window.editor.project.project.audio.buses, open: !document.getElementById('mixer-dialog').hidden }));
check('the mixer adds and mutes a bus, kept in the project', mixer.open && JSON.stringify(mixer.buses) === JSON.stringify([{ name: 'music', volume: 1, muted: true, lowpass: 0 }]), JSON.stringify(mixer));
await page.screenshot({ path: `${OUT}/ui-mixer.png` });
await page.keyboard.press('Escape');
await sleep(50);
const busOption = await state(() => {
  window.editor.select(window.engine.scene.findByName('Empty'));
  window.editor.setAudioSource(window.editor.selected, true);
  const row = [...document.querySelectorAll('#inspector .row')].find((r) => r.querySelector('.row-label')?.textContent === 'Bus');
  const options = row ? [...row.querySelectorAll('option')].map((o) => o.textContent) : [];
  window.editor.undo();
  return options;
});
check('an Audio Source offers the project\'s buses', busOption.join() === 'Master,music', busOption.join());

// ☰ → 2D Layers…: a layer added and moved back under UI; the 2D inspector offers it, and picking it is an undo step.
await page.click('.file-menu summary');
await page.click('[data-action="layers-settings"]');
await sleep(100);
await page.type('#layers-dialog .input-new input', 'Effects');
await page.click('#layers-dialog .input-new button');
await sleep(50);
await page.click('[data-layer="Effects"] .layer-back');
await sleep(50);
const layersShown = await state(() => ({
  layers: window.editor.project.project.layers2D,
  rows: [...document.querySelectorAll('#layers-dialog .layers-row')].map((r) => r.dataset.layer),
  defaultLocked: document.querySelector('[data-layer="Default"] .input-delete').disabled,
}));
check('the 2D Layers dialog adds and reorders a layer, kept in the project',
  JSON.stringify(layersShown.layers) === JSON.stringify(['Background', 'Default', 'Foreground', 'Effects', 'UI']) &&
  layersShown.rows.join() === layersShown.layers.join() && layersShown.defaultLocked, JSON.stringify(layersShown));
await page.screenshot({ path: `${OUT}/ui-layers.png` });
await page.keyboard.press('Escape');
await sleep(50);
const layerPick = await state(() => {
  const title = window.engine.scene.findByName('Title');
  window.editor.select(title);
  const select = [...document.querySelectorAll('#inspector .row')].find((r) => r.querySelector('.row-label')?.textContent === 'Layer' && r.closest('.section')?.textContent.startsWith('Text 2D'))?.querySelector('select');
  const options = select ? [...select.options].map((o) => o.value) : [];
  if (select) {
    select.value = 'Effects';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const text = title.components.find((c) => 'fontSize' in c);
  const set = text.layer;
  window.editor.undo();
  return { options, set, undone: text.layer };
});
check('the 2D inspector offers the project\'s layers, as an undo step',
  layerPick.options.join() === 'Background,Default,Foreground,Effects,UI' && layerPick.set === 'Effects' && layerPick.undone === 'Default', JSON.stringify(layerPick));
await page.click('.file-menu summary');
await page.click('[data-action="layers-settings"]');
await sleep(100);
await page.click('[data-layer="Effects"] .input-delete');
await sleep(50);
await page.keyboard.press('Escape');
check('deleting it puts the default layers back', (await state(() => window.editor.project.project.layers2D.join())) === 'Background,Default,Foreground,UI');

// ☰ → Clear Save Data: forgets what this project's game saved while played here, and only that.
const savedKeys = await state(() => {
  window.save.set('best', 99);
  localStorage.setItem('messier.save/editor/Another/best', '1');
  return Object.keys(localStorage).filter((k) => k.startsWith('messier.save/')).sort();
});
await page.click('.file-menu summary');
await page.click('[data-action="clear-save"]');
await sleep(50);
const afterClear = await state(() => ({ keys: window.save.keys(), stored: Object.keys(localStorage).filter((k) => k.startsWith('messier.save/')) }));
check('Clear Save Data forgets this project\'s save data', savedKeys.join() === 'messier.save/editor/Another/best,messier.save/editor/Demo/best' && !afterClear.keys.length && afterClear.stored.join() === 'messier.save/editor/Another/best', JSON.stringify({ savedKeys, afterClear }));
await state(() => localStorage.removeItem('messier.save/editor/Another/best'));

await state(() => {
  const ed = window.editor;
  const s = ed.createScript('PadProbe', `import { Script, input } from 'messier';
export default class PadProbe extends Script {
  update(): void {
    const log = (globalThis as any).__padLog ??= { jumps: 0, move: [0, 0], pads: '', touches: [], ended: 0, left: 0, at: [0, 0] };
    if (input.pressed('jump')) log.jumps++;
    const v = input.vector('move');
    if (v[0] || v[1]) log.move = v;
    log.pads = input.gamepads.map((p) => p.id).join();
    for (const t of input.touches) {
      if (t.began) log.touches.push(t.id);
      if (t.ended) log.ended++;
    }
    if (input.pressed('MouseLeft')) log.left++;
    log.at = [...input.mousePosition];
  }
}
`);
  ed.compileScript(s);
  ed.addBehaviour(ed.engine.scene.findByName('Empty'), s.create());
});
await page.click('[data-action="play"]');
await sleep(100);
await state(() => window.__press(0, true));
await sleep(100);
await state(() => window.__press(0, false));
await state(() => (window.__pad.axes[0] = 1));
await sleep(100);
await state(() => (window.__pad.axes[0] = 0));
const touchBox = await (await page.$('#gpu-canvas')).boundingBox();
await page.evaluate((box) => {
  const canvas = document.getElementById('gpu-canvas');
  const fire = (type, id, primary, x, y, buttons) =>
    canvas.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: primary, clientX: box.x + x, clientY: box.y + y, buttons, bubbles: true }));
  fire('pointerdown', 11, true, 40, 50, 1);
  fire('pointerdown', 12, false, 200, 60, 1);
  fire('pointermove', 12, false, 210, 70, 1);
  return new Promise((done) => setTimeout(() => {
    fire('pointerup', 12, false, 210, 70, 0);
    fire('pointerup', 11, true, 40, 50, 0);
    done();
  }, 100));
}, touchBox);
await sleep(100);
const pad = await state(() => globalThis.__padLog);
check('a gamepad presses the jump action and the stick drives move during Play', pad.jumps === 1 && Math.abs(pad.move[0] - 1) < 1e-6 && pad.pads === 'Test Pad (STANDARD GAMEPAD)', JSON.stringify(pad));
check('two fingers reach input.touches; the first also clicks as the mouse', pad.touches.join() === '11,12' && pad.ended === 2 && pad.left === 1 && Math.abs(pad.at[0] - 40) < 1, JSON.stringify(pad));
await page.keyboard.press('Escape');
await sleep(50);
await state(() => {
  delete globalThis.__padLog;
  delete navigator.getGamepads; // back to the browser's own
});

// --- Cameras: add, align to view, look through (C), viewport ignores clicks meanwhile, pick by icon
await page.click('.add-menu summary');
await page.click('[data-action="add-camera"]');
await sleep(100);
const added = await state(() => ({ name: window.editor.selected?.name, camera: !!window.editor.selected?.camera, text: document.getElementById('inspector').innerText }));
check('Add > Camera creates and selects', added.name === 'Camera' && added.camera && added.text.includes('Field of view') && added.text.includes('Main Camera is the active camera'), added.name);
await page.click('#inspector .align-camera');
const alignErr = await state(() => {
  const ed = window.editor;
  const p = ed.selected.worldPosition(), f = ed.selected.forward(), c = ed.camera.position, cf = ed.camera.forward();
  return Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) + Math.hypot(f[0] - cf[0], f[1] - cf[1], f[2] - cf[2]);
});
check('align camera to view', alignErr < 1e-4, alignErr.toExponential(2));
await state(() => { window.editor.selected.camera.priority = 1; window.editor.selected.camera.fovDeg = 30; });
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.press('KeyC');
await sleep(150);
check('C looks through the active camera', (await state(() => window.engine.viewObject?.name)) === 'Camera');
await page.screenshot({ path: `${OUT}/ui-camera-view.png` });
const editorCam0 = await state(() => [...window.engine.camera.position]);
const box = await page.$eval('#gpu-canvas', (e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
await page.mouse.move(box[0], box[1]);
await page.mouse.down();
await page.mouse.move(box[0] + 80, box[1] + 30, { steps: 5 });
await page.mouse.up();
const editorCam1 = await state(() => [...window.engine.camera.position]);
check('camera view ignores viewport drags', editorCam0.every((v, i) => v === editorCam1[i]) && (await state(() => window.editor.selected?.name)) === 'Camera');
await page.keyboard.press('KeyC');
await sleep(50);
check('C returns to the editor camera', (await state(() => window.engine.viewObject)) === null);
await page.keyboard.press('Delete');
// Frame the Main Camera (it's off-screen in the default view), deselect, then click its icon.
await state(() => { const ed = window.editor; ed.select(ed.engine.scene.findByName('Main Camera')); ed.focusSelected(); });
await sleep(800);
await state(() => window.editor.select(null));
const [mcx, mcy] = await screenOf(`(() => {
  const o = engine.scene.findByName('Main Camera'); const p = o.worldPosition();
  const d = engine.overlay.pixelSize(p) * 34 * 0.5; const f = o.forward();
  return [p[0] + f[0] * d, p[1] + f[1] * d, p[2] + f[2] * d];
})()`);
await page.mouse.click(mcx, mcy);
await sleep(50);
check('click camera icon selects camera', (await state(() => window.editor.selected?.name)) === 'Main Camera');
await sleep(100);
await page.screenshot({ path: `${OUT}/ui-camera-helper.png` });
await page.keyboard.press('Escape');
await state(() => { window.editor.camera.position = [7, 5, 9]; window.editor.camera.target = [0, 0.5, 0]; window.editor.controls.syncFromCamera(); });

await state(() => { window.engine.scene.findByName('Lantern').transform.position = [2.6, 0, 3.4]; });
await sleep(100);
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.press('KeyH');
check('H hides helpers', (await state(() => window.editor.showHelpers)) === false);
// --- Select lantern via click (top-level first, then drill down)
const [lx, ly] = await screenOf(`engine.scene.findByName('Glass').worldPosition()`);
await page.mouse.click(lx, ly);
await sleep(50);
const first = await state(() => window.editor.selected?.name);
await page.mouse.click(lx, ly);
await sleep(50);
const second = await state(() => window.editor.selected?.name);
check('click selects model root then drills down', first === 'Lantern' && second === 'Pole', `${first} -> ${second}`);

// --- Hierarchy re-parent via API path (DnD is hard to synthesise) keeps world position
const kept = await state(() => {
  const ed = window.editor;
  const cube = ed.engine.scene.findByName('Cube');
  const rig = ed.engine.scene.findByName('Light Rig');
  const wp = cube.worldPosition();
  ed.reparent(cube, rig);
  const wp2 = cube.worldPosition();
  return Math.hypot(wp[0] - wp2[0], wp[1] - wp2[1], wp[2] - wp2[2]);
});
check('reparent keeps world position', kept < 1e-4, kept.toExponential(2));

await page.mouse.click(lx, ly);
await sleep(300);
await page.screenshot({ path: `${OUT}/ui-final.png` });
const stats = await page.$eval('#stats', (e) => e.textContent);
check('stats overlay', /fps/.test(stats), stats);
// --- Profiler: the toolbar button (or F2) shows frame, CPU and GPU pass times; hidden, nothing is measured
await page.click('[data-action="profiler"]');
await page.waitForFunction(() => /fps/.test(document.querySelector('.profiler-summary')?.textContent ?? ''), { timeout: 5000 });
await sleep(600);
const prof = await page.evaluate(() => ({
  text: document.getElementById('profiler').innerText,
  on: window.editor.profiler.visible,
  active: document.querySelector('[data-action="profiler"]').classList.contains('active'),
}));
check('profiler panel shows CPU sections, GPU passes and counters',
  prof.on && prof.active && /CPU[\s\S]*render[\s\S]*passes[\s\S]*GPU[\s\S]*draw calls/.test(prof.text), prof.text.replace(/\s+/g, ' '));
const gpuTimes = await state(() => ({ supported: window.editor.profiler.visible && !!document.getElementById('profiler').innerText.match(/GPU\s+[\d.]+ ms/), text: document.getElementById('profiler').innerText }));
if (/timestamp-query/.test(gpuTimes.text)) console.log('SKIP profiler GPU pass times (no timestamp-query in this browser)');
else check('profiler lists GPU time per pass', gpuTimes.supported && /main\s+[\d.]+/.test(gpuTimes.text) && /tonemap\s+[\d.]+/.test(gpuTimes.text), gpuTimes.text.replace(/\s+/g, ' '));
await page.screenshot({ path: `${OUT}/ui-profiler.png` });
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.press('F2');
const profOff = await page.evaluate(() => ({ hidden: document.getElementById('profiler').hidden, on: window.editor.profiler.visible }));
check('F2 hides the profiler', profOff.hidden && !profOff.on, JSON.stringify(profOff));

// --- 2D: world-space text and shapes, a HUD label edited in the inspector and dragged in the viewport
await page.keyboard.press('Escape');
await page.click('.add-menu summary');
await page.click('[data-action="add-ellipse"]');
await sleep(50);
await page.click('.add-menu summary');
await page.click('[data-action="add-text"]');
await sleep(50);
const worldText = await state(() => {
  const o = window.editor.selected;
  const t = o.components.find((c) => 'fontSize' in c);
  const [x0, , x1] = t.localBounds();
  return { name: o.name, space: t.space, sized: x1 - x0 > 0.3 };
});
check('Add > Text creates world-space text', worldText.name === 'Text' && worldText.space === 'world' && worldText.sized, JSON.stringify(worldText));
await page.click('.add-menu summary');
await page.click('[data-action="add-screen-text"]');
await sleep(50);
const hudPanel = await page.$eval('#inspector', (e) => e.innerText);
check('adding screen-space UI switches to the 2D view', await state(() => window.editor.view2D && window.engine.showScreen2D));
check('Add > Screen Text shows the Text 2D inspector', hudPanel.includes('Text 2D') && hudPanel.includes('Anchor') && hudPanel.includes('Outline width'));
await page.focus('#inspector textarea');
await page.keyboard.down('Control');
await page.keyboard.press('KeyA');
await page.keyboard.up('Control');
await page.keyboard.type('Score 42');
await page.keyboard.press('Enter');
await page.keyboard.type('Lives 3');
const hudText = await state(() => window.editor.selected.components.find((c) => 'fontSize' in c).text);
check('inspector edits text live (multi-line)', hudText === 'Score 42\nLives 3', JSON.stringify(hudText));
await page.$eval('#inspector textarea', (e) => e.blur());
await sleep(100);
const canvasBox = await state(() => {
  const r = document.getElementById('gpu-canvas').getBoundingClientRect();
  return [r.left, r.top];
});
// The label's top-left corner is 16 px in from the viewport's; grab it inside the first line.
await page.mouse.move(canvasBox[0] + 40, canvasBox[1] + 30);
await page.mouse.down();
await page.mouse.move(canvasBox[0] + 70, canvasBox[1] + 50, { steps: 4 });
await page.mouse.move(canvasBox[0] + 100, canvasBox[1] + 70, { steps: 4 });
await page.mouse.up();
const dragged = await state(() => [...window.editor.selected.transform.position]);
check('drag moves a selected HUD element in pixels', dragged[0] === 76 && dragged[1] === -56, dragged.join(','));
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
check('undo HUD drag', (await state(() => window.editor.selected.transform.position.join())) === '16,-16,0');
await page.keyboard.press('Escape');
await page.mouse.click(canvasBox[0] + 40, canvasBox[1] + 30);
await sleep(50);
check('click picks HUD text', (await state(() => window.editor.selected?.name)) === 'Screen Text');
await sleep(150);
await page.screenshot({ path: `${OUT}/ui-2d.png` });
const atlasUsed = await state(() => window.engine.renderer.stats.elements2D >= 5);
check('2D elements render (sign, title, ellipse, text, HUD)', atlasUsed);

// The 3D view hides the UI: it isn't drawn and doesn't catch clicks. The 2D view can preview a screen shape.
const elements2D = () => state(() => window.engine.renderer.stats.elements2D);
const in2D = await elements2D();
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.press('Digit2');
await sleep(150);
const in3D = { view2D: await state(() => window.editor.view2D), elements: await elements2D() };
await page.keyboard.press('Escape');
await page.mouse.click(canvasBox[0] + 40, canvasBox[1] + 30);
await sleep(50);
in3D.picked = await state(() => window.editor.selected?.name ?? null);
check('the 3D view draws no screen UI and a click passes through it', !in3D.view2D && in3D.elements < in2D && in3D.picked !== 'Screen Text', JSON.stringify({ in2D, in3D }));
await page.click('[data-action="view-2d"]');
await page.select('.view-aspect', '9:16');
await sleep(150);
const shaped = await state(() => {
  const c = document.getElementById('gpu-canvas');
  return { ratio: c.clientWidth / c.clientHeight, shown: !document.querySelector('.view-aspect').hidden };
});
await page.screenshot({ path: `${OUT}/ui-2d-phone.png` });
await page.select('.view-aspect', 'free');
await page.click('[data-action="view-2d"]');
await sleep(100);
const freed = await state(() => {
  const c = document.getElementById('gpu-canvas');
  const v = document.getElementById('viewport');
  return { full: Math.abs(c.clientWidth - v.clientWidth) < 2, view2D: window.editor.view2D, menu: document.querySelector('.view-aspect').hidden };
});
check('a 9:16 screen shape letterboxes the 2D view; the 3D view fills the viewport again', Math.abs(shaped.ratio - 9 / 16) < 0.01 && shaped.shown && freed.full && !freed.view2D && freed.menu, JSON.stringify({ shaped, freed }));

// --- Timeline: a new clip, record mode keys an edit at the playhead, scrubbing previews it, saving keeps the rest pose
await state(() => window.editor.select(window.engine.scene.findByName('Crate 1')));
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.press('KeyT');
await sleep(100);
check('T opens the timeline', await state(() => window.editor.timeline.visible && !document.getElementById('timeline-panel').hidden));
page.once('dialog', (d) => void d.accept('Bounce'));
await page.click('#timeline-panel .tl-bar button[title^="New .anim"]');
await page.waitForFunction(() => window.editor.selected?.components.some((c) => c.clips?.some((k) => k.name === 'Bounce')), { timeout: 5000 });
await sleep(100);
const crateY = await state(() => window.editor.selected.transform.position[1]);
await page.click('#timeline-panel .tl-rec');
// One second in: the ruler's lane starts after the 200 px name column, at 160 px a second.
const ruler = await page.$eval('#timeline-panel .tl-ruler', (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top + r.height / 2]; });
await page.mouse.click(ruler[0] + 160, ruler[1]);
await sleep(100);
await state(() => { window.editor.selected.transform.position[1] += 1; });
await sleep(800);
const recorded = await state(() => {
  const ed = window.editor;
  const clip = ed.timeline.clip;
  const c = clip?.channels[0];
  return { channels: clip?.channels.length, property: c?.property, times: c ? Array.from(c.times) : [], file: !!ed.project.animationAsset(clip) };
});
check('record mode keys an edit at the playhead (and the value before it at 0)',
  recorded.channels === 1 && recorded.property === 'position' && recorded.times.join() === '0,1' && recorded.file, JSON.stringify(recorded));
const rowMarks = () => state(() => Object.fromEntries([...document.querySelectorAll('#inspector .row')]
  .filter((r) => ['Position', 'Rotation'].includes(r.querySelector('.row-label')?.textContent))
  .map((r) => [r.querySelector('.row-label').textContent, r.className])));
const marksRecording = await rowMarks();
check('the inspector marks the animated field (red while recording), not the others',
  /animated/.test(marksRecording.Position) && /recording/.test(marksRecording.Position) && !/animated/.test(marksRecording.Rotation), JSON.stringify(marksRecording));
const restPose = await state(() => {
  const ed = window.editor;
  ed.project.flush();
  const find = (list) => {
    for (const o of list) {
      if (o.name === 'Crate 1') return o;
      const f = find(o.children ?? []);
      if (f) return f;
    }
    return null;
  };
  return { saved: find(ed.project.currentScene.data.objects).position[1], shown: ed.selected.transform.position[1] };
});
check('saving keeps the rest pose while the timeline shows the keyed one',
  Math.abs(restPose.saved - crateY) < 1e-5 && Math.abs(restPose.shown - (crateY + 1)) < 1e-5, JSON.stringify({ ...restPose, crateY }));
await page.mouse.click(ruler[0] + 1, ruler[1]);
await sleep(100);
check('scrubbing to frame 0 previews the first key', Math.abs((await state(() => window.editor.selected.transform.position[1])) - crateY) < 1e-5);
await page.click('#timeline-panel .tl-rec');
await sleep(300);
const marksIdle = await rowMarks();
check('without recording the mark stays, not red', /animated/.test(marksIdle.Position) && !/recording/.test(marksIdle.Position), JSON.stringify(marksIdle));
await page.screenshot({ path: `${OUT}/ui-timeline.png` });

// Onion skin: ghosts of the moving crate around the playhead.
await page.click('#timeline-panel .tl-onion');
await page.mouse.click(ruler[0] + 80, ruler[1]);
await sleep(150);
const ghosts = await state(() => window.editor.timeline.ghosts.map((g) => [g.before, g.depth, g.shapes.map((s) => s.kind).join()]));
check('onion skin outlines the crate before and after the playhead', ghosts.length === 4 && ghosts.every((g) => g[2] === 'box') &&
  ghosts.filter((g) => g[0]).length === 2, JSON.stringify(ghosts));
await page.screenshot({ path: `${OUT}/ui-timeline-onion.png` });
await page.click('#timeline-panel .tl-onion');

// Copy the key at one second and paste it at two.
const keyAt1 = await page.$$eval('#timeline-panel .tl-channel .tl-key', (ks) => { const r = ks[1].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
await page.mouse.click(keyAt1[0], keyAt1[1]);
await page.keyboard.down('Control');
await page.keyboard.press('KeyC');
await page.keyboard.up('Control');
await page.mouse.click(ruler[0] + 320, ruler[1]);
await page.keyboard.down('Control');
await page.keyboard.press('KeyV');
await page.keyboard.up('Control');
await sleep(100);
const pasted = await state(() => { const c = window.editor.timeline.clip.channels[0]; return { times: Array.from(c.times), y: c.values[7], selected: window.editor.timeline.selectedKeyTimes() }; });
check('Ctrl+C and Ctrl+V copy a key to the playhead', pasted.times.join() === '0,1,2' && Math.abs(pasted.y - (crateY + 1)) < 1e-5 && pasted.selected.join() === '2',
  JSON.stringify(pasted));
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
await sleep(100);
check('undo takes the pasted key back', (await state(() => Array.from(window.editor.timeline.clip.channels[0].times).join())) === '0,1');
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
await sleep(100);
check('undo removes the recorded keys', (await state(() => window.editor.timeline.clip?.channels.length)) === 0);
await sleep(300);
check('and the inspector mark', !/animated/.test((await rowMarks()).Position));
await page.keyboard.press('KeyT');
await sleep(100);
check('T closes the timeline, the object as saved', await state(() => !window.editor.timeline.visible && !window.editor.selected.components.some((c) => c.previewing)) &&
  Math.abs((await state(() => window.editor.selected.transform.position[1])) - crateY) < 1e-5);
await page.click('#timeline-tab');
await sleep(100);
const tabOpen = await state(() => ({ visible: window.editor.timeline.visible, text: document.getElementById('timeline-tab').textContent }));
await page.screenshot({ path: `${OUT}/ui-timeline-tab.png` });
await page.click('#timeline-tab');
await sleep(100);
const tabClosed = await state(() => ({ visible: window.editor.timeline.visible, text: document.getElementById('timeline-tab').textContent }));
check('the viewport tab shows and hides the timeline', tabOpen.visible && tabOpen.text.includes('▾') && !tabClosed.visible && tabClosed.text.includes('▴'),
  JSON.stringify({ tabOpen, tabClosed }));
// The assets share the dock: one panel at a time, and the hierarchy keeps the whole left column.
await page.click('#assets-tab');
await sleep(100);
const dockAssets = await state(() => ({ assets: !document.getElementById('assets-panel').hidden, timeline: window.editor.timeline.visible, rows: document.querySelectorAll('.asset-row').length }));
await page.click('#timeline-tab');
await sleep(100);
const dockSwitched = await state(() => ({ assets: !document.getElementById('assets-panel').hidden, timeline: window.editor.timeline.visible }));
await page.click('#assets-tab');
await sleep(100);
await page.screenshot({ path: `${OUT}/ui-assets-dock.png` });
check('the assets tab shows the assets in the dock, and the timeline tab takes its place',
  dockAssets.assets && !dockAssets.timeline && dockAssets.rows > 0 && !dockSwitched.assets && dockSwitched.timeline, JSON.stringify({ dockAssets, dockSwitched }));

// --- Search: Ctrl+F finds objects by name (with their ancestors), Enter selects them, Esc clears; the same for assets.
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyF');
await page.keyboard.up('Control');
await page.keyboard.type('point light');
await sleep(100);
const found = await state(() => ({
  focused: document.activeElement?.matches('#hierarchy-panel input.search'),
  rows: [...document.querySelectorAll('#hierarchy .tree-row')].map((r) => [r.querySelector('.tree-name').textContent, r.classList.contains('search-match')]),
}));
await page.keyboard.press('Enter');
await sleep(100);
const foundSelected = await state(() => window.editor.selection.items.map((o) => o.name));
await page.focus('#hierarchy-panel input.search');
await page.keyboard.press('Escape');
await sleep(100);
const cleared = await state(() => document.querySelectorAll('#hierarchy .tree-row').length);
check('hierarchy search shows the matches with their ancestors, Enter selects them, Esc clears',
  found.focused && found.rows.length > 2 && found.rows.every(([name, match]) => match === /point light/i.test(name)) && found.rows.some(([, match]) => !match)
    && foundSelected.length === found.rows.filter(([, m]) => m).length && cleared > found.rows.length, JSON.stringify({ found, foundSelected, cleared }));
await page.evaluate(() => document.querySelector('.assets-list').focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyF');
await page.keyboard.up('Control');
await page.keyboard.type('LANTERN');
await sleep(100);
const foundAssets = await state(() => ({
  focused: document.activeElement?.matches('#assets-panel input.search'),
  names: [...document.querySelectorAll('.asset-name')].map((e) => e.textContent),
}));
await page.keyboard.press('Escape');
await sleep(100);
const allAssets = await state(() => document.querySelectorAll('.asset-name').length);
check('assets search keeps the files whose names match', foundAssets.focused && foundAssets.names.join() === 'lantern.glb' && allAssets > 1,
  JSON.stringify({ foundAssets, allAssets }));

// --- Resizing panels by their edges, and scrolling long ones
const layout = () =>
  state(() => {
    const box = (sel) => document.querySelector(sel).getBoundingClientRect();
    const handle = (sel) => {
      const h = document.querySelector(sel).getBoundingClientRect();
      return [h.left + h.width / 2, h.top + h.height / 2];
    };
    return {
      hierarchy: box('#hierarchy-panel').width,
      inspector: box('#inspector-panel').width,
      dock: box('#assets-panel').height,
      canvas: document.getElementById('gpu-canvas').clientWidth,
      hierarchyHandle: handle('#hierarchy-panel .resize-right'),
      inspectorHandle: handle('#inspector-panel .resize-left'),
      dockHandle: handle('#assets-panel .resize-top'),
      cursor: getComputedStyle(document.querySelector('#hierarchy-panel .resize-right')).cursor,
      dockCursor: getComputedStyle(document.querySelector('#assets-panel .resize-top')).cursor,
    };
  });
const drag = async ([x, y], dx, dy) => {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x + (dx * i) / 8, y + (dy * i) / 8);
  await page.mouse.up();
  await sleep(150);
};
const unsized = await layout();
await drag(unsized.hierarchyHandle, 60, 0);
await drag(unsized.inspectorHandle, -50, 0);
await drag(unsized.dockHandle, 0, -40);
const resized = await layout();
await page.screenshot({ path: `${OUT}/ui-resized.png` });
check('panel edges resize the hierarchy, inspector and dock with resize cursors',
  Math.abs(resized.hierarchy - unsized.hierarchy - 60) <= 2 && Math.abs(resized.inspector - unsized.inspector - 50) <= 2 &&
    Math.abs(resized.dock - unsized.dock - 40) <= 2 && resized.canvas < unsized.canvas && unsized.cursor === 'ew-resize' && unsized.dockCursor === 'ns-resize',
  JSON.stringify({ unsized, resized }));
await page.mouse.click(...resized.hierarchyHandle, { clickCount: 2 });
await sleep(150);
const reset = await layout();
check('double-clicking an edge resets its panel', Math.abs(reset.hierarchy - unsized.hierarchy) <= 1 && Math.abs(reset.inspector - resized.inspector) <= 1, JSON.stringify(reset));
const scrolled = await state(() => {
  const h = document.getElementById('hierarchy');
  const rows = h.querySelectorAll('.tree-row');
  const last = rows[rows.length - 1];
  h.scrollTop = h.scrollHeight;
  const panel = h.getBoundingClientRect(), row = last?.getBoundingClientRect();
  return { overflows: h.scrollHeight > h.clientHeight, scrollTop: h.scrollTop, lastVisible: !!row && row.bottom <= panel.bottom + 1 && row.top >= panel.top };
});
check('a full hierarchy scrolls to its last object', scrolled.overflows && scrolled.scrollTop > 0 && scrolled.lastVisible, JSON.stringify(scrolled));
await state(() => (document.getElementById('hierarchy').scrollTop = 0));
// The Scripts tab: the script list, the side panel and the problems in it.
await state(() => window.editor.setView('scripts'));
await sleep(200);
const scriptLayout = () =>
  state(() => {
    const box = (sel) => document.querySelector(sel).getBoundingClientRect();
    const handle = (sel) => {
      const h = document.querySelector(sel).getBoundingClientRect();
      return [h.left + h.width / 2, h.top + h.height / 2];
    };
    return {
      list: box('.script-list-panel').width,
      info: box('.script-info').width,
      problems: box('.script-problems-pane').height,
      listHandle: handle('.script-list-panel .resize-right'),
      infoHandle: handle('.script-info > .resize-left'),
      problemsHandle: handle('.script-problems-pane .resize-bottom'),
      cursor: getComputedStyle(document.querySelector('.script-problems-pane .resize-bottom')).cursor,
      restScrolls: getComputedStyle(document.querySelector('.script-info-rest')).overflowY,
    };
  });
const scriptsBefore = await scriptLayout();
await drag(scriptsBefore.listHandle, 40, 0);
await drag(scriptsBefore.infoHandle, -40, 0);
await drag(scriptsBefore.problemsHandle, 0, 50);
const scriptsAfter = await scriptLayout();
await page.screenshot({ path: `${OUT}/ui-scripts-resized.png` });
check('the Scripts tab resizes its script list, side panel and problems',
  Math.abs(scriptsAfter.list - scriptsBefore.list - 40) <= 2 && Math.abs(scriptsAfter.info - scriptsBefore.info - 40) <= 2 &&
    Math.abs(scriptsAfter.problems - scriptsBefore.problems - 50) <= 2 && scriptsBefore.cursor === 'ns-resize' && scriptsBefore.restScrolls === 'auto',
  JSON.stringify({ scriptsBefore, scriptsAfter }));
await state(() => window.editor.setView('scene'));
await sleep(200);

// --- Assistant: sign in to an AI provider (a local stand-in for the providers' APIs: tests/ui/mockLLM.mjs), ask for
// changes, confirm a delete, undo, take a screenshot; Anthropic's thinking and OpenRouter's sign-in (PKCE) too.
{
  const mock = await startMockLLM(Number(process.env.MOCK_LLM_PORT ?? 5197));
  const inPanel = (sel) => `#assistant-panel ${sel}`;
  const screenOfPanel = () => state(() => (document.querySelector('#assistant-panel .assistant-signin') ? 'signin' : document.querySelector('#assistant-panel .assistant-account') ? 'account' : document.querySelector('#assistant-panel .assistant-chat') ? 'chat' : '?'));
  const clickText = (text) => page.evaluate((text) => [...document.querySelectorAll('#assistant-panel button')].find((b) => b.textContent.trim() === text)?.click(), text);
  const footers = () => state(() => document.querySelectorAll('#assistant-panel .msg-footer').length);
  const ask = async (text) => {
    const n = await footers();
    await page.click(inPanel('.assistant-input'));
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => !window.editor.assistant.isRunning && document.querySelectorAll('#assistant-panel .msg-footer').length > n, { timeout: 15000 }, n);
    await sleep(100);
  };
  const replies = () => state(() => [...document.querySelectorAll('#assistant-panel .msg-assistant:not(.discarded) .msg-text')].map((e) => e.textContent));

  const canvasBefore = await state(() => document.getElementById('gpu-canvas').clientWidth);
  await page.$eval('#gpu-canvas', (e) => e.focus());
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyI');
  await page.keyboard.up('Control');
  await sleep(200);
  const opened = await state(() => ({
    visible: window.editor.assistant.visible,
    button: document.querySelector('[data-action="assistant"]').classList.contains('active'),
    canvas: document.getElementById('gpu-canvas').clientWidth,
    play: (() => {
      const r = document.querySelector('[data-action="play"]').getBoundingClientRect();
      return r.right <= window.innerWidth;
    })(),
  }));
  check('Ctrl+I opens the assistant beside the inspector, on its sign-in screen', opened.visible && opened.button && opened.canvas < canvasBefore && (await screenOfPanel()) === 'signin', JSON.stringify(opened));
  check('the toolbar still shows Play', opened.play);
  await page.screenshot({ path: `${OUT}/ui-assistant-signin.png` });

  // A local, OpenAI-compatible server: no key.
  await page.click(inPanel('[data-provider="compatible"]'));
  await page.$eval(inPanel('.assistant-base'), (e, url) => (e.value = url), `${mock.url}/v1`);
  await page.click(inPanel('.assistant-form button[type="submit"]'));
  await page.waitForSelector(inPanel('.assistant-chat'), { timeout: 5000 });
  const models = await state(() => [...document.querySelectorAll('#assistant-panel .assistant-model option')].map((o) => o.value));
  check("connecting lists the server's chat models", JSON.stringify(models) === '["mock-model"]', JSON.stringify(models));

  await ask('make a red sphere');
  const made = await state(() => {
    const o = window.engine.scene.findByName('AI Sphere');
    return {
      color: o?.material?.baseColor.join(),
      mesh: o?.mesh?.ref?.primitive,
      selected: window.editor.selected?.name,
      done: document.querySelector('#assistant-panel .msg-tool')?.classList.contains('done'),
      label: document.querySelector('#assistant-panel .msg-tool .tool-label')?.textContent,
      bold: !!document.querySelector('#assistant-panel .msg-assistant strong'),
      footer: document.querySelector('#assistant-panel .msg-footer')?.textContent,
    };
  });
  const said = await replies();
  check("the model's tool call creates the object and selects it; its card sits between the replies",
    made.mesh === 'sphere' && made.color === '1,0,0,1' && made.selected === 'AI Sphere' && made.done && made.label === 'create_object · AI Sphere' &&
      made.bold && said[0] === 'Adding a red sphere.' && said[1]?.startsWith('Done: '),
    JSON.stringify({ made, said }));
  // Two requests (the tool call, then the answer) of 1200 tokens in and 40 out each.
  check("the reply's footer counts tokens and offers to undo its change", made.footer.startsWith('mock-model · 2.4k in · 80 out') && made.footer.includes('Undo 1 change'), made.footer);
  const firstAsk = mock.state.requests.find((r) => r.path === '/v1/chat/completions').body;
  const context = firstAsk.messages[1].content;
  check("each message carries what the editor shows; the tools come from the engine's metadata",
    context.startsWith('[Editor: scene "') && context.endsWith('make a red sphere') && firstAsk.tools.some((t) => t.function.name === 'set_material' && 'roughness' in t.function.parameters.properties),
    context);
  await page.screenshot({ path: `${OUT}/ui-assistant-chat.png` });

  // One undo step per tool call, in the editor's own history.
  await page.click(inPanel('.msg-footer .btn'));
  await sleep(100);
  check('"Undo 1 change" takes the object away', await state(() => !window.engine.scene.findByName('AI Sphere')));
  await page.$eval('#gpu-canvas', (e) => e.focus());
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await sleep(100);
  check('Ctrl+Shift+Z brings it back', await state(() => !!window.engine.scene.findByName('AI Sphere')));

  // Deleting asks first: denied, then allowed.
  const askToDelete = async (button) => {
    const n = await footers();
    await page.click(inPanel('.assistant-input'));
    await page.keyboard.type('delete it');
    await page.keyboard.press('Enter');
    await page.waitForSelector(inPanel('.assistant-confirm'), { timeout: 10000 });
    const question = await page.$eval(inPanel('.assistant-confirm p'), (e) => e.textContent);
    await page.click(inPanel(`.assistant-confirm ${button}`));
    await page.waitForFunction((n) => !window.editor.assistant.isRunning && document.querySelectorAll('#assistant-panel .msg-footer').length > n, { timeout: 15000 }, n);
    return question;
  };
  const question = await askToDelete('.btn:not(.btn-primary)');
  check('a delete waits for the user: denied, nothing is deleted', question === 'Delete "AI Sphere"?' && (await state(() => !!window.engine.scene.findByName('AI Sphere'))) &&
    (await state(() => document.querySelectorAll('#assistant-panel .msg-tool.failed').length)) === 1, question);
  await askToDelete('.btn-primary');
  check('allowed, it is deleted', await state(() => !window.engine.scene.findByName('AI Sphere')));
  await state(() => window.editor.undo());
  check('and undo brings it back', await state(() => !!window.engine.scene.findByName('AI Sphere')));
  await state(() => window.editor.undo());

  // The Scripts tab keeps the assistant beside the code.
  await state(() => window.editor.setView('scripts'));
  await sleep(150);
  const beside = await state(() => {
    const code = document.getElementById('scripts-view').getBoundingClientRect();
    const panel = document.getElementById('assistant-panel').getBoundingClientRect();
    return { visible: panel.width > 200, apart: code.right <= panel.left + 1 };
  });
  check('in the Scripts tab the assistant stays beside the code', beside.visible && beside.apart, JSON.stringify(beside));
  await state(() => window.editor.setView('scene'));
  await sleep(150);

  // The account screen; then Anthropic through the base URL a proxy would use.
  await page.click(inPanel('.assistant-chip'));
  await sleep(100);
  const account = await page.$eval(inPanel('.assistant-account'), (e) => e.textContent);
  check('the account screen says where it is signed in', account.includes('Signed in to Local or compatible server') && account.includes(`${mock.url}/v1`), account);
  await clickText('Use another provider…');
  await page.click(inPanel('[data-provider="anthropic"]'));
  await page.$eval(inPanel('.assistant-key'), (e) => (e.value = 'sk-ant-mock'));
  await page.$eval(inPanel('.assistant-base'), (e, url) => (e.value = url), `${mock.url}/anthropic`);
  await page.click(inPanel('.assistant-form button[type="submit"]'));
  await page.waitForSelector(inPanel('.assistant-chat'), { timeout: 5000 });
  await ask('add a red cube');
  const claude = await state(() => ({
    cube: window.engine.scene.findByName('Claude Cube')?.material?.baseColor.join(),
    thinking: [...document.querySelectorAll('#assistant-panel .msg-thinking-text')].map((e) => e.textContent),
  }));
  const sent = mock.state.requests.find((r) => r.path === '/anthropic/v1/messages');
  check('Anthropic: thinking streams in, the tool call runs', claude.cube === '1,0,0,1' && claude.thinking.includes('A cube, red, near the middle.'), JSON.stringify(claude));
  check('Anthropic: the request is the one a browser may send, with the key and the CORS opt-in', sent.headers['x-api-key'] === 'sk-ant-mock' &&
    sent.headers['anthropic-dangerous-direct-browser-access'] === 'true' && sent.headers['anthropic-version'] === '2023-06-01' && sent.body.stream === true &&
    sent.body.thinking?.type === 'adaptive' && sent.body.system.startsWith('You are the assistant built into the Messier editor'));
  check('Anthropic: the reply goes back with its thinking signature', mock.state.replayedSignature);
  await ask('take a look');
  check('the screenshot tool shows the model the view', mock.state.sawImage && (await state(() => !!document.querySelector('#assistant-panel .tool-image'))));
  await page.screenshot({ path: `${OUT}/ui-assistant-claude.png` });
  await state(() => window.editor.undo());
  check('undo takes the cube away again', await state(() => !window.engine.scene.findByName('Claude Cube')));

  // OpenRouter: its sign-in page (here the stand-in's) sends back a code; the editor trades it for a key (PKCE).
  await page.click(inPanel('.assistant-chip'));
  await sleep(100);
  await clickText('Use another provider…');
  await page.click(inPanel('[data-provider="openrouter"]'));
  await page.evaluate((url) => {
    document.querySelector('#assistant-panel .assistant-advanced').open = true;
    document.querySelector('#assistant-panel .assistant-base').value = url;
  }, `${mock.url}/openrouter/api/v1`);
  await page.click(inPanel('.assistant-oauth'));
  await page.waitForSelector(inPanel('.assistant-chat'), { timeout: 15000 }).catch(() => {});
  const stored = await state(() => JSON.parse(localStorage.getItem('messier.assistant.accounts') ?? '[]').find((a) => a.provider === 'openrouter')?.key);
  check('OpenRouter: signing in on its page gives the editor a key (the verifier matched)', mock.state.pkceOk && stored === 'sk-or-v1-mockkey', String(stored));
  await ask('hello');
  const chatted = mock.state.requests.filter((r) => r.path === '/openrouter/api/v1/chat/completions').at(-1);
  check('OpenRouter: chatting with that key', (await replies()).at(-1) === 'Hello from the mock.' && chatted?.headers.authorization === 'Bearer sk-or-v1-mockkey' && chatted.headers['x-title'] === 'Messier');

  await page.click(inPanel('.panel-title button[aria-label="Close the assistant"]'));
  await sleep(150);
  const closed = await state(() => ({ visible: window.editor.assistant.visible, canvas: document.getElementById('gpu-canvas').clientWidth }));
  check('closing gives the viewport its width back', !closed.visible && closed.canvas === canvasBefore, JSON.stringify(closed));
  await mock.close();
}

// --- Projects: autosave survives a reload, scenes, Save (download fallback) and Open
page.on('dialog', (d) => void d.accept()); // "Discard unsaved changes?"
await state(() => {
  window.engine.scene.findByName('Torus').transform.position[0] = 7.25;
});
await sleep(1500);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForFunction(() => window.editor?.project.sceneId && window.engine.scene.findByName('Torus'), { timeout: 15000 });
await sleep(300);
const restored = await state(() => {
  const { engine, editor } = window;
  let lanternMeshes = 0;
  engine.scene.findByName('Lantern')?.traverse((o) => void (o.mesh && lanternMeshes++));
  return {
    x: engine.scene.findByName('Torus').transform.position[0], lanternMeshes, scripts: engine.scene.scripts.scripts.map((s) => s.name).join(),
    name: editor.project.project.name, actions: editor.project.project.input.actions.map((a) => a.name).join(),
  };
});
check('autosave restores after reload', restored.x === 7.25 && restored.lanternMeshes === 4 && restored.scripts === `${DEMO_SCRIPTS},EmptyScript,Walker,MouseProbe,PadProbe` && restored.name === 'Demo' && restored.actions === 'jump', JSON.stringify(restored));
await page.screenshot({ path: `${OUT}/ui-restored.png` });

const firstScene = await state(() => window.editor.project.sceneId);
// An undo step in this scene, to find again after visiting the others.
const torusY = await state(() => {
  const torus = window.engine.scene.findByName('Torus');
  const y = torus.transform.position[1];
  window.editor.beginTransformEdit(torus);
  torus.transform.position[1] = y + 2;
  window.editor.commitTransformEdit(torus);
  return y;
});
await page.click('.file-menu summary');
await page.click('[data-action="new-scene"]');
await sleep(300);
const fresh = await state(() => ({
  options: document.querySelectorAll('.scene-select option').length,
  objects: window.engine.scene.root.children.map((o) => o.name).join(),
  canUndo: window.editor.history.canUndo,
}));
check('new scene', fresh.options === 7 && fresh.objects === 'Sun,Main Camera' && !fresh.canUndo, JSON.stringify(fresh));

// --- The Gem Rush demo game plays in the editor: keys roll the ball, gems spawn, no script errors
const gemRush = await state(() => window.editor.project.project.scenes.find((s) => s.name === 'Gem Rush')?.id);
await page.select('.scene-select', gemRush);
await sleep(300);
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.press('KeyP');
// W only reaches the game once Play runs (before, it's the editor's Move shortcut). Held until the ball has rolled
// forward; then the spawner, which adds a gem every second of game time, has had time for one.
await waitFor(() => window.engine.playing && window.engine.scene.findByName('Player'), 5000);
await page.keyboard.down('KeyW');
await waitFor(() => window.engine.scene.findByName('Player').transform.position[2] < 4.5, 5000);
await page.keyboard.up('KeyW');
await waitFor(() => window.engine.scene.getGroup('gems').length > 0, 5000);
const gameNames = DEMO_SCRIPTS.split(',').slice(3);
const game = await page.evaluate((names) => ({
  playing: window.engine.playing,
  gems: window.engine.scene.getGroup('gems').length,
  z: window.engine.scene.findByName('Player').transform.position[2],
  errors: window.engine.scene.scripts.scripts.filter((s) => names.includes(s.name)).flatMap((s) => s.diagnostics.map((d) => `${s.name}:${d.line} ${d.message}`)),
}), gameNames);
await page.screenshot({ path: `${OUT}/ui-gem-rush.png` });
await page.keyboard.press('Escape');
await sleep(200);
check('Gem Rush plays', game.playing && game.gems > 0 && game.z < 4.5 && game.errors.length === 0, JSON.stringify(game));

// --- The showcase games play too. Look at their screenshots after changing them.
const sceneId = (name) => page.evaluate((n) => window.editor.project.project.scenes.find((s) => s.name === n)?.id, name);
const scriptErrors = () => page.evaluate((names) => window.engine.scene.scripts.scripts.filter((s) => names.includes(s.name))
  .flatMap((s) => s.diagnostics.map((d) => `${s.name}:${d.line} ${d.message}`)), gameNames);
for (const [name, object, key] of [['Neon Run', 'Ship', 'KeyD'], ['Topple', 'Turret', 'Space'], ['Starfall', 'Ship', 'Space']]) {
  await page.select('.scene-select', await sceneId(name));
  await sleep(300);
  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.press('KeyP');
  await sleep(600);
  await page.keyboard.down(key);
  await sleep(900);
  await page.keyboard.up(key);
  await sleep(1200);
  const played = await page.evaluate((o) => ({
    playing: window.engine.playing, found: !!window.engine.scene.findByName(o), camera: window.engine.viewObject?.name, sounds: window.audio.activeVoices,
  }), object);
  const errors = await scriptErrors();
  await page.screenshot({ path: `${OUT}/ui-${name.toLowerCase().replace(' ', '-')}.png` });
  await page.keyboard.press('Escape');
  await sleep(200);
  check(`${name} plays`, played.playing && played.found && !!played.camera && errors.length === 0, JSON.stringify({ played, errors }));
}
check('Stop silences the game', (await state(() => window.audio.activeVoices)) === 0);

// The Arcade menu starts the chosen game through sceneManager, and Backspace in a game comes back.
await page.select('.scene-select', await sceneId('Arcade'));
await sleep(300);
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.press('KeyP');
await sleep(500);
await page.keyboard.press('ArrowRight');
await sleep(1200);
await page.screenshot({ path: `${OUT}/ui-arcade.png` });
const menu = await state(() => window.engine.scene.findByName('Status')?.components.find((c) => 'text' in c)?.text);
await page.keyboard.press('Enter');
await page.waitForFunction(() => window.engine.scene.findByName('Turret'), { timeout: 5000 }).catch(() => {});
const launched = await state(() => ({ playing: window.engine.playing, topple: !!window.engine.scene.findByName('Turret') }));
await page.keyboard.press('Backspace');
await page.waitForFunction(() => window.engine.scene.findByName('Stands'), { timeout: 5000 }).catch(() => {});
await sleep(300);
const back = await state(() => ({ playing: window.engine.playing, arcade: !!window.engine.scene.findByName('Stands') }));
const arcadeErrors = await scriptErrors();
await page.keyboard.press('Escape');
await sleep(200);
check('Arcade starts the chosen game', menu === 'Enter: play Topple' && launched.playing && launched.topple, JSON.stringify({ menu, launched }));
check('Backspace returns to the Arcade', back.playing && back.arcade && arcadeErrors.length === 0, JSON.stringify({ back, arcadeErrors }));
check('Stop returns to the edited scene', (await state(() => !window.engine.playing && window.editor.project.currentScene.name)) === 'Arcade');
await page.select('.scene-select', firstScene);
await sleep(300);
check('switch back to first scene', (await state(() => window.engine.scene.findByName('Torus')?.transform.position[0])) === 7.25);
const keptUndo = await state(() => {
  const torus = () => window.engine.scene.findByName('Torus');
  const out = { canUndo: window.editor.history.canUndo, before: torus().transform.position[1] };
  window.editor.history.undo();
  out.undone = torus().transform.position[1];
  return out;
});
check('a scene keeps its undo history across scene switches', keptUndo.canUndo && Math.abs(keptUndo.before - torusY - 2) < 1e-4 && Math.abs(keptUndo.undone - torusY) < 1e-4, JSON.stringify({ torusY, keptUndo }));

// --- Sound files import as project assets, with an object playing them
{
  const rate = 8000, n = 800;
  const wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + n * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 12000), 44 + i * 2);
  const file = `${OUT}/beep.wav`;
  writeFileSync(file, wav);
  const input = await page.$('#import-input');
  await input.uploadFile(file);
  await page.waitForFunction(() => window.engine.scene.findByName('beep'), { timeout: 5000 }).catch(() => {});
  await sleep(200);
  const imported = await state(() => {
    const obj = window.engine.scene.findByName('beep');
    const src = obj?.components.find((c) => 'playOnStart' in c);
    return {
      duration: src?.clip?.duration,
      ref: src?.clip?.ref,
      assets: window.editor.project.audioAssets().map((a) => a.name),
      selected: window.editor.selected?.name,
    };
  });
  check('import a sound file', Math.abs(imported.duration - 0.1) < 0.01 && imported.ref?.asset && imported.assets.join() === 'beep' && imported.selected === 'beep',
    JSON.stringify(imported));
  await page.click('.audio-preview');
  await sleep(50);
  check('inspector previews the sound', (await state(() => window.audio.activeVoices)) > 0);
  await page.select('.audio-clip', 'synth:laser');
  await sleep(50);
  check('clip picker switches to a synthesized sound', (await state(() => window.engine.scene.findByName('beep').components.find((c) => 'playOnStart' in c).clip.sfx?.wave)) === 'saw');
  await page.click('.audio-vary');
  await sleep(50);
  check('Vary makes a variation', (await state(() => window.engine.scene.findByName('beep').components.find((c) => 'playOnStart' in c).clip.sfx?.frequency)) !== 1500);
  await page.screenshot({ path: `${OUT}/ui-audio.png` });
  // Back to the imported file, so the saved project below carries it.
  await page.select('.audio-clip', `asset:${imported.ref.asset}`);
  await sleep(50);
}

// --- Post processing: TAA from the inspector, with bloom; the editor keeps drawing its helpers over it
{
  await state(() => window.editor.select(null));
  await sleep(100);
  await page.select('.post-antialiasing', 'taa');
  await state(() => (window.engine.scene.post.bloom = 1));
  await sleep(500);
  const post = await state(() => ({ ...window.engine.scene.post }));
  await page.screenshot({ path: `${OUT}/ui-taa.png` });
  check('inspector switches the scene to TAA, with bloom', post.antialiasing === 'taa' && post.bloom === 1, JSON.stringify(post));
  await page.select('.post-antialiasing', 'msaa');
  await state(() => (window.engine.scene.post.bloom = 0.35));
  await sleep(100);
}

// --- Level of detail from the inspector: the sphere's chain is built and shown, and undo turns it off again
{
  await state(() => window.editor.select(window.engine.scene.findByName('Gold Sphere')));
  await sleep(200);
  await page.click('.object-lod');
  await sleep(200);
  const on = await state(() => ({
    lod: window.engine.scene.findByName('Gold Sphere').components.find((c) => 'castShadows' in c && 'mesh' in c).lod,
    hint: [...document.querySelectorAll('#inspector .hint')].map((h) => h.textContent).find((t) => t.includes('levels of detail')) ?? '',
  }));
  const label = await state(() => window.editor.history.undo()?.label ?? null);
  const off = await state(() => window.engine.scene.findByName('Gold Sphere').components.find((c) => 'castShadows' in c && 'mesh' in c).lod);
  check('the inspector turns a mesh\'s levels of detail on (showing the chain), and undo turns them off', on.lod === true && /levels of detail \d+/.test(on.hint) && off === false && /level of detail/.test(label ?? ''),
    JSON.stringify({ on, label, off }));
  await state(() => window.editor.select(null));
}

// --- LOD Group from the inspector's Add menu: the children become levels, the section shows the level drawn now
{
  await state(() => window.editor.select(window.engine.scene.findByName('Pillars')));
  await sleep(200);
  await page.select('#inspector .add-behaviour', 'lod-group');
  await sleep(300);
  const lod = await state(() => ({
    has: !!window.engine.scene.findByName('Pillars').components.find((c) => 'levels' in c && 'cull' in c),
    now: document.querySelector('#inspector .lod-group-now')?.textContent ?? '',
    rows: [...document.querySelectorAll('#inspector .section')].find((x) => x.textContent.includes('LOD Group'))?.querySelectorAll('.row').length ?? 0,
  }));
  const label = await state(() => window.editor.history.undo()?.label ?? null);
  const gone = await state(() => !window.engine.scene.findByName('Pillars').components.some((c) => 'levels' in c && 'cull' in c));
  check('Add → LOD Group: the section lists the levels and the one drawn now, and undo removes it', lod.has && /^Now: level \d/.test(lod.now) && lod.rows >= 3 && /LOD group/.test(label ?? '') && gone,
    JSON.stringify({ lod, label, gone }));
  await state(() => window.editor.select(null));
}

// --- Fog from the inspector: the scene fades into it, and it's one undo step
{
  await state(() => window.editor.select(null));
  await sleep(100);
  const undone = await state(() => {
    const input = document.querySelector('.fog-density');
    input.value = '0.03';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return null;
  });
  await sleep(300);
  const density = await state(() => window.engine.scene.fog.density);
  await page.screenshot({ path: `${OUT}/ui-fog.png` });
  const label = await state(() => window.editor.history.undo()?.label ?? null);
  const after = await state(() => window.engine.scene.fog.density);
  check('the inspector sets the scene\'s fog, and undo takes it back', undone === null && density === 0.03 && after === 0 && /fog/.test(label ?? ''), JSON.stringify({ density, label, after }));
}

// --- Sky: a gradient from the inspector, then a dropped 2:1 image becomes the sky (and saves with the project)
{
  await state(() => window.editor.select(null));
  await sleep(100);
  await page.select('.sky-mode', 'gradient');
  await sleep(300);
  const gradient = await state(() => ({ mode: window.engine.scene.sky.mode, rows: document.querySelectorAll('#inspector .section').length }));
  await page.screenshot({ path: `${OUT}/ui-sky-gradient.png` });
  check('inspector switches the sky to a gradient', gradient.mode === 'gradient', JSON.stringify(gradient));
  // A panorama made in the page: blue above the horizon, warm below, a bright band at the horizon.
  await state(async () => {
    const c = new OffscreenCanvas(256, 128);
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0, '#1d4fb8');
    grad.addColorStop(0.48, '#f2c48a');
    grad.addColorStop(0.52, '#7a5a3a');
    grad.addColorStop(1, '#2a2018');
    g.fillStyle = grad;
    g.fillRect(0, 0, 256, 128);
    const blob = await c.convertToBlob({ type: 'image/png' });
    await window.editor.importFiles([new File([blob], 'sunset.png', { type: 'image/png' })]);
  });
  await sleep(400);
  const imageSky = await state(() => ({
    mode: window.engine.scene.sky.mode,
    name: window.engine.scene.sky.texture?.name,
    asset: window.engine.scene.sky.texture?.ref?.asset,
    shown: document.querySelector('.sky-image-name')?.textContent,
  }));
  await page.screenshot({ path: `${OUT}/ui-sky-image.png` });
  check('a dropped panorama becomes the sky', imageSky.mode === 'image' && imageSky.name === 'sunset' && !!imageSky.asset && imageSky.shown === 'sunset',
    JSON.stringify(imageSky));
  // Shortcuts are off while a select has focus.
  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  await sleep(100);
  check('undo restores the previous sky', (await state(() => window.engine.scene.sky.mode)) === 'gradient');
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await sleep(100);
}

// --- Project folders. Headless Chromium has no folder picker, so the picker hands out a folder in the origin-private
// file system: a real FileSystemDirectoryHandle. window.__fs reads and writes it the way a file manager or VS Code would.
await state(async () => {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('ui-project', { recursive: true }).catch(() => {});
  const dir = await root.getDirectoryHandle('ui-project', { create: true });
  window.showDirectoryPicker = async () => dir;
  const at = async (path, create) => {
    const parts = path.split('/').filter(Boolean);
    let d = dir;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create });
    return [d, parts.at(-1)];
  };
  window.__fs = {
    async write(path, data) {
      const [d, name] = await at(path, true);
      const w = await (await d.getFileHandle(name, { create: true })).createWritable();
      await w.write(data);
      await w.close();
    },
    async remove(path) {
      const [d, name] = await at(path, false);
      await d.removeEntry(name);
    },
    async text(path) {
      const [d, name] = await at(path, false);
      return (await (await d.getFileHandle(name)).getFile()).text();
    },
    async list(path) {
      const [d] = await at(`${path}/x`, false);
      const out = [];
      for await (const [n] of d.entries()) out.push(n);
      return out.sort();
    },
    async png(w, h, color) {
      const c = new OffscreenCanvas(w, h);
      const g = c.getContext('2d');
      g.fillStyle = color;
      g.fillRect(0, 0, w, h);
      return c.convertToBlob({ type: 'image/png' });
    },
  };
});
const until = (fn, arg) => page.waitForFunction(fn, { timeout: 6000 }, arg).catch(() => {});

// Save during Play: stops Play first and saves the edit-time scene. A project kept in the browser is saved to a folder.
const rotBefore = await state(() => [...window.engine.scene.findByName('Spinning Cube').transform.rotation]);
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.press('KeyP');
await sleep(400);
await page.keyboard.down('Control');
await page.keyboard.press('KeyS');
await page.keyboard.up('Control');
await until(() => window.editor.project.folderName === 'ui-project');
const saved = await state(async () => {
  const { editor, engine } = window;
  const main = JSON.parse(await window.__fs.text('scenes/Main.messier'));
  return {
    folder: editor.project.folderName,
    playing: engine.playing,
    dirty: editor.project.dirty,
    scenes: (await window.__fs.list('scenes')).length,
    // The script types (.messier/, tsconfig.json) follow a moment later; checked below.
    top: (await window.__fs.list('')).filter((n) => !n.startsWith('.') && n !== 'tsconfig.json'),
    scene: editor.project.sceneId,
    rot: main.objects.find((o) => o.name === 'Spinning Cube').rotation,
  };
});
// The dev server builds messier.d.ts on the first request, which takes a moment.
await until(async () => (await window.__fs.text('tsconfig.json').catch(() => '')) !== '');
const typeFiles = await state(async () => {
  const types = await window.__fs.text('.messier/messier.d.ts').catch(() => '');
  return { types: types.includes('declare module "messier"'), tsconfig: (await window.__fs.text('tsconfig.json').catch(() => '')).includes('messier.d.ts') };
});
check('a saved project folder gets the script types for code editors', typeFiles.types && typeFiles.tsconfig, JSON.stringify(typeFiles));
check('Ctrl+S during Play stops and saves to a project folder', saved.folder === 'ui-project' && !saved.playing && !saved.dirty && saved.scenes === 7 &&
  saved.top.join() === 'assets,project.json,scenes,scripts' && saved.scene === 'scenes/Main.messier' && saved.rot.every((v, i) => Math.abs(v - rotBefore[i]) < 1e-6),
  JSON.stringify(saved));

// --- The editor bridge: `messier mcp` announces itself in the open folder's .messier/bridge.json and the editor connects.
// The server runs here; the folder it serves is a stand-in, since the editor's folder lives in the browser.
{
  const bridgeDir = mkdtempSync(join(tmpdir(), 'messier-ui-bridge-'));
  const bridge = await startBridge({ dir: bridgeDir, version: 'test' });
  const announcement = readFileSync(join(bridgeDir, '.messier/bridge.json'), 'utf8');
  await page.evaluate((text) => window.__fs.write('.messier/bridge.json', text), announcement);
  const deadline = Date.now() + 8000;
  while (!bridge.link.editor && Date.now() < deadline) await sleep(100);
  const attached = bridge.link.editor;
  check('the editor connects to messier mcp through the folder', attached?.folder === 'ui-project' && attached?.scene?.name === 'Main' && attached.scenes.length === 7, JSON.stringify(attached));

  const y = await state(() => window.engine.scene.findByName('Torus').transform.position[1]);
  const moved = await bridge.link.request({ type: 'call', tool: 'set_transform', input: { object: 'Torus', position: [7.25, y + 3, 0] }, client: 'Claude Code' });
  const live = await state(() => window.engine.scene.findByName('Torus').transform.position[1]);
  await page.evaluate(() => { document.querySelector('.bridge-menu').open = true; });
  await sleep(100);
  const chip = await state(() => ({ shown: !document.querySelector('.bridge-menu').hidden, text: document.querySelector('.bridge-chip').title, calls: [...document.querySelectorAll('.bridge-call')].map((e) => e.textContent) }));
  await page.screenshot({ path: `${OUT}/ui-bridge.png` });
  await page.evaluate(() => { document.querySelector('.bridge-menu').open = false; });
  check('a call from the agent changes the open scene at once', !moved.isError && Math.abs(live - y - 3) < 1e-4, JSON.stringify({ moved, y, live }));
  // Only the undo history keeps the step: the bridge's agent must not hold on to every change for the session.
  const kept = await state(() => window.editor.bridge.agent.commands.length);
  check('the bridge keeps no changes of its own', kept === 0, JSON.stringify({ kept }));
  check('the toolbar shows who is connected and what it did', chip.shown && chip.text === 'Claude Code is connected through messier mcp' && chip.calls[0] === 'set transform Torus', JSON.stringify(chip));
  const undone = await state(() => {
    const cmd = window.editor.history.undo();
    return { label: cmd?.label, y: window.engine.scene.findByName('Torus').transform.position[1] };
  });
  check('it is an undo step named after the agent', undone.label === 'Claude Code: set transform Torus' && Math.abs(undone.y - y) < 1e-4, JSON.stringify(undone));

  const flushed = await bridge.link.request({ type: 'flush' });
  check('a flush writes what the editor has', flushed.text === 'written', JSON.stringify(flushed));

  // Animation tools run in the editor too: a new .anim clip on the Torus, keyed, each call one undo step.
  const made = await bridge.link.request({ type: 'call', tool: 'create_animation_clip', input: { name: 'Spin', object: 'Torus' }, client: 'Claude Code' });
  const keyed = await bridge.link.request({
    type: 'call', tool: 'set_animation_keys', client: 'Claude Code',
    input: { clip: 'Spin', path: '', property: 'rotation', keys: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [0, 180, 0] }] },
  });
  const anim = await state(() => {
    const animator = window.engine.scene.findByName('Torus').components.find((c) => Array.isArray(c.clips));
    const clip = animator?.clips.find((c) => c.name === 'Spin');
    return { asset: window.editor.project.project.assets.some((a) => a.path === 'Spin.anim'), channels: clip?.channels.length };
  });
  check('the agent makes and keys a clip in the editor', !made.isError && !keyed.isError && anim.asset && anim.channels === 1, JSON.stringify({ made, keyed, anim }));
  const rotBefore = await state(() => [...window.engine.scene.findByName('Torus').transform.rotation]);
  const shot = await state(async () => {
    const tool = window.editor.bridge.agent.tools(true).find((t) => t.name === 'screenshot');
    const out = await tool.run({ pose: { object: 'Torus', clip: 'Spin', time: 0.5 } });
    return { text: out.text, isError: !!out.isError, image: !!out.image, rotation: [...window.engine.scene.findByName('Torus').transform.rotation] };
  });
  check('a screenshot can pose the clip and leaves the scene as it was', !shot.isError && shot.image && shot.text.includes('posed as Spin') && shot.rotation.every((v, i) => Math.abs(v - rotBefore[i]) < 1e-6), JSON.stringify({ shot, rotBefore }));
  const undoneKeys = await state(() => {
    const label = window.editor.history.undo()?.label;
    const animator = window.engine.scene.findByName('Torus').components.find((c) => Array.isArray(c.clips));
    return { label, channels: animator?.clips.find((c) => c.name === 'Spin')?.channels.length };
  });
  check('undo takes the keys back', undoneKeys.label === 'Claude Code: set animation keys Spin' && undoneKeys.channels === 0, JSON.stringify(undoneKeys));
  const undoneClip = await state(() => {
    const label = window.editor.history.undo()?.label;
    return { label, animator: window.engine.scene.findByName('Torus').components.some((c) => Array.isArray(c.clips)) };
  });
  check('and then the clip on the Torus', undoneClip.label === 'Claude Code: create animation clip Torus' && !undoneClip.animator, JSON.stringify(undoneClip));

  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.press('KeyP');
  await sleep(300);
  const duringPlay = await bridge.link.request({ type: 'call', tool: 'set_transform', input: { object: 'Torus', position: [0, 0, 0] }, client: 'Claude Code' });
  const playState = bridge.link.editor?.playing;
  await page.keyboard.press('Escape');
  await sleep(300);
  check('changes are refused during Play, and the server knows it is playing', duringPlay.isError && duringPlay.text.includes('Play') && playState === true, JSON.stringify({ duringPlay, playState }));

  await page.click('.bridge-chip');
  await page.click('.bridge-menu .menu-items button');
  const gone = Date.now() + 3000;
  while (bridge.link.editor && Date.now() < gone) await sleep(50);
  await sleep(2500); // a discovery round: a disconnected server isn't joined again
  const after = await state(() => ({ connected: window.editor.bridge.connected, chip: !document.querySelector('.bridge-menu').hidden }));
  check('Disconnect lets go and stays disconnected', !bridge.link.editor && !after.connected && !after.chip, JSON.stringify(after));
  bridge.close();
  rmSync(bridgeDir, { recursive: true, force: true });
}

// A tool deleting the open scene's file (rebuilding the folder, say) isn't undone by the next autosave: the file stays
// gone until the scene is edited.
await until(() => !window.editor.project.dirty);
await state(() => window.__fs.remove('scenes/Main.messier'));
await sleep(3000);
const openSceneGone = await state(async () => ({
  file: await window.__fs.text('scenes/Main.messier').then(() => true, () => false),
  open: window.editor.project.currentScene?.name,
  notice: [...document.querySelectorAll('.toast')].map((t) => t.textContent).find((t) => t.includes('deleted outside')) ?? null,
}));
check('the open scene\'s file deleted outside stays deleted', !openSceneGone.file && openSceneGone.open === 'Main' && String(openSceneGone.notice).includes('written again only if you change it'), JSON.stringify(openSceneGone));
await state(() => {
  const torus = window.engine.scene.findByName('Torus');
  torus.transform.position = [torus.transform.position[0], torus.transform.position[1] + 0.5, torus.transform.position[2]];
});
await until(async () => window.__fs.text('scenes/Main.messier').then(() => true, () => false));
check('and comes back once the scene changes', await state(() => window.__fs.text('scenes/Main.messier').then((t) => t.includes('Torus'), () => false)));

// Files put into assets/ from outside show up and load; a changed file reloads where it's used.
await state(async () => window.__fs.write('assets/painted.png', await window.__fs.png(32, 16, '#e04040')));
await until(() => window.editor.project.assets.some((a) => a.path === 'painted.png') && document.querySelector('.asset-row[title^="assets/painted.png"]'));
const painted = await state(() => {
  const a = window.editor.project.assets.find((x) => x.path === 'painted.png');
  const tex = a && window.editor.project.texture(a.id);
  if (tex) window.editor.setTexture(window.engine.scene.findByName('Crate 1'), tex);
  return { id: a?.id, width: tex?.source.width, row: !!document.querySelector('.asset-row[title^="assets/painted.png"]') };
});
check('an image added to assets/ appears and loads', !!painted.id && painted.width === 32 && painted.row, JSON.stringify(painted));
await state(async () => window.__fs.write('assets/painted.png', await window.__fs.png(64, 32, '#40e040')));
await until(() => window.engine.scene.findByName('Crate 1').material.baseColorTexture?.source.width === 64);
const repainted = await state(() => ({
  width: window.engine.scene.findByName('Crate 1').material.baseColorTexture?.source.width,
  sameId: window.editor.project.assets.find((x) => x.path === 'painted.png')?.id,
}));
check('a changed image reloads on the objects using it', repainted.width === 64 && repainted.sameId === painted.id, JSON.stringify(repainted));

// A model with its .mtl, copied in from outside, then dragged from the Assets panel into the viewport.
await state(async () => {
  for (const f of ['icosahedron.obj', 'icosahedron.mtl']) await window.__fs.write(`assets/gem/${f}`, await (await fetch(`models/${f}`)).blob());
});
// Folder sync can see the .obj before the .mtl: wait for both, and for the model to load.
await until(() => {
  const a = window.editor.project.assets.find((x) => x.path === 'gem/icosahedron.obj');
  return a && a.files.length === 2 && window.editor.project.prefabs.model(a.id);
});
const dropped = await state(() => {
  const asset = window.editor.project.assets.find((a) => a.path === 'gem/icosahedron.obj');
  const canvas = document.getElementById('gpu-canvas');
  const r = canvas.getBoundingClientRect();
  const before = window.engine.scene.rootObjects.length;
  const dt = new DataTransfer();
  dt.setData('application/x-messier-asset', asset.id);
  canvas.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, clientX: r.left + r.width * 0.3, clientY: r.top + r.height * 0.8, bubbles: true, cancelable: true }));
  return {
    companions: asset.files.map((f) => f.name).join(),
    added: window.engine.scene.rootObjects.length - before,
    selected: window.editor.selected?.name,
    meshes: window.editor.selected ? window.editor.selected.children.filter((c) => c.mesh).length : 0,
  };
});
await sleep(200);
await page.screenshot({ path: `${OUT}/ui-assets.png` });
check('a model added to assets/ can be dragged into the scene', dropped.companions === 'icosahedron.obj,icosahedron.mtl' && dropped.added === 1 &&
  dropped.selected === 'icosahedron' && dropped.meshes > 0, JSON.stringify(dropped));

// Scripts are files: edited on disk they hot-swap; made in the editor they're written.
await state(() => window.__fs.write('scripts/Hover.ts', "import { Script } from 'messier';\nexport default class Hover extends Script {\n  size = 9;\n}\n"));
await until(() => window.engine.scene.scripts.get('Hover')?.defaults.size === 9);
await state(() => window.editor.createScript('FromEditor'));
await until(async () => (await window.__fs.list('scripts')).includes('FromEditor.ts'));
const scriptSync = await state(async () => ({
  hover: window.engine.scene.scripts.get('Hover')?.defaults.size,
  written: (await window.__fs.list('scripts')).includes('FromEditor.ts'),
}));
check('scripts sync with their files both ways', scriptSync.hover === 9 && scriptSync.written, JSON.stringify(scriptSync));
// Prefabs: an object dragged from the hierarchy onto the Assets panel becomes a prefab file; Apply in the inspector
// updates every instance, undo puts it all back, and a prefab file edited outside reaches the instances.
await state(() => {
  const crate = window.engine.scene.findByName('Crate 1');
  const dt = new DataTransfer();
  dt.setData('application/x-messier-object', String(crate.id));
  document.querySelector('.assets-list').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
});
await until(() => window.engine.scene.findByName('Crate 1')?.prefab && document.querySelector('.asset-row .icon-prefab'));
const made = await state(async () => {
  const asset = window.editor.project.assets.find((a) => a.path === 'Crate 1.prefab');
  const crate = window.engine.scene.findByName('Crate 1');
  const file = JSON.parse(await window.__fs.text('assets/Crate 1.prefab'));
  return {
    id: asset?.id,
    linked: crate?.prefab === asset?.id,
    meta: (await window.__fs.list('assets')).includes('Crate 1.prefab.meta'),
    file: `${file.format}:${file.version}:${file.root.name}:${typeof file.root.id}`,
    row: !!document.querySelector('.tree-row.prefab-root'),
    icon: !!document.querySelector('.asset-row .icon-prefab'),
  };
});
check('dragging an object onto Assets makes a prefab file', !!made.id && made.linked && made.meta && made.file === 'messier-prefab:3:Crate 1:string' && made.row && made.icon,
  JSON.stringify(made));

await state(() => {
  window.instancesOf = (id) => {
    const out = [];
    window.engine.scene.traverse((o) => void (o.prefab === id && out.push(o)));
    return out;
  };
});
const placed = await page.evaluate((id) => {
  // Double-clicking a prefab in Assets places an instance.
  const before = window.engine.scene.rootObjects.length;
  document.querySelector(`.asset-row[data-asset="${id}"]`).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  const sel = window.editor.selected;
  sel.material.roughness = 0.123;
  window.editor.inspector.refresh();
  return { added: window.engine.scene.rootObjects.length - before, linked: sel.prefab === id, toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent) };
}, made.id);
check('double-clicking a prefab places an instance', placed.added === 1 && placed.linked, JSON.stringify(placed));
await sleep(600);
await page.click('.prefab-section .apply-prefab');
await until((id) => instancesOf(id).every((o) => o.material.roughness === 0.123), made.id);
const roughness = (id) => page.evaluate((id) => instancesOf(id).map((o) => o.material.roughness), id);
const applied = await roughness(made.id);
await page.screenshot({ path: `${OUT}/ui-prefab.png` });
await page.$eval('#gpu-canvas', (e) => e.focus());
await page.keyboard.down('Control');
await page.keyboard.press('KeyZ');
await page.keyboard.up('Control');
const unapplied = await roughness(made.id);
check('Apply updates every instance, and undoes', applied.length === 2 && applied.every((r) => r === 0.123) && unapplied.length === 2 && unapplied[0] !== 0.123 &&
  unapplied[1] === 0.123, `${applied} → ${unapplied}`);

await sleep(300); // undo rewrites the prefab file
await state(async () => {
  const file = JSON.parse(await window.__fs.text('assets/Crate 1.prefab'));
  file.root.material.metallic = 1;
  await window.__fs.write('assets/Crate 1.prefab', JSON.stringify(file));
});
await until((id) => instancesOf(id).every((o) => o.material.metallic === 1), made.id);
await sleep(1500); // let the scene with the dropped model and the instances reach the disk
const outside = await page.evaluate(async (id) => {
  const main = JSON.parse(await window.__fs.text('scenes/Main.messier'));
  return {
    metallic: instancesOf(id).map((o) => o.material.metallic),
    saved: JSON.stringify(main).split(`"prefab":"${id}"`).length - 1,
    version: main.version,
  };
}, made.id);
check('a prefab file edited outside reaches its instances; scenes save links', outside.metallic.join() === '1,1' && outside.saved === 2 && outside.version === 3,
  JSON.stringify(outside));

// Export to Folder writes a copy (script types included) and the editor stays with its project.
const exported = await state(async () => {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('ui-export', { recursive: true }).catch(() => {});
  const dir = await root.getDirectoryHandle('ui-export', { create: true });
  const picker = window.showDirectoryPicker;
  window.showDirectoryPicker = async () => dir;
  const ok = await window.editor.project.exportToFolder();
  window.showDirectoryPicker = picker;
  const names = [];
  for await (const [n] of dir.entries()) names.push(n);
  const scenes = [];
  for await (const [n] of (await dir.getDirectoryHandle('scenes')).entries()) scenes.push(n);
  const types = await (await (await dir.getDirectoryHandle('.messier')).getFileHandle('messier.d.ts')).getFile();
  return { ok, names: names.sort().join(), scenes: scenes.length, types: types.size > 10000, still: window.editor.project.folderName };
});
check('Export to Folder writes a copy with the script types', exported.ok && exported.names === '.gitignore,.messier,assets,project.json,scenes,scripts,tsconfig.json' &&
  exported.scenes === 7 && exported.types && exported.still === 'ui-project', JSON.stringify(exported));

// The next visit reopens the folder (no prompt: the browser still allows it).
await page.reload({ waitUntil: 'networkidle0' });
await until(() => window.editor?.project.folderName === 'ui-project' && window.engine.scene.findByName('icosahedron'));
const reopened = await state(() => ({
  folder: window.editor.project.folderName,
  model: !!window.engine.scene.findByName('icosahedron'),
  texture: window.engine.scene.findByName('Crate 1')?.material.baseColorTexture?.source.width,
  hover: window.engine.scene.scripts.get('Hover')?.defaults.size,
  rows: document.querySelectorAll('.asset-row').length,
}));
check('a reload reopens the project folder', reopened.folder === 'ui-project' && reopened.model && reopened.texture === 64 && reopened.hover === 9 && reopened.rows >= 5,
  JSON.stringify(reopened));

// Single-file projects from before project folders still open (in the browser).
const opened = await state(async () => {
  const { editor, engine } = window;
  const bytes = editor.project.project.encode();
  await editor.project.openFile(new File([bytes], 'Old.messier'));
  return {
    folder: editor.project.folderName,
    name: editor.project.project.name,
    scenes: editor.project.project.scenes.length,
    x: engine.scene.findByName('Torus')?.transform.position[0],
    beep: engine.scene.findByName('beep')?.components.find((c) => 'playOnStart' in c)?.clip?.duration,
    sky: `${engine.scene.sky.mode}:${engine.scene.sky.texture?.name}`,
  };
});
check('an old single-file project opens', opened.folder === null && opened.name === 'Demo' && opened.scenes === 7 && opened.x === 7.25 &&
  Math.abs(opened.beep - 0.1) < 0.01 && opened.sky === 'image:sunset', JSON.stringify(opened));

// A file can come from anyone, so its scripts wait for a yes.
const heldFile = await state(() => window.editor.project.held && window.engine.scene.scripts.scripts.every((s) => !s.ctor));
await page.click('.trust-project');
check("an opened file's scripts wait until the project is trusted", heldFile && (await state(() => !window.editor.project.held && window.engine.scene.scripts.scripts.every((s) => s.ctor))));

// --- Build: the Build Settings dialog picks and orders scenes; the .zip holds a page that plays them
// Downloads are captured instead of saved (set up again here: the reload above cleared it).
await state(() => {
  window.__downloads = [];
  HTMLAnchorElement.prototype.click = function () {
    window.__downloads.push({ href: this.href, name: this.download });
  };
});
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.down('Control');
await page.keyboard.down('Shift');
await page.keyboard.press('KeyB');
await page.keyboard.up('Shift');
await page.keyboard.up('Control');
await sleep(100);
const rows = () => page.$$eval('.build-scene', (els) => els.map((e) => `${e.querySelector('.build-name').textContent}:${e.querySelector('.build-index').textContent}`).join());
check('Ctrl+Shift+B opens build settings', (await page.$eval('#build-dialog', (e) => !e.hidden)) && (await rows()) === 'Arcade:0,Neon Run:1,Topple:2,Starfall:3,Gem Rush:4,Main:,Scene 1:5', await rows());
await page.click('.build-scene:nth-child(6) input[type=checkbox]');
await page.click('.build-scene:nth-child(7) input[type=checkbox]');
await page.click('.build-scene:nth-child(6) .build-move-up');
await sleep(50);
check('reorder, include and exclude scenes', (await rows()) === 'Arcade:0,Neon Run:1,Topple:2,Starfall:3,Main:4,Gem Rush:5,Scene 1:', await rows());
await page.screenshot({ path: `${OUT}/ui-build-dialog.png` });
await state(() => (window.__downloads = []));
await page.click('.build-run');
await page.waitForFunction(() => window.__downloads.length > 0, { timeout: 15000 }).catch(() => {});
const built = await state(async () => {
  const dl = window.__downloads[0];
  if (!dl) return null;
  return { name: dl.name, bytes: Array.from(new Uint8Array(await (await fetch(dl.href)).arrayBuffer())) };
});
check('Build downloads a zip', built?.name === 'Demo.zip', built?.name);
const entries = built ? unzip(Buffer.from(built.bytes)) : {};
check('zip holds index.html', Object.keys(entries).join() === 'index.html', Object.keys(entries).join());
await page.keyboard.press('Escape');
check('Esc closes build settings', await page.$eval('#build-dialog', (e) => e.hidden));
await page.click('.btn[data-action="build-settings"]');
check('the toolbar Build button opens build settings', await page.$eval('#build-dialog', (e) => !e.hidden));
// Compress textures. When smaller: the demo's images (the sky dropped above) are too small to repay the transcoder, so
// the game keeps them and carries no transcoder. Always: the editor loads the encoder, they become KTX2 and the game
// carries the transcoder.
const editorBuild = async () => {
  await state(() => (window.__downloads = []));
  await page.click('.build-run');
  await page.waitForFunction(() => window.__downloads.length > 0, { timeout: 60000 }).catch(() => {});
  const b = await state(async () => {
    const dl = window.__downloads[0];
    return dl ? { status: document.querySelector('.build-status')?.textContent ?? '', bytes: Array.from(new Uint8Array(await (await fetch(dl.href)).arrayBuffer())) } : null;
  });
  return { status: b?.status ?? '', html: b ? unzip(Buffer.from(b.bytes))['index.html']?.toString() ?? '' : '' };
};
await page.select('.build-compress', 'smaller');
const smaller = await editorBuild();
check('Compress textures, when smaller: too little to gain, so the images and the game stay as they are', await state(() => window.editor.project.project.build.compressTextures === true) &&
  /left as they are/.test(smaller.status) && !smaller.html.includes('id="messier-basis"'), smaller.status);
await page.select('.build-compress', 'always');
const always = await editorBuild();
check('Compress textures, always: the editor compresses the project\'s images, and the game carries the transcoder', await state(() => window.editor.project.project.build.compressTextures === 'always') &&
  /compressed/.test(always.status) && always.html.includes('id="messier-basis"'), always.status);
await page.select('.build-compress', 'off');
check('…and turns off again', await state(() => window.editor.project.project.build.compressTextures === undefined));
await page.select('.build-quality', 'low');
check('Quality: the level the game starts at, saved with the project', await state(() => window.editor.project.project.manifest().quality === 'low'));
const setReport = (url) => page.$eval('.build-report', (e, v) => {
  e.value = v;
  e.dispatchEvent(new Event('change'));
  return e.value;
}, url);
const reportField = [await setReport('https://stats.example/messier'), await setReport('not an address'), await state(() => window.editor.project.project.manifest().build.reportUrl)];
check('Graphics report: an address is saved with the project, anything else refused', reportField.every((u) => u === 'https://stats.example/messier'), JSON.stringify(reportField));
await page.screenshot({ path: `${OUT}/ui-build-dialog-report.png` });
await setReport('');
check('…and empty turns it off', await state(() => !('reportUrl' in window.editor.project.project.manifest().build)));
await page.keyboard.press('Escape');
check('build settings are saved with the project', (await state(() => window.editor.project.project.manifest().build.scenes.map((s) => s.enabled).join())) === 'true,true,true,true,true,true,false');
// Play runs at the game's quality (low: half the resolution) or the one picked to preview; the editor's view stays high.
{
  const scale = () => state(() => window.engine.renderer.width / (window.engine.renderer.canvas.clientWidth * Math.min(devicePixelRatio, 2)));
  const editing = await scale();
  await state(() => window.editor.startPlay());
  await sleep(300);
  const game = { scale: await scale(), menu: await page.$eval('.view-quality', (e) => !e.hidden && getComputedStyle(e).display !== 'none') };
  await page.select('.view-quality', 'medium');
  await sleep(300);
  const previewed = await scale();
  await state(() => window.editor.stopPlay());
  await sleep(300);
  const stopped = await scale();
  await page.select('.view-quality', 'project');
  check('Play runs at the game\'s quality or the previewed one, and the editor at high', Math.abs(editing - 1) < 0.01 && Math.abs(game.scale - 0.5) < 0.01 && game.menu
    && Math.abs(previewed - 0.75) < 0.01 && Math.abs(stopped - 1) < 0.01, JSON.stringify({ editing, game, previewed, stopped }));
  await state(() => (window.editor.project.project.quality = 'auto'));
}

// ---- Terrain: ＋ Add → Terrain makes a flat terrain (and its .terrain asset) that a click in the viewport picks
{
  await page.click('details.add-menu > summary');
  await page.click('[data-action="add-terrain"]');
  await waitFor(() => window.editor.selected?.name === 'Terrain');
  const made = await state(() => {
    const o = window.editor.selected;
    const t = o?.components.find((c) => 'textureScale' in c);
    return {
      name: o?.name,
      resolution: t?.data?.resolution,
      solid: o?.rigidBody?.shape,
      asset: window.editor.project.project.assets.some((a) => (a.path ?? a.files[0].name).endsWith('.terrain')),
      section: document.getElementById('inspector').innerText.includes('Texture scale'),
    };
  });
  check('＋ Add → Terrain makes a selected, solid terrain with its own .terrain asset', made.resolution === 128 && made.solid === 'terrain' && made.asset && made.section, JSON.stringify(made));
  await page.keyboard.press('Escape');
  // Lifted off the demo's floor, which a flat terrain at the origin would lie exactly on.
  await page.evaluate(() => {
    window.engine.scene.findByName('Terrain').transform.position = [0, 0.3, 0];
  });
  const [tx, ty] = await screenOf('[3, 0.3, 6]');
  await page.mouse.click(tx, ty);
  await sleep(100);
  check('clicking the terrain in the viewport selects it', (await state(() => window.editor.selected?.name)) === 'Terrain', await state(() => window.editor.selected?.name ?? 'nothing'));
  // Sculpt → Raise, then a stroke across it: the ground rises, the asset is saved, and the stroke is one undo step.
  await page.evaluate(() => [...document.querySelectorAll('#inspector button')].find((b) => b.textContent === 'Raise').click());
  await sleep(100);
  const ground = () => state(() => {
    const o = window.engine.scene.findByName('Terrain');
    const t = o.components.find((c) => 'textureScale' in c);
    const asset = window.editor.project.project.getAsset(t.data.ref.asset);
    return { top: Math.max(...t.data.heights), bytes: asset.files[0].bytes.length, sum: [...new Uint8Array(asset.files[0].bytes.buffer, 0, Math.min(65536, asset.files[0].bytes.length))].reduce((a, b) => a + b, 0), sculpting: !!window.editor.terrainSculpt };
  });
  const flat = await ground();
  const [ax, ay] = await screenOf('[-4, 0.3, 6]'), [bx, by] = await screenOf('[4, 0.3, 6]');
  await page.mouse.move(ax, ay);
  await page.mouse.down();
  for (let i = 1; i <= 15; i++) await page.mouse.move(ax + ((bx - ax) * i) / 15, ay + ((by - ay) * i) / 15);
  await page.mouse.up();
  await sleep(100);
  const raised = await ground();
  await page.screenshot({ path: `${OUT}/ui-terrain.png` });
  check('Sculpt → Raise and a stroke raises the ground, and saves its asset', flat.sculpting && flat.top === 0 && raised.top > 0.1 && raised.sum !== flat.sum, JSON.stringify({ flat, raised }));
  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  const undone = await ground();
  check('the stroke is one undo step (the asset follows)', undone.top === 0 && undone.sum === flat.sum, JSON.stringify(undone));
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyY');
  await page.keyboard.up('Control');
  check('…and redo raises it again', (await ground()).top === raised.top);
  await page.keyboard.press('Escape');
  check('Esc stops sculpting', !(await ground()).sculpting && (await state(() => window.editor.selected?.name)) === 'Terrain');

  // Splat layers: ＋ Layer twice, 🖌 on the second, a stroke paints it in (the asset grows by the weights).
  const clickButton = (text, nth = 0) => page.evaluate((text, nth) => [...document.querySelectorAll('#inspector button')].filter((b) => b.textContent === text)[nth].click(), text, nth);
  await clickButton('＋ Layer');
  await sleep(50);
  await clickButton('＋ Layer');
  await sleep(50);
  await clickButton('🖌', 1);
  await sleep(100);
  const splat = () => state(() => {
    const t = window.engine.scene.findByName('Terrain').components.find((c) => 'textureScale' in c);
    const asset = window.editor.project.project.getAsset(t.data.ref.asset);
    const w = t.data.splat;
    let second = 0;
    if (w) for (let k = 1; k < w.length; k += 4) second += w[k];
    return { layers: t.layers.length, painting: window.editor.terrainPaint?.layer ?? -1, second, bytes: asset.files[0].bytes.length };
  });
  const before = await splat();
  await page.mouse.move(ax, ay);
  await page.mouse.down();
  for (let i = 1; i <= 15; i++) await page.mouse.move(ax + ((bx - ax) * i) / 15, ay + ((by - ay) * i) / 15);
  await page.mouse.up();
  await sleep(100);
  const painted = await splat();
  await page.screenshot({ path: `${OUT}/ui-terrain-splat.png` });
  check('＋ Layer twice, then 🖌 on the second and a stroke paints it in (saved with the asset)', before.layers === 2 && before.painting === 1 && before.second === 0 && painted.second > 0 && painted.bytes > before.bytes,
    JSON.stringify({ before, painted }));
  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  check('the paint stroke is one undo step', (await splat()).second === 0);
  await page.keyboard.press('Escape');
  check('Esc stops painting', (await splat()).painting === -1);
  await page.keyboard.down('Control');
  for (let i = 0; i < 6 && (await state(() => !!window.engine.scene.findByName('Terrain'))); i++) await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  check('undo takes it away again', !(await state(() => !!window.engine.scene.findByName('Terrain'))));
}

// ---- Foliage: + Add… → Foliage, then 🖌 Paint in its section; dragging with Erase paints copies out, one undo step
{
  await page.evaluate(() => {
    const ed = window.editor, floor = window.engine.scene.findByName('Floor');
    ed.select(floor);
    ed.setFoliage(floor, true);
    const f = floor.components.find((c) => 'fadeEnd' in c);
    f.source = '../Torus';
    f.density = 1;
    ed.inspector.refresh();
  });
  await sleep(200);
  const foliage = () => state(() => {
    const f = window.engine.scene.findByName('Floor').components.find((c) => 'fadeEnd' in c);
    return { count: f.instances().count, mask: f.mask.length, painting: window.editor.foliagePaint === f };
  });
  const full = await foliage();
  await page.evaluate(() => [...document.querySelectorAll('#inspector button')].find((b) => b.textContent.includes('Paint')).click());
  await sleep(100);
  await page.evaluate(() => [...document.querySelectorAll('#inspector .row')].find((r) => r.textContent.startsWith('Erase')).querySelector('input[type=checkbox]').click());
  check('🖌 Paint starts painting the selected Foliage, Erase turns the brush around', (await foliage()).painting && (await state(() => window.editor.paintBrush.erase)) && full.count > 50 && full.mask === 0,
    JSON.stringify(full));
  const a = await screenOf('[-4, 0, 4]'), b = await screenOf('[4, 0, 4]');
  await page.mouse.move(a[0], a[1]);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) await page.mouse.move(a[0] + ((b[0] - a[0]) * i) / 20, a[1] + ((b[1] - a[1]) * i) / 20);
  await page.mouse.up();
  await sleep(100);
  const erased = await foliage();
  await page.screenshot({ path: `${OUT}/ui-foliage.png` });
  check('dragging over the floor paints copies out', erased.mask > 0 && erased.count < full.count && (await state(() => window.editor.selected?.name)) === 'Floor', `${erased.count} of ${full.count}`);
  await page.evaluate(() => document.getElementById('gpu-canvas').focus());
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyZ');
  await page.keyboard.up('Control');
  const undone = await foliage();
  check('the stroke is one undo step', undone.mask === 0 && undone.count === full.count, JSON.stringify(undone));
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyY');
  await page.keyboard.up('Control');
  check('…and redo paints it again', (await foliage()).count === erased.count);
  await page.keyboard.press('Escape');
  check('Esc stops painting (and keeps the selection)', !(await foliage()).painting && (await state(() => window.editor.selected?.name)) === 'Floor');
  await page.evaluate(() => window.editor.setFoliage(window.engine.scene.findByName('Floor'), false));
}

// ---- Preferences: ☰ → Preferences…, kept in localStorage, applied at once
await page.click('details.file-menu > summary');
await page.click('[data-action="preferences"]');
await sleep(50);
check('☰ → Preferences… opens the preferences', await page.$eval('#preferences-dialog', (e) => !e.hidden));
const setPreference = (label, value) =>
  page.evaluate(
    ({ label, value }) => {
      const row = [...document.querySelectorAll('#preferences-dialog .row')].find((r) => r.querySelector('.row-label')?.textContent === label);
      const input = row.querySelector('input, select');
      if (input.type === 'checkbox') input.checked = value;
      else input.value = String(value);
      input.dispatchEvent(new Event(input.type === 'checkbox' ? 'change' : 'input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    { label, value },
  );
await setPreference('Move step', 1);
await setPreference('Fly speed', 12);
await setPreference('Mute audio', true);
await page.screenshot({ path: `${OUT}/ui-preferences.png` });
const prefsApplied = await state(() => ({
  step: window.editor.gizmo.translateStep,
  fly: window.editor.controls.flySpeed,
  stored: JSON.parse(localStorage.getItem('messier.preferences')),
  mute: document.querySelector('[data-action="mute"]')?.classList.contains('active'),
}));
check(
  'preferences apply at once and are stored',
  prefsApplied.step === 1 && prefsApplied.fly === 12 && prefsApplied.stored.translateStep === 1 && prefsApplied.stored.muted === true && prefsApplied.mute === true,
  JSON.stringify(prefsApplied),
);
await page.keyboard.press('Escape');
check('Esc closes the preferences', await page.$eval('#preferences-dialog', (e) => e.hidden));
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.down('Control');
await page.keyboard.press('Comma');
await page.keyboard.up('Control');
await sleep(50);
check('Ctrl+, opens the preferences', await page.$eval('#preferences-dialog', (e) => !e.hidden));
const waveform = () =>
  state(() => [...document.querySelectorAll('.asset-tile')].find((t) => t.querySelector('.asset-name')?.textContent === 'beep.wav')?.querySelector('img')?.src ?? null);
const darkWaveform = await waveform();
await setPreference('Theme', 'light');
await setPreference('Code font size', 16);
check('the light theme applies at once', (await state(() => document.documentElement.dataset.theme)) === 'light');
await page.screenshot({ path: `${OUT}/ui-preferences-light.png` });
await page.keyboard.press('Escape');
await page.click('[data-action="view-scripts"]');
await sleep(300);
const codeLine = await state(() => document.querySelector('.code-editor')?.style.getPropertyValue('--code-line'));
check('the code font size reaches the code editor', codeLine === '25px', codeLine);
await page.screenshot({ path: `${OUT}/ui-light-scripts.png` });
await page.click('[data-action="view-scene"]');
await sleep(300);
await page.waitForFunction((dark) => {
  const tile = [...document.querySelectorAll('.asset-tile')].find((t) => t.querySelector('.asset-name')?.textContent === 'beep.wav');
  return tile?.querySelector('img')?.src !== dark;
}, { timeout: 3000 }, darkWaveform).catch(() => {});
const lightWaveform = await waveform();
check('sound thumbnails are redrawn in the light theme', !!darkWaveform && !!lightWaveform && lightWaveform !== darkWaveform, `${!!darkWaveform} ${!!lightWaveform}`);
await page.screenshot({ path: `${OUT}/ui-light.png` });
await page.evaluate(() => document.getElementById('gpu-canvas').focus());
await page.keyboard.down('Control');
await page.keyboard.press('Comma');
await page.keyboard.up('Control');
await sleep(50);
await page.click('#preferences-dialog .preferences-reset');
const prefsReset = await state(() => ({
  step: window.editor.gizmo.translateStep,
  muted: JSON.parse(localStorage.getItem('messier.preferences')).muted,
  theme: document.documentElement.dataset.theme,
  codeLine: document.querySelector('.code-editor')?.style.getPropertyValue('--code-line'),
}));
check(
  'Restore defaults',
  prefsReset.step === 0.25 && prefsReset.muted === false && prefsReset.theme === 'dark' && prefsReset.codeLine === '20px',
  JSON.stringify(prefsReset),
);
await page.keyboard.press('Escape');

if (entries['index.html']) {
  mkdirSync(`${OUT}/game`, { recursive: true });
  writeFileSync(`${OUT}/game/index.html`, entries['index.html']);
  const gamePage = await browser.newPage();
  const gameErrors = [];
  gamePage.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') gameErrors.push(`${m.type()}: ${m.text()}`);
  });
  gamePage.on('pageerror', (e) => gameErrors.push(`pageerror: ${e.message}`));
  await gamePage.goto(`file://${OUT}/game/index.html`);
  await gamePage.waitForFunction(() => window.engine?.playing && window.engine.scene.findByName('Stands'), { timeout: 15000 }).catch(() => {});
  check('built game: the loading bar is gone once the first scene plays', await gamePage.evaluate(() => {
    const bar = document.getElementById('loading');
    return !!bar && bar.hidden && !window.sceneManager.isLoading && window.sceneManager.progress === 1;
  }));
  // The build starts in the Arcade. Left from the first stand wraps to the last one, Gem Rush.
  await sleep(500);
  await gamePage.keyboard.press('ArrowLeft');
  await sleep(1200);
  await gamePage.screenshot({ path: `${OUT}/ui-game-arcade.png` });
  await gamePage.keyboard.press('Enter');
  await gamePage.waitForFunction(() => window.engine.scene.findByName('Player'), { timeout: 5000 }).catch(() => {});
  await gamePage.keyboard.down('KeyW');
  await sleep(1500);
  await gamePage.keyboard.up('KeyW');
  const run = await gamePage.evaluate(() => ({
    title: document.title,
    playing: window.engine?.playing,
    scenes: window.sceneManager ? [...Array(window.sceneManager.sceneCount)].map((_, i) => window.sceneManager.sceneName(i)).join() : null,
    gems: window.engine?.scene.getGroup('gems').length,
    // The ball can pick up the only gem on the field just as this runs: a collected one counts too.
    points: window.engine?.scene.findByName('Game')?.components.find((c) => 'points' in c)?.points,
    z: window.engine?.scene.findByName('Player')?.transform.position[2],
    rendered: window.engine?.renderer.stats.drawCalls ?? window.engine?.renderer.stats,
  }));
  await gamePage.screenshot({ path: `${OUT}/ui-game.png` });
  check('built game starts a game from its menu scene', run.title === 'Demo' && run.playing && run.scenes === 'Arcade,Neon Run,Topple,Starfall,Main,Gem Rush' && (run.gems > 0 || run.points > 0) && run.z < 4.5, JSON.stringify(run));
  await gamePage.keyboard.press('Backspace');
  await gamePage.waitForFunction(() => window.engine.scene.findByName('Stands'), { timeout: 5000 }).catch(() => {});
  check('built game: Backspace returns to the menu', await gamePage.evaluate(() => window.sceneManager.activeSceneName === 'Arcade'));
  for (const name of ['Neon Run', 'Topple', 'Starfall']) {
    const ok = await gamePage.evaluate(async (n) => {
      await window.sceneManager.loadScene(n);
      await new Promise((r) => setTimeout(r, 1500));
      return window.sceneManager.activeSceneName === n && window.engine.playing && !!window.engine.viewObject;
    }, name);
    await gamePage.screenshot({ path: `${OUT}/ui-game-${name.toLowerCase().replace(' ', '-')}.png` });
    check(`built game plays ${name}`, ok);
  }
  const loaded = await gamePage.evaluate(async () => {
    const scene = await window.sceneManager.loadScene('Main');
    await new Promise((r) => setTimeout(r, 300));
    return { same: scene === window.engine.scene, index: window.sceneManager.activeSceneIndex, lantern: !!window.engine.scene.findByName('Lantern') };
  });
  await gamePage.screenshot({ path: `${OUT}/ui-game-main.png` });
  check('built game loads its other scene (with an imported model)', loaded.same && loaded.index === 4 && loaded.lantern, JSON.stringify(loaded));
  // Main has the EmptyScript that the scripting checks above made throw: games report script errors on the console.
  const unexpected = gameErrors.filter((e) => !/^error: EmptyScript\.ts:\d+: Error: kaboom \(on Empty\)$/.test(e));
  check('built game reports script errors on the console', gameErrors.length > unexpected.length);
  check('built game: no other console errors/warnings', unexpected.length === 0, unexpected.join(' | '));
  await gamePage.close();
}

// --- A game without physics: the editor serves the runtime without Rapier, and a game built with it (the Material Lab,
// by `messier build`) plays from file:// with no console errors
{
  const lite = await page.evaluate(async () => {
    const res = await fetch(`${location.pathname.replace(/[^/]*$/, '')}messier-player-lite.js`);
    const text = res.ok ? await res.text() : '';
    return { ok: res.ok, size: text.length, apache: text.includes('Apache License') };
  });
  check('the editor serves the runtime without physics, much smaller and without Rapier\'s notice', lite.ok && !lite.apache && lite.size < 1.5e6, JSON.stringify(lite));
  // The tests run from tests/; the repository is its parent.
  const repo = join(process.cwd(), '..');
  if (existsSync(`${repo}/examples/MaterialLab/project.json`)) {
    mkdirSync(`${OUT}/game-lite`, { recursive: true });
    const built = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/examples/MaterialLab`, '--out', `${OUT}/game-lite/index.html`], { cwd: repo, encoding: 'utf8' });
    const litePage = await browser.newPage();
    const liteErrors = [];
    litePage.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') liteErrors.push(`${m.type()}: ${m.text()}`);
    });
    litePage.on('pageerror', (e) => liteErrors.push(`pageerror: ${e.message}`));
    await litePage.goto(`file://${OUT}/game-lite/index.html`);
    await litePage.waitForFunction(() => window.engine?.playing && window.engine.renderer.stats.drawCalls > 0, { timeout: 15000 }).catch(() => {});
    await sleep(800);
    const run = await litePage.evaluate(() => ({ playing: window.engine?.playing, draws: window.engine?.renderer.stats.drawCalls, scene: window.sceneManager?.activeSceneName }));
    await litePage.screenshot({ path: `${OUT}/ui-game-lite.png` });
    check('a game built without physics plays from file:// (compressed project, no Rapier)', built.status === 0 && /without physics/.test(built.stdout) && run.playing && run.draws > 0 && liteErrors.length === 0,
      JSON.stringify({ out: built.stdout.trim() || built.stderr.trim(), run, liteErrors }));
    await litePage.close();

    // The graphics report (--report-url): a game posts the path it got, and one in a browser without WebGPU (its
    // globals gone too) shows why and posts that, without running the runtime.
    {
      const { createServer } = await import('node:http');
      const reports = [];
      const sink = createServer((req, res) => {
        let body = '';
        req.on('data', (d) => (body += d));
        req.on('end', () => {
          reports.push({ method: req.method, type: req.headers['content-type'], body });
          res.writeHead(204).end();
        });
      });
      await new Promise((r) => sink.listen(0, '127.0.0.1', r));
      const reportBuilt = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/examples/MaterialLab`, '--report-url', `http://127.0.0.1:${sink.address().port}/r`, '--out', `${OUT}/game-report/index.html`], { cwd: repo, encoding: 'utf8' });
      const visit = async (withGPU) => {
        reports.length = 0;
        const p = await browser.newPage();
        const pageErrors = [];
        p.on('pageerror', (e) => pageErrors.push(e.message));
        if (!withGPU) {
          await p.evaluateOnNewDocument(() => {
            Object.defineProperty(Navigator.prototype, 'gpu', { value: undefined, configurable: true });
            for (const k of Object.getOwnPropertyNames(window)) if (/^GPU/.test(k)) delete window[k];
          });
        }
        await p.goto(`file://${OUT}/game-report/index.html`);
        for (let i = 0; i < 100 && !reports.length; i++) await sleep(100);
        await sleep(500);
        const seen = await p.evaluate(() => ({ error: document.getElementById('error').hidden ? '' : document.getElementById('error').textContent, backend: window.engine?.renderer.backend }));
        if (!withGPU) await p.screenshot({ path: `${OUT}/ui-game-no-webgpu.png` });
        await p.close();
        return { ...seen, pageErrors, count: reports.length, type: reports[0]?.type, report: JSON.parse(reports[0]?.body || '{}') };
      };
      const ok = await visit(true);
      check('a game with a report address posts the graphics path it got, once', reportBuilt.status === 0 && ok.count === 1 && /^text\/plain/.test(ok.type) && !!ok.report.game
        && ['webgpu', 'software'].includes(ok.report.graphics) && ok.report.graphics === ok.backend && !ok.report.reason && ok.error === '', JSON.stringify({ ok, err: reportBuilt.stderr }));
      const none = await visit(false);
      check('…and in a browser without WebGPU, says so and posts why', none.count === 1 && none.report.graphics === 'none' && none.report.reason === 'no-webgpu'
        && /WebGPU unavailable/.test(none.error) && none.pageErrors.length === 0, JSON.stringify(none));
      sink.close();
    }

    // A split build (--split): served over HTTP it fetches its asset files as its scenes need them; opened from the
    // disk, it says it must be served.
    const splitDir = `${OUT}/game-split`;
    rmSync(splitDir, { recursive: true, force: true });
    const splitBuilt = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/examples/MaterialLab`, '--split', '--out', `${splitDir}/index.html`], { cwd: repo, encoding: 'utf8' });
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      const path = join(splitDir, decodeURIComponent((req.url ?? '/').split('?')[0]).replace(/^\/$/, '/index.html'));
      if (!path.startsWith(splitDir) || !existsSync(path)) {
        // The browser asks for a favicon too: nothing to see there, and no console error.
        res.writeHead(req.url === '/favicon.ico' ? 204 : 404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': path.endsWith('.html') ? 'text/html' : 'application/octet-stream' }).end(readFileSync(path));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const splitPage = await browser.newPage();
    const splitErrors = [];
    const fetched = [];
    splitPage.on('request', (r) => r.url().includes('/data/') && fetched.push(r.url().split('/data/')[1]));
    splitPage.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') splitErrors.push(`${m.type()}: ${m.text()}`);
    });
    splitPage.on('pageerror', (e) => splitErrors.push(`pageerror: ${e.message}`));
    await splitPage.goto(`http://127.0.0.1:${port}/`);
    await splitPage.waitForFunction(() => window.engine?.playing && window.engine.renderer.stats.drawCalls > 0, { timeout: 15000 }).catch(() => {});
    await sleep(800);
    const splitRun = await splitPage.evaluate(() => ({ playing: window.engine?.playing, draws: window.engine?.renderer.stats.drawCalls, scene: window.sceneManager?.activeSceneName }));
    await splitPage.screenshot({ path: `${OUT}/ui-game-split.png` });
    check('a split build served over HTTP fetches its asset files and plays', splitBuilt.status === 0 && fetched.length > 0 && splitRun.playing && splitRun.draws > 0 && splitErrors.length === 0,
      JSON.stringify({ out: splitBuilt.stdout.trim(), fetched, splitRun, splitErrors }));
    await splitPage.close();
    server.close();
    const diskPage = await browser.newPage();
    diskPage.on('console', () => {});
    await diskPage.goto(`file://${splitDir}/index.html`);
    await diskPage.waitForFunction(() => !document.getElementById('error')?.hidden, { timeout: 15000 }).catch(() => {});
    const diskError = await diskPage.evaluate(() => document.getElementById('error')?.textContent ?? '');
    check('…and opened from the disk, it says to serve it from a web server', /web server|HTTP/.test(diskError), diskError);
    await diskPage.close();
  }
  // A game with a KTX2 texture (tests/fixtures/ktx2-project): the transcoder comes inline, and the texture is
  // uploaded compressed (BC7, ASTC or ETC2, whichever the GPU takes; RGBA without any).
  mkdirSync(`${OUT}/game-ktx2`, { recursive: true });
  const ktxBuilt = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/tests/fixtures/ktx2-project`, '--out', `${OUT}/game-ktx2/index.html`], { cwd: repo, encoding: 'utf8' });
  const ktxPage = await browser.newPage();
  const ktxErrors = [];
  ktxPage.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') ktxErrors.push(`${m.type()}: ${m.text()}`);
  });
  ktxPage.on('pageerror', (e) => ktxErrors.push(`pageerror: ${e.message}`));
  await ktxPage.goto(`file://${OUT}/game-ktx2/index.html`);
  await ktxPage.waitForFunction(() => window.engine?.playing && window.engine.scene.findByName('Cube')?.material?.baseColorTexture?.gpu, { timeout: 15000 }).catch(() => {});
  await sleep(500);
  const ktx = await ktxPage.evaluate(() => {
    const tex = window.engine?.scene.findByName('Cube')?.material?.baseColorTexture;
    return { compressed: !!tex?.compressed, format: tex?.gpu?.format, levels: tex?.gpu?.mipLevelCount, device: window.engine?.renderer.compressedFormat };
  });
  await ktxPage.screenshot({ path: `${OUT}/ui-game-ktx2.png` });
  check('a game with a KTX2 texture plays from file://, the texture compressed on the GPU', ktxBuilt.status === 0 && ktx.compressed && ktx.levels === 7 && (ktx.device === 'rgba8' || !ktx.format?.startsWith('rgba')) && ktxErrors.length === 0,
    JSON.stringify({ out: ktxBuilt.stdout.trim() || ktxBuilt.stderr.trim(), ktx, ktxErrors }));
  await ktxPage.close();
  // A game built with Compress textures (tests/fixtures/texture-project): its color and normal maps arrive as KTX2 and
  // are uploaded compressed (the normal map linear), the HUD badge stays a PNG.
  mkdirSync(`${OUT}/game-compressed`, { recursive: true });
  const cBuilt = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/tests/fixtures/texture-project`, '--compress-textures-always', '--out', `${OUT}/game-compressed/index.html`], { cwd: repo, encoding: 'utf8' });
  const cPage = await browser.newPage();
  const cErrors = [];
  cPage.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') cErrors.push(`${m.type()}: ${m.text()}`);
  });
  cPage.on('pageerror', (e) => cErrors.push(`pageerror: ${e.message}`));
  await cPage.goto(`file://${OUT}/game-compressed/index.html`);
  await cPage.waitForFunction(() => window.engine?.playing && window.engine.scene.findByName('Cube')?.material?.normalTexture?.gpuLinear, { timeout: 15000 }).catch(() => {});
  await sleep(500);
  const c = await cPage.evaluate(() => {
    const m = window.engine?.scene.findByName('Cube')?.material;
    const badge = window.engine?.scene.findByName('Badge')?.components.find((x) => 'texture' in x && 'preserveAspect' in x)?.texture;
    return { color: m?.baseColorTexture?.gpu?.format, normal: m?.normalTexture?.gpuLinear?.format, badge: badge ? !!badge.compressed : null, device: window.engine?.renderer.compressedFormat };
  });
  await cPage.screenshot({ path: `${OUT}/ui-game-compressed.png` });
  const native = (f) => c.device === 'rgba8' || !f?.startsWith('rgba');
  check('a game built with Compress textures plays, its color and normal maps compressed on the GPU (the normal map linear), the HUD badge not',
    cBuilt.status === 0 && native(c.color) && c.color?.endsWith('-srgb') && native(c.normal) && !c.normal?.endsWith('-srgb') && c.badge === false && cErrors.length === 0,
    JSON.stringify({ out: cBuilt.stdout.trim() || cBuilt.stderr.trim(), c, cErrors }));
  await cPage.close();
  // The Material Lab with Compress textures: its model's textures (inside material-lab.glb) compressed too.
  if (existsSync(`${repo}/examples/MaterialLab/project.json`)) {
    const mBuilt = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/examples/MaterialLab`, '--compress-textures-always', '--out', `${OUT}/game-lab-compressed/index.html`], { cwd: repo, encoding: 'utf8' });
    const mPage = await browser.newPage();
    const mErrors = [];
    mPage.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') mErrors.push(`${m.type()}: ${m.text()}`);
    });
    mPage.on('pageerror', (e) => mErrors.push(`pageerror: ${e.message}`));
    await mPage.goto(`file://${OUT}/game-lab-compressed/index.html`);
    await mPage.waitForFunction(() => window.engine?.playing && window.engine.renderer.stats.drawCalls > 0, { timeout: 15000 }).catch(() => {});
    await sleep(1000);
    const lab = await mPage.evaluate(() => {
      const formats = new Set();
      let textures = 0, compressed = 0;
      window.engine.scene.traverse((o) => {
        const m = o.material;
        if (!m) return;
        for (const slot of ['baseColorTexture', 'normalTexture', 'metallicRoughnessTexture', 'occlusionTexture', 'emissiveTexture']) {
          const t = m[slot];
          if (!t) continue;
          textures++;
          if (t.compressed) compressed++;
          const gpu = t.gpu ?? t.gpuLinear;
          if (gpu) formats.add(gpu.format);
        }
      });
      return { textures, compressed, formats: [...formats].sort() };
    });
    await mPage.screenshot({ path: `${OUT}/ui-game-lab-compressed.png` });
    check('the Material Lab built with Compress textures plays with its model\'s textures compressed on the GPU',
      mBuilt.status === 0 && lab.textures > 0 && lab.compressed === lab.textures && lab.formats.every((f) => !f.startsWith('rgba')) && mErrors.length === 0,
      JSON.stringify({ out: mBuilt.status === 0 ? 'built' : mBuilt.stderr.trim(), lab, mErrors }));
    await mPage.close();
  }
}

// --- ☰ menu: rename the open scene in place, delete it
await page.click('.file-menu summary');
await sleep(100);
await page.screenshot({ path: `${OUT}/ui-file-menu.png` });
check('menu shows the open scene name', (await page.$eval('.scene-name', (e) => e.value)) === (await state(() => window.editor.project.currentScene.name)));
await page.click('.scene-name', { clickCount: 3 });
await page.keyboard.type('Arena');
await page.keyboard.press('Enter');
await sleep(100);
const renamed = await state(() => ({
  name: window.editor.project.currentScene.name,
  option: document.querySelector('.scene-select').selectedOptions[0]?.text,
  menuOpen: document.querySelector('.file-menu').open,
}));
check('Enter in the menu renames the scene', renamed.name === 'Arena' && renamed.option === 'Arena' && !renamed.menuOpen, JSON.stringify(renamed));
const scenesBefore = await state(() => window.editor.project.project.scenes.length);
await page.click('.file-menu summary');
await page.click('[data-action="delete-scene"]');
await sleep(300);
const sceneDeleted = await state(() => ({
  scenes: window.editor.project.project.scenes.map((s) => s.name).join(),
  field: document.querySelector('.scene-name').value,
  current: window.editor.project.currentScene.name,
}));
check('Delete Scene removes the open scene', sceneDeleted.scenes.split(',').length === scenesBefore - 1 && !sceneDeleted.scenes.includes('Arena') &&
  sceneDeleted.field === sceneDeleted.current, JSON.stringify(sceneDeleted));

check('no console errors/warnings', errors.length === 0, errors.join(' | '));

await browser.close();
console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
