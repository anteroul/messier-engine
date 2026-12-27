import type { Editor } from './editor';
import { KEPT_SNAPSHOTS, type SnapshotInfo } from './snapshots';
import { button, el } from './ui';

// ☰ → Snapshots…: the open project's snapshots (snapshots.ts), to take one by hand or go back to one.

export class SnapshotsDialog {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly closeX: HTMLButtonElement;
  private returnFocus: HTMLElement | null = null;

  constructor(private readonly editor: Editor) {
    this.root = el('div', { class: 'build-dialog', id: 'snapshots-dialog' });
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
    this.closeX = button('×', () => this.close(), 'btn btn-small');
    this.closeX.title = 'Close (Esc)';
    this.closeX.setAttribute('aria-label', 'Close');
    this.list = el('ul', { class: 'snapshots-list', 'aria-label': 'Snapshots, newest first' });
    this.status = el('span', { class: 'build-status', role: 'status' });
    this.root.append(
      el('div', { class: 'build-card snapshots-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'snapshots-dialog-title' }, [
        el('div', { class: 'build-header' }, [el('h2', { id: 'snapshots-dialog-title', text: 'Snapshots' }), this.closeX]),
        el('p', {
          class: 'build-hint',
          text: `Copies of the whole project, kept in this browser. One is taken before each AI session; the newest ${KEPT_SNAPSHOTS} are kept. Restoring one takes a snapshot of the project as it is now first.`,
        }),
        this.list,
        el('div', { class: 'build-footer' }, [this.status, button('Take a snapshot', () => void this.take(), 'btn'), button('Close', () => this.close(), 'btn')]),
      ]),
    );
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.root.hidden = false;
    this.status.textContent = '';
    void this.refresh();
    this.closeX.focus();
  }

  close(): void {
    this.root.hidden = true;
    this.returnFocus?.focus();
  }

  private async refresh(): Promise<void> {
    try {
      const all = await this.editor.project.snapshots();
      this.list.replaceChildren(...(all.length ? all.map((s) => this.row(s)) : [el('li', { class: 'build-hint', text: 'No snapshots of this project yet.' })]));
    } catch (err) {
      this.status.textContent = `Couldn't read the snapshots: ${(err as Error).message}`;
    }
  }

  private row(s: SnapshotInfo): HTMLElement {
    const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const when = new Date(s.time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    return el('li', {}, [
      el('div', { class: 'snapshot-what' }, [el('strong', { text: when }), el('span', { text: `${s.label} · ${count(s.scenes, 'scene')}, ${count(s.scripts, 'script')}` })]),
      button('Restore', () => void this.restore(s, when), 'btn btn-small'),
    ]);
  }

  private async take(): Promise<void> {
    try {
      await this.editor.project.snapshot('Taken by hand');
      this.status.textContent = 'Snapshot taken.';
    } catch (err) {
      this.status.textContent = `Couldn't take a snapshot: ${(err as Error).message}`;
    }
    await this.refresh();
  }

  private async restore(s: SnapshotInfo, when: string): Promise<void> {
    const folder = this.editor.project.folderName;
    if (!confirm(`Put the project back as it was at ${when}?${folder ? ` This rewrites the files in ${folder}.` : ''}`)) return;
    this.status.textContent = 'Restoring…';
    try {
      await this.editor.project.restoreSnapshot(s.id);
      this.close();
      this.editor.notify(`Restored the snapshot of ${when}`, 'success');
    } catch (err) {
      this.status.textContent = `Couldn't restore it: ${(err as Error).message}`;
    }
  }
}
