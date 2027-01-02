// The editor driven by a real `messier mcp --editor`, over stdio as a coding agent does: paired by hand with a project
// kept in the browser. Scene switches, the selection and camera, Play with input, and tools that run on a copy of the
// project. ui.test.mjs covers pairing through the project folder.
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../../..');
const OUT = process.env.OUT_DIR;
let failures = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
  if (!ok) failures++;
};

const server = spawn(process.execPath, [`${root}/scripts/messier.mjs`, 'mcp', '--editor'], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
createInterface({ input: server.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  waiting.get(msg.id)?.(msg);
  waiting.delete(msg.id);
});
let id = 0;
const rpc = (method, params) =>
  new Promise((done, fail) => {
    const n = ++id;
    const timer = setTimeout(() => fail(new Error(`no answer to ${method} ${JSON.stringify(params)}`)), 30000);
    waiting.set(n, (m) => {
      clearTimeout(timer);
      done(m);
    });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
/** Calls a tool: its text without the [where] tag, the tag, and its JSON when it is some. */
const call = async (name, args = {}) => {
  const { result, error } = await rpc('tools/call', { name, arguments: args });
  if (error) throw new Error(error.message);
  const all = result.content[0].text;
  const m = /^\[([^\]]+)\] ([\s\S]*)$/.exec(all);
  const text = m ? m[2] : all;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Not every answer is JSON.
  }
  return { text, where: m?.[1] ?? '', data, isError: result.isError, image: result.content[1] };
};

const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM,
  headless: 'new',
  args: ['--no-sandbox', '--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=vulkan', '--ignore-gpu-blocklist', '--window-size=1400,820'],
  defaultViewport: { width: 1400, height: 820 },
});
const page = await browser.newPage();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
// Not networkidle: a connected page keeps the agent's event stream open.
const ready = async () => {
  await page.goto(process.env.APP_URL, { waitUntil: 'load' });
  await page.waitForFunction(() => window.editor?.project.sceneId && window.engine.scene.findByName('Torus'), { timeout: 20000 });
};
await Promise.all([ready(), rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code' } })]);

// --- Pairing by hand
const without = await call('get_editor_state');
check('without an editor the agent is told how to get one', without.isError && without.text.includes('pair_editor'), without.text);
const code = (await call('pair_editor')).text.split('\n')[0];
await page.evaluate(() => document.querySelector('[data-action="connect-agent"]').click());
await page.type('#bridge-dialog .bridge-code', 'nonsense');
await page.keyboard.press('Enter');
await page.waitForFunction(() => document.querySelector('#bridge-dialog .build-status').textContent.includes("isn't a pairing code"), { timeout: 3000 });
await page.screenshot({ path: `${OUT}/ui-bridge-pair.png` });
await page.$eval('#bridge-dialog .bridge-code', (e) => (e.value = ''));
await page.type('#bridge-dialog .bridge-code', code);
await page.keyboard.press('Enter');
await page.waitForFunction(() => document.getElementById('bridge-dialog').hidden && window.editor.bridge.connected, { timeout: 5000 });
const st = await call('get_editor_state');
check('a code connects a browser project', st.data?.project === 'Demo' && st.data.folder === null && st.data.scene === 'Main' && st.where === 'editor: Demo', st.text);

// --- Driving the editor
const sel = await call('select', { objects: ['Torus'] });
check('select shows an object to the user', !sel.isError && (await page.evaluate(() => window.editor.selected?.name)) === 'Torus');
await call('set_view', { preset: 'top', target: [0, 0, 0], distance: 20 });
const top = await page.evaluate(() => window.editor.camera.position);
check('set_view looks from a side', Math.abs(top[1] - 20) < 0.1 && Math.abs(top[0]) < 0.1, JSON.stringify(top));
const framed = await call('frame');
const torus = await page.evaluate(() => window.engine.scene.findByName('Torus').worldPosition());
check('frame points the camera at the selection at once', !framed.isError && Math.hypot(...framed.data.camera.target.map((v, i) => v - torus[i])) < 0.3, framed.text);
const shot = await call('screenshot', { view: 'editor' });
check('a screenshot is drawn by the editor', shot.image?.mimeType === 'image/jpeg' && shot.text.includes("editor's view"), shot.text);
const y = torus[1];
await call('set_transform', { object: 'Torus', position: [0.5, y + 2, 2] });

// --- Another scene: the editor opens it, and the first keeps its undo steps
const other = await call('create_object', { scene: 'Arcade', name: 'Agent Cube', mesh: 'cube' });
check('a tool on another scene opens it in the editor', !other.isError && other.text.startsWith('(Opened Arcade') && (await page.evaluate(() => window.editor.project.currentScene.name === 'Arcade' && !!window.engine.scene.findByName('Agent Cube'))), other.text.slice(0, 200));
await call('open_scene', { scene: 'Main' });
const undone = await page.evaluate(() => ({ label: window.editor.history.undo()?.label, y: window.engine.scene.findByName('Torus').transform.position[1] }));
check('the first scene still has its undo steps', undone.label === 'Claude Code: set transform Torus' && Math.abs(undone.y - y) < 1e-4, JSON.stringify(undone));
check('an unknown scene is refused', (await call('open_scene', { scene: 'Nope' })).text.includes("no scene \"Nope\""));

// --- Many objects at once, and a prefab, each one undo step
await call('create_objects', { objects: [{ name: 'Fence' }, { name: 'Post', parent: 'Fence', mesh: 'cube' }, { name: 'Post', parent: 'Fence', copy: 'Fence/Post', position: [2, 0, 0] }] });
const prefab = await call('create_prefab', { object: 'Fence' });
const fence = () => page.evaluate(() => {
  const o = window.engine.scene.findByName('Fence');
  return { posts: o?.children.length ?? 0, prefab: !!o?.prefab, asset: window.editor.project.project.assets.some((a) => a.name === 'Fence') };
});
const fenced = await fence();
check('create_prefab makes an asset and an instance in the editor', !prefab.isError && fenced.posts === 2 && fenced.prefab && fenced.asset, `${prefab.text} ${JSON.stringify(fenced)}`);
const labels = [await page.evaluate(() => window.editor.history.undo()?.label), (await fence()).prefab, await page.evaluate(() => window.editor.history.undo()?.label), (await fence()).posts];
check('both undo in one step each', JSON.stringify(labels) === '["Claude Code: create prefab Fence",false,"Claude Code: create objects Fence, Post, Post",0]', JSON.stringify(labels));

// --- A change to one instance of a prefab goes to the others, in one undo step
await call('create_objects', { objects: [{ name: 'Guard', mesh: 'cube' }] });
await call('create_prefab', { object: 'Guard' });
await call('create_objects', { objects: [{ name: 'Guard B', asset: 'Guard', position: [3, 0, 0] }, { name: 'Hat', parent: 'Guard', mesh: 'cylinder' }] });
await call('set_transform', { object: 'Guard', scale: [2, 2, 2] });
const applied = await call('apply_prefab', { object: 'Guard' });
const guards = () => page.evaluate(() => {
  const find = (n) => window.engine.scene.findByName(n);
  const spawned = window.engine.scene.instantiate('Guard');
  const out = [find('Guard'), find('Guard B'), spawned].map((o) => [o.children.length, o.transform.scale[0]]);
  spawned.parent.remove(spawned);
  return JSON.stringify(out);
});
const after = await guards();
const undoLabel = await page.evaluate(() => window.editor.history.undo()?.label);
const back = await guards();
await page.evaluate(() => void window.editor.history.redo());
const redone = await guards();
check('apply_prefab updates every instance and what scripts spawn', !applied.isError && after === '[[1,2],[1,2],[1,2]]', `${applied.text} ${after}`);
check('it undoes and redoes in one step', undoLabel === 'Claude Code: apply prefab Guard' && back === '[[1,2],[0,1],[0,1]]' && redone === after, `${undoLabel} ${back} ${redone}`);
// The inspector's Apply: what was added to the instance is in it once.
await page.evaluate(async () => {
  const ed = window.editor;
  const b = window.engine.scene.findByName('Guard B');
  b.add(window.engine.scene.findByName('Torus').clone());
  await ed.applyPrefab(b);
});
check("the editor's Apply doesn't double added objects", (await guards()) === '[[2,2],[2,2],[2,2]]', await guards());

// --- Play with input
await call('write_script', {
  name: 'Mover',
  source: "import { Script, input } from 'messier';\nexport default class Mover extends Script {\n  start() { console.log('mover ready'); }\n  update(dt: number) {\n    if (input.isDown('KeyL')) this.transform.position[0] += 4 * dt;\n    if (input.pressed('GamepadSouth')) console.log('south');\n    if (input.pressed('KeyB')) throw new Error('bang');\n  }\n}\n",
});
await call('add_behaviour', { object: 'Torus', behaviour: 'Mover' });
const early = await call('send_input', { steps: [{ time: 0, down: ['KeyL'] }] });
check('input needs Play', early.isError && early.text.includes('call play first'));
const played = await call('play', { watch: ['Torus'] });
check('play starts the real game', played.data?.playing && played.data.view.width > 100 && played.data.log.some((l) => l.message === 'mover ready'), played.text.slice(0, 300));
const x0 = played.data.objects[0].position[0];
const pushed = await call('send_input', { steps: [{ time: 0, down: ['KeyL', 'GamepadSouth'] }, { time: 0.5, up: ['KeyL', 'GamepadSouth'] }], watch: ['Torus'] });
const dx = pushed.data.objects[0].position[0] - x0;
check('keys held for half a second move it for half a second', dx > 1.5 && dx < 2.6 && pushed.data.log.some((l) => l.message === 'south'), `${dx} ${JSON.stringify(pushed.data.log)}`);
const change = await call('set_transform', { object: 'Torus', position: [0, 0, 0] });
check('a change during Play is refused', change.isError && change.text.includes('playing'));
const away = await call('get_scene', { scene: 'Arcade' });
check('so is another scene', away.isError && away.text.includes('stop Play first'), away.text);
const seen = await call('screenshot');
check('a screenshot during Play is what the player sees', seen.image?.mimeType === 'image/jpeg' && seen.text.includes('game camera'), seen.text);
const banged = await call('send_input', { steps: [{ time: 0, down: ['KeyB'] }] });
check('script errors are reported', banged.data.errors.some((e) => e.script === 'Mover' && e.message.includes('bang')), JSON.stringify(banged.data.errors));
const stopped = await call('stop');
check('stop puts the scene back', stopped.data.playing === false && (await page.evaluate(() => !window.engine.playing && window.engine.scene.findByName('Torus').transform.position[0])) === 0.5, stopped.text.slice(0, 200));
const waiting2 = call('play', { seconds: 20 });
await page.waitForFunction(() => window.engine.playing, { timeout: 5000 });
await page.keyboard.press('Escape');
const cut = await waiting2;
check('the user stopping Play ends the call', cut.data.ended === 'the user stopped Play' && cut.data.playing === false, cut.text.slice(0, 200));

// --- Tools that need the whole project run on a copy of it
const ran = await call('run_scene', { seconds: 0.5, watch: ['Torus'] });
check('run_scene plays a copy of the browser project', ran.where === 'copy of the editor: Demo' && ran.data?.frames === 30 && ran.data.log.some((l) => l.message === 'mover ready'), ran.text.slice(0, 300));
const nope = await call('create_scene', { name: 'Lost' });
check('what would only write to the copy is refused', nope.isError && nope.text.includes('writes files'));

// --- A reload connects again; a new code doesn't let the old one back in
await new Promise((r) => setTimeout(r, 1500)); // the autosave
await ready();
await page.waitForFunction(() => window.editor.bridge.connected, { timeout: 5000 });
check('a reload connects again', (await call('get_editor_state')).data?.project === 'Demo');
await call('pair_editor', { new: true });
await page.waitForFunction(() => !window.editor.bridge.connected, { timeout: 5000 });
check('a new code lets go of the editor, and the old one is forgotten', (await page.evaluate(() => sessionStorage.length)) === 0 && (await call('get_editor_state')).isError);

check('no console errors/warnings', errors.length === 0, errors.join(' | '));
await browser.close();
server.stdin.end();
const exit = await new Promise((done) => server.on('exit', done));
check('the server exits with its client', exit === 0, String(exit));
console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
