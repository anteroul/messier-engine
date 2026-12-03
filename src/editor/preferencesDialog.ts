import { DEFAULT_PREFERENCES, PREFERENCE_RANGES, THEMES, preferences, type EditorPreferences, type Theme } from './preferences';
import { button, checkboxRow, el, numberRow, selectRow, type Binding } from './ui';

// ☰ → Preferences…: the editor's own preferences (preferences.ts). Project and scene settings live elsewhere (Build
// dialog, scene inspector), since they travel with the project.

type NumberKey = { [K in keyof EditorPreferences]: EditorPreferences[K] extends number ? K : never }[keyof EditorPreferences];

export class PreferencesDialog {
  readonly root: HTMLElement;
  private readonly bindings: Binding[] = [];
  private readonly closeX: HTMLButtonElement;
  private returnFocus: HTMLElement | null = null;

  constructor() {
    this.root = el('div', { class: 'build-dialog preferences-dialog', id: 'preferences-dialog' });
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
    const header = el('div', { class: 'build-header' }, [el('h2', { id: 'preferences-dialog-title', text: 'Preferences' }), closeX]);

    const resetLayout = button('Reset panel layout', () => preferences.set({ panelSizes: {} }), 'btn btn-small');
    resetLayout.title = 'Put the hierarchy, inspector and bottom panel back to their default sizes';

    const card = el('div', { class: 'build-card preferences-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'preferences-dialog-title' }, [
      header,
      el('div', { class: 'build-section', text: 'Appearance' }),
      this.theme(),
      this.number('Code font size', 'codeFontSize', 1, 0),
      el('div', { class: 'build-section', text: 'Snapping' }),
      this.number('Move step', 'translateStep', 0.05, 3),
      this.number('Rotate step (°)', 'rotateStep', 1, 2),
      this.number('Scale step', 'scaleStep', 0.05, 3),
      el('div', { class: 'build-section', text: 'Viewport camera' }),
      this.number('Orbit sensitivity', 'orbitSensitivity', 0.1, 2),
      this.number('Zoom sensitivity', 'zoomSensitivity', 0.1, 2),
      this.number('Fly speed', 'flySpeed', 0.5, 2),
      this.checkbox('Show grid at start', 'showGrid'),
      el('div', { class: 'build-section', text: 'Editor' }),
      this.checkbox('Mute audio', 'muted'),
      el('div', { class: 'row' }, [el('span', { class: 'row-label', text: 'Layout' }), el('div', { class: 'row-controls' }, [resetLayout])]),
      el('p', { class: 'build-hint', text: 'Kept in this browser, not in the project.' }),
      el('div', { class: 'build-footer' }, [
        button('Restore defaults', () => preferences.reset(), 'btn preferences-reset'),
        button('Close', () => this.close(), 'btn'),
      ]),
    ]);
    this.root.append(card);
    preferences.onChange(() => this.sync());
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.root.hidden = false;
    this.sync();
    // Not the first field: number inputs keep Escape to themselves, and Esc should close the dialog.
    this.closeX.focus();
  }

  close(): void {
    if (this.root.hidden) return;
    // A number being typed into commits on blur, before the dialog goes.
    if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) document.activeElement.blur();
    this.root.hidden = true;
    this.returnFocus?.focus();
    this.returnFocus = null;
  }

  private sync(): void {
    for (const b of this.bindings) b.sync();
  }

  private number(label: string, key: NumberKey, step: number, precision: number): HTMLElement {
    const [min, max] = PREFERENCE_RANGES[key];
    const r = numberRow(label, () => preferences.get()[key], (v) => preferences.set({ [key]: v }), { step, min, max, precision });
    r.row.title = `Default: ${DEFAULT_PREFERENCES[key]}`;
    this.bindings.push(r.binding);
    return r.row;
  }

  private theme(): HTMLElement {
    const names: Record<Theme, string> = { dark: 'Dark', light: 'Light', system: 'Match the system' };
    const r = selectRow('Theme', [...THEMES], () => preferences.get().theme, (v) => preferences.set({ theme: v as Theme }), (o) => names[o as Theme]);
    this.bindings.push(r.binding);
    return r.row;
  }

  private checkbox(label: string, key: 'showGrid' | 'muted'): HTMLElement {
    const r = checkboxRow(label, () => preferences.get()[key], (v) => preferences.set({ [key]: v }));
    this.bindings.push(r.binding);
    return r.row;
  }
}
