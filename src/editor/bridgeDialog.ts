import type { Editor } from './editor';
import { button, el } from './ui';

// ☰ → Connect to an Agent…: pairs this tab with a `messier mcp` by the code its pair_editor tool gives, for projects
// that aren't in the server's folder (a folder's own server is found by itself, see bridge.ts).

export class BridgeDialog {
  readonly root: HTMLElement;
  private readonly code: HTMLInputElement;
  private readonly status: HTMLElement;
  private returnFocus: HTMLElement | null = null;

  constructor(private readonly editor: Editor) {
    this.root = el('div', { class: 'build-dialog', id: 'bridge-dialog' });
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
    const closeX = button('×', () => this.close(), 'btn btn-small');
    closeX.title = 'Close (Esc)';
    closeX.setAttribute('aria-label', 'Close');
    this.code = el('input', { type: 'text', class: 'bridge-code', placeholder: 'messier-bridge:…', 'aria-label': 'Pairing code', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    this.status = el('span', { class: 'build-status', role: 'status' });
    const connect = el('button', { type: 'submit', class: 'btn', text: 'Connect' });
    const form = el('form', { class: 'bridge-form' }, [this.code, connect]);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.connect();
    });
    this.root.append(
      el('div', { class: 'build-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'bridge-dialog-title' }, [
        el('div', { class: 'build-header' }, [el('h2', { id: 'bridge-dialog-title', text: 'Connect to an Agent' }), closeX]),
        el('p', {
          class: 'build-hint',
          text: 'Claude Code and other agents work in this editor through messier mcp. Ask the agent to connect the editor: it gives you a code to paste here. If the project folder it serves is open, the editor connects by itself.',
        }),
        form,
        el('p', { class: 'build-hint', text: 'A connected agent can change this project and run its scripts. Only paste a code from an agent you started on this computer.' }),
        el('div', { class: 'build-footer' }, [this.status, button('Close', () => this.close(), 'btn')]),
      ]),
    );
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.root.hidden = false;
    this.code.value = '';
    this.status.textContent = this.editor.bridge.connected ? `Connected to ${this.editor.bridge.client || 'an agent'}: a new code replaces it` : '';
    this.code.focus();
  }

  close(): void {
    this.root.hidden = true;
    this.returnFocus?.focus();
  }

  private async connect(): Promise<void> {
    this.status.textContent = 'Connecting…';
    const problem = await this.editor.bridge.pair(this.code.value);
    if (problem) this.status.textContent = problem;
    else this.close();
  }
}
