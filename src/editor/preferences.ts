// Editor preferences (☰ → Preferences…): per user and per browser, never part of a project. One JSON value in localStorage; reading
// it is forgiving (unknown keys dropped, mistyped or out-of-range values keep their defaults), so an older or newer
// editor's preferences never break this one.

export type Theme = 'dark' | 'light' | 'system';
export const THEMES: readonly Theme[] = ['dark', 'light', 'system'];

export interface EditorPreferences {
  /** The editor's color scheme; `system` follows the OS. */
  theme: Theme;
  /** Code editor (Scripts tab) font size in CSS pixels. */
  codeFontSize: number;
  /** Gizmo snap increments: world units, degrees and scale factor. */
  translateStep: number;
  rotateStep: number;
  scaleStep: number;
  /** Viewport camera: multipliers of the default orbit and zoom rates, and the fly speed in units per second. */
  orbitSensitivity: number;
  zoomSensitivity: number;
  flySpeed: number;
  /** Whether the grid shows when the editor opens (G toggles it for the session). */
  showGrid: boolean;
  muted: boolean;
  /** The Assets panel's slider: 0 is the list, above that icons. */
  assetIconSize: number;
  /** Panel sizes in pixels by CSS variable (`--inspector-width`…), set by dragging their edges. */
  panelSizes: Record<string, number>;
}

export const DEFAULT_PREFERENCES: Readonly<EditorPreferences> = Object.freeze({
  theme: 'dark',
  codeFontSize: 13,
  translateStep: 0.25,
  rotateStep: 15,
  scaleStep: 0.1,
  orbitSensitivity: 1,
  zoomSensitivity: 1,
  flySpeed: 6,
  showGrid: true,
  muted: false,
  assetIconSize: 30,
  panelSizes: {},
});

/** Valid range of each number setting. */
export const PREFERENCE_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  codeFontSize: [9, 32],
  translateStep: [0.001, 100],
  rotateStep: [0.1, 180],
  scaleStep: [0.001, 10],
  orbitSensitivity: [0.1, 5],
  zoomSensitivity: [0.1, 5],
  flySpeed: [0.1, 200],
  assetIconSize: [0, 100],
};

const STORAGE_KEY = 'messier.preferences';
// Read once when there are no preferences yet, then left alone (an older editor in another tab still uses them).
const LEGACY_MUTED_KEY = 'messier.muted';
const LEGACY_ICON_SIZE_KEY = 'messier.assetIconSize';
const LEGACY_LAYOUT_PREFIX = 'messier.layout.';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'length' | 'key'>;

/** Turns stored JSON (anything) into complete, valid preferences. */
export function readPreferences(raw: unknown): EditorPreferences {
  const s: EditorPreferences = { ...DEFAULT_PREFERENCES, panelSizes: {} };
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  for (const [key, [min, max]] of Object.entries(PREFERENCE_RANGES)) {
    const v = r[key];
    if (typeof v === 'number' && Number.isFinite(v)) (s as unknown as Record<string, number>)[key] = Math.min(max, Math.max(min, v));
  }
  if (THEMES.includes(r.theme as Theme)) s.theme = r.theme as Theme;
  s.codeFontSize = Math.round(s.codeFontSize);
  if (typeof r.showGrid === 'boolean') s.showGrid = r.showGrid;
  if (typeof r.muted === 'boolean') s.muted = r.muted;
  if (r.panelSizes && typeof r.panelSizes === 'object') {
    for (const [k, v] of Object.entries(r.panelSizes)) if (k.startsWith('--') && typeof v === 'number' && Number.isFinite(v) && v > 0) s.panelSizes[k] = v;
  }
  return s;
}

export class PreferencesStore {
  private value: EditorPreferences;
  private readonly listeners = new Set<(s: Readonly<EditorPreferences>) => void>();

  constructor(private readonly storage: Storage | null = defaultStorage()) {
    this.value = this.load();
  }

  get(): Readonly<EditorPreferences> {
    return this.value;
  }

  /** Changes some preferences, saves them and tells the listeners. */
  set(changes: Partial<EditorPreferences>): void {
    this.value = readPreferences({ ...this.value, ...changes });
    this.save();
    for (const fn of this.listeners) fn(this.value);
  }

  setPanelSize(variable: string, size: number | null): void {
    const panelSizes = { ...this.value.panelSizes };
    if (size === null) delete panelSizes[variable];
    else panelSizes[variable] = size;
    this.set({ panelSizes });
  }

  /** Every setting back to its default. */
  reset(): void {
    this.set({ ...DEFAULT_PREFERENCES, panelSizes: {} });
  }

  /** Calls `fn` after every change; returns a function that stops it. */
  onChange(fn: (s: Readonly<EditorPreferences>) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private load(): EditorPreferences {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      if (raw) return readPreferences(JSON.parse(raw));
      return readPreferences(this.legacy());
    } catch {
      // Private mode or broken JSON: defaults.
      return readPreferences(null);
    }
  }

  /** What the editor kept under separate keys before there were preferences. */
  private legacy(): Partial<EditorPreferences> {
    const st = this.storage;
    if (!st) return {};
    const out: Partial<EditorPreferences> = {};
    const muted = st.getItem(LEGACY_MUTED_KEY);
    if (muted !== null) out.muted = muted === '1';
    const icon = st.getItem(LEGACY_ICON_SIZE_KEY);
    if (icon !== null) out.assetIconSize = Math.round(Number(icon));
    const panelSizes: Record<string, number> = {};
    for (let i = 0; i < st.length; i++) {
      const key = st.key(i);
      if (key?.startsWith(LEGACY_LAYOUT_PREFIX)) panelSizes[key.slice(LEGACY_LAYOUT_PREFIX.length)] = Number(st.getItem(key));
    }
    out.panelSizes = panelSizes;
    return out;
  }

  private save(): void {
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(this.value));
    } catch {
      // Private mode: preferences last for this session only.
    }
  }
}

/** The scheme `theme` stands for now. */
export function resolveTheme(theme: Theme, prefersLight: boolean): 'dark' | 'light' {
  return theme === 'system' ? (prefersLight ? 'light' : 'dark') : theme;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** The editor's preferences. */
export const preferences = new PreferencesStore();
