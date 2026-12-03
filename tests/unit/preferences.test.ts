import { check, eq } from './harness';
import { DEFAULT_PREFERENCES, readPreferences, PreferencesStore, resolveTheme } from '@root/src/editor/preferences.ts';

/** A localStorage stand-in. */
function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

// ---- reading is forgiving
{
  eq('nothing stored: defaults', readPreferences(null), { ...DEFAULT_PREFERENCES, panelSizes: {} });
  const s = readPreferences({ translateStep: 0.5, rotateStep: 'x', flySpeed: 1e9, showGrid: 0, unknown: 1, panelSizes: { '--a': 200, '--b': -3, c: 5 } });
  eq('valid values kept', s.translateStep, 0.5);
  eq('mistyped value keeps its default', s.rotateStep, DEFAULT_PREFERENCES.rotateStep);
  eq('out of range is clamped', s.flySpeed, 200);
  eq('non-boolean flag keeps its default', s.showGrid, true);
  check('unknown keys dropped', !('unknown' in s));
  eq('only positive sizes of CSS variables', s.panelSizes, { '--a': 200 });
  eq('a known theme is kept', readPreferences({ theme: 'light' }).theme, 'light');
  eq('an unknown theme keeps the default', readPreferences({ theme: 'pink' }).theme, 'dark');
  eq('code font size is whole pixels within range', [readPreferences({ codeFontSize: 15.6 }).codeFontSize, readPreferences({ codeFontSize: 2 }).codeFontSize], [16, 9]);
  eq('system theme follows the OS', [resolveTheme('system', true), resolveTheme('system', false), resolveTheme('light', false)], ['light', 'dark', 'light']);
}

// ---- set, save, load
{
  const storage = memoryStorage();
  const store = new PreferencesStore(storage);
  let calls = 0;
  store.onChange(() => calls++);
  store.set({ translateStep: 1, muted: true });
  eq('listener called', calls, 1);
  eq('new store reads what was saved', new PreferencesStore(storage).get().translateStep, 1);
  store.setPanelSize('--inspector-width', 300);
  store.setPanelSize('--dock-height', 180);
  store.setPanelSize('--dock-height', null);
  eq('panel sizes set and removed', new PreferencesStore(storage).get().panelSizes, { '--inspector-width': 300 });
  store.reset();
  eq('reset restores defaults', new PreferencesStore(storage).get(), { ...DEFAULT_PREFERENCES, panelSizes: {} });
}

// ---- the separate keys of earlier versions carry over once
{
  const storage = memoryStorage({ 'messier.muted': '1', 'messier.assetIconSize': '0', 'messier.layout.--hierarchy-width': '220' });
  const s = new PreferencesStore(storage).get();
  eq('legacy mute', s.muted, true);
  eq('legacy icon size (list)', s.assetIconSize, 0);
  eq('legacy panel sizes', s.panelSizes, { '--hierarchy-width': 220 });
  const broken = new PreferencesStore(memoryStorage({ 'messier.preferences': '{oops', 'messier.muted': '1' })).get();
  eq('broken JSON: defaults, legacy keys ignored', broken.muted, false);
  eq('no storage at all: defaults', new PreferencesStore(null).get().flySpeed, DEFAULT_PREFERENCES.flySpeed);
}
