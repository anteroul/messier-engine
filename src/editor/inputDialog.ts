import {
  ACTION_SLOTS,
  ACTION_TYPES,
  DEFAULT_ACTIONS,
  GAMEPAD_BUTTONS,
  GAMEPAD_STICK_DIRECTIONS,
  KEY_CODES,
  MOUSE_BUTTONS,
  actionNameProblem,
  actionsEqual,
  controlLabel,
  copyAction,
  emptyAction,
  input,
  type InputAction,
  type InputActionType,
  type Project,
} from '../engine';
import type { Editor } from './editor';
import { button, el } from './ui';

// ☰ → Input…: the project's input actions (src/engine/inputActions.ts), saved in project.json. The built-in actions
// can be rebound and reset; the project's own can be added, renamed and removed. A control is added by pressing it
// ("Press a key or button…", which hears gamepads too) or by picking it from the list.

const SLOT_LABELS: Record<string, string> = {
  controls: 'Controls',
  negative: 'Negative',
  positive: 'Positive',
  left: 'Left',
  right: 'Right',
  down: 'Down',
  up: 'Up',
};

const READ_WITH: Record<InputActionType, string> = { button: 'input.pressed', axis: 'input.axis', vector: 'input.vector' };

// `MouseEvent.button` → code.
const MOUSE_CODES = ['MouseLeft', 'MouseMiddle', 'MouseRight', 'MouseBack', 'MouseForward'];

type Slots = Record<string, string[]>;

interface Entry {
  action: InputAction;
  builtIn: boolean;
  /** A built-in action the project rebound. */
  changed: boolean;
}

export class InputDialog {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly pads: HTMLElement;
  private readonly newName: HTMLInputElement;
  private readonly newType: HTMLSelectElement;
  private readonly closeX: HTMLButtonElement;
  /** The project's actions as last shown, so a refresh leaves a dialog alone that's already up to date. */
  private shown = '';
  private stopListening: (() => void) | null = null;
  private padTimer = 0;
  private returnFocus: HTMLElement | null = null;

  constructor(private readonly editor: Editor) {
    this.root = el('div', { class: 'build-dialog input-dialog', id: 'input-dialog' });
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
    const header = el('div', { class: 'build-header' }, [el('h2', { id: 'input-dialog-title', text: 'Input Actions' }), closeX]);

    const hint = el('p', { class: 'build-hint' });
    hint.innerHTML =
      'Scripts read an action by its name wherever a key code goes: <code>input.pressed(\'jump\')</code>, ' +
      '<code>input.axis(\'horizontal\')</code>, <code>input.vector(\'move\')</code>. Any gamepad counts.';

    this.list = el('div', { class: 'input-actions', role: 'list', 'aria-label': 'Input actions' });

    this.newName = el('input', { class: 'text', type: 'text', spellcheck: 'false', placeholder: 'jump', 'aria-label': 'New action name' });
    this.newType = el(
      'select',
      { 'aria-label': 'New action type' },
      ACTION_TYPES.map((t) => el('option', { value: t, text: t })),
    );
    const add = button('Add action', () => this.addAction(), 'btn');
    this.newName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.addAction();
    });
    const newRow = el('div', { class: 'build-field input-new' }, [el('span', { text: 'New action' }), this.newName, this.newType, add]);

    this.pads = el('p', { class: 'build-hint input-pads' });
    this.status = el('span', { class: 'build-status', role: 'status' });
    const footer = el('div', { class: 'build-footer' }, [this.status, button('Close', () => this.close(), 'btn')]);

    const card = el('div', { class: 'build-card input-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'input-dialog-title' }, [
      header,
      hint,
      this.list,
      newRow,
      this.pads,
      footer,
    ]);
    this.root.append(card);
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
    this.showPads();
    this.padTimer = window.setInterval(() => this.showPads(), 500);
    this.closeX.focus();
  }

  close(): void {
    if (this.root.hidden) return;
    this.stopListening?.();
    // A name being typed commits on blur, before the dialog goes.
    if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) document.activeElement.blur();
    clearInterval(this.padTimer);
    this.root.hidden = true;
    this.returnFocus?.focus();
  }

  /** Shows the project's actions again if they changed (project.json edited outside, an agent). */
  refresh(): void {
    if (this.isOpen && JSON.stringify(this.project.input.actions) !== this.shown) this.render();
  }

  /** The built-in actions (as the project rebinds them), then the project's own. */
  private entries(): Entry[] {
    const own = this.project.input.actions;
    const out: Entry[] = DEFAULT_ACTIONS.map((d) => {
      const o = own.find((a) => a.name === d.name);
      return { action: o ?? copyAction(d), builtIn: true, changed: !!o && !actionsEqual(o, d) };
    });
    for (const a of own) if (!DEFAULT_ACTIONS.some((d) => d.name === a.name)) out.push({ action: a, builtIn: false, changed: false });
    return out;
  }

  private render(): void {
    this.stopListening?.();
    this.shown = JSON.stringify(this.project.input.actions);
    this.list.replaceChildren(...this.entries().map((e) => this.block(e)));
  }

  private block({ action, builtIn, changed }: Entry): HTMLElement {
    const name = el('input', { class: 'text input-name', type: 'text', spellcheck: 'false', 'aria-label': 'Action name' });
    name.value = action.name;
    name.readOnly = builtIn;
    name.title = builtIn ? 'Built in: rebind it, or reset it to its default controls' : 'Rename (scripts that use the old name stop seeing it)';
    name.addEventListener('change', () => {
      const next = name.value.trim();
      if (next === action.name) return;
      const problem = this.nameProblem(next);
      if (problem) {
        this.status.textContent = problem;
        name.value = action.name;
        return;
      }
      this.replace(action.name, { ...copyAction(action), name: next } as InputAction);
    });

    const type = el('select', { class: 'input-type', 'aria-label': `${action.name}: type` }, ACTION_TYPES.map((t) => el('option', { value: t, text: t })));
    type.value = action.type;
    type.disabled = builtIn;
    type.title = `${READ_WITH[action.type]}('${action.name}')`;
    type.addEventListener('change', () => this.replace(action.name, convert(action, type.value as InputActionType)));

    const extra = builtIn
      ? [
          el('span', { class: 'input-tag', text: 'built-in' }),
          changed ? button('Reset', () => this.replace(action.name, null), 'btn btn-small input-reset') : null,
        ]
      : [button('Delete', () => this.replace(action.name, null), 'btn btn-small input-delete')];
    const head = el('div', { class: 'input-action-head' }, [name, type, el('code', { class: 'input-read', text: `${READ_WITH[action.type]}('${action.name}')` }), ...extra]);
    const slots = ACTION_SLOTS[action.type].map((slot) => this.slotRow(action, slot));
    const block = el('div', { class: 'input-action', role: 'listitem' }, [head, ...slots]);
    block.dataset.action = action.name;
    return block;
  }

  private slotRow(action: InputAction, slot: string): HTMLElement {
    const codes = (action as unknown as Slots)[slot];
    const chips = codes.map((code) => {
      const remove = button('×', () => this.edit(action, slot, (list) => list.filter((c) => c !== code)), 'input-chip-remove');
      remove.setAttribute('aria-label', `Remove ${controlLabel(code)}`);
      return el('span', { class: 'input-chip', title: code }, [el('span', { text: controlLabel(code) }), remove]);
    });
    const label = SLOT_LABELS[slot] ?? slot;
    const row = el('div', { class: 'input-slot' }, [
      el('span', { class: 'input-slot-label', text: label }),
      el('div', { class: 'input-chips' }, [...chips, this.picker(action, slot, label)]),
    ]);
    row.dataset.slot = slot;
    return row;
  }

  /** The ＋ menu of a slot: press a control, or pick one. */
  private picker(action: InputAction, slot: string, label: string): HTMLSelectElement {
    const group = (title: string, codes: readonly string[]) =>
      el('optgroup', { label: title }, codes.map((c) => el('option', { value: c, text: controlLabel(c) === c ? c : `${controlLabel(c)} (${c})` })));
    const s = el('select', { class: 'input-add', title: 'Add a control', 'aria-label': `Add a control to ${action.name}, ${label}` }, [
      el('option', { value: '', text: '＋' }),
      el('option', { value: 'listen', text: 'Press a key or button…' }),
      group('Mouse', MOUSE_BUTTONS),
      group('Gamepad buttons', GAMEPAD_BUTTONS),
      group('Gamepad sticks', GAMEPAD_STICK_DIRECTIONS),
      group('Keys', KEY_CODES),
    ]);
    s.addEventListener('change', () => {
      const code = s.value;
      s.value = '';
      if (code === 'listen') this.listen(action, slot, label, s);
      else if (code) this.add(action, slot, code);
    });
    return s;
  }

  private add(action: InputAction, slot: string, code: string): void {
    this.edit(action, slot, (list) => (list.includes(code) ? list : [...list, code]));
    this.status.textContent = `${action.name}: ${controlLabel(code)} added`;
  }

  private edit(action: InputAction, slot: string, change: (list: string[]) => string[]): void {
    const next = copyAction(action);
    const slots = next as unknown as Slots;
    slots[slot] = change(slots[slot]);
    this.replace(action.name, next);
  }

  /** Waits for the next key, mouse button or gamepad control (Esc cancels) and adds it. */
  private listen(action: InputAction, slot: string, label: string, anchor: HTMLElement): void {
    this.stopListening?.();
    anchor.classList.add('listening');
    this.status.textContent = `Press a key, mouse button or gamepad control for ${action.name} (${label}). Esc cancels.`;
    // Pad controls already held when listening starts count once they're let go and pressed again.
    let held = padControls();
    let frame = 0;
    const finish = (code: string | null) => {
      stop();
      if (code) this.add(action, slot, code);
      else this.status.textContent = '';
    };
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      finish(e.code === 'Escape' ? null : e.code);
    };
    const onPointer = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      finish(MOUSE_CODES[e.button] ?? null);
    };
    const onMenu = (e: Event) => e.preventDefault();
    const poll = () => {
      const now = padControls();
      const fresh = [...now].find((c) => !held.has(c));
      if (fresh) return finish(fresh);
      held = new Set([...held].filter((c) => now.has(c)));
      frame = requestAnimationFrame(poll);
    };
    // After the event that chose "Press…", or it would be the answer.
    const start = window.setTimeout(() => {
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('pointerdown', onPointer, true);
      window.addEventListener('contextmenu', onMenu, true);
      frame = requestAnimationFrame(poll);
    }, 0);
    const stop = () => {
      clearTimeout(start);
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
      // The click's own contextmenu comes after the pointerdown.
      setTimeout(() => window.removeEventListener('contextmenu', onMenu, true), 0);
      anchor.classList.remove('listening');
      this.stopListening = null;
    };
    this.stopListening = stop;
  }

  private addAction(): void {
    const name = this.newName.value.trim();
    const problem = this.nameProblem(name);
    if (problem) {
      this.status.textContent = problem;
      this.newName.focus();
      return;
    }
    this.replace(name, emptyAction(name, this.newType.value as InputActionType));
    this.newName.value = '';
    this.status.textContent = `${name} added: give it controls with ＋`;
    this.list.querySelector<HTMLElement>(`[data-action="${CSS.escape(name)}"] .input-add`)?.focus();
  }

  private nameProblem(name: string): string | null {
    return actionNameProblem(name) ?? (this.entries().some((e) => e.action.name === name) ? `There's already an action called "${name}"` : null);
  }

  /**
   * Puts `next` in place of the action called `name` (null: deletes a project action, resets a built-in one), keeping
   * only what differs from the built-in ones, and applies it.
   */
  private replace(name: string, next: InputAction | null): void {
    const own = this.project.input.actions;
    const builtIn = next && DEFAULT_ACTIONS.find((d) => d.name === next.name);
    const keep = next && !(builtIn && actionsEqual(next, builtIn)) ? next : null;
    const i = own.findIndex((a) => a.name === name);
    if (i >= 0 && keep) own[i] = keep;
    else if (i >= 0) own.splice(i, 1);
    else if (keep) own.push(keep);
    input.setActions(own);
    this.render();
    this.editor.project.markChanged();
  }

  private showPads(): void {
    const pads = connectedPads();
    this.pads.textContent = pads.length
      ? `Gamepads: ${pads.map((p) => `${p.id}${p.mapping === 'standard' ? '' : ' (not in the standard layout: buttons may differ)'}`).join(', ')}`
      : 'No gamepad found. Connect one and press a button on it while the editor is in front.';
  }
}

/** An action as another type, keeping its controls where they fit. */
function convert(a: InputAction, type: InputActionType): InputAction {
  if (type === a.type) return copyAction(a);
  const s = a as unknown as Slots;
  const next = emptyAction(a.name, type) as unknown as Slots;
  const all = ACTION_SLOTS[a.type].flatMap((slot) => s[slot]);
  if (type === 'button') next.controls = [...new Set(all)];
  else if (type === 'axis') {
    next.negative = [...(s.negative ?? s.left ?? [])];
    next.positive = [...(s.positive ?? s.right ?? s.controls ?? [])];
  } else {
    next.left = [...(s.negative ?? [])];
    next.right = [...(s.positive ?? s.controls ?? [])];
  }
  return next as unknown as InputAction;
}

function connectedPads(): Gamepad[] {
  try {
    return typeof navigator.getGamepads === 'function' ? navigator.getGamepads().filter((p): p is Gamepad => !!p?.connected) : [];
  } catch {
    return []; // not allowed in this page
  }
}

/** Gamepad controls held now on any pad, past halfway (sticks a little further, so a resting stick doesn't count). */
function padControls(): Set<string> {
  const held = new Set<string>();
  for (const p of connectedPads()) {
    p.buttons.forEach((b, i) => {
      if ((b.pressed || b.value >= 0.5) && GAMEPAD_BUTTONS[i]) held.add(GAMEPAD_BUTTONS[i]);
    });
    for (let s = 0; s < 2; s++) {
      const [x, y] = [p.axes[s * 2] ?? 0, p.axes[s * 2 + 1] ?? 0];
      const stick = GAMEPAD_STICK_DIRECTIONS.slice(s * 4, s * 4 + 4); // up, down, left, right
      if (y < -0.6) held.add(stick[0]);
      if (y > 0.6) held.add(stick[1]);
      if (x < -0.6) held.add(stick[2]);
      if (x > 0.6) held.add(stick[3]);
    }
  }
  return held;
}
