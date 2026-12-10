import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { check, eq } from './harness';
import { nodeFolder } from './nodeFolder';
import { checkProject, formatReport } from '@root/src/cli/check.ts';
import { MemoryFolder, writeProjectFolder } from '@root/src/engine/projectFolder.ts';
import { Project } from '@root/src/engine/project.ts';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { ScriptAsset, ScriptLibrary } from '@root/src/engine/scripting.ts';
import { serializeScene } from '@root/src/engine/serialize.ts';
import { NavMeshAgent, NavMeshSurface } from '@root/src/engine/navigation.ts';

// `messier check` (src/cli/check.ts, scripts/messier.mjs): reports a project folder's problems without writing to it.

const root = process.env.PROJECT_ROOT!;
const SPIN = `import { Script } from 'messier';\nexport default class Spin extends Script {\n  speed = 2;\n  update() { this.gameObject.transform.position[1] += this.speed; }\n}\n`;

async function folder(): Promise<MemoryFolder> {
  const lib = new ScriptLibrary();
  const spin = lib.add(new ScriptAsset('Spin', SPIN));
  spin.compile();
  const scene = new Scene(lib);
  scene.add(new GameObject('Spinner')).attachComponent(spin.create());
  const p = new Project();
  p.name = 'Check';
  p.scenes = [{ id: 'x', name: 'Main', data: serializeScene(scene) }];
  p.startScene = 'x';
  p.scripts = [{ name: 'Spin', source: SPIN }];
  const io = new MemoryFolder();
  await writeProjectFolder(io, p);
  return io;
}

// ---- a sound project passes
{
  const report = await checkProject(await folder());
  eq('a sound project has no diagnostics', report.diagnostics, []);
  check('and is ok', report.ok);
  eq('counts', report.counts, { scenes: 1, scripts: 1, assets: 0 });
}

// ---- problems are reported by file, and nothing is written
{
  const io = await folder();
  await io.write('scripts/Bad.ts', 'export default class Bad extends Script {\n  update() { let x = ; }\n}\n');
  await io.remove('scripts/Spin.ts');
  await io.write('assets/notes.txt', 'hello');
  const manifest = JSON.parse(new TextDecoder().decode(await io.read('project.json')));
  manifest.build = { scenes: [{ id: 'scenes/Gone.messier', enabled: true }] };
  await io.write('project.json', JSON.stringify(manifest));
  const before = [...io.files.keys()].sort();
  const report = await checkProject(io, { locateSyntaxError: () => ({ line: 2, column: 22 }) });
  eq('nothing written', [...io.files.keys()].sort(), before);
  check('not ok', !report.ok);
  const lines = formatReport(report).split('\n');
  eq('the report', lines, [
    'assets/notes.txt info: has no .meta yet; the editor gives it an id when it opens the project',
    `scripts/Bad.ts:2:22 error: ${report.diagnostics[1].message}`,
    'scenes/Main.messier warning: Spinner: script "Spin" not found',
    "project.json warning: the build lists a scene that doesn't exist: scenes/Gone.messier",
    'FAILED (Check: 1 scene, 1 script, 1 asset; 1 error, 2 warnings)',
  ]);
}

// ---- input actions bound to controls that don't exist, or named like one
{
  const io = await folder();
  const manifest = JSON.parse(new TextDecoder().decode(await io.read('project.json')));
  manifest.input = {
    actions: [
      { name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth'] },
      { name: 'fire', type: 'button', controls: ['Spacebar', 'MouseLeft'] },
      { name: 'Enter', type: 'button', controls: ['KeyE'] },
      { name: 'broken' },
    ],
  };
  await io.write('project.json', JSON.stringify(manifest));
  const report = await checkProject(io);
  eq('each problem once, by project.json', formatReport(report).split('\n'), [
    "project.json warning: skipped an input action that isn't { name, type: \"button\" | \"axis\" | \"vector\", … }",
    'project.json warning: input action fire: unknown control "Spacebar"',
    'project.json warning: input action "Enter" is the code of a control: give the action another name',
    'FAILED (Check: 1 scene, 1 script, 0 assets; 0 errors, 3 warnings)',
  ]);
}

// ---- an agent with nothing to walk on
{
  const scene = new Scene();
  scene.add(new GameObject('Guard')).attachComponent(new NavMeshAgent());
  scene.add(new GameObject('Bat')).attachComponent(new NavMeshAgent({ agentType: 'flyer' }));
  scene.add(new GameObject('Navigation')).attachComponent(new NavMeshSurface());
  const p = new Project();
  p.name = 'Nav';
  p.scenes = [{ id: 'scenes/Main.messier', name: 'Main', data: serializeScene(scene) }];
  p.startScene = p.scenes[0].id;
  const io = new MemoryFolder();
  await writeProjectFolder(io, p);
  eq('an agent without a surface of its type is a warning', formatReport(await checkProject(io)).split('\n'), [
    'scenes/Main.messier warning: Bat: its NavMesh Agent has no NavMesh Surface of agent type "flyer" in the scene to walk on',
    'FAILED (Nav: 1 scene, 0 scripts, 0 assets; 0 errors, 1 warning)',
  ]);
}

// ---- infos alone don't fail a check; a folder that isn't a project does
{
  const io = await folder();
  await io.write('assets/notes.txt', 'hello');
  check('a missing .meta alone is ok', (await checkProject(io)).ok);
  const empty = await checkProject(new MemoryFolder());
  check('an empty folder is not a project', empty.project === null && !empty.ok && empty.diagnostics[0].source === 'project');
}

// ---- the command line: type errors with positions, JSON output, exit codes
{
  const dir = `${root}/tests/.out/check-project`;
  rmSync(dir, { recursive: true, force: true });
  const io = nodeFolder(dir);
  const mem = await folder();
  for (const [path, f] of mem.files) await io.write(path, f.bytes);
  await io.write('scripts/Spin.ts', SPIN.replace('speed = 2;', "speed = 2;\n  label: number = 'fast';"));
  const files = readdirSync(dir, { recursive: true }).sort();
  const run = (...args: string[]) => spawnSync(process.execPath, [`${root}/scripts/messier.mjs`, 'check', dir, ...args], { cwd: root, encoding: 'utf8' });
  const res = run('--json');
  eq('exits 1 on problems', res.status, 1);
  const report = JSON.parse(res.stdout);
  eq('a type error, where it is', report.diagnostics, [
    { severity: 'error', source: 'types', message: "Type 'string' is not assignable to type 'number'. (TS2322)", file: 'scripts/Spin.ts', line: 4, column: 3 },
  ]);
  eq('the folder is unchanged', readdirSync(dir, { recursive: true }).sort(), files);
  eq('--no-typecheck skips it', run('--no-typecheck').status, 0);
  eq('exits 2 for a folder that is not a project', spawnSync(process.execPath, [`${root}/scripts/messier.mjs`, 'check', `${dir}/scenes`], { cwd: root }).status, 2);
  eq('exits 2 for bad usage', spawnSync(process.execPath, [`${root}/scripts/messier.mjs`, 'chek'], { cwd: root }).status, 2);
}

// ---- scripts that import each other compile and type-check across files
{
  const dir = `${root}/tests/.out/check-imports`;
  rmSync(dir, { recursive: true, force: true });
  const io = nodeFolder(dir);
  const mem = await folder();
  for (const [path, f] of mem.files) await io.write(path, f.bytes);
  await io.write('scripts/Speeds.ts', 'export const FAST: number = 4;\n');
  await io.write('scripts/Spin.ts', `import { FAST } from './Speeds';\n${SPIN.replace('speed = 2;', 'speed = FAST;')}`);
  const run = () => spawnSync(process.execPath, [`${root}/scripts/messier.mjs`, 'check', dir, '--json'], { cwd: root, encoding: 'utf8' });
  const ok = run();
  eq('an import between scripts checks clean', [ok.status, JSON.parse(ok.stdout).diagnostics], [0, []]);
  await io.write('scripts/Speeds.ts', "export const FAST = 'fast';\n");
  const bad = JSON.parse(run().stdout).diagnostics;
  eq('a type error through the import is found in the importer', bad.map((d: { file: string; line: number }) => `${d.file}:${d.line}`), ['scripts/Spin.ts:5']); // += a string
}
