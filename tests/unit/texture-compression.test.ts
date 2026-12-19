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
    albedo: 'color', both: 'skip', bumps: 'normal', glow: 'color', grass: 'color', logo: 'skip', orm: 'linear', pano: 'sky', puff: 'color',
  });
}

// ---- the fixture project: a cube with a color and a normal map, and a HUD badge
{
  const encoder = await createBasisEncoder(basis('basis_encoder'), readFileSync(`${root}/public/basis/basis_encoder.wasm`));
  const transcoder = await createBasisTranscoder(basis('basis_transcoder'), readFileSync(`${root}/public/basis/basis_transcoder.wasm`));
  const { project } = await loadProjectFolder(nodeFolder(`${root}/tests/fixtures/texture-project`));
  const originals = project.assets.map((a) => a.files[0].name).sort();
  const subset = project.subset(project.buildScenes());
  const report = await compressTextures(subset, subset.scenes, encoder);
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
  const second = await compressTextures(again, again.scenes, encoder);
  eq('an image with compression turned off stays as it is', [second.compressed.map((c) => c.name), second.skipped.find((s) => s.name === 'normal.png')?.warn], [['color.png'], false]);
  // A WebP without a decoder: left alone, with a warning.
  again.assets.push({ id: 'w', name: 'pic', files: [{ name: 'pic.webp', bytes: new Uint8Array(8) }] });
  again.scenes[0].data.objects.push({ name: 'Pic', material: { baseColorTexture: ref('w') } } as never);
  const third = await compressTextures(again, again.scenes, encoder);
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
