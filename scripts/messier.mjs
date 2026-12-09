// The `messier` command line, for people and coding agents working on a project folder without the editor.
//   node scripts/messier.mjs check [folder] [--json] [--no-typecheck]
// (or `npm run messier -- check …`). Runs the engine's TypeScript under Node through esbuild, like the example
// generators. Exit codes: 0 clean, 1 problems found, 2 not a project or bad usage.
import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { importTS, root } from './example-project.mjs';
import { buildMessierTypes } from './messier-types.mjs';

const USAGE = `Usage: messier check [folder] [--json] [--no-typecheck]

  check   Opens a project folder without changing it and reports what's wrong: files and assets that don't
          load, scripts that don't compile or type-check, scenes that load with warnings, build settings.
          folder          the project folder (default: the current directory)
          --json          print the report as JSON (for tools and agents)
          --no-typecheck  skip type-checking the scripts (faster; compile errors are still reported)`;

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h' || command === 'help') {
  console.log(USAGE);
  process.exit(command ? 0 : 2);
}
if (command !== 'check') usage(`unknown command '${command}'`);

const flags = new Set(rest.filter((a) => a.startsWith('--')));
const args = rest.filter((a) => !a.startsWith('--'));
for (const f of flags) if (f !== '--json' && f !== '--no-typecheck') usage(`unknown option '${f}'`);
if (args.length > 1) usage('check takes one folder');
const dir = resolve(args[0] ?? '.');

// Node decodes neither images nor sounds: the loaders only need them to exist, so their files are checked for
// presence, not content.
globalThis.OfflineAudioContext ??= class {
  async decodeAudioData() {
    return { numberOfChannels: 1, sampleRate: 48000, length: 1, duration: 1 / 48000, getChannelData: () => new Float32Array(1) };
  }
};
const { checkProject, formatReport } = await importTS(`export { checkProject, formatReport } from './src/cli/check.ts';`);
const { TSCONFIG_TEXT, TYPES_PATH } = await importTS(`export { TSCONFIG_TEXT, TYPES_PATH } from './src/engine/projectFolder.ts';`);

const report = await checkProject(nodeFolder(dir), { typecheck: flags.has('--no-typecheck') ? undefined : typecheck, locateSyntaxError });
console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
process.exit(report.project === null ? 2 : report.ok ? 0 : 1);

function usage(message) {
  console.error(`messier: ${message}\n\n${USAGE}`);
  process.exit(2);
}

/**
 * Type-checks the scripts as a project's tsconfig.json does in a code editor, against freshly built script types,
 * in memory: nothing is written to the folder.
 */
function typecheck(scripts) {
  const base = '/project/';
  const files = new Map([...scripts].map(([path, source]) => [base + path, source]));
  files.set(base + TYPES_PATH, buildMessierTypes(root));
  const { options, errors } = ts.convertCompilerOptionsFromJson(JSON.parse(TSCONFIG_TEXT).compilerOptions, base);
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
}

/**
 * Finds a syntax error's position, which the engine's Function() leaves out: V8 puts it in the stack of a vm.Script
 * compile (`file:line`, then the line and a caret under the column). Wrapped like the editor's locator.
 */
function locateSyntaxError(code) {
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

/** A read-only project folder on disk (checkProject keeps its own writes in memory). */
function nodeFolder(at) {
  const path = (p) => join(at, p);
  return {
    async list(p) {
      try {
        return readdirSync(path(p), { withFileTypes: true }).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' }));
      } catch {
        return [];
      }
    },
    async read(p) {
      return new Uint8Array(readFileSync(path(p)));
    },
    async write() {
      throw new Error('messier check never writes to the project');
    },
    async remove() {
      throw new Error('messier check never writes to the project');
    },
    async stat(p) {
      try {
        const s = statSync(path(p));
        return s.isFile() ? { size: s.size, modified: s.mtimeMs } : null;
      } catch {
        return null;
      }
    },
  };
}
