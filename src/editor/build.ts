import { assetsUseKTX2, basisFactory, isQualityLevel, projectUsesPhysics, readReportUrl, streamsSeparately, type Project, type ProjectScene } from '../engine';
import { compressTextures, createBasisEncoder, type TextureEncoder } from '../textureCompression';
import type { Editor } from './editor';
import { compressProject, gameHTML, gameTitle, hasCamera, type BasisFiles } from '../gamePage';
import { createZip } from '../zip';

// File → Build: a Unity-style Build Settings dialog (which scenes go in, in what order) and the export itself, a .zip
// with one self-contained index.html: the game runtime (messier-player.js, see scripts/player-plugin.mjs) and the
// project's built scenes, scripts and assets as an embedded .messier file. It opens straight from the file system.

const PLAYER_URL = `${import.meta.env.BASE_URL}messier-player.js`;
const PLAYER_LITE_URL = `${import.meta.env.BASE_URL}messier-player-lite.js`;

export class BuildDialog {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly titleInput: HTMLInputElement;
  private readonly physicsSelect: HTMLSelectElement;
  private readonly physicsHint: HTMLSpanElement;
  private readonly compressSelect: HTMLSelectElement;
  private readonly splitSelect: HTMLSelectElement;
  private readonly qualitySelect: HTMLSelectElement;
  private readonly reportInput: HTMLInputElement;
  private readonly buildButton: HTMLButtonElement;
  private readonly status: HTMLElement;
  private dragged: string | null = null;
  private building = false;

  constructor(private readonly editor: Editor) {
    this.root = el('div', 'build-dialog');
    this.root.id = 'build-dialog';
    this.root.hidden = true;
    this.root.addEventListener('click', (e) => {
      if (e.target === this.root) this.close();
    });
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        this.close();
      }
    });

    const card = el('div', 'build-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'build-dialog-title');
    const header = el('div', 'build-header');
    const h = el('h2');
    h.id = 'build-dialog-title';
    h.textContent = 'Build Settings';
    const closeX = button('×', 'btn btn-small', () => this.close());
    closeX.title = 'Close (Esc)';
    closeX.setAttribute('aria-label', 'Close');
    header.append(h, closeX);

    const listTitle = el('div', 'build-section');
    listTitle.textContent = 'Scenes In Build';
    this.list = el('ul', 'build-scenes');
    this.list.setAttribute('aria-label', 'Scenes in build');
    const hint = el('p', 'build-hint');
    hint.innerHTML =
      'Drag to reorder. The first scene starts the game. Scripts switch scenes with ' +
      '<code>sceneManager.loadScene(name or index)</code>.';

    const titleRow = el('label', 'build-field');
    const titleLabel = el('span');
    titleLabel.textContent = 'Game title';
    this.titleInput = el('input', 'text');
    this.titleInput.type = 'text';
    this.titleInput.spellcheck = false;
    this.titleInput.addEventListener('change', () => {
      const p = this.project;
      const title = this.titleInput.value.trim();
      p.build.title = title === p.name ? '' : title;
      this.editor.project.markChanged();
    });
    titleRow.append(titleLabel, this.titleInput);

    // Physics: left out of games whose scenes and scripts don't use it, unless asked for.
    const physicsRow = el('label', 'build-field');
    const physicsLabel = el('span');
    physicsLabel.textContent = 'Physics';
    this.physicsSelect = el('select', 'build-physics');
    for (const [value, text] of [['auto', 'When used'], ['always', 'Always']]) {
      const o = el('option');
      o.value = value;
      o.textContent = text;
      this.physicsSelect.append(o);
    }
    this.physicsSelect.addEventListener('change', () => {
      const p = this.project;
      if (this.physicsSelect.value === 'always') p.build.physics = 'always';
      else delete p.build.physics;
      this.editor.project.markChanged();
      this.refresh();
    });
    this.physicsHint = el('span', 'build-physics-hint');
    physicsRow.append(physicsLabel, this.physicsSelect, this.physicsHint);

    // Compress textures: PNG and JPEG textures become KTX2 in the game (the encoder loads only for that).
    const compressRow = el('label', 'build-field');
    const compressLabel = el('span');
    compressLabel.textContent = 'Compress textures';
    this.compressSelect = el('select', 'build-compress');
    for (const [value, text] of [['off', 'Off'], ['smaller', 'When smaller'], ['always', 'Always']]) {
      const o = el('option');
      o.value = value;
      o.textContent = text;
      this.compressSelect.append(o);
    }
    this.compressSelect.addEventListener('change', () => {
      const p = this.project;
      const v = this.compressSelect.value;
      if (v === 'off') delete p.build.compressTextures;
      else p.build.compressTextures = v === 'always' ? 'always' : true;
      this.editor.project.markChanged();
    });
    const compressHint = el('span', 'build-physics-hint');
    compressHint.textContent = 'KTX2, compressed on the GPU: when it makes the game smaller, or always (for GPU memory)';
    compressRow.append(compressLabel, this.compressSelect, compressHint);

    const footer = el('div', 'build-footer');
    this.status = el('span', 'build-status');
    this.status.setAttribute('role', 'status');
    this.buildButton = button('Build', 'btn build-run', () => void this.build());
    this.buildButton.title = 'Download the game as a .zip';
    footer.append(this.status, button('Close', 'btn', () => this.close()), this.buildButton);

    // Assets: in the page (opens from the disk), or files beside it loaded per scene (needs a web server).
    const splitRow = el('label', 'build-field');
    const splitLabel = el('span');
    splitLabel.textContent = 'Assets';
    this.splitSelect = el('select', 'build-split');
    for (const [value, text] of [['inline', 'In the page'], ['split', 'Separate files']]) {
      const o = el('option');
      o.value = value;
      o.textContent = text;
      this.splitSelect.append(o);
    }
    this.splitSelect.addEventListener('change', () => {
      const p = this.project;
      if (this.splitSelect.value === 'split') p.build.split = true;
      else delete p.build.split;
      this.editor.project.markChanged();
    });
    const splitHint = el('span', 'build-physics-hint');
    splitHint.textContent = 'Separate files load per scene (faster start on a web host), but the game must then be served over HTTP';
    splitRow.append(splitLabel, this.splitSelect, splitHint);

    // Quality: the tier the game starts at; `auto` picks one for the device and follows the frame rate.
    const qualityRow = el('label', 'build-field');
    const qualityLabel = el('span');
    qualityLabel.textContent = 'Quality';
    this.qualitySelect = el('select', 'build-quality');
    for (const [value, text] of [['auto', 'Auto'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]) {
      const o = el('option');
      o.value = value;
      o.textContent = text;
      this.qualitySelect.append(o);
    }
    this.qualitySelect.addEventListener('change', () => {
      const v = this.qualitySelect.value;
      this.project.quality = isQualityLevel(v) ? v : 'auto';
      this.editor.project.markChanged();
    });
    const qualityHint = el('span', 'build-physics-hint');
    qualityHint.textContent = 'Auto starts lower on phones and steps down (or back up) with the frame rate; scripts can change it with quality.set()';
    qualityRow.append(qualityLabel, this.qualitySelect, qualityHint);

    // Graphics report: where the game says which graphics path it got; nothing is sent without an address.
    const reportRow = el('label', 'build-field');
    const reportLabel = el('span');
    reportLabel.textContent = 'Graphics report';
    this.reportInput = el('input', 'text build-report');
    this.reportInput.type = 'url';
    this.reportInput.placeholder = 'Off (https://…)';
    this.reportInput.spellcheck = false;
    this.reportInput.addEventListener('change', () => {
      const p = this.project;
      const url = readReportUrl(this.reportInput.value);
      if (url) p.build.reportUrl = url;
      else if (!this.reportInput.value.trim()) delete p.build.reportUrl;
      else this.editor.notify('The graphics report needs an address starting with https:// (or http://)', 'error');
      this.reportInput.value = p.build.reportUrl ?? '';
      this.editor.project.markChanged();
    });
    const reportHint = el('span', 'build-physics-hint');
    reportHint.textContent = 'The game posts which graphics it got (WebGPU, software or none) to this address, once per visit';
    reportRow.append(reportLabel, this.reportInput, reportHint);

    card.append(header, listTitle, this.list, hint, titleRow, physicsRow, compressRow, splitRow, qualityRow, reportRow, footer);
    this.root.append(card);
  }

  private get project(): Project {
    return this.editor.project.project;
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    // The current scene's latest edits go into the build, so make sure the project has them.
    this.editor.project.flush();
    this.root.hidden = false;
    this.status.textContent = '';
    this.refresh();
    this.buildButton.focus();
  }

  close(): void {
    this.root.hidden = true;
  }

  refresh(): void {
    const p = this.project;
    this.titleInput.value = gameTitle(p);
    this.titleInput.placeholder = p.name;
    this.physicsSelect.value = p.build.physics ?? 'auto';
    this.compressSelect.value = p.build.compressTextures === 'always' ? 'always' : p.build.compressTextures ? 'smaller' : 'off';
    this.splitSelect.value = p.build.split ? 'split' : 'inline';
    this.qualitySelect.value = p.quality;
    this.reportInput.value = p.build.reportUrl ?? '';
    this.physicsHint.textContent = projectUsesPhysics(p) ? 'included' : 'left out (4.4 MB smaller): nothing uses it';
    const entries = p.buildList();
    let index = 0;
    this.list.replaceChildren(
      ...entries.map(({ scene, enabled }, i) => {
        const li = el('li', 'build-scene');
        li.dataset.id = scene.id;
        li.draggable = true;
        li.classList.toggle('excluded', !enabled);
        const grip = el('span', 'build-grip');
        grip.textContent = '⠿';
        grip.setAttribute('aria-hidden', 'true');
        const label = el('label', 'build-name');
        const check = el('input');
        check.type = 'checkbox';
        check.checked = enabled;
        check.addEventListener('change', () => this.update(entries.map((e) => (e.scene === scene ? { ...e, enabled: check.checked } : e))));
        const name = el('span');
        name.textContent = scene.name;
        label.append(check, name);
        const idx = el('span', 'build-index');
        idx.textContent = enabled ? String(index++) : '';
        idx.title = enabled ? 'Build index' : '';
        const move = (delta: number) => {
          const j = i + delta;
          if (j < 0 || j >= entries.length) return;
          const next = [...entries];
          [next[i], next[j]] = [next[j], next[i]];
          this.update(next);
          this.list.querySelector<HTMLButtonElement>(`[data-id="${scene.id}"] .build-move-${delta < 0 ? 'up' : 'down'}`)?.focus();
        };
        const up = button('▲', 'btn btn-small build-move-up', () => move(-1));
        up.title = 'Move up';
        up.disabled = i === 0;
        const down = button('▼', 'btn btn-small build-move-down', () => move(1));
        down.title = 'Move down';
        down.disabled = i === entries.length - 1;
        li.append(grip, label, idx, up, down);
        this.bindDrag(li, entries);
        return li;
      }),
    );
    this.buildButton.disabled = this.building || index === 0;
    if (index === 0 && !this.building) this.status.textContent = 'Select at least one scene.';
    else if (!this.building && this.status.textContent === 'Select at least one scene.') this.status.textContent = '';
  }

  private update(entries: { scene: ProjectScene; enabled: boolean }[]): void {
    this.project.build.scenes = entries.map((e) => ({ id: e.scene.id, enabled: e.enabled }));
    this.editor.project.markChanged();
    this.refresh();
  }

  private bindDrag(li: HTMLElement, entries: { scene: ProjectScene; enabled: boolean }[]): void {
    li.addEventListener('dragstart', (e) => {
      this.dragged = li.dataset.id!;
      e.dataTransfer?.setData('text/plain', li.dataset.id!);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      li.classList.add('dragging');
    });
    li.addEventListener('dragend', () => {
      this.dragged = null;
      for (const r of this.list.children) r.classList.remove('dragging', 'drop-before', 'drop-after');
    });
    li.addEventListener('dragover', (e) => {
      if (!this.dragged || this.dragged === li.dataset.id) return;
      e.preventDefault();
      const after = e.offsetY > li.clientHeight / 2;
      li.classList.toggle('drop-before', !after);
      li.classList.toggle('drop-after', after);
    });
    li.addEventListener('dragleave', () => li.classList.remove('drop-before', 'drop-after'));
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = entries.findIndex((x) => x.scene.id === this.dragged);
      if (from < 0 || this.dragged === li.dataset.id) return;
      const after = e.offsetY > li.clientHeight / 2;
      const next = [...entries];
      const [moved] = next.splice(from, 1);
      const target = next.findIndex((x) => x.scene.id === li.dataset.id);
      next.splice(target + (after ? 1 : 0), 0, moved);
      this.update(next);
    });
  }

  /** Builds the selected scenes and downloads the game. */
  async build(): Promise<boolean> {
    if (this.building) return false;
    const pm = this.editor.project;
    if (this.editor.engine.playing) this.editor.stopPlay();
    const warnings: string[] = [];
    pm.flush(warnings);
    const project = this.project;
    const scenes = project.buildScenes();
    if (!scenes.length) {
      this.editor.notify('Select at least one scene to build', 'error');
      return false;
    }
    this.building = true;
    this.buildButton.disabled = true;
    this.status.textContent = 'Building…';
    try {
      // Games that use no physics get the runtime without Rapier (4.4 MB smaller).
      const physics = projectUsesPhysics(project, scenes);
      const url = physics ? PLAYER_URL : PLAYER_LITE_URL;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not get the game runtime (${url}: HTTP ${res.status})`);
      const runtime = await res.text();
      const title = gameTitle(project);
      const subset = project.subset(scenes);
      let compressed = '';
      if (project.build.compressTextures) {
        this.status.textContent = 'Compressing textures…';
        const report = await compressTextures(subset, subset.scenes, await basisEncoder(), decodeImage, project.build.compressTextures === 'always' ? 'always' : 'smaller');
        const before = report.compressed.reduce((n, c) => n + c.before, 0), after = report.compressed.reduce((n, c) => n + c.after, 0);
        if (report.compressed.length) compressed = `, ${report.compressed.length} texture${report.compressed.length > 1 ? 's' : ''} compressed (${kb(before)} → ${kb(after)})`;
        else if (report.notWorthIt) compressed = `, textures left as they are (compressing would save ${kb(report.notWorthIt.saved)}, less than the ${kb(report.notWorthIt.cost)} transcoder)`;
        const failed = report.skipped.filter((x) => x.warn);
        if (failed.length) warnings.push(`textures left uncompressed: ${failed.map((x) => `${x.name} (${x.reason})`).join(', ')}`);
      }
      const packed = subset.encodeSplit(project.build.split ? streamsSeparately : () => false);
      const html = gameHTML(title, runtime, await compressProject(packed.project), assetsUseKTX2(subset.assets) ? await basisFiles() : undefined, project.build.reportUrl);
      const zip = await createZip([{ name: 'index.html', data: html }, ...packed.files.map((f) => ({ name: f.path, data: f.bytes }))]);
      if (packed.files.length) compressed += `, ${packed.files.length} asset file${packed.files.length > 1 ? 's' : ''} beside the page`;
      const file = `${fileSafe(title)}.zip`;
      download(zip, file, 'application/zip');

      const broken = this.editor.scene.scripts.scripts.filter((s) => s.diagnostics.length > 0);
      const noCamera = scenes.filter((s) => !hasCamera(s.data.objects)).map((s) => s.name);
      if (broken.length) warnings.push(`${broken.map((s) => `${s.name}.ts`).join(', ')} ${broken.length > 1 ? 'have' : 'has'} errors`);
      if (noCamera.length) warnings.push(`${noCamera.join(', ')} ${noCamera.length > 1 ? 'have' : 'has'} no camera`);
      const size = zip.byteLength >= 1e6 ? `${(zip.byteLength / 1e6).toFixed(1)} MB` : `${Math.ceil(zip.byteLength / 1e3)} kB`;
      this.status.textContent = `Built ${file} (${scenes.length} scene${scenes.length > 1 ? 's' : ''}, ${size}${physics ? '' : ', without physics'}${compressed})`;
      this.editor.notify(`Built ${file}`, 'success');
      if (warnings.length) this.editor.notify(`Build warning: ${warnings.join('; ')}`, 'error');
      return true;
    } catch (err) {
      this.status.textContent = 'Build failed.';
      this.editor.notify(`Build failed: ${(err as Error).message}`, 'error');
      return false;
    } finally {
      this.building = false;
      this.refresh();
    }
  }
}

/** Basis Universal's transcoder and its license, as the editor serves them (public/basis/), for games with KTX2 textures. */
async function basisFiles(): Promise<BasisFiles> {
  const base = `${import.meta.env.BASE_URL}basis/`;
  const [script, wasm, license] = await Promise.all(['basis_transcoder.js', 'basis_transcoder.wasm', 'LICENSE'].map((f) => fetch(`${base}${f}`)));
  if (!script.ok || !wasm.ok || !license.ok) throw new Error('Could not get the KTX2 transcoder for the game');
  return { script: await script.text(), wasm: new Uint8Array(await wasm.arrayBuffer()), license: await license.text() };
}

let encoderReady: Promise<TextureEncoder> | null = null;

/** Basis Universal's encoder (public/basis/), fetched the first time a build compresses textures. */
function basisEncoder(): Promise<TextureEncoder> {
  return (encoderReady ??= (async () => {
    const base = `${import.meta.env.BASE_URL}basis/`;
    const [script, wasm] = await Promise.all([fetch(`${base}basis_encoder.js`), fetch(`${base}basis_encoder.wasm`)]);
    if (!script.ok || !wasm.ok) throw new Error('Could not get the texture encoder');
    return createBasisEncoder(basisFactory(await script.text()), new Uint8Array(await wasm.arrayBuffer()));
  })().catch((err) => {
    encoderReady = null;
    throw err;
  }));
}

/** An image the encoder can't read itself (WebP) as pixels, through the browser's decoder. */
async function decodeImage(bytes: Uint8Array, _name: string): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes.slice()]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    return { rgba: new Uint8Array(data.buffer), width: bitmap.width, height: bitmap.height };
  } catch {
    return null; // the build reports it as left uncompressed
  }
}

const kb = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} kB`);

function fileSafe(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'Game';
}

export function download(bytes: Uint8Array<ArrayBuffer>, name: string, type = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  return e;
}

function button(text: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className);
  b.type = 'button';
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}
