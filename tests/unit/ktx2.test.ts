import { check, eq } from './harness';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basisFactory, createBasisTranscoder, ktx2Info, loadTextureTranscoder, setTextureTranscoder } from '@root/src/engine/textureTranscoder.ts';
import { isImageFile, loadImageTexture, loadModelFromBytes } from '@root/src/engine/loaders/index.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';

// KTX2 textures: the header, Basis Universal's transcoder (public/basis/, loaded from disk as `messier` does), the
// asset kind and glTF's KHR_texture_basisu. Fixtures: tests/fixtures/quadrants-*.ktx2, a 64×64 image of four flat
// quadrants (red, green, blue, white from the top left), ETC1S and UASTC with mips.

const root = process.env.PROJECT_ROOT!;
const fixture = (name: string) => new Uint8Array(readFileSync(`${root}/tests/fixtures/quadrants-${name}.ktx2`));
const QUADRANTS = [[220, 30, 30], [30, 200, 40], [40, 60, 220], [240, 240, 240]];

// ---- without a transcoder
setTextureTranscoder(null);
{
  let message = '';
  try {
    await loadTextureTranscoder();
  } catch (e) {
    message = (e as Error).message;
  }
  check('a host without the transcoder says so', /transcoder/.test(message), message);
}

const requireFile = createRequire(import.meta.url);
setTextureTranscoder(() => createBasisTranscoder(basisFactory(readFileSync(`${root}/public/basis/basis_transcoder.js`, 'utf8'), requireFile), readFileSync(`${root}/public/basis/basis_transcoder.wasm`)));

// ---- the header
eq('the header gives the size and levels', ktx2Info(fixture('uastc')), { width: 64, height: 64, levels: 7 });
eq('anything else isn\'t KTX2', ktx2Info(new Uint8Array(64)), null);

// ---- transcoding
{
  const t = await loadTextureTranscoder();
  check('the transcoder loads once', (await loadTextureTranscoder()) === t);
  for (const name of ['etc1s', 'uastc']) {
    const rgba = t.transcode(fixture(name), 'rgba8');
    const top = rgba.levels[0];
    const px = (x: number, y: number) => [...top.data.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 3)];
    const worst = Math.max(...[[16, 16], [48, 16], [16, 48], [48, 48]].map(([x, y], q) => Math.max(...px(x, y).map((v, k) => Math.abs(v - QUADRANTS[q][k])))));
    check(`${name}: every mip level, and the quadrants come back in place (within ${name === 'etc1s' ? 24 : 8})`, rgba.levels.length === 7 && rgba.levels[6].width === 1 && worst <= (name === 'etc1s' ? 24 : 8),
      `levels ${rgba.levels.length}, worst ${worst}`);
    for (const format of ['bc7', 'astc', 'etc2'] as const) {
      const img = t.transcode(fixture(name), format);
      // 16 bytes per 4×4 block; levels smaller than a block still take one.
      const sizes = img.levels.map((l) => l.data.byteLength);
      eq(`${name} → ${format}: 16 bytes per 4×4 block on every level`, sizes, [4096, 1024, 256, 64, 16, 16, 16]);
    }
  }
  let message = '';
  try {
    t.transcode(new Uint8Array(100), 'bc7');
  } catch (e) {
    message = (e as Error).message;
  }
  check('a broken file throws', message.length > 0, message);
}

// ---- assets and glTF
{
  check('.ktx2 files are images', isImageFile('assets/Stone.ktx2'));
  const bytes = fixture('uastc');
  const tex = await loadImageTexture('Stone.ktx2', bytes.slice().buffer);
  eq('a .ktx2 asset loads as a compressed texture, named after the file, its size from the header', [tex.name, !!tex.compressed, tex.source.width, tex.source.height], ['Stone', true, 64, 64]);

  // A one-triangle glTF whose base color texture is a KTX2 image through KHR_texture_basisu (with a PNG fallback
  // `source` that isn't there: the extension's image wins).
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
  const gltf = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_texture_basisu'],
    extensionsRequired: ['KHR_texture_basisu'],
    buffers: [{ uri: `data:application/octet-stream;base64,${b64(new Uint8Array(positions.buffer))}`, byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    images: [{ uri: 'missing.png' }, { uri: `data:image/ktx2;base64,${b64(bytes)}`, mimeType: 'image/ktx2' }],
    textures: [{ source: 0, extensions: { KHR_texture_basisu: { source: 1 } } }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  const model = await loadModelFromBytes('tri.gltf', new TextEncoder().encode(JSON.stringify(gltf)).buffer as ArrayBuffer, async (uri) => {
    throw new Error(`fetched ${uri}`);
  });
  let base: unknown = null;
  model.traverse((o) => void (o.getComponent(MeshRenderer)?.material?.baseColorTexture && (base = o.getComponent(MeshRenderer)!.material!.baseColorTexture)));
  check('a glTF with KHR_texture_basisu (required) loads its KTX2 texture, not the fallback', !!base && !!(base as { compressed: unknown }).compressed);
}
