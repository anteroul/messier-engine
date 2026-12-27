// KTX2 textures: Basis Universal's transcoder (public/basis/), fetched the first time one loads. Shared by the editor
// page and its playtest worker, each of which has an engine of its own.
import { basisFactory, createBasisTranscoder, setTextureTranscoder } from './engine';

/** `base`: where the editor is served from. */
export function useServedTranscoder(base: string): void {
  setTextureTranscoder(async () => {
    const [script, wasm] = await Promise.all([fetch(`${base}basis/basis_transcoder.js`), fetch(`${base}basis/basis_transcoder.wasm`)]);
    if (!script.ok || !wasm.ok) throw new Error(`Could not get the KTX2 transcoder (HTTP ${script.status}, ${wasm.status})`);
    return createBasisTranscoder(basisFactory(await script.text()), new Uint8Array(await wasm.arrayBuffer()));
  });
}
