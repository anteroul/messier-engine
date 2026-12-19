// Build Settings' Compress textures: a build turns the project's PNG and JPEG textures into KTX2 (Basis Universal), so
// games download them smaller and keep them compressed on the GPU (src/engine/textureTranscoder.ts). The encoder,
// Basis Universal's WebAssembly build (public/basis/basis_encoder.*), only runs here, in the editor's Build dialog and
// `messier build`; games never carry it. Shared by both, no DOM.
//
// Each image gets the encoding its use calls for, read from the built scenes and the prefabs: ETC1S (small) for colors,
// UASTC (higher quality, Zstandard-packed) for the sky's panorama and for data maps, which also skip sRGB; UI images
// (crisp edges), `.hdr` skies and images used both as colors and as data stay as they are.
import type { Asset, Project, ProjectScene } from './engine/project';
import { isPrefabFile } from './engine/prefab';

/** How an image is used, which decides its encoding. */
export type TextureRole = 'color' | 'sky' | 'linear' | 'normal';

/** A source image: a PNG or JPEG file the encoder decodes itself, or pixels the host decoded (WebP in a browser). */
export type EncoderSource = { bytes: Uint8Array; type: 'png' | 'jpg' } | { rgba: Uint8Array; width: number; height: number };

export interface TextureEncoder {
  /** A KTX2 file with mips for `source`, encoded for `role`. Throws when it can't. */
  encode(source: EncoderSource, role: TextureRole): Uint8Array<ArrayBuffer>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * An encoder over Basis Universal's WebAssembly build: `factory` its `BASIS` module function (basis_encoder.js, through
 * basisFactory()), `wasm` the bytes of basis_encoder.wasm.
 */
export async function createBasisEncoder(factory: (options: { wasmBinary: Uint8Array; print?: (s: string) => void; printErr?: (s: string) => void }) => Promise<any>, wasm: Uint8Array): Promise<TextureEncoder> {
  // Quiet: it reports its progress on stdout otherwise (the MCP server's protocol channel, under `messier mcp`).
  const basis = await factory({ wasmBinary: wasm, print: () => {}, printErr: () => {} });
  basis.initializeBasis();
  // The encoder can't say how big a file will be: one generous buffer, reused (it copies the file into it).
  let out = new Uint8Array(32 << 20);
  return {
    encode(source, role) {
      const enc = new basis.BasisEncoder();
      try {
        enc.setCreateKTX2File(true);
        // ETC1S for colors; UASTC (Zstandard-packed) where quality matters more than size.
        const uastc = role !== 'color';
        enc.setFormatMode(uastc ? 1 : 0);
        if (uastc) enc.setKTX2UASTCSupercompression(true);
        // ETC1S needs a quality level (1–255); 128 keeps flat areas and gradients clean.
        else enc.setQualityLevel(128);
        enc.setStatusOutput(false);
        enc.setDebug(false);
        // Perceptual error, sRGB mips and the sRGB transfer function for colors; linear for data.
        enc.setSRGBOptions(role === 'color' || role === 'sky');
        enc.setMipGen(true);
        if (role === 'normal') enc.setMipRenormalize(true);
        const ok = 'bytes' in source
          ? enc.setSliceSourceImage(0, source.bytes, 0, 0, source.type === 'png' ? 1 : 2)
          : enc.setSliceSourceImage(0, source.rgba, source.width, source.height, 0);
        if (!ok) throw new Error('the encoder couldn\'t read the image');
        let size = enc.encode(out);
        if (!size && out.byteLength < 256 << 20) {
          out = new Uint8Array(out.byteLength * 4);
          size = enc.encode(out);
        }
        if (!size) throw new Error('encoding failed (too big?)');
        return out.slice(0, size);
      } finally {
        enc.delete();
      }
    },
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const COLOR_SLOTS = new Set(['baseColorTexture', 'emissiveTexture']);
const LINEAR_SLOTS = new Set(['metallicRoughnessTexture', 'occlusionTexture']);

/**
 * How the built scenes and the prefabs use each image asset (by id): a role, or 'skip' for UI images, images whose
 * uses disagree, and image refs in places this doesn't know.
 */
export function textureRoles(project: Project, scenes: readonly ProjectScene[]): Map<string, TextureRole | 'skip'> {
  const roles = new Map<string, TextureRole | 'skip'>();
  const note = (id: string, role: TextureRole | 'skip') => {
    const had = roles.get(id);
    roles.set(id, had === undefined || had === role ? role : 'skip');
  };
  const walk = (value: unknown, path: string[]): void => {
    if (Array.isArray(value)) return value.forEach((v) => walk(v, path));
    if (!value || typeof value !== 'object') return;
    const v = value as Record<string, unknown>;
    if (typeof v.asset === 'string' && typeof v.index === 'number' && Object.keys(v).length === 2) {
      // A prefab override names its field `<component>.<field>`.
      const key = (path[path.length - 1] ?? '').split('.').pop()!;
      const owner = path.join('.');
      if (COLOR_SLOTS.has(key)) note(v.asset, 'color');
      else if (LINEAR_SLOTS.has(key)) note(v.asset, 'linear');
      else if (key === 'normalTexture') note(v.asset, 'normal');
      else if (key === 'texture' && /(^|\.)sky$/.test(path.slice(0, -1).join('.'))) note(v.asset, 'sky');
      else if (key === 'texture' && /(layers|particles)/.test(owner)) note(v.asset, 'color');
      else note(v.asset, 'skip');
      return;
    }
    for (const [k, child] of Object.entries(v)) walk(child, [...path, k]);
  };
  for (const s of scenes) walk(s.data, []);
  for (const a of project.assets) {
    const f = a.files[0];
    if (!f || !isPrefabFile(f.name)) continue;
    try {
      walk(JSON.parse(new TextDecoder().decode(f.bytes)), []);
    } catch {
      // An unreadable prefab can't say anything about images.
    }
  }
  return roles;
}

export interface CompressionReport {
  compressed: { name: string; role: TextureRole; before: number; after: number }[];
  /** Images left as they are; `warn` when that wasn't asked for (a failure, a format it can't read). */
  skipped: { name: string; reason: string; warn: boolean }[];
}

/**
 * Compresses the textures of a build: `project` is the build's subset (Project.subset()), whose asset list this
 * replaces entries of (the assets themselves, shared with the editor's project, aren't touched). An image keeps its id,
 * so refs still find it; its file becomes `<name>.ktx2`. `decode` turns other formats into pixels where the host can
 * (a browser decodes WebP); without it they stay as they are.
 */
export async function compressTextures(
  project: Project,
  scenes: readonly ProjectScene[],
  encoder: TextureEncoder,
  decode?: (bytes: Uint8Array, name: string) => Promise<{ rgba: Uint8Array; width: number; height: number } | null>,
): Promise<CompressionReport> {
  const roles = textureRoles(project, scenes);
  const report: CompressionReport = { compressed: [], skipped: [] };
  for (let i = 0; i < project.assets.length; i++) {
    const asset = project.assets[i];
    const file = asset.files[0];
    const role = roles.get(asset.id);
    if (!file || role === undefined || asset.files.length !== 1) continue;
    const ext = file.name.split('.').pop()!.toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) continue;
    if (asset.compress === false) {
      report.skipped.push({ name: file.name, reason: 'compression turned off for it', warn: false });
      continue;
    }
    if (role === 'skip') {
      report.skipped.push({ name: file.name, reason: 'a UI image, or used both as a color and as data', warn: false });
      continue;
    }
    let source: EncoderSource | null = ext === 'png' ? { bytes: file.bytes, type: 'png' } : ext === 'webp' ? null : { bytes: file.bytes, type: 'jpg' };
    if (!source) {
      const pixels = decode ? await decode(file.bytes, file.name) : null;
      if (!pixels) {
        report.skipped.push({ name: file.name, reason: 'WebP can\'t be decoded here', warn: true });
        continue;
      }
      source = pixels;
    }
    try {
      const bytes = encoder.encode(source, role);
      const name = file.name.replace(/\.[^.]+$/, '.ktx2');
      const compressed: Asset = { ...asset, files: [{ name, bytes }], ...(asset.path ? { path: asset.path.replace(/\.[^.]+$/, '.ktx2') } : {}) };
      project.assets[i] = compressed;
      report.compressed.push({ name: file.name, role, before: file.bytes.byteLength, after: bytes.byteLength });
    } catch (err) {
      report.skipped.push({ name: file.name, reason: (err as Error).message, warn: true });
    }
  }
  return report;
}
