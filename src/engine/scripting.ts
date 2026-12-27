import { Behaviour } from './behaviours';
import type { GameObject, Scene } from './scene';
import { lineColumn, stripTypes, TranspileError } from './typescript';
// Scripts import the public engine API by name. This is a circular import
// (index re-exports this module), which is fine because it's only read lazily
// when a script is compiled.
import * as api from './index';

/** Module name scripts import the engine API from: `import { Script, vec3 } from 'messier'`. */
export const SCRIPT_MODULE = 'messier';

/** The script a module specifier names: `./Name` (or `./Name.ts`, `./Name.js`) is `scripts/Name.ts`; null otherwise. */
export function scriptImportName(specifier: string): string | null {
  const m = /^\.\/([^/\\]+?)(?:\.ts|\.js)?$/.exec(specifier);
  return m ? m[1] : null;
}

export interface ScriptDiagnostic {
  kind: 'compile' | 'runtime';
  message: string;
  /** 1-based; 0 when unknown. */
  line: number;
  column: number;
  /** Name of the object whose script instance threw (runtime errors). */
  object?: string;
}

type ScriptClass = new () => Script;

let nextScriptId = 1;
let compileCount = 0;
// Lines Function() adds before the body (V8 and SpiderMonkey wrap it in a
// header), measured once so stack trace lines map back to the source.
let functionLineOffset: number | null = null;
// Our own preamble line (the import destructuring) before the user's code.
const PREAMBLE_LINES = 1;

/**
 * A TypeScript source file: a behaviour class (`export default class … extends Script`) and/or named exports that
 * other scripts import with `import { … } from './Name'`. A script without a default export is a module only.
 */
export class ScriptAsset {
  readonly id = nextScriptId++;
  name: string;
  source: string;
  /** Last successfully compiled class; kept while the source has errors so running objects keep working. */
  ctor: ScriptClass | null = null;
  /** What other scripts import from this one, from the last successful compile (null before one). */
  exports: Readonly<Record<string, unknown>> | null = null;
  /** Names of the scripts the last compile imported, so they can recompile this one when they change. */
  dependencies: readonly string[] = [];
  /** Bumped on every successful compile; attached behaviours hot-swap when it changes. */
  version = 0;
  /** Default values of the public number fields, from the last successful compile. */
  defaults: Record<string, number> = {};
  /** Compile error (at most one) followed by runtime errors since the last compile. */
  diagnostics: ScriptDiagnostic[] = [];
  /** The source that `ctor` was compiled from, or that the last failed compile saw. */
  compiledSource: string | null = null;
  library: ScriptLibrary | null = null;
  /** Script components created from this asset; they adopt each newly compiled class. */
  readonly _instances = new Set<Script>();
  /** sourceURL of the active class, used to map stack traces to source lines. */
  private url = '';
  private pendingUrl = '';

  constructor(name: string, source: string) {
    this.name = name;
    this.source = source;
  }

  /**
   * A new Script component running this asset, with inspector `overrides` of the field defaults. Before the asset
   * has compiled it's a plain Script that turns into the real class on the first successful compile.
   */
  create(overrides: Record<string, number> = {}): Script {
    let s: Script;
    try {
      s = this.ctor ? new this.ctor() : new Script();
    } catch {
      s = new Script();
    }
    s._bindAsset(this, overrides, true);
    return s;
  }

  get compileError(): ScriptDiagnostic | null {
    return this.diagnostics.find((d) => d.kind === 'compile') ?? null;
  }

  /**
   * Compiles `source`, first compiling the scripts it imports if they changed, then recompiles the scripts that import
   * this one so they see its new exports. On failure the previous class and exports stay active and a compile
   * diagnostic is recorded.
   */
  compile(): boolean {
    const lib = this.library;
    if (lib?.held) {
      this.diagnostics = [{ kind: 'compile', message: SCRIPTS_HELD, line: 0, column: 0 }];
      return false;
    }
    this.compiledSource = this.source;
    this.diagnostics = [];
    lib?._compiling.push(this);
    let ok = false;
    try {
      const mod = this.evaluate();
      const defaults = mod.ctor ? this.probeDefaults(mod.ctor, mod.privateMembers) : {};
      this.ctor = mod.ctor;
      this.exports = mod.exports;
      this.defaults = defaults;
      this.url = this.pendingUrl;
      this.version++;
      for (const s of [...this._instances]) s._hotSwap();
      ok = true;
    } catch (err) {
      this.diagnostics = [this.toDiagnostic(err, 'compile', undefined, this.pendingUrl)];
    } finally {
      lib?._compiling.pop();
    }
    // A probe compile (not in the library) mustn't hand its exports to the library's scripts.
    if (ok && lib?.scripts.includes(this)) {
      for (const s of [...lib.scripts]) {
        if (s !== this && s.dependencies.includes(this.name) && !lib._compiling.includes(s)) s.compile();
      }
    }
    return ok;
  }

  /** A script this one imports, compiled; throws a diagnostic at the import if it can't be. */
  private dependency(name: string, at: { line: number; column: number }): ScriptAsset {
    const lib = this.library;
    const dep = lib?.get(name);
    if (!lib || !dep) throw new TranspileError(`There's no script '${name}' to import`, at.line, at.column);
    const chain = lib._compiling.indexOf(dep);
    if (chain >= 0) {
      const names = [...lib._compiling.slice(chain).map((s) => s.name), name].join(' → ');
      throw new TranspileError(`Circular import (${names}): one side can only import types (import type { … })`, at.line, at.column);
    }
    if (!dep.exports || dep.compiledSource !== dep.source) dep.compile();
    const err = dep.compileError;
    if (err) throw new TranspileError(`'./${name}' doesn't compile${err.line ? ` (line ${err.line})` : ''}: ${err.message}`, at.line, at.column);
    return dep;
  }

  private evaluate(): { ctor: ScriptClass | null; exports: Record<string, unknown>; privateMembers: Set<string> } {
    const res = stripTypes(this.source, { module: true });
    const bindings: string[] = [];
    const modules: Readonly<Record<string, unknown>>[] = [];
    const dependencies: string[] = [];
    this.dependencies = dependencies;
    for (const imp of res.imports) {
      const at = lineColumn(this.source, imp.start);
      if (imp.from === SCRIPT_MODULE) {
        if (imp.defaultName) throw new TranspileError(`'${SCRIPT_MODULE}' has no default export; use import { … }`, at.line, at.column);
        if (imp.namespace) bindings.push(`const ${imp.namespace} = __api;`);
        for (const { imported, local } of imp.names) {
          if (!(imported in api)) throw new TranspileError(`'${imported}' is not exported by '${SCRIPT_MODULE}'`, at.line, at.column);
          bindings.push(`const ${local} = __api.${imported};`);
        }
        continue;
      }
      const name = scriptImportName(imp.from);
      if (name === null) throw new TranspileError(`Scripts can import from '${SCRIPT_MODULE}' or another script ('./Name'), not '${imp.from}'`, at.line, at.column);
      if (!dependencies.includes(name)) dependencies.push(name);
      const exports = this.dependency(name, at).exports!;
      const ref = `__modules[${modules.length}]`;
      modules.push(exports);
      const bind = (imported: string, local: string) => {
        if (!(imported in exports)) {
          throw new TranspileError(imported === 'default' ? `'./${name}' has no default export` : `'${imported}' is not exported by './${name}'`, at.line, at.column);
        }
        bindings.push(`const ${local} = ${ref}[${JSON.stringify(imported)}];`);
      };
      if (imp.defaultName) bind('default', imp.defaultName);
      if (imp.namespace) bindings.push(`const ${imp.namespace} = ${ref};`);
      for (const { imported, local } of imp.names) bind(imported, local);
    }
    // Unique URL per compile so devtools and stack traces never mix versions.
    this.pendingUrl = `scripts/${encodeURIComponent(this.name)}.ts?v${this.id}.${++compileCount}`;
    const exported = res.exports.map((e) => `${JSON.stringify(e.exported)}: ${e.local}`);
    if (res.defaultExport) exported.push(`default: ${res.defaultExport}`);
    const body = `"use strict"; let __default; ${bindings.join(' ')}\n${res.code}\n;return { ${exported.join(', ')} };\n//# sourceURL=${this.pendingUrl}`;
    let factory: (scope: typeof api, modules: Readonly<Record<string, unknown>>[]) => Record<string, unknown>;
    try {
      factory = new Function('__api', '__modules', body) as typeof factory;
    } catch (err) {
      // The engine's own SyntaxError has no position; the host may be able to find it.
      const pos = this.library?.locateSyntaxError?.(`${res.code}`) ?? null;
      throw new TranspileError((err as Error).message, pos?.line ?? 0, pos?.column ?? 0);
    }
    const exports = Object.freeze(Object.assign(Object.create(null) as Record<string, unknown>, factory(api, modules)));
    const ctor = exports.default;
    if (res.defaultExport && (typeof ctor !== 'function' || !(ctor.prototype instanceof Script))) {
      throw new TranspileError('The default export must be a class that extends Script', 1, 1);
    }
    return { ctor: res.defaultExport ? (ctor as ScriptClass) : null, exports, privateMembers: res.privateMembers };
  }

  /** Instantiates the class once to read the initial values of its public number fields. */
  private probeDefaults(ctor: ScriptClass, privateMembers: Set<string>): Record<string, number> {
    const probe = new ctor();
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(probe)) {
      if (typeof v === 'number' && !k.startsWith('_') && !privateMembers.has(k)) out[k] = v;
    }
    return out;
  }

  /** Converts a thrown value into a diagnostic, mapping stack lines back to the source. */
  toDiagnostic(err: unknown, kind: ScriptDiagnostic['kind'], object?: string, url = this.url): ScriptDiagnostic {
    if (err instanceof TranspileError) return { kind, message: err.message, line: err.line, column: err.column, object };
    const e = err as Error;
    const message = e instanceof Error ? `${e.name}: ${e.message}` : String(err);
    const pos = locateInStack(e?.stack ?? '', url);
    return { kind, message, line: pos?.line ?? 0, column: pos?.column ?? 0, object };
  }

  /** Drops runtime errors from an earlier Play session. */
  clearRuntimeErrors(): void {
    this.diagnostics = this.diagnostics.filter((d) => d.kind !== 'runtime');
  }

  /** Records a runtime error (deduplicated) and tells the library's listener. */
  reportRuntimeError(diag: ScriptDiagnostic): void {
    const isNew = !this.diagnostics.some((d) => d.kind === 'runtime' && d.message === diag.message && d.line === diag.line);
    if (isNew) this.diagnostics.push(diag);
    this.library?.onRuntimeError?.(this, diag, isNew);
  }
}

function locateInStack(stack: string, url: string): { line: number; column: number } | null {
  if (!url) return null;
  const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${escaped}:(\\d+):(\\d+)`).exec(stack);
  if (!m) return null;
  const line = Number(m[1]) - getFunctionLineOffset() - PREAMBLE_LINES;
  return line >= 1 ? { line, column: Number(m[2]) } : null;
}

function getFunctionLineOffset(): number {
  if (functionLineOffset === null) {
    functionLineOffset = 0;
    try {
      new Function('__api', '__modules', 'throw new Error()\n//# sourceURL=messier-calibrate')();
    } catch (err) {
      const m = /messier-calibrate:(\d+):\d+/.exec((err as Error).stack ?? '');
      if (m) functionLineOffset = Number(m[1]) - 1;
    }
  }
  return functionLineOffset;
}

/** The scene's script assets. */
/** What a script's diagnostics say while its library is held. */
export const SCRIPTS_HELD = "This project's scripts are off until the user trusts it";

export class ScriptLibrary {
  readonly scripts: ScriptAsset[] = [];
  /**
   * While true nothing compiles, so no script's code runs: components stay placeholders that keep their parameters.
   * The editor holds the scripts of a project the user hasn't said they trust.
   */
  held = false;
  /** Scripts being compiled, outermost first: an import of one of them is circular. */
  readonly _compiling: ScriptAsset[] = [];
  /** Called when a running script throws (the behaviour is paused until the script changes). */
  onRuntimeError: ((script: ScriptAsset, diag: ScriptDiagnostic, isNew: boolean) => void) | null = null;
  /**
   * Optional host hook to find the position of a JavaScript syntax error the
   * type stripper let through. The editor implements it with a script element.
   */
  locateSyntaxError: ((code: string) => { line: number; column: number } | null) | null = null;

  add(script: ScriptAsset, index = this.scripts.length): ScriptAsset {
    if (!this.scripts.includes(script)) this.scripts.splice(index, 0, script);
    script.library = this;
    return script;
  }

  /**
   * Compiles every script whose source changed since its last compile. Add all of a project's scripts before calling
   * it, since a script's imports are compiled with it. Returns the scripts that don't compile.
   */
  compileAll(): ScriptAsset[] {
    for (const s of [...this.scripts]) if (s.compiledSource !== s.source) s.compile();
    return this.scripts.filter((s) => s.compileError);
  }

  remove(script: ScriptAsset): void {
    const i = this.scripts.indexOf(script);
    if (i >= 0) this.scripts.splice(i, 1);
  }

  get(name: string): ScriptAsset | null {
    return this.scripts.find((s) => s.name === name) ?? null;
  }

  /** `base`, or `base2`, `base3`… if taken. */
  uniqueName(base: string, except?: ScriptAsset): string {
    const taken = (n: string) => this.scripts.some((s) => s !== except && s.name === n);
    if (!taken(base)) return base;
    for (let i = 2; ; i++) if (!taken(`${base}${i}`)) return `${base}${i}`;
  }
}

/**
 * Base class for TypeScript behaviour scripts: `export default class Spin extends Script { … }`. A Script is a
 * Behaviour with every lifecycle hook, plus the `object`, `scene` and `find()` shortcuts and the link to the
 * ScriptAsset it was compiled from. Public number fields become inspector parameters; values edited there are kept
 * as overrides of the defaults in code.
 */
export class Script extends Behaviour {
  private _asset: ScriptAsset | null = null;
  private _overrides: Record<string, number> = {};
  private _error: ScriptDiagnostic | null = null;
  private _version = -1;

  /** The object this script is attached to (same as gameObject). */
  get object(): GameObject {
    return this.gameObject;
  }

  /** The scene the object is in: findByName(), query(), getGroup(), activeCamera(), physics, background… */
  get scene(): Scene {
    const obj = attached(this, 'this.scene');
    const scene = obj.scene;
    if (!scene) throw new Error(`'${obj.name}' is not in a scene`);
    return scene;
  }

  /** First object in the scene with this name. */
  find(name: string): GameObject | null {
    let root = attached(this, 'this.find()');
    while (root.parent) root = root.parent;
    let found: GameObject | null = null;
    root.traverse((o) => {
      if (found) return false;
      if (o.name === name && o !== root) found = o;
    });
    return found;
  }

  /** The asset this script runs. */
  get asset(): ScriptAsset | null {
    return this._asset;
  }

  /** Parameter values set in the inspector, by field name. */
  get overrides(): Readonly<Record<string, number>> {
    return this._overrides;
  }

  /** The runtime error that paused this script, until it recompiles or the scene restarts. */
  get error(): ScriptDiagnostic | null {
    return this._error;
  }

  get typeName(): string {
    return this._asset?.name ?? super.typeName;
  }

  paramNames(): string[] {
    return this._asset ? Object.keys(this._asset.defaults) : super.paramNames();
  }

  getParam(name: string): number | undefined {
    if (!this._asset) return super.getParam(name);
    return name in this._asset.defaults ? (this._overrides[name] ?? this._asset.defaults[name]) : undefined;
  }

  setParam(name: string, value: number): void {
    this._overrides[name] = value;
    super.setParam(name, value);
  }

  /** Copies the current field values and keeps the asset link and overrides. */
  clone(): Script {
    const c = super.clone() as Script;
    c._bindAsset(this._asset, this._overrides, false);
    return c;
  }

  _bindAsset(asset: ScriptAsset | null, overrides: Readonly<Record<string, number>>, applyFields: boolean): void {
    this._asset?._instances.delete(this);
    this._asset = asset;
    this._overrides = { ...overrides };
    this._version = asset?.version ?? -1;
    asset?._instances.add(this);
    if (applyFields) this._applyOverrides();
  }

  _disposed(): void {
    this._asset?._instances.delete(this);
  }

  _fail(err: unknown, hook: Parameters<Behaviour['_fail']>[1]): void {
    const asset = this._asset;
    if (!asset) return super._fail(err, hook);
    this._failed = true;
    // A start() that threw runs again (on a fresh state) once the script is fixed.
    if (hook === 'start') this._started = false;
    this._error = asset.toDiagnostic(err, 'runtime', this.attached ? this.gameObject.name : undefined);
    asset.reportRuntimeError(this._error);
  }

  _resetLifecycle(): void {
    super._resetLifecycle();
    this._error = null;
  }

  /**
   * Adopts the asset's newly compiled class in place, so references to this component stay valid. A running script
   * keeps its state and only gains new fields; one that hasn't started (or whose start() threw) is reset to the new
   * defaults and starts again, and so is a script outside a running scene.
   */
  _hotSwap(): void {
    const asset = this._asset;
    const ctor = asset?.ctor;
    if (!asset || !ctor || this._version === asset.version) return;
    this._version = asset.version;
    let fresh: Record<string, unknown>;
    try {
      fresh = new ctor() as unknown as Record<string, unknown>;
    } catch (err) {
      this._fail(err, 'awake');
      return;
    }
    const base = baseKeys();
    const target = this as unknown as Record<string, unknown>;
    const placeholder = Object.getPrototypeOf(this) === Script.prototype;
    const keepState = this._awoken && this._started && !placeholder;
    for (const k of Object.keys(fresh)) if (!base.has(k) && (!keepState || !(k in target))) target[k] = fresh[k];

    // The class changes, so so does the set of registry lists and per-frame hooks it belongs in.
    const registered = this._registeredIn;
    registered?._unregister(this);
    const lists = this._inLists ? this._lifeScene : null;
    lists?._removeFromLists(this);
    Object.setPrototypeOf(this, ctor.prototype);
    registered?._register(this);
    this._applyOverrides();
    this._failed = false;
    this._error = null;
    if (!keepState) this._started = false;
    if (this._enabledCalled && this._lifeScene) {
      if (this._started) this._lifeScene._addToLists(this);
      else this._lifeScene._queueStart(this);
    }
  }

  private _applyOverrides(): void {
    const defaults = this._asset?.defaults ?? {};
    for (const [k, v] of Object.entries(this._overrides)) if (k in defaults) super.setParam(k, v);
  }
}

let scriptBaseKeys: Set<string> | null = null;
/** Fields every Script has (engine state), which a hot swap must never overwrite. */
function baseKeys(): Set<string> {
  return (scriptBaseKeys ??= new Set(Object.keys(new Script())));
}

// Field initializers run before the script is attached, which would otherwise fail with a less helpful message.
function attached(script: Script, what: string): GameObject {
  if (!script.attached) throw new Error(`${what} is available from start() on, not in field initializers`);
  return script.gameObject;
}

