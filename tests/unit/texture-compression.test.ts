import { check, eq } from './harness';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compressTextures, createBasisEncoder, textureRoles } from '@root/src/textureCompression.ts';
import { basisFactory, createBasisTranscoder, ktx2Info } from '@root/src/engine/textureTranscoder.ts';
import { Project } from '@root/src/engine/project.ts';
import { loadProjectFolder } from '@root/src/engine/projectFolder.ts';
import { nodeFolder } from './nodeFolder';

// Build Settings' Compress textures: which images get which encoding (from how scenes and prefabs use them), and the
// build's subset getting KTX2 files that the transcoder reads back, with the editor's own assets untouched.

const root = process.env.PROJECT_ROOT!;
const requireFile = createRequire(import.meta.url);
const basis = (name: string) => basisFactory(readFileSync(`${root}/public/basis/${name}.js`, 'utf8'), requireFile);
const ref = (asset: string) => ({ asset, index: 0 });

// ---- roles
{
  const p = new Project();
  const scene = {
    format: 'messier-scene', version: 3,
    settings: { sky: { mode: 'image', texture: ref('pano') } },
    objects: [
      { name: 'Cube', material: { baseColorTexture: ref('albedo'), normalTexture: ref('bumps'), metallicRoughnessTexture: ref('orm'), occlusionTexture: ref('orm') } },
      { name: 'Smoke', particles: { texture: ref('puff') } },
      { name: 'Ground', terrain: { layers: [{ name: 'Grass', texture: ref('grass') }] } },
      { name: 'Logo', image2d: { texture: ref('logo') } },
      { name: 'Odd', material: { baseColorTexture: ref('both') }, children: [{ name: 'Odd2', material: { normalTexture: ref('both') } }] },
    ],
  };
  const prefab = { root: { name: 'Crate', instanceOf: 'x', overrides: { 'material.emissiveTexture': ref('glow') } } };
  p.assets = [{ id: 'pf', name: 'Crate', files: [{ name: 'Crate.prefab', bytes: new TextEncoder().encode(JSON.stringify(prefab)) }] }];
  const roles = textureRoles(p, [{ id: 's', name: 'Main', data: scene as never }]);
  eq('each image\'s role from where it is used', Object.fromEntries([...roles].sort()), {
    albedo: 'color', both: 'skip', bumps: 'normal', glow: 'emissive', grass: 'color', logo: 'skip', orm: 'linear', pano: 'sky', puff: 'color',
  });
}

// ---- the fixture project: a cube with a color and a normal map, and a HUD badge
{
  const encoder = await createBasisEncoder(basis('basis_encoder'), readFileSync(`${root}/public/basis/basis_encoder.wasm`));
  const transcoder = await createBasisTranscoder(basis('basis_transcoder'), readFileSync(`${root}/public/basis/basis_transcoder.wasm`));
  const { project } = await loadProjectFolder(nodeFolder(`${root}/tests/fixtures/texture-project`));
  const originals = project.assets.map((a) => a.files[0].name).sort();
  const subset = project.subset(project.buildScenes());
  // Small as they are, these textures would never repay the transcoder: When smaller leaves them; Always compresses.
  const smallerFirst = project.subset(project.buildScenes());
  const notWorth = await compressTextures(smallerFirst, smallerFirst.scenes, encoder);
  check('when smaller: textures that save less than the transcoder are left as they are, and it says so',
    notWorth.compressed.length === 0 && !!notWorth.notWorthIt && notWorth.notWorthIt.saved < notWorth.notWorthIt.cost && smallerFirst.assets.every((a) => !a.files[0].name.endsWith('.ktx2')),
    JSON.stringify(notWorth.notWorthIt));
  const report = await compressTextures(subset, subset.scenes, encoder, undefined, 'always');
  eq('the color and the normal map are compressed (ETC1S, UASTC), the HUD badge isn\'t', report.compressed.map((c) => `${c.name}:${c.role}`).sort(), ['color.png:color', 'normal.png:normal']);
  eq('…which isn\'t a warning', report.skipped.map((s) => `${s.name}:${s.warn}`), ['badge.png:false']);
  eq('the build\'s assets become .ktx2 files with the same ids', subset.assets.map((a) => `${a.id === project.assets.find((o) => o.name === a.name)!.id}:${a.files[0].name}`).sort(), ['true:badge.png', 'true:color.ktx2', 'true:normal.ktx2']);
  eq('the editor\'s project keeps its PNGs', project.assets.map((a) => a.files[0].name).sort(), originals);
  const color = subset.assets.find((a) => a.name === 'color')!.files[0].bytes;
  const info = ktx2Info(color);
  const back = transcoder.transcode(color, 'rgba8');
  const px = (x: number, y: number) => [...back.levels[0].data.subarray((y * 128 + x) * 4, (y * 128 + x) * 4 + 3)];
  check('the KTX2 has every mip level and transcodes back to the quadrants (red, green, blue, white)', info?.levels === 8 && px(20, 20)[0] > 180 && px(100, 20)[1] > 160 && px(20, 100)[2] > 180 && Math.min(...px(100, 100)) > 200,
    JSON.stringify({ info, quadrants: [px(20, 20), px(100, 20), px(20, 100), px(100, 100)] }));

  // Turned off for one image: left alone, quietly.
  project.assets.find((a) => a.name === 'normal')!.compress = false;
  const again = project.subset(project.buildScenes());
  const second = await compressTextures(again, again.scenes, encoder, undefined, 'always');
  eq('an image with compression turned off stays as it is', [second.compressed.map((c) => c.name), second.skipped.find((s) => s.name === 'normal.png')?.warn], [['color.png'], false]);
  // A WebP without a decoder: left alone, with a warning.
  again.assets.push({ id: 'w', name: 'pic', files: [{ name: 'pic.webp', bytes: new Uint8Array(8) }] });
  again.scenes[0].data.objects.push({ name: 'Pic', material: { baseColorTexture: ref('w') } } as never);
  const third = await compressTextures(again, again.scenes, encoder, undefined, 'always');
  eq('a WebP the host can\'t decode is left alone, with a warning', third.skipped.find((s) => s.name === 'pic.webp')?.warn, true);
}

// ---- the .meta setting and the build setting survive saving
{
  const { metaText, readAssetMeta, MemoryFolder } = await import('@root/src/engine/projectFolder.ts');
  const io = new MemoryFolder();
  await io.write('assets/x.png.meta', new TextEncoder().encode(metaText('id1', { compress: false })));
  eq('compress: false is kept in the .meta', (await readAssetMeta(io, 'assets/x.png'))?.compress, false);
  const p = new Project();
  p.scenes = [{ id: 's', name: 'Main', data: { format: 'messier-scene', version: 3, settings: {}, objects: [] } as never }];
  p.startScene = 's';
  p.build.compressTextures = true;
  eq('Compress textures survives encode/decode, saved only when on', [Project.decode(p.encode()).build.compressTextures, 'compressTextures' in new Project().manifest().build], [true, false]);
}

// ---- textures inside a .glb: material-lab.glb's eight PNGs become KTX2 in place, and the model loads the same textures
// in the same order (so { asset, index } refs into it still find theirs)
{
  const { compressGlb } = await import('@root/src/textureCompression.ts');
  const { setTextureTranscoder } = await import('@root/src/engine/textureTranscoder.ts');
  const { loadModelFromBytes } = await import('@root/src/engine/loaders/index.ts');
  const { MeshRenderer } = await import('@root/src/engine/meshRenderer.ts');
  const { TEXTURE_SLOTS } = await import('@root/src/engine/material.ts');
  setTextureTranscoder(() => createBasisTranscoder(basis('basis_transcoder'), readFileSync(`${root}/public/basis/basis_transcoder.wasm`)));
  const encoder = await createBasisEncoder(basis('basis_encoder'), readFileSync(`${root}/public/basis/basis_encoder.wasm`));
  const original = new Uint8Array(readFileSync(`${root}/public/models/material-lab.glb`));
  const result = compressGlb(original, encoder, 'always');
  // When smaller, an image whose KTX2 would be bigger stays a PNG (the metal maps here), the others are compressed.
  const smaller = compressGlb(original, encoder);
  check('when smaller: images whose KTX2 would grow stay as they are, the others are compressed',
    smaller.compressed.length > 0 && smaller.compressed.every((c) => c.after < c.before) && smaller.skipped.some((x) => /bigger/.test(x.reason) && !x.warn),
    JSON.stringify({ kept: smaller.compressed.map((c) => c.name), skipped: smaller.skipped.map((x) => x.name) }));
  eq('every image is compressed for its use', result.compressed.map((c) => `${c.name}:${c.role}`).sort(), [
    'hull-base.png:color', 'hull-emissive.png:emissive', 'hull-normal.png:normal', 'hull-orm.png:linear',
    'tiles-base.png:color', 'tiles-emissive.png:emissive', 'tiles-normal.png:normal', 'tiles-orm.png:linear',
  ]);
  const noFiles = async (uri: string): Promise<ArrayBuffer> => {
    throw new Error(`unexpected companion file ${uri}`);
  };
  // Without createImageBitmap (Node) the PNG model's textures don't load; their order comes from the KTX2 one's names.
  const model = await loadModelFromBytes('material-lab.glb', result.bytes.slice().buffer, noFiles);
  const slots: string[] = [];
  model.traverse((o) => {
    const m = o.getComponent(MeshRenderer)?.material;
    if (m) for (const slot of TEXTURE_SLOTS) if (m[slot]) slots.push(`${o.name}.${slot}=${m[slot]!.name}:${m[slot]!.compressed ? 'ktx2' : 'png'}`);
  });
  check('the compressed model loads every texture as KTX2, each in its slot', slots.length > 0 && slots.every((x) => x.endsWith(':ktx2')) && slots.some((x) => x.includes('normalTexture=tiles-normal')),
    slots.slice(0, 4).join(' | '));
  const json = JSON.parse(new TextDecoder().decode(result.bytes.subarray(20, 20 + new DataView(result.bytes.buffer).getUint32(12, true))));
  eq('KHR_texture_basisu is required, the images keep their indices', [json.extensionsRequired?.includes('KHR_texture_basisu'), json.images.length, json.textures.every((t: { source?: number; extensions?: { KHR_texture_basisu?: { source: number } } }) => t.source === undefined && typeof t.extensions?.KHR_texture_basisu?.source === 'number')], [true, 8, true]);
}

// ---- what the transcoder costs a game, kept honest against the files
{
  const { TRANSCODER_BYTES } = await import('@root/src/textureCompression.ts');
  const { statSync } = await import('node:fs');
  const files = ['basis_transcoder.js', 'basis_transcoder.wasm', 'LICENSE'].reduce((n, f) => n + statSync(`${root}/public/basis/${f}`).size, 0);
  check('TRANSCODER_BYTES covers the transcoder\'s files (within 10%)', TRANSCODER_BYTES >= files && TRANSCODER_BYTES < files * 1.1, `${TRANSCODER_BYTES} vs ${files}`);
  // A project that already has KTX2 textures pays nothing more: only the textures' own sizes count.
  const p = new Project();
  const scene = { format: 'messier-scene', version: 3, settings: {}, objects: [{ name: 'A', material: { baseColorTexture: { asset: 'a', index: 0 } } }, { name: 'K', material: { baseColorTexture: { asset: 'k', index: 0 } } }] };
  p.scenes = [{ id: 's', name: 'Main', data: scene as never }];
  p.assets = [
    { id: 'a', name: 'color', files: [{ name: 'color.png', bytes: new Uint8Array(readFileSync(`${root}/tests/fixtures/texture-project/assets/color.png`)) }] },
    { id: 'k', name: 'quadrants', files: [{ name: 'quadrants.ktx2', bytes: new Uint8Array(readFileSync(`${root}/tests/fixtures/quadrants-uastc.ktx2`)) }] },
  ];
  const encoder = await createBasisEncoder(basis('basis_encoder'), readFileSync(`${root}/public/basis/basis_encoder.wasm`));
  const r = await compressTextures(p, p.scenes, encoder);
  eq('…so a project already carrying the transcoder keeps any image that comes out smaller', r.compressed.map((c) => c.name), ['color.png']);
}
