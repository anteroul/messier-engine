// Text search for the code editor's find bar and the Scripts tab's search across scripts. No DOM, so it's unit tested.

export interface SearchOptions {
  caseSensitive?: boolean;
  /** Only matches that aren't part of a longer identifier. */
  wholeWord?: boolean;
  /** The query is a regular expression (`^` and `$` match at line ends). */
  regex?: boolean;
}

/** [start, end) offsets into the searched text. */
export interface TextMatch {
  start: number;
  end: number;
}

/** A line with at least one match: its 1-based number, its text and the matches on it (offsets into the whole text). */
export interface MatchLine {
  line: number;
  /** Offset of the line's first character. */
  offset: number;
  text: string;
  matches: TextMatch[];
}

/** Searches stop counting here, so a query like `e` in a huge file doesn't stall typing. */
export const MAX_MATCHES = 10000;

/** The query as a global RegExp, or an error message for a regular expression that doesn't parse. Empty: null. */
export function searchPattern(query: string, options: SearchOptions = {}): RegExp | string | null {
  if (!query) return null;
  try {
    return new RegExp(options.regex ? query : escapeRegExp(query), `g${options.caseSensitive ? '' : 'i'}${options.regex ? 'm' : ''}`);
  } catch (err) {
    return (err as Error).message;
  }
}

/** `text` as a regular expression that matches it literally. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** TypeScript identifiers include `$`, which `\w` and `\b` leave out. */
const WORD = /[\w$]/;

/**
 * Whether a match isn't part of a longer identifier. An end that's a symbol is a boundary of its own, so `(x)` is a
 * whole word in `f(x)`.
 */
function isWholeWord(text: string, start: number, end: number): boolean {
  const left = start === 0 || !WORD.test(text[start - 1]) || !WORD.test(text[start]);
  const right = end === text.length || !WORD.test(text[end]) || !WORD.test(text[end - 1]);
  return left && right;
}

/** Every non-empty match in `text`, in order (at most `limit`), or the pattern's error. */
export function findMatches(text: string, query: string, options: SearchOptions = {}, limit = MAX_MATCHES): { matches: TextMatch[]; error: string | null } {
  const pattern = searchPattern(query, options);
  if (typeof pattern === 'string') return { matches: [], error: pattern };
  const matches: TextMatch[] = [];
  if (!pattern) return { matches, error: null };
  let m: RegExpExecArray | null;
  while (matches.length < limit && (m = pattern.exec(text))) {
    const end = m.index + m[0].length;
    // An empty match (`^`, `a*`) highlights nothing and would never advance; a match inside a longer word may still
    // have a whole word right after its start (`cat|dog` in `catalog dog`).
    if (m[0].length === 0 || (options.wholeWord && !isWholeWord(text, m.index, end))) pattern.lastIndex = m.index + 1;
    else matches.push({ start: m.index, end });
  }
  return { matches, error: null };
}

/** The lines `matches` (sorted, as `findMatches` gives them) start on, each once with its matches. */
export function matchLines(text: string, matches: TextMatch[]): MatchLine[] {
  const out: MatchLine[] = [];
  let line = 1;
  let offset = 0;
  for (const m of matches) {
    // Advance to the line holding the match's start.
    let next = text.indexOf('\n', offset);
    while (next >= 0 && next < m.start) {
      line++;
      offset = next + 1;
      next = text.indexOf('\n', offset);
    }
    const last = out[out.length - 1];
    if (last?.line === line) last.matches.push(m);
    else out.push({ line, offset, text: text.slice(offset, next < 0 ? text.length : next), matches: [m] });
  }
  return out;
}

/** The index of the first match at or after `offset`, wrapping to the first one; -1 without matches. */
export function matchAfter(matches: TextMatch[], offset: number): number {
  if (!matches.length) return -1;
  const i = matches.findIndex((m) => m.start >= offset);
  return i < 0 ? 0 : i;
}

/** The index of the last match starting before `offset`, wrapping to the last one; -1 without matches. */
export function matchBefore(matches: TextMatch[], offset: number): number {
  if (!matches.length) return -1;
  for (let i = matches.length - 1; i >= 0; i--) if (matches[i].start < offset) return i;
  return matches.length - 1;
}
