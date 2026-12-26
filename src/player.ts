// Runtime of a built game (File → Build). The editor bundles this file into the exported page, next to the
// project data: a .messier file in base64 (deflated when the element's data-encoding says so), inside
// <script id="messier-project" type="application/octet-stream">.
// It plays the project's scenes in order, starting with the first, through each scene's camera.
import {
  BROWSER_HINT, Engine, GraphicsError, Project, ProjectResources, adapterName, ScriptAsset, ScriptLibrary, audio, createBasisTranscoder, input, save, sceneManager, setLayers2D, quality,
  setTextureTranscoder, type GraphicsBackend, type GraphicsFailure, type SaveStorage,
} from './engine';
import { bindGamepads, bindPointer, bindTextInput, isGameTextInput, isMobileDevice } from './inputBinding';

// Keys the browser would otherwise act on (scrolling, Space activating focused elements).
const CAPTURED_KEYS = new Set(['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Tab']);

/** Tells the author's report address which graphics path the game got, if they set one (startupScript() in gamePage.ts). */
declare const messierReport: (graphics: GraphicsBackend | 'none', reason?: GraphicsFailure, gpu?: string) => void;

async function main(): Promise<void> {
  // The page has already said so, and reported it.
  if (!navigator.gpu) return;
  const canvas = document.getElementById('game') as HTMLCanvasElement;
  // Games with KTX2 textures carry Basis Universal's transcoder: its script defined BASIS, its WebAssembly is inline.
  const basis = document.getElementById('messier-basis');
  const BASIS = (globalThis as { BASIS?: Parameters<typeof createBasisTranscoder>[0] }).BASIS;
  if (basis && BASIS) setTextureTranscoder(() => createBasisTranscoder(BASIS, base64ToBytes((basis.textContent ?? '').trim())));
  let project: Project;
  try {
    const element = document.getElementById('messier-project');
    let bytes = base64ToBytes((element?.textContent ?? '').trim());
    const encoding = element?.dataset.encoding;
    if (encoding) bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(encoding as CompressionFormat))).arrayBuffer());
    project = Project.decode(bytes);
    // A split build's large assets are files beside the page, fetched as scenes need them.
    project.fetchFile = async (url) => {
      let res: Response;
      try {
        res = await fetch(url);
      } catch (err) {
        if (location.protocol === 'file:') {
          throw new Error('this game loads its assets as separate files: serve it over HTTP (a web host, itch.io); browsers don\'t load them for a page opened from the disk');
        }
        throw err;
      }
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    };
  } catch (err) {
    fail('This game is damaged', (err as Error).message);
    return;
  }

  let engine: Engine;
  try {
    engine = await Engine.create(canvas);
  } catch (err) {
    if (err instanceof GraphicsError) {
      fail('WebGPU unavailable', `${err.message}\n${BROWSER_HINT}`);
      messierReport('none', err.reason);
    } else fail('The game could not start', (err as Error).message);
    return;
  }
  messierReport(engine.renderer.backend, undefined, adapterName(engine.renderer.adapter));
  engine.showGrid = false;
  engine.useSceneCamera = true;
  if (engine.renderer.softwareAdapter) {
    const name = adapterName(engine.renderer.adapter);
    notice(
      `This browser is drawing without the graphics card${name ? ` (${name})` : ''}, so the game may run slowly. Turning on ` +
        'hardware acceleration in its settings or trying another browser may help; on Linux, Chrome needs Vulkan (see chrome://gpu).',
    );
  }

  input.setActions(project.input.actions);
  audio.setBuses(project.audio.buses);
  setLayers2D(project.layers2D);
  // The project's quality level; `auto` starts lower on a phone (and on a software adapter, which the renderer reports).
  quality.setDevice({ mobile: isMobileDevice() });
  quality.set(project.quality);
  // Save data stays in this browser, kept apart by the game's title: hosts like itch.io serve every upload from a new
  // path (and many games from one origin), so the title is what stays the same when a game is updated.
  let storage: SaveStorage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // Storage blocked (a sandboxed frame): saves last until the page closes.
  }
  save.setStorage(storage, project.build.title.trim() || project.name);
  const scripts = new ScriptLibrary();
  scripts.onRuntimeError = (asset, diag, isNew) => {
    if (isNew) console.error(`${asset.name}.ts${diag.line ? `:${diag.line}` : ''}: ${diag.message}${diag.object ? ` (on ${diag.object})` : ''}`);
  };
  for (const { name, source } of project.scripts) scripts.add(new ScriptAsset(name, source));
  for (const asset of scripts.compileAll()) {
    for (const d of asset.diagnostics) console.error(`${asset.name}.ts${d.line ? `:${d.line}` : ''}: ${d.message}`);
  }

  const resources = new ProjectResources(project);
  sceneManager.attach(engine, {
    names: project.scenes.map((s) => s.name),
    load: async (index, progress) => {
      const warnings: string[] = [];
      const scene = await resources.instantiate(project.scenes[index], scripts, warnings, progress);
      const offline = warnings.find((w) => w.includes('serve it over HTTP'));
      if (offline) {
        fail('Open this game from a web server', offline.replace(/^[^:]*: this game/, 'This game'));
        throw new Error(offline);
      }
      for (const w of warnings) console.warn(w);
      return scene;
    },
  });
  bindInput(canvas);
  showLoading(true);
  // The first load makes the scene active and running; it starts with Play already on.
  engine.setPlaying(true);
  if (!(await sceneManager.loadScene(0))) {
    // A more specific message (a split build opened from the disk) may be showing already.
    if (document.getElementById('error')?.hidden !== false) fail('The game could not start', 'Its first scene failed to load. See the console for details.');
    return;
  }
  engine.start();
  canvas.focus();
  // Expose for console tinkering.
  Object.assign(window, { engine, sceneManager });
}

function bindInput(canvas: HTMLCanvasElement): void {
  // Browsers start audio only after the player interacted with the page.
  window.addEventListener('pointerdown', () => audio.resume(), true);
  window.addEventListener('keydown', (e) => {
    audio.resume();
    if (e.ctrlKey || e.metaKey || e.altKey) return; // leave browser shortcuts alone
    input.keyDown(e.code);
    // The page doesn't scroll, but the text box for text fields gets its keys.
    if (CAPTURED_KEYS.has(e.code) && !isGameTextInput(e.target)) e.preventDefault();
  });
  window.addEventListener('keyup', (e) => input.keyUp(e.code));
  window.addEventListener('blur', () => input.reset());
  canvas.addEventListener('pointerdown', () => canvas.focus());
  bindPointer(canvas);
  bindGamepads();
  bindTextInput(canvas);
}

/**
 * A progress bar while scenes load: at once for the first one, after a moment for later ones (a quick load shouldn't
 * flash it).
 */
function showLoading(first: boolean): void {
  const box = document.getElementById('loading');
  const bar = box?.firstElementChild as HTMLElement | null;
  if (!box || !bar) return;
  let timer = 0;
  const update = (fraction: number) => {
    bar.style.width = `${Math.round(fraction * 100)}%`;
    if (!sceneManager.isLoading) {
      clearTimeout(timer);
      timer = 0;
      box.hidden = true;
    } else if (box.hidden && !timer) {
      timer = window.setTimeout(() => {
        timer = 0;
        if (sceneManager.isLoading) box.hidden = false;
      }, first ? 0 : 300);
      first = false;
    }
  };
  sceneManager.loadProgress.connect(update);
}

function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** A note over the game that the player can close. */
function notice(message: string): void {
  const box = document.getElementById('notice');
  if (!box) return;
  box.querySelector('span')!.textContent = message;
  box.querySelector('button')!.addEventListener('click', () => {
    box.hidden = true;
    document.getElementById('game')?.focus();
  });
  box.hidden = false;
}

function fail(title: string, message: string): void {
  const box = document.getElementById('error')!;
  box.hidden = false;
  const h = document.createElement('h2');
  h.textContent = title;
  const p = document.createElement('p');
  p.textContent = message;
  box.replaceChildren(h, p);
  console.error(`${title}: ${message}`);
}

void main();
