import { tokenize, type Token } from '../engine';
import { escapeRegExp, findMatches, matchAfter, matchBefore, MAX_MATCHES, type SearchOptions, type TextMatch } from './codeSearch';
import { el } from './ui';

// A dependency-free code editor: a transparent <textarea> on top of a
// syntax-highlighted <pre>. Both share one font and padding and sit in one
// scroll container, so they line up without syncing scroll positions. Edits go
// through execCommand('insertText') where possible to keep the native undo stack.

const INDENT = '  ';
const PAD_Y = 8;
const PAD_X = 12;
const OPEN_CLOSE: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
/** Find highlights drawn at most; the count still goes up to `MAX_MATCHES`. */
const MAX_HIGHLIGHTS = 2000;

export interface CodeMarker {
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning';
}

export class CodeEditor {
  readonly root: HTMLElement;
  /** Called (synchronously) after every edit. */
  onChange: ((text: string) => void) | null = null;
  /** Ctrl/Cmd+S. */
  onSave: (() => void) | null = null;
  /** Caret moved or text changed. */
  onCursor: ((line: number, column: number) => void) | null = null;

  private readonly scroller: HTMLElement;
  private readonly gutter: HTMLElement;
  private readonly code: HTMLElement;
  private readonly marks: HTMLElement;
  private readonly caretLine: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  private markers: CodeMarker[] = [];
  private lineCount = 0;
  private charWidth = 0;
  /** Pixels per line: the CSS `--code-line`, which `setFontSize()` sets. */
  private lineHeight = 20;
  private readonly findBar: HTMLElement;
  private readonly findInput: HTMLInputElement;
  private readonly findCount: HTMLElement;
  private readonly findOptions: Required<SearchOptions> = { caseSensitive: false, wholeWord: false, regex: false };
  private found: TextMatch[] = [];
  /** The match the find bar selected last (-1: none); it's only current while the selection still covers it. */
  private findIndex = -1;
  /** Where the caret was when the find bar opened: typing a query searches onward from there. */
  private findOrigin = 0;

  constructor(text = '') {
    this.textarea = el('textarea', { class: 'code-input', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', wrap: 'off', 'aria-label': 'Script source' });
    this.code = el('code');
    this.marks = el('div', { class: 'code-marks' });
    this.caretLine = el('div', { class: 'code-caret-line' });
    this.marks.append(this.caretLine);
    this.gutter = el('div', { class: 'code-gutter', 'aria-hidden': 'true' });
    const sizer = el('div', { class: 'code-sizer' }, [this.marks, el('pre', { class: 'code-highlight', 'aria-hidden': 'true' }, [this.code]), this.textarea]);
    this.scroller = el('div', { class: 'code-scroll' }, [this.gutter, sizer]);
    this.findInput = el('input', { type: 'text', class: 'text code-find-input', placeholder: 'Find', 'aria-label': 'Find in script', spellcheck: 'false' });
    this.findCount = el('span', { class: 'code-find-count', 'aria-live': 'polite' });
    const toggle = (label: string, title: string, key: keyof SearchOptions) => {
      const b = findButton(label, title, () => {
        this.findOptions[key] = !this.findOptions[key];
        b.setAttribute('aria-pressed', String(this.findOptions[key]));
        this.updateFind(this.textarea.selectionStart);
        this.findInput.focus();
      });
      b.classList.add(`code-find-${key}`);
      b.setAttribute('aria-pressed', 'false');
      return b;
    };
    this.findBar = el('div', { class: 'code-find', role: 'search' }, [
      this.findInput,
      toggle('Aa', 'Match case', 'caseSensitive'),
      toggle('ab', 'Match whole word', 'wholeWord'),
      toggle('.*', 'Use regular expression', 'regex'),
      this.findCount,
      findButton('↑', 'Previous match (Shift+Enter)', () => this.findNext(-1)),
      findButton('↓', 'Next match (Enter)', () => this.findNext(1)),
      findButton('✕', 'Close (Esc)', () => this.closeFind()),
    ]);
    this.findBar.hidden = true;
    this.findInput.addEventListener('input', () => this.updateFind(this.findOrigin));
    this.findInput.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' && !e.isComposing) || e.key === 'F3') {
        e.preventDefault();
        this.findNext(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeFind();
      }
    });
    this.root = el('div', { class: 'code-editor' }, [this.scroller, this.findBar]);
    this.textarea.value = text;

    this.textarea.addEventListener('input', () => {
      this.render();
      this.onChange?.(this.textarea.value);
      this.cursorMoved();
    });
    this.textarea.addEventListener('keydown', (e) => this.keydown(e));
    for (const ev of ['keyup', 'pointerup', 'focus', 'select']) this.textarea.addEventListener(ev, () => this.cursorMoved());
    // Clicks in the empty area below the text should still focus the editor.
    this.scroller.addEventListener('pointerdown', (e) => {
      if (e.target === this.scroller || e.target === this.gutter) {
        e.preventDefault();
        this.textarea.focus();
      }
    });
    this.render();
  }

  get value(): string {
    return this.textarea.value;
  }

  /** Replaces the whole document (resets the native undo history). */
  set value(text: string) {
    if (text === this.textarea.value) return;
    this.textarea.value = text;
    this.render();
  }

  focus(): void {
    this.textarea.focus({ preventScroll: true });
  }

  /** Font size in CSS pixels; lines are about 1.5 times as tall. */
  setFontSize(px: number): void {
    const lineHeight = Math.round(px * 1.54);
    if (lineHeight === this.lineHeight && this.root.style.getPropertyValue('--code-size') === `${px}px`) return;
    this.lineHeight = lineHeight;
    this.root.style.setProperty('--code-size', `${px}px`);
    this.root.style.setProperty('--code-line', `${lineHeight}px`);
    this.charWidth = 0;
    this.renderMarks();
    this.caretLine.style.top = `${PAD_Y + (this.cursor().line - 1) * lineHeight}px`;
  }

  setMarkers(markers: CodeMarker[]): void {
    this.markers = markers;
    this.renderGutter(true);
    this.renderMarks();
  }

  /** Moves the caret to a 1-based line/column and scrolls it into view. */
  reveal(line: number, column = 1): void {
    const lines = this.textarea.value.split('\n');
    const l = Math.max(1, Math.min(line, lines.length));
    let offset = 0;
    for (let i = 0; i < l - 1; i++) offset += lines[i].length + 1;
    offset += Math.max(0, Math.min(column - 1, lines[l - 1].length));
    this.focus();
    this.textarea.setSelectionRange(offset, offset);
    this.cursorMoved(true);
  }

  /** Selects [start, end) and scrolls it into view. */
  select(start: number, end: number): void {
    this.focus();
    this.textarea.setSelectionRange(start, end);
    this.cursorMoved(true);
  }

  /** The selected text. */
  selectedText(): string {
    const { selectionStart: s, selectionEnd: t, value } = this.textarea;
    return value.slice(s, t);
  }

  cursor(): { line: number; column: number } {
    const before = this.textarea.value.slice(0, this.textarea.selectionStart);
    const line = before.split('\n').length;
    return { line, column: before.length - before.lastIndexOf('\n') };
  }

  // ----------------------------------------------------------------- find

  get findOpen(): boolean {
    return !this.findBar.hidden;
  }

  /** Shows the find bar (Ctrl+F), with a one-line selection as the query, and puts the cursor in it. */
  openFind(): void {
    const selected = this.selectedText();
    if (selected && !selected.includes('\n')) {
      this.findInput.value = this.findOptions.regex ? escapeRegExp(selected) : selected;
    }
    this.findOrigin = this.textarea.selectionStart;
    this.findBar.hidden = false;
    this.findInput.focus();
    this.findInput.select();
    this.updateFind(this.findOrigin);
  }

  /** Hides the find bar and goes back to the text, keeping the selected match selected. */
  closeFind(): void {
    if (!this.findOpen) return;
    this.findBar.hidden = true;
    this.found = [];
    this.findIndex = -1;
    this.renderMarks();
    this.focus();
    this.cursorMoved();
  }

  /** Selects the next (1) or previous (-1) match, from the selected match or else from the selection. */
  findNext(dir: 1 | -1): void {
    const matches = this.found;
    if (!matches.length) return;
    const { selectionStart: s, selectionEnd: t } = this.textarea;
    const i = this.currentMatch();
    if (i >= 0) this.selectMatch((i + dir + matches.length) % matches.length);
    else this.selectMatch(dir > 0 ? matchAfter(matches, t) : matchBefore(matches, s));
  }

  /**
   * Searches again. `from`: an offset to select the first match at or after it (a new query or option); null keeps the
   * selection (the text changed).
   */
  private updateFind(from: number | null): void {
    if (!this.findOpen) return;
    const { matches, error } = findMatches(this.textarea.value, this.findInput.value, this.findOptions);
    this.found = matches;
    this.findIndex = -1;
    this.findInput.classList.toggle('invalid', error !== null);
    this.findInput.title = error ?? '';
    if (from !== null && matches.length) this.selectMatch(matchAfter(matches, from));
    else {
      // Still on a match after an edit elsewhere: keep counting from it.
      const { selectionStart: s, selectionEnd: t } = this.textarea;
      this.findIndex = matches.findIndex((m) => m.start === s && m.end === t);
      this.renderMarks();
      this.renderFindCount(error);
    }
  }

  private selectMatch(i: number): void {
    const m = this.found[i];
    this.findIndex = i;
    // The textarea keeps its selection without the focus, so Esc or a click goes back to the match.
    this.textarea.setSelectionRange(m.start, m.end);
    this.cursorMoved(true);
    this.renderMarks();
    this.renderFindCount(null);
  }

  /** `findIndex` while the selection still covers that match (the caret may have moved since), else -1. */
  private currentMatch(): number {
    const m = this.found[this.findIndex];
    const { selectionStart: s, selectionEnd: t } = this.textarea;
    return m && m.start === s && m.end === t ? this.findIndex : -1;
  }

  private renderFindCount(error: string | null): void {
    const n = this.found.length;
    const total = n >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(n);
    const i = this.currentMatch();
    let text: string;
    if (error) text = 'Invalid pattern';
    else if (!this.findInput.value) text = '';
    else if (!n) text = 'No results';
    else text = i >= 0 ? `${i + 1} of ${total}` : `${total} result${n === 1 ? '' : 's'}`;
    this.findCount.textContent = text;
    this.findCount.classList.toggle('none', !!error || (!!this.findInput.value && !n));
  }

  // ------------------------------------------------------------ rendering

  private render(): void {
    const text = this.textarea.value;
    this.code.innerHTML = highlight(text) + '\n';
    this.renderGutter(false);
    if (this.findOpen) this.updateFind(null);
    else this.renderMarks();
  }

  private renderGutter(force: boolean): void {
    const count = this.textarea.value.split('\n').length;
    if (count === this.lineCount && !force) return;
    this.lineCount = count;
    const byLine = new Map<number, CodeMarker>();
    for (const m of this.markers) if (!byLine.has(m.line) || m.severity === 'error') byLine.set(m.line, m);
    const rows: string[] = [];
    for (let i = 1; i <= count; i++) {
      const m = byLine.get(i);
      rows.push(m ? `<div class="ln ln-${m.severity}" title="${escapeHtml(m.message)}">${i}</div>` : `<div class="ln">${i}</div>`);
    }
    this.gutter.innerHTML = rows.join('');
  }

  /** Find highlights, error bands, squiggles and inline messages, positioned on the monospace grid. */
  private renderMarks(): void {
    for (const n of [...this.marks.children]) if (n !== this.caretLine) n.remove();
    if (this.found.length) this.renderFindMarks();
    if (!this.markers.length) return;
    const cw = this.measureChar();
    const lines = this.textarea.value.split('\n');
    const shown = new Set<number>();
    for (const m of this.markers) {
      if (m.line < 1 || m.line > lines.length) continue;
      const top = PAD_Y + (m.line - 1) * this.lineHeight;
      const text = lines[m.line - 1];
      const col = Math.max(1, Math.min(m.column || 1, text.length + 1));
      // Underline the word at the error (or the single character there).
      const word = /^[\w$#]+/.exec(text.slice(col - 1))?.[0] || text[col - 1]?.trim() || ' ';
      this.marks.append(
        el('div', { class: `code-band code-band-${m.severity}`, style: `top:${top}px` }),
        el('div', { class: `code-squiggle code-squiggle-${m.severity}`, style: `top:${top}px;left:${PAD_X + (col - 1) * cw}px`, text: word }),
      );
      if (!shown.has(m.line)) {
        shown.add(m.line);
        const left = PAD_X + (text.replace(/\t/g, INDENT).length + 3) * cw;
        this.marks.append(el('div', { class: `code-lens code-lens-${m.severity}`, style: `top:${top}px;left:${left}px`, text: m.message }));
      }
    }
  }

  /** A box behind each match (one per line it covers), the selected match's brighter. */
  private renderFindMarks(): void {
    const text = this.textarea.value;
    const cw = this.measureChar();
    const current = this.currentMatch();
    const boxes: HTMLElement[] = [];
    // Matches are sorted and don't overlap, so one walk down the lines serves them all.
    let line = 0;
    let lineStart = 0;
    let lineEnd = endOfLine(text, 0);
    for (let i = 0; i < Math.min(this.found.length, MAX_HIGHLIGHTS); i++) {
      const m = this.found[i];
      const cls = i === current ? 'code-find-match code-find-current' : 'code-find-match';
      for (let pos = m.start; pos < m.end; pos = lineEnd + 1) {
        while (pos > lineEnd) {
          line++;
          lineStart = lineEnd + 1;
          lineEnd = endOfLine(text, lineStart);
        }
        const left = visualColumn(text, lineStart, pos);
        // A match of just the line break still shows, as half a character.
        const width = Math.max(visualColumn(text, lineStart, Math.min(m.end, lineEnd)) - left, 0.5);
        boxes.push(el('div', { class: cls, style: `top:${PAD_Y + line * this.lineHeight}px;left:${PAD_X + left * cw}px;width:${width * cw}px` }));
      }
    }
    this.marks.append(...boxes);
  }

  private measureChar(): number {
    if (!this.charWidth || !this.root.isConnected) {
      const probe = el('span', { text: 'x'.repeat(20) });
      this.code.append(probe);
      const w = probe.getBoundingClientRect().width / 20;
      probe.remove();
      if (w > 0) this.charWidth = w;
    }
    return this.charWidth || 7.8;
  }

  private cursorMoved(center = false): void {
    const { line, column } = this.cursor();
    this.caretLine.style.top = `${PAD_Y + (line - 1) * this.lineHeight}px`;
    // Keep the caret visible inside the outer scroll container.
    const s = this.scroller;
    const y = PAD_Y + (line - 1) * this.lineHeight;
    if (center && (y < s.scrollTop || y + this.lineHeight > s.scrollTop + s.clientHeight)) s.scrollTop = y - s.clientHeight / 2;
    else if (y < s.scrollTop) s.scrollTop = y - PAD_Y;
    else if (y + this.lineHeight + PAD_Y > s.scrollTop + s.clientHeight) s.scrollTop = y + this.lineHeight + PAD_Y - s.clientHeight;
    const gutterW = this.gutter.offsetWidth;
    const x = PAD_X + (column - 1) * this.measureChar();
    const viewW = s.clientWidth - gutterW;
    if (x < s.scrollLeft + PAD_X) s.scrollLeft = Math.max(0, x - PAD_X * 2);
    else if (x > s.scrollLeft + viewW - PAD_X * 2) s.scrollLeft = x - viewW + PAD_X * 4;
    this.onCursor?.(line, column);
  }

  // -------------------------------------------------------------- editing

  /** Replaces [start, end) with `text` through the browser's editing pipeline (undoable). */
  private insert(text: string, start: number, end: number): void {
    const ta = this.textarea;
    ta.setSelectionRange(start, end);
    // execCommand is deprecated but still the only way to keep the textarea's undo stack.
    if (!document.execCommand('insertText', false, text)) {
      ta.setRangeText(text, start, end, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }

  private keydown(e: KeyboardEvent): void {
    const ta = this.textarea;
    const mod = e.ctrlKey || e.metaKey;
    const { selectionStart: s, selectionEnd: t, value } = ta;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      this.onSave?.();
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && e.code === 'KeyF') {
      e.preventDefault();
      this.openFind();
      return;
    }
    if (e.key === 'F3' && this.findOpen) {
      e.preventDefault();
      this.findNext(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === 'Escape' && this.findOpen) {
      e.preventDefault();
      this.closeFind();
      return;
    }
    if (mod && (e.key === '/' || e.code === 'Slash')) {
      e.preventDefault();
      this.toggleComment();
      return;
    }
    if (e.key === 'Tab' && !mod && !e.altKey) {
      e.preventDefault();
      const multiline = value.slice(s, t).includes('\n');
      if (e.shiftKey || multiline) this.indentLines(e.shiftKey ? -1 : 1);
      else {
        const col = s - value.lastIndexOf('\n', s - 1) - 1;
        this.insert(' '.repeat(INDENT.length - (col % INDENT.length)), s, t);
      }
      return;
    }
    if (e.key === 'Enter' && !mod && !e.altKey && !e.isComposing) {
      e.preventDefault();
      const lineStart = value.lastIndexOf('\n', s - 1) + 1;
      const indent = /^[ \t]*/.exec(value.slice(lineStart, s))![0];
      const before = value.slice(lineStart, s).trimEnd();
      const opener = before[before.length - 1];
      const after = value[t];
      if (opener in OPEN_CLOSE) {
        if (after === OPEN_CLOSE[opener]) {
          // Between a bracket pair: open an indented line and push the closer down.
          this.insert(`\n${indent}${INDENT}\n${indent}`, s, t);
          const caret = s + 1 + indent.length + INDENT.length;
          ta.setSelectionRange(caret, caret);
        } else this.insert(`\n${indent}${INDENT}`, s, t);
      } else this.insert(`\n${indent}`, s, t);
      this.cursorMoved();
      return;
    }
    if ((e.key === '}' || e.key === ']' || e.key === ')') && !mod && s === t) {
      // Typing a closer on an indent-only line dedents it.
      const lineStart = value.lastIndexOf('\n', s - 1) + 1;
      const lead = value.slice(lineStart, s);
      if (lead.length >= INDENT.length && /^ +$/.test(lead)) {
        e.preventDefault();
        this.insert(lead.slice(INDENT.length) + e.key, lineStart, s);
      }
    }
  }

  /** Full lines covered by the selection: [start, end) offsets. */
  private selectedLines(): [number, number] {
    const { selectionStart: s, selectionEnd: t, value } = this.textarea;
    const start = value.lastIndexOf('\n', s - 1) + 1;
    // A selection ending at column 0 doesn't include that line.
    const endAt = t > s && value[t - 1] === '\n' ? t - 1 : t;
    let end = value.indexOf('\n', endAt);
    if (end < 0) end = value.length;
    return [start, end];
  }

  private indentLines(dir: 1 | -1): void {
    const ta = this.textarea;
    const [start, end] = this.selectedLines();
    const { selectionStart: s, selectionEnd: t } = ta;
    const lines = ta.value.slice(start, end).split('\n');
    let firstDelta = 0, totalDelta = 0;
    const out = lines.map((line, i) => {
      let next: string;
      if (dir > 0) next = line.length ? INDENT + line : line;
      else next = line.replace(new RegExp(`^ {1,${INDENT.length}}|^\\t`), '');
      const d = next.length - line.length;
      if (i === 0) firstDelta = d;
      totalDelta += d;
      return next;
    });
    this.insert(out.join('\n'), start, end);
    ta.setSelectionRange(Math.max(start, s + firstDelta), Math.max(start, t + totalDelta));
    this.cursorMoved();
  }

  private toggleComment(): void {
    const ta = this.textarea;
    const [start, end] = this.selectedLines();
    const { selectionStart: s, selectionEnd: t } = ta;
    const lines = ta.value.slice(start, end).split('\n');
    const nonEmpty = lines.filter((l) => l.trim());
    const uncomment = nonEmpty.length > 0 && nonEmpty.every((l) => /^\s*\/\//.test(l));
    const minIndent = Math.min(...nonEmpty.map((l) => /^ */.exec(l)![0].length));
    let firstDelta = 0, totalDelta = 0;
    const out = lines.map((line, i) => {
      let next = line;
      if (uncomment) next = line.replace(/^(\s*)\/\/ ?/, '$1');
      else if (line.trim()) next = line.slice(0, minIndent) + '// ' + line.slice(minIndent);
      const d = next.length - line.length;
      if (i === 0) firstDelta = d;
      totalDelta += d;
      return next;
    });
    this.insert(out.join('\n'), start, end);
    ta.setSelectionRange(Math.max(start, s + firstDelta), Math.max(start, t + totalDelta));
    this.cursorMoved();
  }
}

function findButton(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', { type: 'button', class: 'code-find-btn', text: label, title, 'aria-label': title });
  // Keep the focus in the query (or the text) instead of the button.
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  b.addEventListener('click', onClick);
  return b;
}

/** The offset of the line break ending the line that starts at `from` (the text's length on the last line). */
function endOfLine(text: string, from: number): number {
  const i = text.indexOf('\n', from);
  return i < 0 ? text.length : i;
}

/** The on-screen column of `pos` in the line starting at `lineStart`, with tabs at the CSS `tab-size`. */
function visualColumn(text: string, lineStart: number, pos: number): number {
  let col = 0;
  for (let i = lineStart; i < pos; i++) col = text[i] === '\t' ? col + INDENT.length - (col % INDENT.length) : col + 1;
  return col;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

const LITERALS = new Set(['true', 'false', 'null', 'undefined', 'this', 'super']);

/** Syntax-highlighted HTML for TypeScript source. */
export function highlight(src: string): string {
  let toks: Token[];
  try {
    toks = tokenize(src, true);
  } catch {
    return escapeHtml(src);
  }
  let html = '';
  let pos = 0;
  const significant = toks.filter((t) => t.kind !== 'comment');
  let si = 0;
  for (const t of toks) {
    if (t.kind === 'eof') break;
    html += escapeHtml(src.slice(pos, t.start));
    let cls = '';
    switch (t.kind) {
      case 'keyword':
        cls = LITERALS.has(t.value) ? 'tk-lit' : 'tk-kw';
        break;
      case 'ident': {
        while (significant[si] && significant[si].start <= t.start) si++;
        const next = significant[si];
        if (next?.value === '(' || (next?.value === '<' && /^[A-Z]/.test(t.value) === false && significant[si + 1]?.kind === 'ident')) cls = 'tk-fn';
        else if (/^[A-Z]/.test(t.value)) cls = 'tk-type';
        else if (t.value.startsWith('#')) cls = 'tk-priv';
        break;
      }
      case 'number':
        cls = 'tk-num';
        break;
      case 'string':
      case 'template':
        cls = 'tk-str';
        break;
      case 'regex':
        cls = 'tk-re';
        break;
      case 'comment':
        cls = 'tk-com';
        break;
    }
    const text = escapeHtml(t.value);
    html += cls ? `<span class="${cls}">${text}</span>` : text;
    pos = t.end;
  }
  return html + escapeHtml(src.slice(pos));
}
