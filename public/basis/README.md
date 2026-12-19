# Basis Universal transcoder and encoder

`basis_transcoder.js` and `basis_transcoder.wasm` are the prebuilt WebAssembly transcoder of
[Basis Universal](https://github.com/BinomialLLC/basis_universal) by Binomial LLC, release `v2_50`, copied unchanged
from its `webgl/transcoder/build/` folder; `basis_encoder.js` and `basis_encoder.wasm` its encoder, from
`webgl/encoder/build/` (the single-threaded build). They're used under the Apache License 2.0 (`LICENSE`).

Messier loads the transcoder only for KTX2 textures: the editor fetches it from here the first time a `.ktx2` texture loads,
`messier` reads it from disk, and a built game inlines it only when its project has KTX2 textures (with the
license). See `src/engine/textureTranscoder.ts`.

The encoder never ships in games: builds with **Compress textures** on load it (the editor fetches it, `messier build`
reads it from disk) to turn the project's PNG and JPEG textures into KTX2. See `src/textureCompression.ts`.

To update: copy the four files from a newer release, update the version above, and run the render tests.
