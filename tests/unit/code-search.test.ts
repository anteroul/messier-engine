import { check, eq } from './harness';
import { escapeRegExp, findMatches, matchAfter, matchBefore, matchLines, searchPattern } from '@root/src/editor/codeSearch.ts';

const spans = (text: string, query: string, options = {}) => findMatches(text, query, options).matches.map((m) => text.slice(m.start, m.end));

// ---- plain text
{
  const src = 'const Speed = 2;\nspeed += speed * dt;';
  eq('ignores case by default', spans(src, 'speed'), ['Speed', 'speed', 'speed']);
  eq('match case', spans(src, 'speed', { caseSensitive: true }), ['speed', 'speed']);
  eq('regex characters are literal', spans('a.b a+b (x) [y] $z \\w /r/', '(x) [y] $z \\w /r/'), ['(x) [y] $z \\w /r/']);
  eq('a dot is only a dot', spans('a.b axb', 'a.b'), ['a.b']);
  eq('empty query: nothing', findMatches(src, ''), { matches: [], error: null });
  eq('offsets', findMatches('ab ab', 'ab').matches, [{ start: 0, end: 2 }, { start: 3, end: 5 }]);
  eq('matches do not overlap', spans('aaaa', 'aa'), ['aa', 'aa']);
  eq('limit', findMatches('x x x x', 'x', {}, 2).matches.length, 2);
  eq('escapeRegExp round trip', new RegExp(escapeRegExp('a.*(b)?[c]{2}|$^\\/')).test('a.*(b)?[c]{2}|$^\\/'), true);
}

// ---- whole words: identifiers include $ and _
{
  const src = 'rise $rise rise_2 riser rise.x (rise)';
  eq('whole word', spans(src, 'rise', { wholeWord: true }), ['rise', 'rise', 'rise']);
  eq('whole word with symbols at the ends', spans('f(x) g(x)', '(x)', { wholeWord: true }), ['(x)', '(x)']);
}

// ---- regular expressions
{
  eq('regex', spans('a1 b22 c', '[a-z]\\d+', { regex: true }), ['a1', 'b22']);
  eq('^ and $ match at line ends', spans('foo\n  foo\nfoo', '^foo$', { regex: true }), ['foo', 'foo']);
  eq('whole words in an alternation, past a rejected match', spans('cat catalog dog', 'cat|dog', { regex: true, wholeWord: true }), ['cat', 'dog']);
  eq('empty matches are skipped, without looping forever', spans('ab', 'x*', { regex: true }), []);
  eq('a match may span lines', spans('a\nb', 'a\\nb', { regex: true }), ['a\nb']);
  const bad = findMatches('x', '(', { regex: true });
  check('an invalid pattern gives its error', bad.matches.length === 0 && typeof bad.error === 'string' && bad.error.length > 0, String(bad.error));
  check('searchPattern: the error as a string', typeof searchPattern('[', { regex: true }) === 'string');
  check('searchPattern: a literal "(" is fine', searchPattern('(') instanceof RegExp);
}

// ---- lines
{
  const src = 'one\n  two two\nthree\n\ntwo';
  const lines = matchLines(src, findMatches(src, 'two').matches);
  eq(
    'each line once, with its matches',
    lines.map((l) => [l.line, l.text, l.matches.length, src.slice(l.offset, l.offset + l.text.length)]),
    [
      [2, '  two two', 2, '  two two'],
      [5, 'two', 1, 'two'],
    ],
  );
  eq('a match on the first line', matchLines('ab', findMatches('ab', 'b').matches).map((l) => [l.line, l.offset]), [[1, 0]]);
  eq('\\r\\n line ends', matchLines('a\r\nb', findMatches('a\r\nb', 'b').matches).map((l) => [l.line, l.text]), [[2, 'b']]);
  eq('no matches, no lines', matchLines('abc', []), []);
}

// ---- stepping through matches
{
  const m = findMatches('x . x . x', 'x').matches; // starts 0, 4, 8
  eq('next at or after an offset', [matchAfter(m, 0), matchAfter(m, 1), matchAfter(m, 4), matchAfter(m, 9)], [0, 1, 1, 0]);
  eq('previous before an offset', [matchBefore(m, 0), matchBefore(m, 4), matchBefore(m, 5), matchBefore(m, 100)], [2, 0, 1, 2]);
  eq('none', [matchAfter([], 0), matchBefore([], 0)], [-1, -1]);
}
