# Basis Universal transcoder

`basis_transcoder.js` and `basis_transcoder.wasm` are the prebuilt WebAssembly transcoder of
[Basis Universal](https://github.com/BinomialLLC/basis_universal) by Binomial LLC, release `v2_50`, copied unchanged
from its `webgl/transcoder/build/` folder. They're used under the Apache License 2.0 (`LICENSE`).

Messier loads them only for KTX2 textures: the editor fetches them from here the first time a `.ktx2` texture loads,
`messier` reads them from disk, and a built game inlines them only when its project has KTX2 textures (with the
license). See `src/engine/textureTranscoder.ts`.

To update: copy both files from a newer release, update the version above, and run the render tests.
