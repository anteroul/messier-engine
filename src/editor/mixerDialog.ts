import { AudioSource, audio, busNameProblem, type BusSettings, type Project } from '../engine';
import type { Editor } from './editor';
import { button, el } from './ui';

// ☰ → Audio Mixer…: the project's mixer buses (src/engine/audioBus.ts), saved in project.json. Changes are heard at
// once (in Play); solo is a listening aid and isn't saved.

export class MixerDialog {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly unused: HTMLElement;
  private readonly newName: HTMLInputElement;
  private readonly closeX: HTMLButtonElement;
  private shown = '';
  private returnFocus: HTMLElement | null = null;

  constructor(private readonly editor: Editor) {
    this.root = el('div', { class: 'build-dialog mixer-dialog', id: 'mixer-dialog' });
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
    const header = el('div', { class: 'build-header' }, [el('h2', { id: 'mixer-dialog-title', text: 'Audio Mixer' }), closeX]);
    const hint = el('p', { class: 'build-hint' });
    hint.innerHTML =
      'An Audio Source plays through the bus its <code>Bus</code> names (scripts: <code>audio.play(clip, { bus })</code>, ' +
      "<code>audio.bus('music').fadeTo(0, 2)</code>). Any name works; the buses here start as set.";
    this.list = el('div', { class: 'mixer-buses', role: 'list', 'aria-label': 'Buses' });
    this.newName = el('input', { class: 'text', type: 'text', spellcheck: 'false', placeholder: 'music', 'aria-label': 'New bus name' });
    this.newName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.addBus();
    });
    const newRow = el('div', { class: 'build-field input-new' }, [el('span', { text: 'New bus' }), this.newName, button('Add bus', () => this.addBus(), 'btn')]);
    this.unused = el('p', { class: 'build-hint' });
    this.status = el('span', { class: 'build-status', role: 'status' });
    const footer = el('div', { class: 'build-footer' }, [this.status, button('Close', () => this.close(), 'btn')]);
    this.root.append(
      el('div', { class: 'build-card mixer-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mixer-dialog-title' }, [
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

  /** Shows the project's buses again if they changed (project.json edited outside, an agent). */
  refresh(): void {
    if (this.isOpen && JSON.stringify(this.project.audio.buses) !== this.shown) this.render();
  }

  private render(): void {
    const buses = this.project.audio.buses;
    this.shown = JSON.stringify(buses);
    this.list.replaceChildren(...buses.map((b) => this.row(b)));
    if (!buses.length) this.list.append(el('p', { class: 'hint', text: 'No buses yet: every sound plays at the master volume.' }));
    // Buses the open scene's sources name that aren't set up here.
    const used = new Set<string>();
    this.editor.scene.traverse((o) => {
      const bus = o.getComponent(AudioSource)?.bus;
      if (bus) used.add(bus);
    });
    const missing = [...used].filter((n) => !buses.some((b) => b.name === n));
    this.unused.textContent = missing.length ? `Used in this scene but not set up (they play at full volume): ${missing.join(', ')}` : '';
  }

  private row(b: BusSettings): HTMLElement {
    const live = audio.bus(b.name);
    const name = el('input', { class: 'text input-name', type: 'text', spellcheck: 'false', 'aria-label': 'Bus name' });
    name.value = b.name;
    name.addEventListener('change', () => {
      const next = name.value.trim();
      if (next === b.name) return;
      const problem = busNameProblem(next) ?? (this.project.audio.buses.some((x) => x.name === next) ? `There's already a bus called "${next}"` : null);
      if (problem) {
        this.status.textContent = problem;
        name.value = b.name;
        return;
      }
      this.save(b.name, { ...b, name: next });
    });
    const volume = el('input', { type: 'range', min: 0, max: 2, step: 0.01, class: 'slider', 'aria-label': `${b.name} volume` });
    volume.value = String(b.volume);
    const value = el('span', { class: 'slider-value', text: b.volume.toFixed(2) });
    volume.addEventListener('input', () => {
      const v = parseFloat(volume.value);
      value.textContent = v.toFixed(2);
      live.volume = v;
    });
    volume.addEventListener('change', () => this.save(b.name, { ...b, volume: parseFloat(volume.value) }, false));
    const mute = el('input', { type: 'checkbox', 'aria-label': `Mute ${b.name}` });
    mute.checked = b.muted;
    mute.addEventListener('change', () => this.save(b.name, { ...b, muted: mute.checked }, false));
    const solo = el('input', { type: 'checkbox', 'aria-label': `Solo ${b.name}` });
    solo.checked = live.solo;
    solo.title = 'Only the soloed buses are heard (while you listen; not saved)';
    solo.addEventListener('change', () => (live.solo = solo.checked));
    const lowpass = el('input', { class: 'num', type: 'number', min: 0, max: 20000, step: 100, 'aria-label': `${b.name} low-pass (Hz)` });
    lowpass.value = String(b.lowpass);
    lowpass.title = 'Low-pass cutoff in Hz: muffles what is above it (under water, behind a wall). 0: off';
    lowpass.addEventListener('change', () => this.save(b.name, { ...b, lowpass: Math.max(0, parseFloat(lowpass.value) || 0) }, false));
    const remove = button('Delete', () => this.save(b.name, null), 'btn btn-small input-delete');
    const row = el('div', { class: 'mixer-bus', role: 'listitem' }, [
      name,
      el('label', { class: 'mixer-field' }, [el('span', { text: 'Volume' }), volume, value]),
      el('label', { class: 'mixer-field' }, [mute, el('span', { text: 'Mute' })]),
      el('label', { class: 'mixer-field' }, [solo, el('span', { text: 'Solo' })]),
      el('label', { class: 'mixer-field' }, [el('span', { text: 'Low-pass' }), lowpass]),
      remove,
    ]);
    row.dataset.bus = b.name;
    return row;
  }

  private addBus(): void {
    const name = this.newName.value.trim();
    const problem = busNameProblem(name) ?? (this.project.audio.buses.some((b) => b.name === name) ? `There's already a bus called "${name}"` : null);
    if (problem) {
      this.status.textContent = problem;
      this.newName.focus();
      return;
    }
    this.save(name, { name, volume: 1, muted: false, lowpass: 0 });
    this.newName.value = '';
    this.status.textContent = `${name} added`;
  }

  /**
   * Puts `next` in place of the bus called `name` (null: deletes it) and applies it: a change of one bus's values
   * applies to it alone (`rebuild` false), so solos and fades elsewhere carry on.
   */
  private save(name: string, next: BusSettings | null, rebuild = true): void {
    const buses = this.project.audio.buses;
    const i = buses.findIndex((b) => b.name === name);
    if (i >= 0 && next) buses[i] = next;
    else if (i >= 0) buses.splice(i, 1);
    else if (next) buses.push(next);
    if (rebuild) audio.setBuses(buses);
    else if (next) {
      const live = audio.bus(next.name);
      live.volume = next.volume;
      live.muted = next.muted;
      live.lowpass = next.lowpass;
    }
    this.render();
    this.editor.project.markChanged();
  }
}
