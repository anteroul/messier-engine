// What Node adds to checking a project's scripts, for `messier` and the eval runner: TypeScript's type checker and V8's
// syntax error positions.
import ts from 'typescript';
import { Script } from 'node:vm';
import { root } from './example-project.mjs';
import { buildMessierTypes } from './messier-types.mjs';

/**
 * Type-checks the scripts as a project's tsconfig.json does in a code editor, against freshly built script types,
 * in memory: nothing is written to the folder.
 * `cli` is src/cli/index.ts, bundled.
 */
export function typeChecker(cli) {
  return (scripts) => {
    const base = '/project/';
    const files = new Map([...scripts].map(([path, source]) => [base + path, source]));
    files.set(base + cli.TYPES_PATH, buildMessierTypes(root));
    const { options, errors } = ts.convertCompilerOptionsFromJson(JSON.parse(cli.TSCONFIG_TEXT).compilerOptions, base);
    if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'));
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (name, version, ...more) => {
      const text = files.get(name);
      return text !== undefined ? ts.createSourceFile(name, text, version) : getSourceFile(name, version, ...more);
    };
    const fileExists = host.fileExists;
    host.fileExists = (name) => files.has(name) || fileExists(name);
    const readFile = host.readFile;
    host.readFile = (name) => files.get(name) ?? readFile(name);
    // Module resolution only looks in directories that exist, so scripts can import each other ('./Name').
    const directoryExists = host.directoryExists?.bind(host);
    host.directoryExists = (dir) => [...files.keys()].some((f) => f.startsWith(dir.endsWith('/') ? dir : `${dir}/`)) || !!directoryExists?.(dir);
    host.getCurrentDirectory = () => base;
    const program = ts.createProgram([...files.keys()], options, host);
    return ts.getPreEmitDiagnostics(program).flatMap((d) => {
      if (d.category !== ts.DiagnosticCategory.Error && d.category !== ts.DiagnosticCategory.Warning) return [];
      const out = {
        severity: d.category === ts.DiagnosticCategory.Error ? 'error' : 'warning',
        source: 'types',
        message: `${ts.flattenDiagnosticMessageText(d.messageText, '\n')} (TS${d.code})`,
      };
      if (d.file && d.start !== undefined && d.file.fileName.startsWith(base)) {
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
        Object.assign(out, { file: d.file.fileName.slice(base.length), line: line + 1, column: character + 1 });
      }
      return [out];
    });
  };
}

/**
 * Finds a syntax error's position, which the engine's Function() leaves out: V8 puts it in the stack of a vm.Script
 * compile (`file:line`, then the line and a caret under the column). Wrapped like the editor's locator.
 */
export function locateSyntaxError(code) {
  const WRAP = '(function(){';
  try {
    new Script(`${WRAP}${code}\n})`, { filename: 'script' });
    return null;
  } catch (err) {
    const [at, , caret] = String(err.stack).split('\n');
    const line = Number(/^script:(\d+)$/.exec(at)?.[1]);
    if (!line) return null;
    const column = (caret?.indexOf('^') ?? -1) + 1 - (line === 1 ? WRAP.length : 0);
    return { line, column: Math.max(1, column) };
  }
}
