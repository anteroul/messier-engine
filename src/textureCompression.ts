// Build Settings' Compress textures: a build turns the project's PNG and JPEG textures into KTX2 (Basis Universal), so
// games download them smaller and keep them compressed on the GPU (src/engine/textureTranscoder.ts). The encoder,
// Basis Universal's WebAssembly build (public/basis/basis_encoder.*), only runs here, in the editor's Build dialog and
// `messier build`; games never carry it. Shared by both, no DOM.
//
// Each image gets the encoding its use calls for, read from the built scenes and the prefabs: ETC1S (small) for colors,
// UASTC (higher quality, Zstandard-packed) for emissive maps (small saturated details ETC1S washes out), the sky's
// panorama and data maps, which also skip sRGB; UI images
// (crisp edges), `.hdr` skies and images used both as colors and as data stay as they are. Images inside `.glb` models
// are compressed too, by how the model's own materials use them (compressGlb()).
import type { Asset, Project, ProjectScene } from './engine/project';
import { isPrefabFile } from './engine/prefab';
import { assetsUseKTX2 } from './engine/buildInfo';

/**
 * About what a game pays in download for the KTX2 transcoder it then carries (public/basis/basis_transcoder.js and
 * .wasm and the license: about 1.12 MB, a little more as base64; tests/unit/texture-compression.test.ts keeps it
 * honest). With `compressTextures: true` a build compresses only when its textures save more than this.
 */
export const TRANSCODER_BYTES = 1_150_000;

/** How an image is used, which decides its encoding. */
export type TextureRole = 'color' | 'emissive' | 'sky' | 'linear' | 'normal';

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
        enc.setSRGBOptions(role === 'color' || role === 'emissive' || role === 'sky');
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

const COLOR_SLOTS = new Set(['baseColorTexture']);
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
      else if (key === 'emissiveTexture') note(v.asset, 'emissive');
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
  /**
   * Set when nothing was kept because it wouldn't have made the game smaller: the textures would have saved `saved`
   * bytes, less than the transcoder the game would then carry.
   */
  notWorthIt?: { saved: number; cost: number };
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
  mode: 'smaller' | 'always' = 'smaller',
): Promise<CompressionReport> {
  const roles = textureRoles(project, scenes);
  const report: CompressionReport = { compressed: [], skipped: [] };
  const originals = [...project.assets];
  // A game that has KTX2 textures already carries the transcoder: only the textures' own sizes count then.
  const cost = assetsUseKTX2(originals) ? 0 : TRANSCODER_BYTES;
  for (let i = 0; i < project.assets.length; i++) {
    const asset = project.assets[i];
    const file = asset.files[0];
    const role = roles.get(asset.id);
    if (!file || (role === undefined && !/\.glb$/i.test(file.name)) || asset.files.length !== 1) continue;
    const ext = file.name.split('.').pop()!.toLowerCase();
    if (ext === 'glb' && asset.files.length === 1) {
      if (asset.compress === false) continue;
      const glb = compressGlb(file.bytes, encoder, mode);
      for (const sk of glb.skipped) report.skipped.push({ name: `${file.name}: ${sk.name}`, reason: sk.reason, warn: sk.warn });
      if (!glb.compressed.length) continue;
      project.assets[i] = { ...asset, files: [{ name: file.name, bytes: glb.bytes }] };
      for (const c of glb.compressed) report.compressed.push({ ...c, name: `${file.name}: ${c.name}` });
      continue;
    }
    if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) continue;
    if (asset.compress === false) {
      report.skipped.push({ name: file.name, reason: 'compression turned off for it', warn: false });
      continue;
    }
    if (role === 'skip' || role === undefined) {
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
      if (mode === 'smaller' && bytes.byteLength >= file.bytes.byteLength) {
        report.skipped.push({ name: file.name, reason: `its KTX2 would be bigger (${file.bytes.byteLength} → ${bytes.byteLength} bytes)`, warn: false });
        continue;
      }
      const name = file.name.replace(/\.[^.]+$/, '.ktx2');
      const compressed: Asset = { ...asset, files: [{ name, bytes }], ...(asset.path ? { path: asset.path.replace(/\.[^.]+$/, '.ktx2') } : {}) };
      project.assets[i] = compressed;
      report.compressed.push({ name: file.name, role, before: file.bytes.byteLength, after: bytes.byteLength });
    } catch (err) {
      report.skipped.push({ name: file.name, reason: (err as Error).message, warn: true });
    }
  }
  // Worth it only when the game comes out smaller: what the textures save must repay the transcoder it then carries.
  const saved = report.compressed.reduce((n, c) => n + c.before - c.after, 0);
  if (mode === 'smaller' && report.compressed.length && saved <= cost) {
    project.assets.splice(0, project.assets.length, ...originals);
    for (const c of report.compressed) report.skipped.push({ name: c.name, reason: 'not worth the transcoder', warn: false });
    report.compressed = [];
    report.notWorthIt = { saved, cost };
  }
  return report;
}

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * A `.glb` model with its PNG and JPEG images turned into KTX2, by how its own materials use them (base color: ETC1S,
 * sRGB; emissive: UASTC, sRGB; normal: UASTC, linear, renormalized mips; metallic-roughness and occlusion: UASTC, linear;
 * clashing uses: left alone). Each image keeps its index, now `image/ktx2`, and the textures using it point at it
 * through KHR_texture_basisu (required), so references into the model ({ asset, index }) still find the same textures.
 * Models with more than one buffer or with EXT_meshopt_compression are left as they are. In `smaller` mode an image
 * whose KTX2 would be bigger than it stays as it is.
 */
export function compressGlb(bytes: Uint8Array, encoder: TextureEncoder, mode: 'smaller' | 'always' = 'smaller'): { bytes: Uint8Array<ArrayBuffer>; compressed: CompressionReport['compressed']; skipped: CompressionReport['skipped'] } {
  const none = { bytes: bytes.slice(), compressed: [], skipped: [] };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) return none;
  let json: Json = null;
  let bin: Uint8Array = new Uint8Array(0);
  for (let o = 12; o + 8 <= bytes.byteLength; ) {
    const length = view.getUint32(o, true), type = view.getUint32(o + 4, true);
    const body = bytes.subarray(o + 8, o + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(body));
    else if (type === 0x004e4942) bin = body;
    o += 8 + length;
  }
  const images: Json[] = json?.images ?? [];
  if (!images.length) return none;
  if ((json.buffers ?? []).length !== 1 || json.extensionsUsed?.includes('EXT_meshopt_compression')) {
    return { ...none, skipped: [{ name: 'its images', reason: 'the model has several buffers or meshopt compression', warn: false }] };
  }
  // Roles from the materials: image → role, through the textures.
  const roles = new Map<number, TextureRole | 'skip'>();
  const note = (info: Json, role: TextureRole) => {
    const tex = info && json.textures?.[info.index];
    const image = tex?.source;
    if (image === undefined || tex.extensions?.KHR_texture_basisu) return;
    const had = roles.get(image);
    roles.set(image, had === undefined || had === role ? role : 'skip');
  };
  for (const m of json.materials ?? []) {
    const pbr = m.pbrMetallicRoughness ?? {};
    note(pbr.baseColorTexture, 'color');
    note(m.emissiveTexture, 'emissive');
    note(m.normalTexture, 'normal');
    note(pbr.metallicRoughnessTexture, 'linear');
    note(m.occlusionTexture, 'linear');
  }
  // Encode, then lay the binary chunk out again with the new image bytes.
  const replaced = new Map<number, Uint8Array>();
  const compressed: CompressionReport['compressed'] = [];
  const skipped: CompressionReport['skipped'] = [];
  images.forEach((img: Json, i: number) => {
    const role = roles.get(i);
    const name = img.name ?? `image ${i}`;
    const type = img.mimeType === 'image/png' ? 'png' : img.mimeType === 'image/jpeg' ? 'jpg' : null;
    if (role === undefined || img.bufferView === undefined || !type) return;
    if (role === 'skip') return void skipped.push({ name, reason: 'used both as a color and as data', warn: false });
    const bv = json.bufferViews[img.bufferView];
    try {
      const out = encoder.encode({ bytes: bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength), type }, role);
      if (mode === 'smaller' && out.byteLength >= bv.byteLength) {
        skipped.push({ name, reason: `its KTX2 would be bigger (${bv.byteLength} → ${out.byteLength} bytes)`, warn: false });
        return;
      }
      replaced.set(img.bufferView, out);
      img.mimeType = 'image/ktx2';
      compressed.push({ name, role, before: bv.byteLength, after: out.byteLength });
    } catch (err) {
      skipped.push({ name, reason: (err as Error).message, warn: true });
    }
  });
  if (!compressed.length) return { ...none, skipped };
  for (const tex of json.textures ?? []) {
    if (tex.source === undefined || images[tex.source]?.mimeType !== 'image/ktx2') continue;
    tex.extensions = { ...(tex.extensions ?? {}), KHR_texture_basisu: { source: tex.source } };
    delete tex.source;
  }
  for (const key of ['extensionsUsed', 'extensionsRequired']) json[key] = [...new Set([...(json[key] ?? []), 'KHR_texture_basisu'])];
  const parts: Uint8Array[] = [];
  let size = 0;
  for (const [index, bv] of (json.bufferViews as Json[]).entries()) {
    const data = replaced.get(index) ?? bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
    bv.byteOffset = size;
    bv.byteLength = data.byteLength;
    parts.push(data);
    size += data.byteLength;
    const pad = ((size + 3) & ~3) - size;
    if (pad) (parts.push(new Uint8Array(pad)), (size += pad));
  }
  json.buffers[0].byteLength = size;
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = (text.length + 3) & ~3;
  const out = new Uint8Array(12 + 8 + jsonLength + 8 + size);
  const w = new DataView(out.buffer);
  w.setUint32(0, 0x46546c67, true);
  w.setUint32(4, 2, true);
  w.setUint32(8, out.byteLength, true);
  w.setUint32(12, jsonLength, true);
  w.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(text, 20);
  w.setUint32(20 + jsonLength, size, true);
  w.setUint32(24 + jsonLength, 0x004e4942, true);
  let o = 28 + jsonLength;
  for (const p of parts) (out.set(p, o), (o += p.byteLength));
  return { bytes: out, compressed, skipped };
}
