// Bundles the game runtime (src/player.ts) into one classic script that File → Build inlines into the exported page:
// `messier-player.js`, and `messier-player-lite.js` for games that use no physics (Rapier aliased to
// src/engine/physicsStub.ts, 4.4 MB smaller; src/engine/buildInfo.ts decides). The dev server builds them on request
// (cached until a source file changes); `vite build` emits them next to the editor. They're always minified and
// property-mangled like a release build: they ship inside games.
//
// The full runtime bundles Rapier, whose Apache License 2.0 asks that recipients get a copy of it: that player starts
// with it as a comment, so every built game with physics carries it, and `vite build` writes it next to the editor.
import { build } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mangleOptions } from './mangle-props.mjs';

export const PLAYER_FILE = 'messier-player.js';
export const PLAYER_LITE_FILE = 'messier-player-lite.js';
export const LICENSES_FILE = 'THIRD-PARTY-LICENSES.txt';

/** Rapier's notice, which the player with physics starts with. */
export function rapierLicense() {
  const rapier = readFileSync(fileURLToPath(new URL('../node_modules/@dimforge/rapier3d-simd-compat/LICENSE', import.meta.url)), 'utf8');
  return `Messier includes Rapier (https://rapier.rs, @dimforge/rapier3d-simd-compat) by Dimforge, used under the\nApache License 2.0:\n\n${rapier.trim()}\n`;
}

/**
 * The licenses of the third-party code shipped with the editor: Rapier, and Basis Universal's transcoder
 * (public/basis/; games carry its license only when they inline it, see gameHTML()).
 */
export function thirdPartyLicenses() {
  const basis = readFileSync(fileURLToPath(new URL('../public/basis/LICENSE', import.meta.url)), 'utf8');
  return `${rapierLicense()}\nMessier includes the Basis Universal transcoder (https://github.com/BinomialLLC/basis_universal) by Binomial\nLLC, used under the Apache License 2.0:\n\n${basis.trim()}\n`;
}

/** @returns {import('vite').Plugin} */
export function playerPlugin() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const src = fileURLToPath(new URL('../src', import.meta.url));
  /** @type {Map<boolean, Promise<string>>} by whether it has physics */
  const cached = new Map();
  /** @param {boolean} physics */
  const bundle = (physics) => {
    let p = cached.get(physics);
    if (!p) {
      p = bundlePlayer(root, src, { physics }).catch((err) => {
        cached.delete(physics);
        throw err;
      });
      cached.set(physics, p);
    }
    return p;
  };

  return {
    name: 'messier-player',
    configureServer(server) {
      server.watcher.on('all', (_event, file) => {
        if (file.startsWith(src)) cached.clear();
      });
      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split('?')[0];
        const physics = url === `${server.config.base}${PLAYER_FILE}`;
        if (!physics && url !== `${server.config.base}${PLAYER_LITE_FILE}`) return next();
        try {
          const code = await bundle(physics);
          res.setHeader('Content-Type', 'text/javascript');
          res.setHeader('Cache-Control', 'no-store');
          res.end(code);
        } catch (err) {
          next(err);
        }
      });
    },
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: PLAYER_FILE, source: await bundle(true) });
      this.emitFile({ type: 'asset', fileName: PLAYER_LITE_FILE, source: await bundle(false) });
      this.emitFile({ type: 'asset', fileName: LICENSES_FILE, source: thirdPartyLicenses() });
    },
  };
}

/**
 * Bundles the runtime: the contents of messier-player.js, or with `physics: false` of messier-player-lite.js (for
 * builds made outside the editor, `messier build`).
 */
export async function bundlePlayer(root = fileURLToPath(new URL('..', import.meta.url)), src = fileURLToPath(new URL('../src', import.meta.url)), { physics = true } = {}) {
  const out = await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: 'warn',
    esbuild: mangleOptions(src),
    resolve: physics ? undefined : { alias: { '@dimforge/rapier3d-simd-compat': `${src}/engine/physicsStub.ts` } },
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
  if (!physics) return chunk.code;
  const notice = rapierLicense().replaceAll('*/', '* /');
  return `/*!\n${notice}*/\n${chunk.code}`;
}
