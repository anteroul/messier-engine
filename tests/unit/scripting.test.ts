import { readFileSync } from 'node:fs';
import { check, eq } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Behaviour } from '@root/src/engine/behaviours.ts';
import { Script, ScriptAsset } from '@root/src/engine/scripting.ts';

const v1 = `import { Script } from 'messier';
export default class Spin extends Script {
  speed = 2;
  ticks = 0;
  update(): void { this.ticks++; }
}
`;

// ---- a script attached before its asset compiles is a placeholder that becomes the real class
{
  const scene = new Scene();
  const asset = scene.scripts.add(new ScriptAsset('Spin', v1));
  const o = scene.add(new GameObject('o'));
  const s = o.attachComponent(asset.create({ speed: 5 }));
  check('placeholder before compiling', Object.getPrototypeOf(s) === Script.prototype && s.typeName === 'Spin');
  check('compiles', asset.compile(), JSON.stringify(asset.diagnostics));
  check('…and the placeholder adopts the class with defaults + overrides', s.constructor !== Script && (s as any).speed === 5 && (s as any).ticks === 0);
  check('registry lists it under the new class', scene.query(asset.ctor!).length === 1 && scene.query(Behaviour).length === 1);
  eq('params: overrides over defaults', { ...s.params }, { speed: 5, ticks: 0 });
}

// ---- hot swap while running keeps state, re-registers, and picks up new hooks
{
  const scene = new Scene();
  const asset = scene.scripts.add(new ScriptAsset('Spin', v1));
  asset.compile();
  const o = scene.add(new GameObject('o'));
  const s = o.attachComponent(asset.create());
  for (let i = 0; i < 3; i++) scene.update(1 / 60, i / 60, true);
  const oldClass = asset.ctor!;
  asset.source = v1.replace('this.ticks++;', 'this.ticks += 10;').replace('ticks = 0;', 'ticks = 0;\n  late = 0;\n  lateUpdate(): void { this.late++; }');
  check('recompiles', asset.compile(), JSON.stringify(asset.diagnostics));
  scene.update(1 / 60, 0.1, true);
  check('state kept, new method used, new field added', (s as any).ticks === 13 && (s as any).late === 1, `ticks=${(s as any).ticks} late=${(s as any).late}`);
  check('query follows the new class', scene.query(asset.ctor!).includes(s) && !scene.query(oldClass).includes(s));

  const copy = GameObject.instantiate(o);
  const cs = copy.getComponent(Script)!;
  scene.update(1 / 60, 0.2, true);
  check('instantiated scripts keep the asset link and current values', cs.asset === asset && (cs as any).ticks === 13 + 10 && cs !== s);

  GameObject.destroy(copy);
  scene.update(1 / 60, 0.3, true);
  check('destroyed scripts stop tracking the asset', !asset._instances.has(cs) && asset._instances.has(s));
}

// ---- edit-mode instances follow default changes; overridden fields keep their values
{
  const scene = new Scene();
  const asset = scene.scripts.add(new ScriptAsset('Spin', v1));
  asset.compile();
  const a = scene.add(new GameObject('a')).attachComponent(asset.create());
  const b = scene.add(new GameObject('b')).attachComponent(asset.create({ speed: 9 }));
  asset.source = v1.replace('speed = 2;', 'speed = 3;');
  asset.compile();
  eq('defaults update unless overridden', [(a as any).speed, (b as any).speed, a.params.speed, b.params.speed], [3, 9, 3, 9]);
  a.params.speed = 4;
  eq('inspector edits become overrides and set the field', [a.overrides.speed, (a as any).speed], [4, 4]);
}

// ---- the example in docs/scripting.md compiles and does what it says
{
  const doc = readFileSync(`${process.env.PROJECT_ROOT}/docs/scripting.md`, 'utf8');
  const example = /```ts\r?\n(import \{ Script[\s\S]*?)```/.exec(doc)?.[1] ?? '';
  const scene = new Scene();
  const asset = scene.scripts.add(new ScriptAsset('Spinner', example));
  check('docs example compiles', asset.compile(), JSON.stringify(asset.diagnostics));
  const o = scene.add(new GameObject('Spinner obj'));
  const s = o.attachComponent(asset.create());
  const laps: number[] = [];
  const logged: string[] = [];
  const log = console.log;
  console.log = (msg: string) => logged.push(msg);
  try {
    scene.update(0, 0, true);
    (s as any).lap.connect((n: number) => laps.push(n));
    for (let i = 0; i < 300; i++) scene.update(1 / 60, i / 60, true); // 5 s at 90°/s = 1.25 turns
  } finally {
    console.log = log;
  }
  eq('docs example announces its lap', [laps, logged], [[1], ['Spinner obj finished lap 1']]);
}

// ---- scripts import each other: named exports, a default class, modules without a component, recompiles
{
  const scene = new Scene();
  const lib = scene.scripts;
  const util = lib.add(new ScriptAsset('Util', `import { vec3 } from 'messier';
export const STEP: number = 2, NAME = 'util';
export function twice(n: number): number { return n * STEP; }
export class Counter { n = 0; }
const hidden = 1;
export { hidden as visible, vec3 };
export type Pair = [number, number];
`));
  const base = lib.add(new ScriptAsset('Base', `import { Script } from 'messier';
import { twice } from './Util';
export default class Base extends Script { value = twice(1); }
`));
  const user = lib.add(new ScriptAsset('User', `import Base from './Base';
import * as U from './Util.ts';
import { twice as double, type Pair, Counter } from './Util';
export default class User extends Base {
  total = double(U.STEP) + U.visible;
  pair: Pair = [0, 0];
  counter = new Counter();
}
`));
  eq('compileAll compiles the dependencies first and finds no errors', lib.compileAll().map((s) => s.name), []);
  check('a script without a default export is a module', util.ctor === null && Object.keys(util.exports!).sort().join() === 'Counter,NAME,STEP,twice,vec3,visible');
  eq('dependencies are recorded', [base.dependencies, user.dependencies], [['Util'], ['Base', 'Util']]);
  const o = scene.add(new GameObject('o'));
  const u = o.attachComponent(user.create());
  check('a subclass of another script works', u instanceof base.ctor! && u instanceof Script);
  eq('imported values reach the class', [(u as any).value, (u as any).total, (u as any).counter.n], [2, 5, 0]);

  util.source = util.source.replace('STEP: number = 2', 'STEP: number = 3');
  check('changing a dependency recompiles', util.compile(), JSON.stringify(util.diagnostics));
  check('…and the scripts importing it, which hot-swap', u instanceof base.ctor! && (base.version === 2) && user.version >= 2, `base v${base.version} user v${user.version}`);
  const fresh = user.create();
  eq('new instances see the new exports', [(fresh as any).value, (fresh as any).total], [3, 10]);

  util.source = util.source.replace('export function twice', 'function twice');
  check('a dependency that drops an export compiles itself', util.compile());
  check('…the script importing it fails at the import', /'twice' is not exported by '.\/Util'/.test(base.compileError?.message ?? '') && base.compileError?.line === 2, JSON.stringify(base.diagnostics));
  check('…and keeps its last class', base.ctor !== null && u instanceof base.ctor);
  util.source = util.source.replace('function twice', 'export function twice');
  util.compile();
  check('fixing the dependency recompiles the broken script', !base.compileError && !user.compileError, JSON.stringify([base.diagnostics, user.diagnostics]));
}

// ---- import errors
{
  const lib = new Scene().scripts;
  const a = lib.add(new ScriptAsset('A', `import { b } from './B';\nexport const a = 1 + b;\n`));
  const b = lib.add(new ScriptAsset('B', `import { a } from './A';\nexport const b = 2;\n`));
  const c = lib.add(new ScriptAsset('C', `\nimport { x } from './Missing';\n`));
  const d = lib.add(new ScriptAsset('D', `import { x } from '../elsewhere/D';\n`));
  const e = lib.add(new ScriptAsset('E', `import Thing from './H2';\n`));
  lib.add(new ScriptAsset('H2', `export const h2 = 1;\n`));
  const f = lib.add(new ScriptAsset('F', `export default 5;\n`));
  const g = lib.add(new ScriptAsset('G', `import type { a } from './A';\nimport type B from './F';\nexport const g = 1;\n`));
  const h = lib.add(new ScriptAsset('H', `export const { p, q } = { p: 1, q: 2 };\n`));
  lib.compileAll();
  check('circular imports are refused with the chain', /Circular import \(A → B → A\)/.test(a.compileError?.message ?? '') || /Circular import \(B → A → B\)/.test(b.compileError?.message ?? ''), JSON.stringify([a.diagnostics, b.diagnostics]));
  check('a missing script', /There's no script 'Missing'/.test(c.compileError?.message ?? '') && c.compileError?.line === 2, JSON.stringify(c.diagnostics));
  check('other paths are refused', /another script \('\.\/Name'\)/.test(d.compileError?.message ?? ''), JSON.stringify(d.diagnostics));
  check('a default import of a module without one', /'\.\/H2' has no default export/.test(e.compileError?.message ?? ''), JSON.stringify(e.diagnostics));
  check('a default export must still be a Script class', /must be a class that extends Script/.test(f.compileError?.message ?? ''));
  check('type-only imports are erased (no cycle, no dependency)', !g.compileError && g.dependencies.length === 0, JSON.stringify(g.diagnostics));
  check('destructured exports are refused', /destructured/.test(h.compileError?.message ?? ''), JSON.stringify(h.diagnostics));
}

// ---- the import example in docs/scripting.md compiles, and the class import finds the component
{
  const doc = readFileSync(`${process.env.PROJECT_ROOT}/docs/scripting.md`, 'utf8');
  const section = doc.slice(doc.indexOf('## Importing other scripts'));
  const scene = new Scene();
  for (const [, name, source] of section.matchAll(/```ts\r?\n\/\/ scripts\/(\w+)\.ts[^\n]*\n([\s\S]*?)```/g)) scene.scripts.add(new ScriptAsset(name, source));
  eq('docs import example: three scripts, all compile', [scene.scripts.scripts.length, scene.scripts.compileAll().map((s) => s.name)], [3, []]);
  const health = scene.scripts.get('Health')!.create();
  scene.add(new GameObject('target')).attachComponent(health);
  const spikes = scene.scripts.get('Spikes')!.create() as any;
  scene.add(new GameObject('spikes')).attachComponent(spikes);
  scene.update(0, 0, true);
  spikes.onCollisionEnter({ gameObject: health.gameObject });
  eq('docs import example: getComponent(Health) finds it', [(health as any).hp, (health as any).fraction], [90, 0.9]);
}
