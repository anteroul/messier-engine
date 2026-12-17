import { DEFAULT_LAYER_2D, Renderer2D, layerNameProblem, setLayers2D, type Project } from '../engine';
import type { Editor } from './editor';
import { button, el } from './ui';

// ☰ → 2D Layers…: the project's 2D layers (src/engine/layers2D.ts), saved in project.json. A 2D renderer draws over
// every layer listed before its own; 'Default' (where renderers start) can move but not go.

export class LayersDialog {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly unused: HTMLElement;
  private readonly newName: HTMLInputElement;
  private readonly closeX: HTMLButtonElement;
  private shown = '';
  private returnFocus: HTMLElement | null = null;

  constructor(private readonly editor: Editor) {
    this.root = el('div', { class: 'build-dialog layers-dialog', id: 'layers-dialog' });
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
    const closeX = (this.closeX = button('×', () => this.close(), 'btn btn-small'));
    closeX.title = 'Close (Esc)';
    closeX.setAttribute('aria-label', 'Close');
    const header = el('div', { class: 'build-header' }, [el('h2', { id: 'layers-dialog-title', text: '2D Layers' }), closeX]);
    const hint = el('p', { class: 'build-hint' });
    hint.innerHTML =
      'Shapes, images, text and widgets draw in the layer their <code>Layer</code> names: each layer over the ones above ' +
      'it in this list, and within a layer by <code>Order</code>, then the hierarchy (children over their parents). Renaming a ' +
      'layer renames it in the scenes too. World and ' +
      "screen space stay apart: the HUD is always over the world. Scripts draw between them with <code>draw2d.layer('UI')</code>.";
    this.list = el('ol', { class: 'layers-list', 'aria-label': 'Layers, bottom to top' });
    this.newName = el('input', { class: 'text', type: 'text', spellcheck: 'false', placeholder: 'Effects', 'aria-label': 'New layer name' });
    this.newName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.addLayer();
    });
    const newRow = el('div', { class: 'build-field input-new' }, [el('span', { text: 'New layer' }), this.newName, button('Add layer', () => this.addLayer(), 'btn')]);
    this.unused = el('p', { class: 'build-hint' });
    this.status = el('span', { class: 'build-status', role: 'status' });
    const footer = el('div', { class: 'build-footer' }, [this.status, button('Close', () => this.close(), 'btn')]);
    this.root.append(
      el('div', { class: 'build-card layers-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'layers-dialog-title' }, [
        header,
        hint,
        this.list,
        newRow,
        this.unused,
        footer,
      ]),
    );
  }

  private get project(): Project {
    return this.editor.project.project;
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.root.hidden = false;
    this.status.textContent = '';
    this.render();
    this.closeX.focus();
  }

  close(): void {
    if (this.root.hidden) return;
    if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) document.activeElement.blur();
    this.root.hidden = true;
    this.returnFocus?.focus();
  }

  /** Shows the project's layers again if they changed (project.json edited outside, an agent). */
  refresh(): void {
    if (this.isOpen && JSON.stringify(this.project.layers2D) !== this.shown) this.render();
  }

  private render(): void {
    const layers = this.project.layers2D;
    this.shown = JSON.stringify(layers);
    this.list.replaceChildren(...layers.map((name, i) => this.row(name, i, layers.length)));
    // Layers the open scene's renderers name that aren't in the list.
    const used = new Set<string>();
    this.editor.scene.traverse((o) => {
      for (const r of o.getComponents(Renderer2D)) used.add(r.layer);
    });
    const missing = [...used].filter((n) => !layers.includes(n));
    this.unused.textContent = missing.length ? `Used in this scene but not a layer (drawn as Default): ${missing.join(', ')}` : '';
  }

  private row(layer: string, index: number, count: number): HTMLElement {
    const fixed = layer === DEFAULT_LAYER_2D;
    const name = el('input', { class: 'text input-name', type: 'text', spellcheck: 'false', 'aria-label': 'Layer name' });
    name.value = layer;
    if (fixed) {
      name.readOnly = true;
      name.title = 'Where 2D renderers start; it can move, but not be renamed or deleted';
    }
    name.addEventListener('change', () => {
      const next = name.value.trim();
      if (next === layer) return;
      const problem = layerNameProblem(next, this.project.layers2D);
      if (problem) {
        this.status.textContent = problem;
        name.value = layer;
        return;
      }
      // The objects drawn in it move along (not undoable, like the list itself).
      const { uses, scenes } = this.editor.project.renameLayer2D(layer, next);
      this.save(this.project.layers2D.map((n) => (n === layer ? next : n)));
      this.status.textContent = uses
        ? `Renamed to ${next}, and in ${uses} object${uses === 1 ? '' : 's'} in ${scenes} scene${scenes === 1 ? '' : 's'}. Prefabs keep the old name.`
        : `Renamed to ${next}`;
    });
    const move = (by: number) => {
      const list = [...this.project.layers2D];
      list.splice(index, 1);
      list.splice(index + by, 0, layer);
      this.save(list);
      // Keep the focus on the moved layer's button, so it can move again.
      const moved = this.list.querySelector<HTMLElement>(`[data-layer="${CSS.escape(layer)}"]`);
      moved?.querySelector<HTMLButtonElement>(by < 0 ? '.layer-back' : '.layer-front')?.focus();
    };
    // Up the list is further back.
    const back = button('▲', () => move(-1), 'btn btn-small layer-back');
    back.title = 'Draw further back';
    back.setAttribute('aria-label', `Move ${layer} back`);
    back.disabled = index === 0;
    const front = button('▼', () => move(1), 'btn btn-small layer-front');
    front.title = 'Draw further in front';
    front.setAttribute('aria-label', `Move ${layer} to the front`);
    front.disabled = index === count - 1;
    const remove = button('Delete', () => this.save(this.project.layers2D.filter((n) => n !== layer)), 'btn btn-small input-delete');
    remove.disabled = fixed;
    if (fixed) remove.title = "Default can't be deleted";
    const row = el('li', { class: 'layers-row' }, [name, back, front, remove]);
    row.dataset.layer = layer;
    return row;
  }

  private addLayer(): void {
    const name = this.newName.value.trim();
    const problem = layerNameProblem(name, this.project.layers2D);
    if (problem) {
      this.status.textContent = problem;
      this.newName.focus();
      return;
    }
    this.save([...this.project.layers2D, name]);
    this.newName.value = '';
    this.status.textContent = `${name} added, in front of the others`;
  }

  /** Makes `layers` the project's, in use at once (the inspector's Layer menus list them). */
  private save(layers: string[]): void {
    this.project.layers2D = layers;
    setLayers2D(layers);
    this.render();
    this.editor.inspector.refresh();
    this.editor.project.markChanged();
  }
}
