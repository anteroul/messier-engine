import { check, eq } from './harness';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { decodeMeshopt, type MeshoptFilter, type MeshoptMode } from '@root/src/engine/loaders/meshopt.ts';
import { createSphere, createTorus } from '@root/src/engine/primitives.ts';

// Our EXT_meshopt_compression decoder against meshoptimizer's own (a tests-only dependency): streams its encoder makes,
// in every mode and filter, decode to the same bytes.

await MeshoptEncoder.ready;
await MeshoptDecoder.ready;

const reference = (source: Uint8Array, count: number, stride: number, mode: MeshoptMode, filter: MeshoptFilter = 'NONE') => {
  const out = new Uint8Array(count * stride);
  MeshoptDecoder.decodeGltfBuffer(out, count, stride, source, mode, filter);
  return out;
};
const differences = (a: Uint8Array, b: Uint8Array) => a.reduce((n, v, i) => n + (v !== b[i] ? 1 : 0), 0);

const mesh = createTorus(1, 0.3, 64, 32);
const n = mesh.vertexCount;

// ---- attributes: positions, normals and uvs interleaved (32 bytes), and quantized layouts of other strides
{
  const raw = new Uint8Array(mesh.vertices.buffer.slice(0));
  const enc = MeshoptEncoder.encodeGltfBuffer(raw, n, 32, 'ATTRIBUTES');
  const ours = decodeMeshopt(enc, n, 32, 'ATTRIBUTES');
  check('attributes (32-byte vertices) decode to the original bytes, as meshoptimizer\'s decoder does', differences(ours, raw) === 0 && differences(ours, reference(enc, n, 32, 'ATTRIBUTES')) === 0,
    `${raw.byteLength} → ${enc.byteLength} bytes`);
  for (const stride of [4, 8, 12, 16, 64]) {
    // Bytes with structure and noise, so every group mode (zero, 2-bit, 4-bit, raw) turns up.
    const count = 1000;
    const data = new Uint8Array(count * stride);
    for (let i = 0; i < data.length; i++) data[i] = (i % stride < 2 ? i * 3 : i % 7 === 0 ? (i * 2654435761) >>> 24 : i >> 4) & 0xff;
    const e = MeshoptEncoder.encodeGltfBuffer(data, count, stride, 'ATTRIBUTES');
    eq(`stride ${stride}: the same bytes back`, differences(decodeMeshopt(e, count, stride, 'ATTRIBUTES'), data), 0);
  }
}

// ---- the spec's worked example: a 4-bit group with two explicit bytes
{
  // One element of 4 bytes would need a full block; check the group decoding through a 16-element stride-4 stream whose
  // first byte column is the example's group, encoded by hand: header 0xa0, 1 header byte (group mode 2 = 4-bit), the
  // example's 10 bytes, then three zero columns (header 0) and the 32-byte tail (baseline 0).
  const example = [0x17, 0x5f, 0xf0, 0xbc, 0x77, 0xa9, 0x21, 0x00, 0x34, 0xb5];
  const stream = new Uint8Array([0xa0, 0b10, ...example, 0, 0, 0, ...new Array(32).fill(0)]);
  const out = decodeMeshopt(stream, 16, 4, 'ATTRIBUTES');
  const deltas = [-1, -4, -3, 26, -91, 0, -6, 6, -4, -4, 5, -5, 1, -1, 0, 0];
  let v = 0;
  const expected = deltas.map((d) => (v = (v + d) & 0xff));
  eq('the spec\'s 4-bit example group decodes to its deltas (high nibble first)', [...out].filter((_, i) => i % 4 === 0), expected);
}

// ---- triangles and index sequences, 16- and 32-bit
{
  const sphere = createSphere(1, 48, 24);
  for (const stride of [2, 4]) {
    const idx = stride === 2 ? new Uint8Array(Uint16Array.from(sphere.indices).buffer) : new Uint8Array(sphere.indices.slice().buffer);
    const count = sphere.indices.length;
    const tri = MeshoptEncoder.encodeGltfBuffer(idx, count, stride, 'TRIANGLES');
    const ours = decodeMeshopt(tri, count, stride, 'TRIANGLES');
    // The encoder may rotate a triangle's vertices; meshoptimizer's decoder gives the same bytes as ours.
    check(`triangles (${stride * 8}-bit): the same indices as meshoptimizer's decoder`, differences(ours, reference(tri, count, stride, 'TRIANGLES')) === 0, `${idx.byteLength} → ${tri.byteLength} bytes`);
    const seq = MeshoptEncoder.encodeGltfBuffer(idx, count, stride, 'INDICES');
    eq(`index sequence (${stride * 8}-bit): the original indices`, differences(decodeMeshopt(seq, count, stride, 'INDICES'), idx), 0);
  }
  // Rotations aside, every triangle comes back.
  const tri = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(sphere.indices.slice().buffer), sphere.indices.length, 4, 'TRIANGLES');
  const back = new Uint32Array(decodeMeshopt(tri, sphere.indices.length, 4, 'TRIANGLES').buffer);
  const key = (a: number, b: number, c: number) => { const m = Math.min(a, b, c); return m === a ? `${a},${b},${c}` : m === b ? `${b},${c},${a}` : `${c},${a},${b}`; };
  const want = new Set<string>(), got = new Set<string>();
  for (let t = 0; t < sphere.indices.length; t += 3) {
    want.add(key(sphere.indices[t], sphere.indices[t + 1], sphere.indices[t + 2]));
    got.add(key(back[t], back[t + 1], back[t + 2]));
  }
  check('…and they are the same triangles, winding kept', [...want].every((k) => got.has(k)) && got.size === want.size);
}

// ---- filters: within one unit of the last place of meshoptimizer's results (the extension's tolerance)
{
  const count = 500;
  const normals = new Float32Array(count * 4), quats = new Float32Array(count * 4), floats = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const a = i * 0.37, b = i * 0.11;
    normals.set([Math.cos(a) * Math.sin(b), Math.cos(b), Math.sin(a) * Math.sin(b), 1], i * 4);
    const q = [Math.sin(a), Math.cos(b), Math.sin(a + b), Math.cos(a * 3)];
    const l = Math.hypot(...q);
    quats.set(q.map((x) => x / l), i * 4);
    floats.set([Math.sin(a) * 100, Math.cos(b) * 0.001, i - 250], i * 3);
  }
  const close = (ours: Uint8Array, theirs: Uint8Array, stride: number, wide: boolean) => {
    const a = wide ? new Int16Array(ours.buffer) : new Int8Array(ours.buffer), b = wide ? new Int16Array(theirs.buffer) : new Int8Array(theirs.buffer);
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    return worst;
  };
  for (const [stride, bits] of [[4, 8], [8, 12]] as const) {
    const filtered = MeshoptEncoder.encodeFilterOct(normals, count, stride, bits);
    const enc = MeshoptEncoder.encodeGltfBuffer(filtered, count, stride, 'ATTRIBUTES');
    const worst = close(decodeMeshopt(enc, count, stride, 'ATTRIBUTES', 'OCTAHEDRAL'), reference(enc, count, stride, 'ATTRIBUTES', 'OCTAHEDRAL'), stride, stride === 8);
    check(`octahedral normals (${stride}-byte, ${bits} bits) within 1 of meshoptimizer's`, worst <= 1, `${worst}`);
  }
  {
    const filtered = MeshoptEncoder.encodeFilterQuat(quats, count, 8, 12);
    const enc = MeshoptEncoder.encodeGltfBuffer(filtered, count, 8, 'ATTRIBUTES');
    const worst = close(decodeMeshopt(enc, count, 8, 'ATTRIBUTES', 'QUATERNION'), reference(enc, count, 8, 'ATTRIBUTES', 'QUATERNION'), 8, true);
    check('quaternions within 1 of meshoptimizer\'s', worst <= 1, `${worst}`);
  }
  {
    const filtered = MeshoptEncoder.encodeFilterExp(floats, count, 12, 15);
    const enc = MeshoptEncoder.encodeGltfBuffer(filtered, count, 12, 'ATTRIBUTES');
    const ours = new Float32Array(decodeMeshopt(enc, count, 12, 'ATTRIBUTES', 'EXPONENTIAL').buffer);
    const theirs = new Float32Array(reference(enc, count, 12, 'ATTRIBUTES', 'EXPONENTIAL').buffer);
    eq('exponential floats: the same as meshoptimizer\'s', ours.every((v, i) => v === theirs[i]), true);
  }
}

// ---- refusals
for (const [what, run] of [
  ['an unknown header', () => decodeMeshopt(new Uint8Array(40), 1, 4, 'ATTRIBUTES')],
  ['a cut-short stream', () => decodeMeshopt(new Uint8Array([0xa0, 1, 2]), 100, 4, 'ATTRIBUTES')],
  ['a bad index stride', () => decodeMeshopt(new Uint8Array(40), 3, 3, 'TRIANGLES')],
  ['a filter on indices', () => decodeMeshopt(new Uint8Array(40), 3, 2, 'TRIANGLES', 'OCTAHEDRAL')],
] as const) {
  let message = '';
  try {
    run();
  } catch (e) {
    message = (e as Error).message;
  }
  check(`refuses ${what}`, message.startsWith('meshopt:'), message);
}

// ---- the glTF loader: models re-packed with EXT_meshopt_compression load the same as the originals
{
  const { readFileSync } = await import('node:fs');
  const { loadModelFromBytes } = await import('@root/src/engine/loaders/index.ts');
  const { MeshRenderer } = await import('@root/src/engine/meshRenderer.ts');
  const { Animator } = await import('@root/src/engine/animator.ts');
  type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const noFiles = async (uri: string): Promise<ArrayBuffer> => {
    throw new Error(`unexpected companion file ${uri}`);
  };

  const readGlb = (bytes: Uint8Array) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let json: Json = null, bin = new Uint8Array(0);
    for (let o = 12; o < bytes.byteLength; ) {
      const len = view.getUint32(o, true), type = view.getUint32(o + 4, true);
      const body = bytes.subarray(o + 8, o + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(body));
      else bin = body;
      o += 8 + len;
    }
    return { json, bin };
  };
  const writeGlb = (json: Json, bin: Uint8Array) => {
    const pad = (n: number) => (n + 3) & ~3;
    const text = new TextEncoder().encode(JSON.stringify(json));
    const jsonLen = pad(text.length), binLen = pad(bin.length);
    const out = new Uint8Array(12 + 8 + jsonLen + 8 + binLen);
    const v = new DataView(out.buffer);
    v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.length, true);
    v.setUint32(12, jsonLen, true); v.setUint32(16, 0x4e4f534a, true);
    out.fill(0x20, 20, 20 + jsonLen);
    out.set(text, 20);
    v.setUint32(20 + jsonLen, binLen, true); v.setUint32(24 + jsonLen, 0x004e4942, true);
    out.set(bin, 28 + jsonLen);
    return out;
  };
  const SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const COMPS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

  /** Re-packs a GLB: index views as TRIANGLES, the others as ATTRIBUTES, the original data kept as a fallback buffer. */
  const compress = (bytes: Uint8Array) => {
    const { json, bin } = readGlb(bytes);
    const parts: Uint8Array[] = [];
    let size = 0;
    const append = (data: Uint8Array) => {
      const at = size;
      parts.push(data);
      size += data.length;
      const padding = ((size + 3) & ~3) - size;
      if (padding) (parts.push(new Uint8Array(padding)), (size += padding));
      return at;
    };
    const modes = new Set<string>();
    json.bufferViews.forEach((bv: Json, i: number) => {
      const original = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
      const users = json.accessors.filter((a: Json) => a.bufferView === i);
      const indices = json.meshes.flatMap((m: Json) => m.primitives.map((p: Json) => p.indices)).filter((x: Json) => x !== undefined);
      let mode: string | null = null, stride = 0;
      if (users.length && users.every((a: Json) => indices.includes(json.accessors.indexOf(a))) && [2, 4].includes(SIZES[users[0].componentType]) && users.every((a: Json) => a.componentType === users[0].componentType)) {
        stride = SIZES[users[0].componentType];
        if ((bv.byteLength / stride) % 3 === 0) mode = 'TRIANGLES';
      }
      if (!mode && users.length) {
        stride = bv.byteStride ?? SIZES[users[0].componentType] * COMPS[users[0].type];
        if (stride % 4 !== 0 || bv.byteLength % stride !== 0) stride = 4;
        if (bv.byteLength % stride === 0) mode = 'ATTRIBUTES';
      }
      if (!mode) {
        bv.buffer = 0;
        bv.byteOffset = append(original);
        return;
      }
      const count = bv.byteLength / stride;
      const data = MeshoptEncoder.encodeGltfBuffer(original, count, stride, mode);
      bv.extensions = { EXT_meshopt_compression: { buffer: 0, byteOffset: append(data), byteLength: data.length, byteStride: stride, count, mode } };
      bv.buffer = 1;
      modes.add(mode);
      if (bv.byteStride !== undefined && bv.byteStride !== stride) delete bv.extensions; // keep it valid: never happens here
    });
    json.buffers = [{ byteLength: size }, { byteLength: bin.length, extensions: { EXT_meshopt_compression: { fallback: true } } }];
    json.extensionsUsed = [...new Set([...(json.extensionsUsed ?? []), 'EXT_meshopt_compression'])];
    json.extensionsRequired = [...new Set([...(json.extensionsRequired ?? []), 'EXT_meshopt_compression'])];
    const out = new Uint8Array(size);
    let o = 0;
    for (const p of parts) (out.set(p, o), (o += p.length));
    return { glb: writeGlb(json, out), modes: [...modes].sort() };
  };

  const summary = async (name: string, bytes: Uint8Array) => {
    const root = await loadModelFromBytes(name, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, noFiles);
    const meshes: string[] = [];
    root.traverse((o) => {
      const m = o.getComponent(MeshRenderer)?.mesh;
      if (!m) return;
      const tris = new Set<string>();
      for (let t = 0; t < m.indices.length; t += 3) {
        const [a, b, c] = [m.indices[t], m.indices[t + 1], m.indices[t + 2]];
        const k = Math.min(a, b, c) === a ? [a, b, c] : Math.min(a, b, c) === b ? [b, c, a] : [c, a, b];
        tris.add(k.join());
      }
      meshes.push(`${m.name}|${Array.from(m.vertices).join()}|${[...tris].sort().join(';')}|${m.skin?.jointCount ?? 0}|${m.morph?.count ?? 0}`);
    });
    const clips = root.getComponent(Animator)?.clips.length ?? 0;
    return { meshes, clips };
  };

  for (const model of ['tentacle.glb', 'blob.glb']) {
    const original = new Uint8Array(readFileSync(`${process.env.PROJECT_ROOT}/public/models/${model}`));
    const { glb, modes } = compress(original);
    const [a, b] = [await summary(model, original), await summary(model, glb)];
    check(`${model} re-packed with meshopt (${modes.join(', ')}; ${original.length} → ${glb.length} bytes) loads the same meshes, skins, morph targets and clips`,
      a.meshes.length > 0 && a.meshes.length === b.meshes.length && a.meshes.every((m, i) => m === b.meshes[i]) && a.clips === b.clips && modes.length === 2,
      JSON.stringify({ meshes: [a.meshes.length, b.meshes.length], same: a.meshes.map((m, i) => m === b.meshes[i]), clips: [a.clips, b.clips] }));
  }
}
