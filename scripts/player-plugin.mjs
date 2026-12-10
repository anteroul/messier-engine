// Bundles the game runtime (src/player.ts) into one classic script, `messier-player.js`, that File → Build inlines into
// the exported page. The dev server builds it on request (cached until a source file changes); `vite build` emits it
// next to the editor. It's always minified and property-mangled like a release build: it ships inside games.
//
// The runtime bundles Rapier, whose Apache License 2.0 asks that recipients get a copy of it: the player starts with
// it as a comment, so every built game carries it, and `vite build` writes it next to the editor as well.
import { build } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mangleOptions } from './mangle-props.mjs';

export const PLAYER_FILE = 'messier-player.js';
export const LICENSES_FILE = 'THIRD-PARTY-LICENSES.txt';

/** The licenses of the third-party code bundled into the editor and the player. */
export function thirdPartyLicenses() {
  const rapier = readFileSync(fileURLToPath(new URL('../node_modules/@dimforge/rapier3d-simd-compat/LICENSE', import.meta.url)), 'utf8');
  return `Messier includes Rapier (https://rapier.rs, @dimforge/rapier3d-simd-compat) by Dimforge, used under the\nApache License 2.0:\n\n${rapier.trim()}\n`;
}

/** @returns {import('vite').Plugin} */
export function playerPlugin() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const src = fileURLToPath(new URL('../src', import.meta.url));
  /** @type {Promise<string> | null} */
  let cached = null;
  const bundle = () =>
    (cached ??= bundlePlayer(root, src).catch((err) => {
      cached = null;
      throw err;
    }));

  return {
    name: 'messier-player',
    configureServer(server) {
      server.watcher.on('all', (_event, file) => {
        if (file.startsWith(src)) cached = null;
      });
      server.middlewares.use(async (req, res, next) => {
        if (req.url?.split('?')[0] !== `${server.config.base}${PLAYER_FILE}`) return next();
        try {
          const code = await bundle();
          res.setHeader('Content-Type', 'text/javascript');
          res.setHeader('Cache-Control', 'no-store');
          res.end(code);
        } catch (err) {
          next(err);
        }
      });
    },
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: PLAYER_FILE, source: await bundle() });
      this.emitFile({ type: 'asset', fileName: LICENSES_FILE, source: thirdPartyLicenses() });
    },
  };
}

/** Bundles the runtime: the contents of messier-player.js (for builds made outside the editor, `messier build`). */
export async function bundlePlayer(root = fileURLToPath(new URL('..', import.meta.url)), src = fileURLToPath(new URL('../src', import.meta.url))) {
  const out = await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: 'warn',
    esbuild: mangleOptions(src),
    build: {
      write: false,
      target: 'es2022',
      minify: 'esbuild',
      sourcemap: false,
      reportCompressedSize: false,
      lib: { entry: `${src}/player.ts`, formats: ['iife'], name: 'MessierPlayer', fileName: () => PLAYER_FILE },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => ('output' in o ? o.output : []));
  const chunk = outputs.find((o) => o.type === 'chunk');
  if (!chunk || chunk.type !== 'chunk') throw new Error('Player bundle produced no code');
  const notice = thirdPartyLicenses().replaceAll('*/', '* /');
  return `/*!\n${notice}*/\n${chunk.code}`;
}
