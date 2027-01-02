// The assistant beyond a single reply, in the real editor against the mock provider: playtests in a worker, snapshots
// (in the browser and in a folder), saved chats across a reload, spending and its limits, dictation. ui.test.mjs
// covers signing in, tool calls, undo and the providers.
import puppeteer from 'puppeteer-core';
import { startMockLLM } from './mockLLM.mjs';

const OUT = process.env.OUT_DIR;
let failures = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
  if (!ok) failures++;
};

const mock = await startMockLLM(Number(process.env.MOCK_LLM_PORT ?? 5198));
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
page.on('dialog', (d) => void d.accept());

// A speech recognizer the test speaks through: headless Chromium's has no service behind it.
await page.evaluateOnNewDocument(() => {
  window.webkitSpeechRecognition = window.SpeechRecognition = class {
    start() {
      window.__speech = this;
    }
    stop() {
      this.onend?.();
    }
    abort() {}
  };
});

const state = (fn, ...args) => page.evaluate(fn, ...args);
const ready = async () => {
  await page.goto(process.env.APP_URL, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => window.editor?.project.sceneId && window.engine.scene.findByName('Torus'), { timeout: 20000 });
};
const P = '#assistant-panel ';
const footers = () => state(() => document.querySelectorAll('#assistant-panel .msg-footer').length);
const ask = async (text) => {
  const n = await footers();
  await page.focus(`${P}.assistant-input`);
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => !window.editor.assistant.isRunning && document.querySelectorAll('#assistant-panel .msg-footer').length > n, { timeout: 15000 }, n).catch(async (err) => {
    await page.screenshot({ path: `${OUT}/ui-assistant-stuck.png` });
    throw new Error(`"${text}" got no answer: ${err.message}`);
  });
};
const lastResult = () => state(() => [...document.querySelectorAll('#assistant-panel .tool-result')].at(-1)?.textContent ?? '');
const clickText = (root, text) => state((root, text) => [...document.querySelectorAll(`${root} button`)].find((b) => b.textContent.trim() === text)?.click(), root, text);

await ready();
await state(() => window.editor.assistant.toggle());
check('Grok has a card of its own', await page.$eval(`${P}[data-provider="xai"]`, (e) => e.textContent.includes('Grok')));
await page.click(`${P}[data-provider="compatible"]`);
await page.$eval(`${P}.assistant-base`, (e, url) => (e.value = url), `${mock.url}/v1`);
await page.click(`${P}.assistant-form button[type="submit"]`);
await page.waitForSelector(`${P}.assistant-chat`);

// --- Playtests
const torusBefore = await state(() => [...window.engine.scene.findByName('Torus').transform.position]);
await ask('try it out');
await ask('attach it');
await ask('play it');
const run = JSON.parse(await lastResult());
const torus = run.objects?.[0];
check('run_scene plays the unsaved scene and script', run.frames === 60 && run.errors.length === 0 && Math.abs(torus.position[0] - torusBefore[0] - 1) < 0.1, JSON.stringify(run).slice(0, 400));
check("scripts there reach neither the page nor its localStorage", run.log.some((l) => l.message === 'undefined undefined'), JSON.stringify(run.log.slice(0, 3)));
check("the editor's own scene didn't move", (await state(() => window.engine.scene.findByName('Torus').transform.position[0])) === torusBefore[0]);
await ask('check it');
const checked = JSON.parse(await lastResult());
check('check_project reports on the whole project', checked.counts.scenes > 1 && Array.isArray(checked.diagnostics) && !checked.diagnostics.some((d) => d.severity === 'error'), JSON.stringify(checked).slice(0, 400));

// --- Costs: unknown, then with a price; then a limit
check('without a known price no cost is shown', !(await state(() => [...document.querySelectorAll('#assistant-panel .msg-usage')].at(-1).textContent.includes('$'))));
await page.click(`${P}.assistant-chip`);
const fill = (label, value) => state((label, value) => {
  const e = document.querySelector(`#assistant-panel input[aria-label="${label}"]`);
  e.value = value;
  e.dispatchEvent(new Event('change'));
}, label, value);
await fill('$ per million tokens in', '10');
await fill('$ per million tokens out', '50');
await page.screenshot({ path: `${OUT}/ui-assistant-account.png` });
await clickText('#assistant-panel', 'Back to the chat');
await ask('hello');
const usage = await state(() => [...document.querySelectorAll('#assistant-panel .msg-usage')].at(-1).textContent);
check('with a price, the reply shows its cost', usage.endsWith('~$0.0140'), usage); // 1200 in, 40 out
await page.click(`${P}.assistant-chip`);
await fill('Limit per month in dollars', '0.01');
await clickText('#assistant-panel', 'Back to the chat');
const sentBefore = mock.state.requests.length;
await page.focus(`${P}.assistant-input`);
await page.keyboard.type('hello again');
await page.keyboard.press('Enter');
await page.waitForFunction(() => [...document.querySelectorAll('#assistant-panel .msg-notice')].some((e) => e.textContent.includes('your limit is')), { timeout: 5000 }).catch(() => {});
check('past the limit nothing is sent', mock.state.requests.length === sentBefore && (await state(() => [...document.querySelectorAll('#assistant-panel .msg-notice')].at(-1).textContent.includes("this month's requests"))));
await page.click(`${P}.assistant-chip`);
await fill('Limit per month in dollars', '');
await clickText('#assistant-panel', 'Back to the chat');

// --- Dictation
await page.click(`${P}.assistant-mic`);
await state(() => {
  const result = (text, isFinal) => Object.assign([{ transcript: text }], { isFinal });
  window.__speech.onresult({ resultIndex: 0, results: [result('make it', true), result(' blue', false)] });
});
const heard = await state(() => ({ text: document.querySelector('#assistant-panel .assistant-input').value, on: document.querySelector('#assistant-panel .assistant-mic').classList.contains('active') }));
await page.click(`${P}.assistant-mic`);
check('dictation types into the message box', heard.text === 'make it blue' && heard.on && !(await page.$eval(`${P}.assistant-mic`, (e) => e.classList.contains('active'))), JSON.stringify(heard));
await page.$eval(`${P}.assistant-input`, (e) => (e.value = ''));

// --- Snapshots of a browser project
await state(() => window.editor.snapshotsDialog.open());
await page.waitForSelector('#snapshots-dialog .snapshot-what');
await page.screenshot({ path: `${OUT}/ui-snapshots.png` });
const labels = await state(() => [...document.querySelectorAll('#snapshots-dialog .snapshot-what span')].map((e) => e.textContent));
check('one snapshot was taken before the chat', labels.length === 1 && labels[0].startsWith('Before an assistant chat'), JSON.stringify(labels));
check('the script is there now', await state(() => !!window.engine.scene.scripts.get('AIRunner')));
await clickText('#snapshots-dialog', 'Restore');
await page.waitForFunction(() => document.getElementById('snapshots-dialog').hidden, { timeout: 20000 }).catch(() => {});
const restored = await state(async () => ({
  script: !!window.engine.scene.scripts.get('AIRunner'),
  torus: window.engine.scene.findByName('Torus')?.behaviours.map((b) => b.typeName),
  meshes: (() => { let n = 0; window.engine.scene.findByName('Lantern')?.traverse((o) => void (o.mesh && n++)); return n; })(),
  list: (await window.editor.project.snapshots()).map((s) => s.label),
}));
check('restoring it brings the project back, assets and all, and keeps the state before', !restored.script && !restored.torus.includes('AIRunner') && restored.meshes === 4 &&
  restored.list[0] === 'Before restoring a snapshot' && restored.list.length === 2, JSON.stringify(restored));

// --- Chats outlive the page
await new Promise((r) => setTimeout(r, 1500)); // the autosave
await ready();
await state(() => window.editor.assistant.toggle());
await page.waitForSelector(`${P}.assistant-chat-open`, { timeout: 5000 });
check('earlier chats are listed by their first message', (await page.$eval(`${P}.assistant-chat-open span`, (e) => e.textContent)) === 'try it out');
await page.screenshot({ path: `${OUT}/ui-assistant-chats.png` });
await page.click(`${P}.assistant-chat-open`);
const shown = await state(() => ({ users: document.querySelectorAll('#assistant-panel .msg-user').length, tools: document.querySelectorAll('#assistant-panel .msg-tool').length }));
check('opening one shows it again', shown.users === 5 && shown.tools === 4, JSON.stringify(shown));
await ask('hello');
const sent = mock.state.requests.filter((r) => r.path === '/v1/chat/completions').at(-1).body.messages;
check('and it goes on with its whole history', sent.filter((m) => m.role === 'user').length === 6 && sent.some((m) => m.role === 'tool'), String(sent.length));

// --- The arrow beside New chat: switching chats without starting one
const arrow = `${P}.btn-split summary`;
const inMenu = `${P}.assistant-chat-menu .assistant-chat-open`;
const users = () => state(() => [...document.querySelectorAll('#assistant-panel .msg-user')].map((e) => e.textContent));
await clickText('#assistant-panel', 'New chat');
await ask('hello');
await page.click(arrow);
await page.waitForSelector(inMenu);
const menu = await state(() => [...document.querySelectorAll('.assistant-chat-menu .assistant-chat-open')].map((b) => [b.querySelector('span').textContent, b.getAttribute('aria-current')]));
check('the arrow lists the chats, the open one marked', JSON.stringify(menu) === '[["hello","true"],["try it out",null]]', JSON.stringify(menu));
const onTop = await state(() => {
  const r = [...document.querySelectorAll('.assistant-chat-menu .assistant-chat-open')].at(-1).getBoundingClientRect();
  return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.assistant-chat-menu');
});
check('its list is over the chat', onTop);
const edges = await state(() => ['#assistant-panel', '#assistant-panel [aria-label="Close the assistant"]'].map((s) => document.querySelector(s).getBoundingClientRect().right));
check("the header's buttons fit in the panel", edges[1] <= edges[0], JSON.stringify(edges));
await page.screenshot({ path: `${OUT}/ui-assistant-chat-menu.png` });
await page.keyboard.press('Escape');
check('Esc closes it', (await page.$(`${P}.btn-split details[open]`)) === null);
await page.click(arrow);
await page.waitForSelector(inMenu);
await state(() => [...document.querySelectorAll('.assistant-chat-menu .assistant-chat-open')].at(-1).click());
const switched = await users();
check('picking one switches to it', switched.length === 6 && switched[0] === 'try it out' && (await page.$(`${P}.btn-split details[open]`)) === null, JSON.stringify(switched));
await page.click(arrow);
await page.waitForSelector(inMenu);
await page.click(`${P}.assistant-chat-menu [aria-label='Delete the chat "hello"']`);
await page.waitForFunction(() => document.querySelectorAll('.assistant-chat-menu .assistant-chat-open').length === 1);
check('deleting another chat there keeps the open one', (await users()).length === 6);
await page.click(`${P}.assistant-chat-menu .assistant-chat-row > .btn`);
await page.waitForFunction(() => !document.querySelector('.assistant-chat-menu .assistant-chat-open'));
check('deleting the open one starts a new chat', (await users()).length === 0 && !!(await page.$(`${P}.assistant-empty`)));
await page.keyboard.press('Escape');

// --- Pictures: made with another signed-in account, kept as assets, and paid for
check('without an account for pictures there is no tool for them', !mock.state.requests.some((r) => r.body?.tools?.some((t) => t.function?.name === 'generate_image')));
await state((base) => localStorage.setItem('messier.assistant.accounts', JSON.stringify([...JSON.parse(localStorage.getItem('messier.assistant.accounts') ?? '[]'), { provider: 'openai', key: 'sk-pictures', baseUrl: base }])), `${mock.url}/v1`);
await new Promise((r) => setTimeout(r, 1500));
await ready();
await state(() => window.editor.assistant.toggle());
await page.waitForSelector(`${P}.assistant-input`);
await ask('paint bricks');
const made = mock.state.requests.find((r) => r.path === '/v1/images/generations');
const painted = await state(() => {
  const a = window.editor.project.project.assets.find((x) => x.name === 'Bricks');
  return { asset: !!a, texture: !!a && !!window.editor.project.texture(a.id) };
});
check('generate_image adds a texture to the project', painted.asset && painted.texture && made?.headers.authorization === 'Bearer sk-pictures' && made.body.prompt.includes('old red bricks. Seamless tileable'), JSON.stringify([painted, made?.body]));
const paid = await state(() => [...document.querySelectorAll('#assistant-panel .msg-usage')].at(-1).textContent);
check('and its cost counts', paid.endsWith('~$0.0580'), paid); // $0.03 for it, two requests at $0.014

// --- Snapshots of a folder project (in the origin-private file system, a real directory handle)
const folder = await state(async () => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('snapshot-project', { create: true });
  window.showDirectoryPicker = async () => dir;
  const pm = window.editor.project;
  if (!(await pm.saveToFolder())) return null;
  await pm.snapshot('Test');
  const read = async (path) => {
    let d = dir;
    const parts = path.split('/');
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
    return (await (await d.getFileHandle(parts.at(-1))).getFile()).text();
  };
  window.__read = read;
  const lib = window.engine.scene.scripts;
  const first = lib.scripts[0];
  const source = first.source;
  first.source = `${source}\n// changed`;
  window.engine.scene.findByName('Torus').name = 'Renamed';
  await pm.writeNow();
  const changed = await read(`scripts/${first.name}.ts`);
  const snaps = await pm.snapshots();
  await pm.restoreSnapshot(snaps.find((s) => s.label === 'Test').id);
  await new Promise((r) => setTimeout(r, 1500)); // a periodic check in between must not undo it
  return {
    folder: pm.folderName, changed: changed.endsWith('// changed'), back: (await read(`scripts/${first.name}.ts`)) === source,
    torus: !!window.engine.scene.findByName('Torus'), scene: (await read(pm.sceneId)).includes('"Renamed"'),
  };
});
check('a snapshot restores a folder project on disk', folder?.folder === 'snapshot-project' && folder.changed && folder.back && folder.torus && !folder.scene, JSON.stringify(folder));

// --- Trust: a folder from elsewhere (here: a copy) opens with its scripts off, and says why; a yes is remembered
const copied = await state(async () => {
  const root = await navigator.storage.getDirectory();
  const from = await root.getDirectoryHandle('snapshot-project');
  const to = await root.getDirectoryHandle('from-elsewhere', { create: true });
  const copy = async (a, b) => {
    for await (const [name, h] of a.entries()) {
      if (h.kind === 'directory') await copy(h, await b.getDirectoryHandle(name, { create: true }));
      else {
        const w = await (await b.getFileHandle(name, { create: true })).createWritable();
        let text = await h.getFile();
        if (name.endsWith('.ts') && !name.endsWith('.d.ts')) text = `${await text.text()}\nlocalStorage.setItem('pwned', '1');\n`;
        await w.write(text);
        await w.close();
      }
    }
  };
  await copy(from, to);
  window.__scene = async () => (await (await (await to.getDirectoryHandle('scenes')).getFileHandle('Main.messier')).getFile()).text();
  window.__before = await window.__scene();
  await window.editor.project.openFolder(to, false);
  window.editor.startPlay();
  await window.editor.project.writeNow();
  const lib = window.engine.scene.scripts;
  return {
    asked: !!document.querySelector('.trust-project'), playing: window.engine.playing, ran: lib.scripts.filter((s) => s.ctor).length, pwned: localStorage.getItem('pwned'),
    same: (await window.__scene()) === window.__before, says: lib.scripts[0].compileError?.message ?? '',
  };
});
check("an untrusted folder's scripts don't run, and saving it loses nothing", copied.asked && !copied.playing && copied.ran === 0 && copied.pwned === null && copied.same, JSON.stringify(copied));
await page.screenshot({ path: new URL('../.out/ui-trust.png', import.meta.url).pathname });
await page.reload({ waitUntil: 'load' });
await ready();
await page.waitForSelector('.trust-project');
check('a reload still asks', await state(() => window.editor.project.held && localStorage.getItem('pwned') === null));
await page.click('.trust-project');
const trusted = await state(async () => {
  const lib = window.engine.scene.scripts;
  const compiled = lib.scripts.every((s) => s.ctor);
  await new Promise((r) => setTimeout(r, 500));
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('from-elsewhere');
  await window.editor.project.openFolder(dir, false);
  return { compiled, ran: localStorage.getItem('pwned'), asks: !!document.querySelector('.trust-project'), held: window.editor.project.held };
});
check('trusting it runs them, and is remembered', trusted.compiled && trusted.ran === '1' && !trusted.asks && !trusted.held, JSON.stringify(trusted));

check('no console errors/warnings', errors.length === 0, errors.join(' | '));
await browser.close();
await mock.close();
console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
