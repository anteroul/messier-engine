// The `messier` command line, for people and coding agents working on a project folder without the editor:
//   node scripts/messier.mjs <command> … (or `npm run messier -- <command> …`). See USAGE below.
// The engine's TypeScript runs under Node through esbuild, like the example generators; what each command does to a
// project lives in src/cli/ (engine-only), and this file supplies the Node parts: arguments, the folder on disk, the
// TypeScript checker, WebGPU (Dawn) for screenshots, the game runtime for builds, and stdio for the MCP server.
// Exit codes: 0 fine, 1 problems found (or a tool failed), 2 bad usage or not a project.
import ts from 'typescript';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { importTS, root } from './example-project.mjs';
import { buildMessierTypes } from './messier-types.mjs';

const USAGE = `Usage: messier <command> [folder] [options]   (folder: the project folder, default the current directory)

  new <folder> [--name <name>] [--template starter|empty]
          Creates a project folder: a Main scene (camera, sun, ground and a cube; or just camera and sun), script types
          for code editors, and an AGENTS.md for coding agents.
  check [folder] [--json] [--no-typecheck]
          Opens the project without changing it and reports what's wrong: files and assets that don't load, scripts
          that don't compile or type-check, scenes that load with warnings, build settings, input actions.
  info [folder] [--json]
          The project: scenes (which starts, which are in the build), scripts and their status, assets, build title.
  run [folder] [--scene <name>] [--seconds <s> | --frames <n>] [--input <file.json>] [--watch <path>]… [--seed <n>] [--save <file.json>] [--json]
          Plays a scene headlessly (default: the start scene, 3 s) and reports script errors, console output and where
          objects ended up (the watched ones, or the top-level ones). --input is a JSON list of
          { "time": 1.5, "down": ["KeyW"] } / { "frame": 90, "up": ["KeyW"] } steps; they can also press gamepad
          buttons ("GamepadSouth"), move "sticks", "triggers" and the "mouse", and add "touches". --save is a JSON
          object of save data the game starts with; the report shows what it holds at the end. Exits 1 if a
          script threw.
  screenshot [folder] [--scene <name>] [--out <file.png>] [--width <px>] [--height <px>] [--seconds <s>] [--input <file.json>]
          Renders a scene through its camera into a PNG (default <scene>.png), after playing it for --seconds. Needs a
          GPU and the webgpu package (\`npm install webgpu\`, or the tests/ folder's after \`cd tests && npm install\`).
          Textures other than PNGs show plain white, and 2D text isn't drawn.
  build [folder] [--out <file.zip|file.html>] [--physics always] [--compress-textures | --compress-textures-always] [--split]
        [--report-url <url>]
          Builds the game as File → Build does: one index.html with the runtime and the build scenes, zipped (default
          <title>.zip in the current directory), or the bare page for an .html --out. Games whose scenes and scripts
          use no physics leave it out (4.4 MB smaller) unless --physics always (or the project's build settings) says.
          --compress-textures (or the build settings) turns PNG and JPEG textures into KTX2, compressed on the GPU, when
          that makes the game smaller; --compress-textures-always keeps them compressed whatever the download.
          --split leaves the large assets in files beside the page (data/…), loaded as scenes need them: a faster
          start on a web host, but then the game must be served over HTTP, not opened from the disk.
          --report-url (or the build settings) is an address the game posts the graphics path it got to (WebGPU,
          software or none), once per visit.
  tool [folder] <name> [<json input>] | tool [folder] --list
          Runs one of the MCP server's tools on the project, e.g.
            messier tool . set_transform '{"object": "Cube", "position": [0, 2, 0]}'
          Scene tools take "scene" (default: the start scene) and save the scene they change.
  mcp [folder] [--no-bridge]
          Serves the project to coding agents over the Model Context Protocol (JSON-RPC on stdin/stdout), e.g. for
          Claude Code: claude mcp add messier -- node ${join(root, 'scripts/messier.mjs')} mcp /path/to/project
          An editor with the folder open connects to it (through .messier/bridge.json) and runs the scene tools on
          its open scene, as undo steps; --no-bridge works on the files only.`;

const COMMANDS = {
  new: { flags: ['--name', '--template'], switches: [], positional: [1, 1] },
  check: { flags: [], switches: ['--json', '--no-typecheck'], positional: [0, 1] },
  info: { flags: [], switches: ['--json'], positional: [0, 1] },
  run: { flags: ['--scene', '--seconds', '--frames', '--input', '--watch', '--seed', '--save'], switches: ['--json'], positional: [0, 1] },
  screenshot: { flags: ['--scene', '--out', '--width', '--height', '--seconds', '--input'], switches: [], positional: [0, 1] },
  build: { flags: ['--out', '--physics', '--report-url'], switches: ['--compress-textures', '--compress-textures-always', '--split'], positional: [0, 1] },
  tool: { flags: [], switches: ['--list'], positional: [0, 3] },
  mcp: { flags: [], switches: ['--no-bridge'], positional: [0, 1] },
};

const [command, ...argv] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h' || command === 'help') {
  console.log(USAGE);
  process.exit(command ? 0 : 2);
}
const spec = COMMANDS[command];
if (!spec) usage(`unknown command '${command}'`);
const { args, flags } = parseArgs(argv, spec);

/** stdout itself. The MCP server talks JSON-RPC on it, so in `mcp` everything else written there goes to stderr. */
const stdoutWrite = process.stdout.write.bind(process.stdout);
if (command === 'mcp') {
  const toStderr = (...a) => process.stderr.write(`${a.map((x) => (typeof x === 'string' ? x : inspect(x))).join(' ')}\n`);
  Object.assign(console, { log: toStderr, info: toStderr, debug: toStderr, warn: toStderr });
  // Libraries that write to stdout directly (the bundler, during build_game) can't break the protocol either.
  process.stdout.write = (chunk, encoding, callback) => process.stderr.write(chunk, encoding, callback);
}

// Node decodes neither images nor sounds. Sounds only need to exist for the loaders; images are decoded when they're
// PNGs (screenshots show them), and stand-ins otherwise.
globalThis.OfflineAudioContext ??= class {
  async decodeAudioData() {
    return { numberOfChannels: 1, sampleRate: 48000, length: 1, duration: 1 / 48000, getChannelData: () => new Float32Array(1) };
  }
};
const cli = await importTS(`export * from './src/cli/index.ts';`);
/** Basis Universal's transcoder and its license (public/basis/), for games with KTX2 textures. */
function basisFiles() {
  const dir = join(root, 'public/basis');
  return { script: readFileSync(join(dir, 'basis_transcoder.js'), 'utf8'), wasm: readFileSync(join(dir, 'basis_transcoder.wasm')), license: readFileSync(join(dir, 'LICENSE'), 'utf8') };
}
/** Basis Universal's encoder (public/basis/), loaded once, for builds with Compress textures on. */
let encoderReady = null;
function basisEncoder() {
  const dir = join(root, 'public/basis');
  return (encoderReady ??= cli.createBasisEncoder(cli.basisFactory(readFileSync(join(dir, 'basis_encoder.js'), 'utf8'), createRequire(import.meta.url)), readFileSync(join(dir, 'basis_encoder.wasm'))));
}
const kb = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} kB`);
// KTX2 textures: Basis Universal's transcoder from the editor's public/basis/, read when the first one loads.
cli.setTextureTranscoder(() =>
  cli.createBasisTranscoder(
    cli.basisFactory(readFileSync(join(root, 'public/basis/basis_transcoder.js'), 'utf8'), createRequire(import.meta.url)),
    readFileSync(join(root, 'public/basis/basis_transcoder.wasm')),
  ),
);
/** ensureGPU()'s work, once per process. */
let gpuReady = null;
globalThis.createImageBitmap = (source) => cli.decodeBitmap(source instanceof Blob ? source : new Blob([source]));

let exitCode;
try {
  exitCode = await ({ new: newCommand, check, info, run, screenshot, build, tool, mcp })[command]();
} catch (err) {
  console.error(`messier ${command}: ${err?.message ?? err}`);
  exitCode = 2;
}
// WebGPU (Dawn) keeps the event loop alive, so exit explicitly, once what was printed has reached the pipe.
await new Promise((done) => stdoutWrite('', done));
process.exit(exitCode);

// ---- commands

async function newCommand() {
  const dir = resolve(args[0]);
  if (existsSync(dir) && readdirSync(dir).length) fail(`${dir} isn't empty`);
  const template = flags['--template'] ?? 'starter';
  if (!cli.SCENE_TEMPLATES.includes(template)) usage(`--template is one of ${cli.SCENE_TEMPLATES.join(', ')}`);
  const name = flags['--name'] ?? dir.split(/[\\/]/).filter(Boolean).pop() ?? 'Game';
  const io = nodeFolder(dir, true);
  await cli.writeProjectFolder(io, cli.newProject(name, template));
  await cli.writeTypeFiles(io, buildMessierTypes(root));
  await io.write('AGENTS.md', cli.agentsGuide(name));
  console.log(`Created ${name} in ${dir}/ (scenes/Main.messier, AGENTS.md, script types). Open the folder in the editor, or: messier check ${args[0]}`);
  return 0;
}

async function check() {
  const dir = folderArg();
  const report = await cli.checkProject(nodeFolder(dir), { typecheck: flags['--no-typecheck'] ? undefined : typecheck, locateSyntaxError });
  console.log(flags['--json'] ? JSON.stringify(report, null, 2) : cli.formatReport(report));
  return report.project === null ? 2 : report.ok ? 0 : 1;
}

async function info() {
  const session = await openSession();
  const d = await session.describe();
  if (flags['--json']) console.log(JSON.stringify(d, null, 2));
  else {
    const lines = [`${d.name}`, 'Scenes:'];
    for (const s of d.scenes) lines.push(`  ${s.name}${s.start ? ' (start)' : ''}${s.inBuild ? '' : ' (not in the build)'}: ${s.objects} objects, ${s.path}`);
    lines.push(`Scripts: ${d.scripts.length ? '' : 'none'}`);
    for (const s of d.scripts) lines.push(`  ${s.name}: ${s.status}`);
    const kinds = Object.entries(d.assets);
    lines.push(`Assets: ${kinds.length ? kinds.map(([k, n]) => `${n} ${k}${n > 1 ? 's' : ''}`).join(', ') : 'none'}`);
    lines.push(`Build: "${d.build.title}": ${d.build.scenes.join(', ') || 'no scenes'}`);
    for (const w of d.loadWarnings ?? []) lines.push(`warning: ${w}`);
    console.log(lines.join('\n'));
  }
  return 0;
}

async function run() {
  const session = await openSession();
  const entry = session.entry(flags['--scene']);
  const opts = {
    seconds: numberFlag('--seconds'),
    frames: numberFlag('--frames'),
    input: flags['--input'] ? readInput(flags['--input']) : undefined,
    watch: flags['--watch'],
    seed: numberFlag('--seed'),
    save: flags['--save'] ? readSave(flags['--save']) : undefined,
  };
  const { report, scene } = await cli.runScene(runSource(session), entry, opts);
  scene.setRunning(false);
  if (flags['--json']) console.log(JSON.stringify(report, null, 2));
  else console.log(formatRun(report));
  return report.errors.length ? 1 : 0;
}

async function screenshot() {
  await ensureGPU();
  const session = await openSession();
  const entry = session.entry(flags['--scene']);
  let scene = (await session.scene(entry)).scene;
  let ran = null;
  const seconds = numberFlag('--seconds') ?? 0;
  if (seconds > 0) {
    ran = await cli.runScene(runSource(session), entry, { seconds, input: flags['--input'] ? readInput(flags['--input']) : undefined });
    scene = ran.scene;
  }
  const shot = await cli.screenshot(scene, { width: numberFlag('--width'), height: numberFlag('--height') });
  ran?.scene.setRunning(false);
  const out = resolve(flags['--out'] ?? `${entry.name}.png`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, shot.png);
  const view = shot.view === 'overview' ? 'an overview (the scene has no camera)' : `the camera on ${shot.view}`;
  console.log(`Wrote ${out} (${shot.width}×${shot.height}, through ${view}${shot.placeholders ? `; ${shot.placeholders} non-PNG texture(s) shown plain` : ''})`);
  if (ran?.report.errors.length) console.log(formatRun(ran.report));
  return ran?.report.errors.length ? 1 : 0;
}

async function build() {
  const dir = folderArg();
  const io = cli.readOnly(nodeFolder(dir));
  const session = new cli.ProjectSession(io, { locateSyntaxError });
  await session.sync();
  const { bundlePlayer } = await import('./player-plugin.mjs');
  if (flags['--physics'] === 'always') session.project.build.physics = 'always';
  if (flags['--compress-textures'] !== undefined) session.project.build.compressTextures = true;
  if (flags['--compress-textures-always'] !== undefined) session.project.build.compressTextures = 'always';
  if (flags['--split'] !== undefined) session.project.build.split = true;
  if (flags['--report-url'] !== undefined) {
    const url = cli.readReportUrl(flags['--report-url']);
    if (!url) usage('--report-url needs an http(s) address');
    session.project.build.reportUrl = url;
  }
  const game = await cli.buildGame(session.project, session.scripts, (physics) => bundlePlayer(root, undefined, { physics }), async () => basisFiles(), basisEncoder);
  const out = resolve(flags['--out'] ?? cli.gameFileName(game.title, '.zip'));
  const bytes = out.toLowerCase().endsWith('.html') ? Buffer.from(game.html) : await cli.zipGame(game);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, bytes);
  // A split build's files go next to the bare page (they're inside the .zip otherwise).
  if (out.toLowerCase().endsWith('.html')) {
    for (const f of game.files) {
      mkdirSync(dirname(join(dirname(out), f.name)), { recursive: true });
      writeFileSync(join(dirname(out), f.name), f.data);
    }
  }
  const size = bytes.byteLength >= 1e6 ? `${(bytes.byteLength / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes.byteLength / 1e3)} kB`;
  const split = game.files.length ? `; ${game.files.length} asset file${game.files.length > 1 ? 's' : ''} beside the page (serve it over HTTP)` : '';
  console.log(`Built ${out} (${game.scenes.length} scene${game.scenes.length > 1 ? 's' : ''}: ${game.scenes.join(', ')}; ${size}${game.physics ? '' : '; without physics'}${split})`);
  for (const c of game.compression?.compressed ?? []) console.log(`compressed ${c.name} (${c.role}): ${kb(c.before)} → ${kb(c.after)}`);
  const skip = game.compression?.notWorthIt;
  if (skip) console.log(`textures left as they are: compressing them would save ${kb(skip.saved)}, less than the ${kb(skip.cost)} transcoder (--compress-textures-always keeps them compressed for the GPU memory)`);
  for (const w of game.warnings) console.log(`warning: ${w}`);
  return 0;
}

async function tool() {
  // `tool <name> [json]`, `tool <folder> <name> [json]` or `tool [folder] --list`.
  let [folder, name, input] = args;
  if (flags['--list']) {
    if (args.length > 1) usage('tool --list takes only a folder');
  } else {
    if (!args.length) usage('tool needs a tool name (or --list)');
    if (args.length === 1 || (args.length === 2 && looksLikeJSON(args[1]))) [folder, name, input] = ['.', args[0], args[1]];
  }
  const session = await openSession(folder);
  const tools = session.tools(projectExtras(session, resolve(folder ?? '.')));
  if (flags['--list']) {
    for (const t of tools) console.log(`${t.name}${t.mutates ? '' : ' (read-only)'}: ${t.description}`);
    return 0;
  }
  const t = tools.find((x) => x.name === name) ?? fail(`there's no tool '${name}' (messier tool --list shows them)`);
  let value = {};
  if (input !== undefined) {
    try {
      value = JSON.parse(input);
    } catch (err) {
      fail(`the input isn't JSON: ${err.message}`);
    }
  }
  const out = await session.call(t, value);
  console.log(prettyJSON(out.text));
  if (out.image) {
    const file = resolve(`${name}.png`);
    writeFileSync(file, Buffer.from(out.image.data, 'base64'));
    console.log(`(image written to ${file})`);
  }
  return out.isError ? 1 : 0;
}

async function mcp() {
  const dir = folderArg();
  const session = new cli.ProjectSession(nodeFolder(dir, true), { typecheck, locateSyntaxError });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  let link = null;
  if (!flags['--no-bridge']) {
    const { startBridge } = await import('./bridge-server.mjs');
    try {
      const bridge = await startBridge({ dir, version: pkg.version, log: (m) => console.error(`messier mcp: ${m}`) });
      link = bridge.link;
      console.error(`messier mcp: an editor with ${dir} open can connect (port ${bridge.port})`);
    } catch (err) {
      console.error(`messier mcp: no editor bridge (${err?.message ?? err}); working on the files only`);
    }
  }
  const router = new cli.ToolRouter(session, link);
  const server = new cli.McpServer(router, session.tools(projectExtras(session, dir)), { name: 'messier', version: pkg.version });
  console.error(`messier mcp: serving ${dir} (Messier ${pkg.version}) on stdio`);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set();
  for await (const line of lines) {
    const work = server.handleLine(line).then(
      (reply) => {
        if (reply !== null) stdoutWrite(`${reply}\n`);
      },
      (err) => console.error(`messier mcp: ${err?.stack ?? err}`),
    );
    pending.add(work);
    work.finally(() => pending.delete(work));
  }
  await Promise.all(pending);
  return 0;
}

// ---- helpers

function parseArgs(list, { flags: valued, switches, positional: [min, max] }) {
  const args = [];
  const flags = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith('--')) {
      args.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (switches.includes(name)) {
      if (eq > 0) usage(`${name} takes no value`);
      flags[name] = true;
    } else if (valued.includes(name)) {
      const value = eq > 0 ? a.slice(eq + 1) : list[++i];
      if (value === undefined) usage(`${name} needs a value`);
      if (name === '--watch') (flags[name] ??= []).push(value);
      else flags[name] = value;
    } else usage(`unknown option '${a}' for ${command}`);
  }
  if (args.length < min) usage(`${command} needs ${min === 1 ? 'a folder' : 'more arguments'}`);
  if (args.length > max) usage(`too many arguments for ${command}`);
  return { args, flags };
}

function usage(message) {
  console.error(`messier: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function fail(message) {
  throw new Error(message);
}

function folderArg() {
  return resolve(args[0] ?? '.');
}

function numberFlag(name) {
  if (flags[name] === undefined) return undefined;
  const n = Number(flags[name]);
  if (!Number.isFinite(n) || n < 0) usage(`${name} needs a number`);
  return n;
}

function looksLikeJSON(s) {
  return /^\s*[{[]/.test(s);
}

function readSave(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(resolve(file), 'utf8'));
  } catch (err) {
    fail(`can't read ${file}: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(`${file} must hold a JSON object of save keys and values`);
  return data;
}

function readInput(file) {
  let steps;
  try {
    steps = JSON.parse(readFileSync(resolve(file), 'utf8'));
  } catch (err) {
    fail(`can't read ${file}: ${err.message}`);
  }
  if (!Array.isArray(steps)) fail(`${file} must hold a JSON list of input steps`);
  return steps;
}

async function openSession(folder = args[0]) {
  const session = new cli.ProjectSession(nodeFolder(resolve(folder ?? '.'), true), { typecheck, locateSyntaxError });
  try {
    await session.sync();
  } catch (err) {
    console.error(`messier ${command}: ${err.message}`);
    process.exit(2);
  }
  return session;
}

function runSource(session) {
  return { resources: session.resources, scripts: session.scripts, buildScenes: () => session.project.buildScenes() };
}

/** The project-level tools (get_project, check_project, run_scene…) with their Node parts. */
function projectExtras(session, dir) {
  const runtimes = new Map();
  return cli.projectTools(session, {
    check: () => cli.checkProject(nodeFolder(dir), { typecheck, locateSyntaxError }),
    basis: async () => basisFiles(),
    encoder: basisEncoder,
    runtime: async (physics) => {
      const { bundlePlayer } = await import('./player-plugin.mjs');
      if (!runtimes.has(physics)) runtimes.set(physics, bundlePlayer(root, undefined, { physics }));
      return runtimes.get(physics);
    },
    gpu: ensureGPU,
  });
}

function formatRun(r) {
  const lines = [`${r.scene}: played ${r.seconds} s (${r.frames} frames)${r.sceneLoads ? `; loaded ${r.sceneLoads.join(', ')}` : ''}`];
  if (r.errors.length) {
    lines.push('Errors:');
    for (const e of r.errors) lines.push(`  ${e.time}s ${e.script}.ts${e.line ? `:${e.line}` : ''} ${e.message}${e.object ? ` (on ${e.object})` : ''}`);
  }
  if (r.log.length) {
    lines.push('Console:');
    for (const l of r.log) lines.push(`  ${l.time}s ${l.level === 'log' ? '' : `${l.level}: `}${l.message}`);
    if (r.logDropped) lines.push(`  … and ${r.logDropped} more lines`);
  }
  lines.push('Objects:');
  const v = (p) => `(${p.join(', ')})`;
  for (const o of r.objects) {
    if (o.error) lines.push(`  ${o.ref}: ${o.error}`);
    else lines.push(`  ${o.ref} at ${v(o.position)}${o.startPosition ? ` (from ${v(o.startPosition)})` : ''}${o.velocity ? `, moving ${v(o.velocity)}` : ''}${o.active === false ? ', inactive' : ''}`);
  }
  if (r.save) {
    lines.push('Save data:');
    for (const [k, v] of Object.entries(r.save)) lines.push(`  ${k}: ${JSON.stringify(v)}`);
  }
  for (const w of r.warnings ?? []) lines.push(`warning: ${w}`);
  return lines.join('\n');
}

function prettyJSON(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function inspect(v) {
  if (v instanceof Error) return v.stack ?? v.message;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Puts Dawn's WebGPU into the globals the renderer uses (once), or throws saying how to get it. */
function ensureGPU() {
  return (gpuReady ??= (async () => {
    const require = createRequire(join(root, 'package.json'));
    let path;
    for (const base of [root, join(root, 'tests')]) {
      try {
        path = require.resolve('webgpu', { paths: [base] });
        break;
      } catch {
        // Not installed there.
      }
    }
    if (!path) {
      throw new Error(
        'Screenshots need WebGPU for Node: install the webgpu package (npm install webgpu, or cd tests && npm install in the engine repository).',
      );
    }
    const { create, globals } = await import(pathToFileURL(path).href);
    Object.assign(globalThis, globals);
    Object.defineProperty(globalThis.navigator, 'gpu', { value: create([]), configurable: true });
    globalThis.devicePixelRatio ??= 1;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      throw new Error('WebGPU found no GPU adapter (on NixOS, run inside `nix develop .#tests` for the Vulkan loader).');
    }
  })().catch((err) => {
    gpuReady = null;
    throw err;
  }));
}

/**
 * Type-checks the scripts as a project's tsconfig.json does in a code editor, against freshly built script types,
 * in memory: nothing is written to the folder.
 */
function typecheck(scripts) {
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

/** A project folder on disk. Read-only unless `writable` (check never writes; it loads through an overlay anyway). */
function nodeFolder(at, writable = false) {
  const path = (p) => join(at, p);
  const readOnly = () => {
    throw new Error('this command never writes to the project');
  };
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
    write: writable
      ? async (p, data) => {
          mkdirSync(dirname(path(p)), { recursive: true });
          writeFileSync(path(p), data);
        }
      : readOnly,
    remove: writable ? async (p) => rmSync(path(p), { recursive: true, force: true }) : readOnly,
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
