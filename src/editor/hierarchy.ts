import { AudioSource, Image2D, Mask2D, Renderer2D, Text2D, type GameObject } from '../engine';
import { ASSET_MIME, OBJECT_MIME } from './assets';
import { kindOf } from './project';
import { el, matchesQuery, searchInput } from './ui';
import type { Editor } from './editor';

/**
 * Scene tree panel: selection (click, Ctrl/Cmd+click, Shift+click), collapse, drag-and-drop re-parenting, and a search
 * box that shows only the objects whose names match, with their ancestors for context.
 */
export class HierarchyPanel {
  private dirty = true;
  private readonly collapsed = new Set<number>();
  private readonly rows = new Map<GameObject, HTMLElement>();
  private readonly rowObjects = new WeakMap<HTMLElement, GameObject>();
  private dragged: GameObject | null = null;
  private readonly search: HTMLInputElement;
  private query = '';

  constructor(
    private readonly editor: Editor,
    private readonly container: HTMLElement,
  ) {
    this.search = searchInput('Search objects', (query) => {
      this.query = query;
      this.markDirty();
    });
    // Enter selects every match, and hands the keyboard to the tree (F focuses them, Delete deletes them…).
    this.search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !this.query) return;
      e.preventDefault();
      const matches = this.visibleOrder().filter((o) => matchesQuery(o.name, this.query));
      if (matches.length) {
        this.editor.selection.setMany(matches, matches[0]);
        container.focus({ preventScroll: true });
      }
    });
    container.before(el('div', { class: 'panel-search' }, [this.search]));
    // Dropping on empty space moves the object to the scene root.
    container.addEventListener('dragover', (e) => {
      if (this.dragged || e.dataTransfer?.types.includes(ASSET_MIME)) e.preventDefault();
    });
    container.addEventListener('drop', (e) => {
      const assetId = e.dataTransfer?.getData(ASSET_MIME);
      if (assetId) {
        // From the Assets panel: onto a row places it under that object, onto empty space at the top level.
        e.preventDefault();
        const row = (e.target as HTMLElement).closest<HTMLElement>('.tree-row');
        const parent = (row && this.rowObjects.get(row)) || this.editor.scene.root;
        const asset = this.editor.project.assets.find((a) => a.id === assetId);
        const clip = asset && kindOf(asset) === 'animation' ? this.editor.project.animationClip(asset.id) : null;
        // An animation clip goes onto the object it's dropped on, not under it.
        if (clip) {
          if (parent !== this.editor.scene.root) this.editor.addAnimationClip(parent, clip);
        } else if (asset) this.editor.placeAsset(asset, undefined, parent);
        return;
      }
      if (!this.dragged || e.target !== container) return;
      e.preventDefault();
      this.editor.reparent(this.dragged, this.editor.scene.root);
      this.dragged = null;
    });
    // Focusable, so keyboard shortcuts can target the hierarchy; clicking empty space clears the selection.
    container.tabIndex = 0;
    container.addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).closest('.tree-row')) this.editor.selection.clear();
    });
    container.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const row = (e.target as HTMLElement).closest<HTMLElement>('.tree-row');
      // Focus first, so the menu hands focus back here and the panel's shortcuts keep working afterwards.
      container.focus({ preventScroll: true });
      this.editor.openHierarchyMenu(row ? (this.rowObjects.get(row) ?? null) : null, e.clientX, e.clientY);
    });
  }

  /** Objects in the order their rows are shown (collapsed subtrees left out). */
  visibleOrder(): GameObject[] {
    return [...this.rows.keys()];
  }

  /** Ctrl+F: puts the cursor in the search box. */
  focusSearch(): void {
    this.search.focus();
    this.search.select();
  }

  markDirty(): void {
    this.dirty = true;
  }

  update(): void {
    if (this.dirty) this.rebuild();
  }

  private rebuild(reveal = false): void {
    this.dirty = false;
    // Keep the scroll position: a rebuild (after any edit) shouldn't jump, or close an open context menu by scrolling.
    const scrollTop = this.container.scrollTop;
    this.rows.clear();
    const list = el('div', { class: 'tree' });
    const query = this.query;
    // While searching: the matches and their ancestors, expanded whatever was collapsed.
    const shown = query ? this.matching(query) : null;
    const visit = (obj: GameObject, depth: number) => {
      if (shown && !shown.has(obj)) return;
      list.append(this.makeRow(obj, depth, shown ? matchesQuery(obj.name, query) : null));
      if (shown || !this.collapsed.has(obj.id)) for (const c of obj.children) visit(c, depth + 1);
    };
    for (const c of this.editor.scene.root.children) visit(c, 0);
    if (this.editor.scene.root.children.length === 0) list.append(el('div', { class: 'empty', text: 'Scene is empty' }));
    else if (shown?.size === 0) list.append(el('div', { class: 'empty', text: `No objects match “${this.search.value.trim()}”` }));
    this.container.replaceChildren(list);
    this.container.scrollTop = scrollTop;
    this.updateSelection(reveal);
  }

  /** The objects whose names match the query, and their ancestors. */
  private matching(query: string): Set<GameObject> {
    const shown = new Set<GameObject>();
    const visit = (obj: GameObject): boolean => {
      let keep = matchesQuery(obj.name, query);
      for (const c of obj.children) if (visit(c)) keep = true;
      if (keep) shown.add(obj);
      return keep;
    };
    for (const c of this.editor.scene.root.children) visit(c);
    return shown;
  }

  /** `match`: while searching, whether the row's own name matches (false: an ancestor shown for context). */
  private makeRow(obj: GameObject, depth: number, match: boolean | null = null): HTMLElement {
    // Search results show every match expanded, so there's nothing to collapse.
    const hasChildren = obj.children.length > 0 && match === null;
    const toggle = el('span', { class: 'tree-toggle', text: hasChildren ? (this.collapsed.has(obj.id) ? '▸' : '▾') : '' });
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.collapsed.has(obj.id)) this.collapsed.delete(obj.id);
      else this.collapsed.add(obj.id);
      this.markDirty();
    });
    const is2D = !obj.mesh && !!obj.getComponent(Renderer2D);
    const sound = !obj.mesh && !is2D && !!obj.getComponent(AudioSource);
    const icon = obj.light ? '✦' : obj.camera ? '◉' : obj.mesh ? '◆' : is2D ? (obj.getComponent(Text2D) ? 'T' : obj.getComponent(Image2D) ? '▣' : obj.getComponent(Mask2D) ? '⬚' : '▢') : sound ? '♪' : '○';
    const iconClass = obj.light ? 'icon-light' : obj.camera ? 'icon-camera' : obj.mesh ? 'icon-mesh' : is2D ? 'icon-2d' : sound ? 'icon-audio' : 'icon-empty';
    // Prefab instances: their roots and the objects that come from the prefab are tinted.
    const prefab = obj.prefab ? (obj.prefabMissing ? ' prefab-missing' : ' prefab-root') : obj.prefabNode !== null && this.editor.prefabRootOf(obj) ? ' prefab-part' : '';
    const found = match === null ? '' : match ? ' search-match' : ' search-context';
    const row = el('div', { class: `tree-row${obj.visible ? '' : ' hidden-obj'}${prefab}${found}`, draggable: 'true', title: obj.name }, [
      toggle,
      el('span', { class: `tree-icon ${iconClass}`, text: icon }),
      el('span', { class: 'tree-name', text: obj.name }),
    ]);
    row.style.paddingLeft = `${6 + depth * 14}px`;
    row.addEventListener('click', (e) => {
      const sel = this.editor.selection;
      if (e.shiftKey) sel.range(obj, this.visibleOrder());
      else if (e.ctrlKey || e.metaKey) sel.toggle(obj);
      else sel.set(obj);
    });
    row.addEventListener('dblclick', () => this.editor.focusSelected());

    row.addEventListener('dragstart', (e) => {
      this.dragged = obj;
      e.dataTransfer?.setData('text/plain', String(obj.id));
      e.dataTransfer?.setData(OBJECT_MIME, String(obj.id));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove';
    });
    row.addEventListener('dragend', () => {
      this.dragged = null;
      row.classList.remove('drop-target');
    });
    row.addEventListener('dragover', (e) => {
      if (!this.dragged || this.dragged === obj || this.dragged.isAncestorOf(obj)) return;
      e.preventDefault();
      row.classList.add('drop-target');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
    row.addEventListener('drop', (e) => {
      row.classList.remove('drop-target');
      if (!this.dragged || this.dragged === obj || this.dragged.isAncestorOf(obj)) return;
      e.preventDefault();
      e.stopPropagation();
      this.collapsed.delete(obj.id);
      this.editor.reparent(this.dragged, obj);
      this.dragged = null;
    });
    this.rows.set(obj, row);
    this.rowObjects.set(row, obj);
    return row;
  }

  /** Highlights the selected rows; with `reveal`, expands and scrolls to the active object. */
  updateSelection(reveal = true): void {
    const sel = this.editor.selected;
    // Expand ancestors so the active object is visible.
    if (sel && reveal) {
      let expanded = false;
      for (let p = sel.parent; p; p = p.parent) if (this.collapsed.delete(p.id)) expanded = true;
      if (expanded) {
        this.rebuild(true);
        return;
      }
    }
    const selection = this.editor.selection;
    for (const [obj, row] of this.rows) {
      row.classList.toggle('selected', selection.has(obj));
      row.classList.toggle('active', obj === sel);
    }
    if (reveal) this.rows.get(sel!)?.scrollIntoView({ block: 'nearest' });
  }
}
