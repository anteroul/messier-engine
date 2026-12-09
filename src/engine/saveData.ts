// Save data: what a game keeps between sessions (progress, settings, high scores, rebound controls), as keys with
// values JSON can hold. The engine never touches browser storage itself: the host gives `save` somewhere to keep them
// and a namespace for this game (a built game: localStorage, by the page and its title; the editor: localStorage, by
// the project, cleared with ☰ → Clear Save Data; `messier run`: memory). Without storage, values last until the page
// closes.

/** Where save data goes: a `Storage` (localStorage) or anything with the same methods. */
export interface SaveStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

/** A SaveStorage in memory (tests, headless runs, browsers that refuse storage). */
export class MemoryStorage implements SaveStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
}

/**
 * The game's save data, shared by every script: `save.set('best', 1200)`, `save.get('best', 0)`. Values are anything
 * JSON can hold (numbers, strings, booleans, lists, plain objects); each `set` is written through at once.
 */
export class SaveData {
  private store: SaveStorage = new MemoryStorage();
  private prefix = 'messier.save/';
  private warned = false;

  /** Set by the host: where values go and this game's namespace in it. */
  setStorage(storage: SaveStorage | null, namespace: string): void {
    this.store = storage ?? new MemoryStorage();
    this.prefix = `messier.save/${namespace}/`;
  }

  /** The value saved under `key`, or `fallback` when there's none (or it can't be read). */
  get<T>(key: string, fallback: T): T {
    let raw: string | null = null;
    try {
      raw = this.store.getItem(this.prefix + key);
    } catch {
      return fallback;
    }
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  /** Saves `value` under `key` (undefined deletes it). Throws for values JSON can't hold (a function, a cycle). */
  set(key: string, value: unknown): void {
    if (value === undefined) return this.delete(key);
    const text = JSON.stringify(value);
    if (text === undefined) throw new TypeError(`save.set('${key}'): a ${typeof value} can't be saved`);
    this.write(() => this.store.setItem(this.prefix + key, text));
  }

  has(key: string): boolean {
    try {
      return this.store.getItem(this.prefix + key) !== null;
    } catch {
      return false;
    }
  }

  delete(key: string): void {
    this.write(() => this.store.removeItem(this.prefix + key));
  }

  /** The keys saved, in no particular order. */
  keys(): string[] {
    const out: string[] = [];
    try {
      for (let i = 0; i < this.store.length; i++) {
        const k = this.store.key(i);
        if (k?.startsWith(this.prefix)) out.push(k.slice(this.prefix.length));
      }
    } catch {
      // Storage that can't be read lists nothing.
    }
    return out;
  }

  /** Deletes everything this game saved. */
  clear(): void {
    for (const k of this.keys()) this.delete(k);
  }

  /** Everything saved, as one object (to show, export or check). */
  all(): Record<string, unknown> {
    return Object.fromEntries(this.keys().map((k) => [k, this.get<unknown>(k, null)]));
  }

  /** A write that the browser refuses (full, or storage disabled) moves the data to memory, with one warning. */
  private write(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      if (!this.warned) console.warn(`Save data couldn't be stored (${(err as Error).message}); it lasts until the page closes`);
      this.warned = true;
      const memory = new MemoryStorage();
      for (const k of this.keys()) memory.setItem(this.prefix + k, JSON.stringify(this.get<unknown>(k, null)));
      this.store = memory;
      fn();
    }
  }
}

/** The game's save data: `import { save } from 'messier'`. */
export const save = new SaveData();
