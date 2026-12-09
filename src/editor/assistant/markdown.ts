// The Markdown models write, as DOM nodes: paragraphs, headings, lists, code blocks and inline code, bold, italics and
// links. Built with createElement and text nodes only (never innerHTML), since replies are untrusted text; links open
// in a new tab and only go to http(s) addresses.

export function renderMarkdown(source: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) out.append(block('p', paragraph.join('\n')));
    paragraph = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const close = fence[1];
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(close); i++) code.push(lines[i]);
      i++; // the closing fence (or the end)
      const pre = document.createElement('pre');
      const el = document.createElement('code');
      if (fence[2]) el.dataset.lang = fence[2];
      el.textContent = code.join('\n');
      pre.append(el);
      out.append(pre);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      out.append(block(heading[1].length <= 2 ? 'h4' : 'h5', heading[2]));
      i++;
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const list = document.createElement(ordered ? 'ol' : 'ul');
      if (list instanceof HTMLOListElement) list.start = parseInt(item[2], 10);
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m || /\d/.test(m[2]) !== ordered) break;
        const text = [m[3]];
        // Continuation lines: indented, not a new item.
        for (i++; i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]); i++) text.push(lines[i].trim());
        list.append(block('li', text.join(' ')));
      }
      out.append(list);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.append(document.createElement('hr'));
      i++;
      continue;
    }
    if (!line.trim()) flush();
    else paragraph.push(line);
    i++;
  }
  flush();
  return out;
}

function block(tag: 'p' | 'li' | 'h4' | 'h5', text: string): HTMLElement {
  const e = document.createElement(tag);
  appendInline(e, text);
  return e;
}

/** Inline code, bold, italics, links and line breaks within a block. */
function appendInline(parent: HTMLElement, text: string): void {
  // Underscores only emphasize at word edges, so snake_case names (tool names, fields) stay as they are.
  const pattern = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|(?<![A-Za-z0-9_])__([\s\S]+?)__(?![A-Za-z0-9_])|\*([^*\s][^*]*?)\*|(?<![A-Za-z0-9_])_([^_\s][^_]*?)_(?![A-Za-z0-9_])|\[([^\]]+)\]\(([^)\s]+)\)|\n/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index! > last) parent.append(text.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[0] === '\n') parent.append(document.createElement('br'));
    else if (m[1]) {
      const code = document.createElement('code');
      code.textContent = m[2];
      parent.append(code);
    } else if (m[3] !== undefined || m[4] !== undefined) {
      const strong = document.createElement('strong');
      appendInline(strong, m[3] ?? m[4]);
      parent.append(strong);
    } else if (m[5] !== undefined || m[6] !== undefined) {
      const em = document.createElement('em');
      appendInline(em, m[5] ?? m[6]);
      parent.append(em);
    } else if (m[7] !== undefined) {
      const href = m[8];
      if (/^https?:\/\//i.test(href)) {
        const a = document.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = m[7];
        parent.append(a);
      } else parent.append(m[0]);
    }
  }
  if (last < text.length) parent.append(text.slice(last));
}
