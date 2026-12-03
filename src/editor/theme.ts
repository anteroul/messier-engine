import { preferences, resolveTheme } from './preferences';

// The editor's color scheme: `data-theme` on <html> picks the CSS palette (editor.css). Set before the engine starts,
// so the page never shows the wrong one first; `system` follows the OS as it changes.

export function bindTheme(): void {
  const media = window.matchMedia('(prefers-color-scheme: light)');
  const apply = () => {
    document.documentElement.dataset.theme = resolveTheme(preferences.get().theme, media.matches);
  };
  apply();
  media.addEventListener('change', apply);
  preferences.onChange(apply);
}
