import { ASSETS_DIR, dirName, fileName, type Asset } from '../engine';
import type { Editor } from './editor';
import { ContextMenu, type MenuEntry } from './contextMenu';
import { kindOf } from './project';
import { Thumbnails } from './thumbnails';
import { button, el } from './ui';

/** dataTransfer type of an asset dragged out of the Assets panel; the value is the asset id. */
export const ASSET_MIME = 'application/x-messier-asset';
/** dataTransfer type of an object dragged out of the hierarchy; the value is its GameObject id. */
export const OBJECT_MIME = 'application/x-messier-object';

const ICONS = { model: '◆', image: '▣', sound: '♪', prefab: '⬢', animation: '◷', other: '·' } as const;
const HINTS = {
  model: 'Drag into the viewport or onto an object in the hierarchy',
  prefab: 'A prefab: drag into the viewport or the hierarchy to add an instance',
  image: 'Drag onto an object to use as its texture, or onto the sky; double-click for the sky',
  sound: 'Drag into the viewport for an Audio Source',
  animation: 'An animation clip: drag onto an object to add it to its Animator; double-click for the selected object',
  other: 'Used by a model next to it',
} as const;

/** The size slider's value (0…100) is kept per browser; 0 is the list, anything above a grid of icons. */
const DEFAULT_SIZE = 30;
const SIZE_KEY = 'messier.assetIconSize';
const MIN_ICON = 40;
const MAX_ICON = 128;
const iconSize = (value: number) => Math.round(MIN_ICON + ((MAX_ICON - MIN_ICON) * (value - 1)) / 99);

/**
 * The project's imported files: assets/ of a folder project, by directory. New files appear as they're added to the
 * folder (or dropped here). Rows drag into the viewport, the hierarchy and the inspector.
 */
export class AssetsPanel {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly thumbnails: Thumbnails;
  private readonly slider: HTMLInputElement;
  private dirty = true;

  constructor(private readonly editor: Editor) {
    this.list = el('div', { class: 'panel-body assets-list', tabindex: '0' });
    this.thumbnails = new Thumbnails(editor);
    this.thumbnails.onChange = () => this.markDirty();
    this.slider = el('input', { type: 'range', class: 'assets-size', min: 0, max: 100, step: 1, 'aria-label': 'Icon size' });
    this.slider.title = 'Icon size (all the way left: list)';
    this.slider.value = String(readSize());
    this.slider.addEventListener('input', () => this.applySize());
    this.applySize();
    const importBtn = button('＋ Import', () => this.editor.pickFiles(), 'btn btn-small');
    importBtn.title = 'Import files into the project';
    const close = button('✕', () => this.editor.toggleAssets(false), 'btn btn-small');
    close.title = 'Hide the assets';
    this.root = el('section', { id: 'assets-panel', class: 'assets-panel', 'aria-label': 'Assets' }, [
      el('div', { class: 'panel-title panel-title-row' }, [el('span', { text: 'Assets' }), el('div', { class: 'group' }, [this.slider, importBtn, close])]),
      this.list,
    ]);
    // Files dropped here are imported without being placed in the scene; an object from the hierarchy becomes a prefab.
    this.list.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files') || e.dataTransfer?.types.includes(OBJECT_MIME)) {
        e.preventDefault();
        this.list.classList.add('drop-target');
      }
    });
    this.list.addEventListener('dragleave', () => this.list.classList.remove('drop-target'));
    this.list.addEventListener('drop', (e) => {
      const objectId = e.dataTransfer?.getData(OBJECT_MIME);
      if (!e.dataTransfer?.types.includes('Files') && !objectId) return;
      e.preventDefault();
      e.stopPropagation();
      this.list.classList.remove('drop-target');
      if (objectId) {
        const obj = this.editor.scene.find((o) => String(o.id) === objectId);
        if (obj) void this.editor.createPrefab(obj);
        return;
      }
      void this.editor.project.importFiles(Array.from(e.dataTransfer?.files ?? []));
    });
    // Cheap to rebuild, but only when something changed and at most once a frame.
    const tick = () => {
      if (this.dirty) this.render();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  markDirty(): void {
    this.dirty = true;
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  setVisible(visible: boolean): void {
    this.root.hidden = !visible;
    // Thumbnails are only made while the panel shows.
    if (visible) this.markDirty();
  }

  private get grid(): boolean {
    return Number(this.slider.value) > 0;
  }

  /** The slider moved: a list, or icons of its size (a CSS variable, so resizing doesn't rebuild the rows). */
  private applySize(): void {
    const value = Number(this.slider.value);
    if (this.grid !== this.list.classList.contains('assets-grid')) this.markDirty();
    this.list.classList.toggle('assets-grid', this.grid);
    if (value > 0) this.list.style.setProperty('--asset-icon', `${iconSize(value)}px`);
    try {
      localStorage.setItem(SIZE_KEY, String(value));
    } catch {
      // Private mode: the size just isn't remembered.
    }
  }

  private render(): void {
    this.dirty = false;
    const pm = this.editor.project;
    const assets = [...pm.assets].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    this.thumbnails.retain(assets);
    const rows: HTMLElement[] = [];
    let lastDir: string | null = null;
    for (const a of assets) {
      const dir = a.path ? dirName(a.path) : '';
      if (dir && dir !== lastDir) rows.push(el('div', { class: 'asset-dir', text: `${dir}/` }));
      lastDir = dir;
      rows.push(this.row(a, dir ? dir.split('/').length : 0));
    }
    if (!rows.length) {
      rows.push(el('p', {
        class: 'hint assets-empty',
        text: pm.folderName
          ? `Drop files here, onto the viewport, or into the ${ASSETS_DIR}/ folder of ${pm.folderName}.`
          : 'Drop models, images and sounds here or onto the viewport. Drag an object here from the hierarchy to make a prefab.',
      }));
    }
    this.list.replaceChildren(...rows);
  }

  private row(a: Asset, depth: number): HTMLElement {
    const kind = kindOf(a);
    const label = a.path ? fileName(a.path) : a.files[0]?.name ?? a.name;
    const thumb = this.visible ? this.thumbnails.get(a) : null;
    const icon = thumb
      ? el('img', { class: 'asset-thumb-img', src: thumb, alt: '', draggable: 'false' })
      : el('span', { class: 'asset-glyph', text: ICONS[kind] });
    const row = el('div', {
      class: `asset-row${this.grid ? ' asset-tile' : ''} asset-${kind}`,
      draggable: kind === 'other' ? undefined : 'true',
      title: `${a.path ? `${ASSETS_DIR}/${a.path}` : label}\n${HINTS[kind]}`,
      'data-asset': a.id,
    }, [el('span', { class: `asset-icon icon-${kind}` }, [icon]), el('span', { class: 'asset-name', text: label })]);
    if (!this.grid) row.style.paddingLeft = `${10 + depth * 12}px`;
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData(ASSET_MIME, a.id);
      e.dataTransfer?.setData('text/plain', label);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
    });
    row.addEventListener('dblclick', () => this.use(a));
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      ContextMenu.open(this.menu(a), e.clientX, e.clientY);
    });
    return row;
  }

  /** The obvious thing to do with an asset: place a model, prefab or sound, show an image as the sky. */
  private use(a: Asset): void {
    const kind = kindOf(a);
    if (kind === 'image') {
      const tex = this.editor.project.texture(a.id);
      if (tex) this.editor.setSkyImage(tex);
    } else if (kind === 'animation') {
      const clip = this.editor.project.animationClip(a.id);
      const obj = this.editor.selected;
      if (clip && obj) this.editor.addAnimationClip(obj, clip);
      else if (!obj) this.editor.notify('Select an object to add the animation to', 'error');
    } else if (kind !== 'other') {
      const obj = this.editor.placeAsset(a);
      if (obj) this.editor.focusSelected();
    }
  }

  private menu(a: Asset): MenuEntry[] {
    const kind = kindOf(a);
    const pm = this.editor.project;
    const entries: MenuEntry[] = [];
    if (kind === 'model' || kind === 'sound' || kind === 'prefab') entries.push({ label: 'Add to Scene', action: () => this.use(a) });
    if (kind === 'image') entries.push({ label: 'Use as Sky', action: () => this.use(a) });
    if (entries.length) entries.push('separator');
    entries.push(
      {
        label: 'Rename…',
        action: () => {
          const name = prompt('New name', a.name);
          if (name) void pm.renameAsset(a, name);
        },
      },
      {
        label: 'Delete',
        action: () => {
          const uses = pm.usesOf(a.id);
          const where = pm.folderName ? ` from ${pm.folderName}` : '';
          const note = uses ? ` The open scene uses it ${uses} time${uses > 1 ? 's' : ''}; those objects keep it until the scene reloads.` : '';
          if (confirm(`Delete ${a.path ?? a.name}${where}?${note}`)) void pm.deleteAsset(a);
        },
      },
    );
    return entries;
  }
}

function readSize(): number {
  try {
    const v = Number(localStorage.getItem(SIZE_KEY) ?? DEFAULT_SIZE);
    return Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : DEFAULT_SIZE;
  } catch {
    return DEFAULT_SIZE;
  }
}

function sortKey(a: Asset): string {
  return (a.path ?? a.name).toLowerCase();
}
