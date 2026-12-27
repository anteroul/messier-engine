import { defineConfig } from 'vite';
import pkg from './package.json';
import { mangleOptions } from './scripts/mangle-props.mjs';
import { playerPlugin } from './scripts/player-plugin.mjs';
import { typesPlugin } from './scripts/types-plugin.mjs';

export default defineConfig(({ command }) => ({
  // The editor shows it (☰ menu, help).
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  // Tests write builds and projects into tests/.out: watched, each .html there would reload the open editor.
  server: { port: 5173, watch: { ignored: ['**/tests/.out/**'] } },
  preview: { port: 4173 },
  build: { target: 'es2022', sourcemap: true },
  // Release builds rename `_`-prefixed (internal) properties; see scripts/mangle-props.mjs.
  esbuild: command === 'build' ? mangleOptions(new URL('./src', import.meta.url)) : undefined,
  // The playtest worker (src/editor/playtest/) is a module, like the page's own code.
  worker: { format: 'es' },
  // Serves / emits messier-player.js, the game runtime File → Build puts in exported games.
  // …and messier.d.ts, the script API's types, which the editor writes into project folders.
  plugins: [playerPlugin(), typesPlugin()],
}));
