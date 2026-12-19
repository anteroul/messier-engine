// KTX2 textures (Basis Universal, ETC1S or UASTC inside): small to download and, transcoded into a format the GPU
// samples compressed (BC7 on desktops, ASTC or ETC2 on phones), four to eight times smaller in GPU memory than RGBA.
//
// The transcoder is Basis Universal's WebAssembly build (public/basis/, Apache-2.0), which the engine never loads by
// itself: each host registers how to get it (setTextureTranscoder) and it's fetched the first time a KTX2 texture loads.
// The editor serves it, a built game inlines it only when its project has KTX2 textures, `messier` and the tests read it
// from disk. No DOM here.

/** What a KTX2 texture is transcoded into on the GPU, best first; `rgba8` is the uncompressed fallback. */
export type CompressedFormat = 'bc7' | 'astc' | 'etc2' | 'rgba8';

/** One transcoded texture: every mip level of the file, in `format`. */
export interface TranscodedImage {
  format: CompressedFormat;
  width: number;
  height: number;
  levels: { width: number; height: number; data: Uint8Array<ArrayBuffer> }[];
}

export interface TextureTranscoder {
  /** Transcodes every level of a KTX2 file's first image into `format`. Throws on a file it can't read. */
  transcode(ktx2: Uint8Array, format: CompressedFormat): TranscodedImage;
}

let load: (() => Promise<TextureTranscoder>) | null = null;
let loaded: Promise<TextureTranscoder> | null = null;

/** How this host gets the transcoder (null: KTX2 textures fail to load with a clear message). Loaded on first use. */
export function setTextureTranscoder(loader: (() => Promise<TextureTranscoder>) | null): void {
  load = loader;
  loaded = null;
}

/** The transcoder, loading it the first time. */
export function loadTextureTranscoder(): Promise<TextureTranscoder> {
  if (!load) return Promise.reject(new Error('KTX2 textures need the Basis Universal transcoder, which this host doesn\'t provide'));
  return (loaded ??= load().catch((err) => {
    loaded = null;
    throw err;
  }));
}

/** KTX2's 12-byte file identifier: «KTX 20», then \r\n\x1A\n. */
const KTX2_ID = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

/** A KTX2 file's size and level count from its header, or null when it isn't one. */
export function ktx2Info(bytes: Uint8Array): { width: number; height: number; levels: number } | null {
  if (bytes.length < 48 || KTX2_ID.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(20, true), height: view.getUint32(24, true), levels: Math.max(1, view.getUint32(40, true)) };
}

/** Basis Universal's transcoder_texture_format values. */
const BASIS_FORMAT: Record<CompressedFormat, number> = { bc7: 6, astc: 10, etc2: 1, rgba8: 13 };

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The `BASIS` module function of basis_transcoder.js, from the script's text: it's a classic script (a global, or
 * CommonJS), which ES-module hosts can't import as is. Under Node pass its `require`, which the script's environment
 * checks call.
 */
export function basisFactory(source: string, nodeRequire?: unknown): (options: { wasmBinary: Uint8Array }) => Promise<any> {
  // CommonJS's names, which the script reads under Node (`__dirname` only to find the .wasm, which it's given).
  const node = nodeRequire !== undefined;
  return new Function('require', 'module', 'exports', '__filename', '__dirname', `${source}\n;return BASIS;`)(
    nodeRequire, undefined, undefined, node ? 'basis_transcoder.js' : undefined, node ? '.' : undefined,
  );
}

/**
 * A transcoder over Basis Universal's WebAssembly build: `factory` is its `BASIS` module function
 * (basis_transcoder.js), `wasm` the bytes of basis_transcoder.wasm (given, so it never fetches anything itself).
 */
export async function createBasisTranscoder(factory: (options: { wasmBinary: Uint8Array }) => Promise<any>, wasm: Uint8Array): Promise<TextureTranscoder> {
  const basis = await factory({ wasmBinary: wasm });
  basis.initializeBasis();
  return {
    transcode(ktx2, format) {
      const file = new basis.KTX2File(new Uint8Array(ktx2));
      try {
        if (!file.isValid()) throw new Error('not a valid KTX2 file');
        if (file.isHDR?.()) throw new Error('HDR KTX2 files aren\'t supported (use .hdr for HDR skies)');
        if (!file.startTranscoding()) throw new Error('the KTX2 file can\'t be transcoded');
        const levels: TranscodedImage['levels'] = [];
        const code = BASIS_FORMAT[format];
        for (let level = 0; level < file.getLevels(); level++) {
          const info = file.getImageLevelInfo(level, 0, 0);
          const data = new Uint8Array(file.getImageTranscodedSizeInBytes(level, 0, 0, code));
          if (!file.transcodeImage(data, level, 0, 0, code, 0, -1, -1)) throw new Error(`level ${level} didn't transcode`);
          levels.push({ width: info.origWidth, height: info.origHeight, data });
        }
        return { format, width: file.getWidth(), height: file.getHeight(), levels };
      } finally {
        file.close();
        file.delete();
      }
    },
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
