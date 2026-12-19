import './editor/editor.css';
import { Engine, adapterName, audio, basisFactory, createBasisTranscoder, save, setTextureTranscoder, urlResolver } from './engine';
import { Editor } from './editor/editor';
import { buildDemoProject } from './demoProject';
import { bindTheme } from './editor/theme';

// KTX2 textures: Basis Universal's transcoder (public/basis/), fetched the first time one loads.
setTextureTranscoder(async () => {
  const base = `${import.meta.env.BASE_URL}basis/`;
  const [script, wasm] = await Promise.all([fetch(`${base}basis_transcoder.js`), fetch(`${base}basis_transcoder.wasm`)]);
  if (!script.ok || !wasm.ok) throw new Error(`Could not get the KTX2 transcoder (HTTP ${script.status}, ${wasm.status})`);
  return createBasisTranscoder(basisFactory(await script.text()), new Uint8Array(await wasm.arrayBuffer()));
});

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function main(): Promise<void> {
  bindTheme();
  for (const el of document.querySelectorAll('.app-version')) el.textContent = __APP_VERSION__;
  const canvas = $<HTMLCanvasElement>('gpu-canvas');
  let engine: Engine;
  try {
    engine = await Engine.create(canvas);
  } catch (err) {
    const box = $('error');
    box.hidden = false;
    box.innerHTML = `<div><h2>WebGPU unavailable</h2><p>${(err as Error).message}</p>
      <p>Use a recent Chromium-based browser (Chrome / Edge 113+) or Firefox 141+.<br/>
      On Linux Chromium you may need <code>--enable-unsafe-webgpu --enable-features=Vulkan</code>
      or <code>chrome://flags/#enable-unsafe-webgpu</code>.</p></div>`;
    console.error(err);
    return;
  }

  const editor = new Editor(engine, {
    viewport: $('viewport'),
    canvas,
    hierarchy: $('hierarchy'),
    inspector: $('inspector'),
    toolbar: $('toolbar'),
    stats: $('stats'),
    toasts: $('toasts'),
    dropOverlay: $('drop-overlay'),
    importInput: $<HTMLInputElement>('import-input'),
    help: $('help'),
    scriptsView: $('scripts-view'),
  });

  engine.start();
  if (engine.renderer.softwareAdapter) {
    const name = adapterName(engine.renderer.adapter);
    editor.notify(
      `WebGPU is drawing on the CPU${name ? ` (${name})` : ''}, not the graphics card, so everything runs slowly. ` +
        'In Chrome on Linux, turn on Vulkan (--use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan) ' +
        'and check chrome://gpu.',
      'error',
      20,
    );
  }
  // Expose for console tinkering.
  Object.assign(window, { engine, editor, audio, save });

  // Continue where the last session left off, or start with the demo.
  if (!(await editor.project.restoreAutosave())) await loadDemo(editor);
}

async function loadDemo(editor: Editor): Promise<void> {
  const warnings: string[] = [];
  const project = await buildDemoProject(urlResolver(`${import.meta.env.BASE_URL}models/`), warnings);
  for (const w of warnings) editor.notify(w, 'error');
  await editor.project.openProject(project);
  editor.restoreLegacyScripts();
}

void main();
