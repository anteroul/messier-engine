import { crc32 as zlibCrc32, inflateRawSync } from 'node:zlib';
import { check, eq } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Project, ProjectResources, readReportUrl } from '@root/src/engine/project.ts';
import { serializeScene } from '@root/src/engine/serialize.ts';
import { SceneManager } from '@root/src/engine/sceneManager.ts';
import type { Engine } from '@root/src/engine/engine.ts';
import { gameHTML } from '@root/src/gamePage.ts';
import { MemoryFolder, loadProjectFolder, writeProjectFolder } from '@root/src/engine/projectFolder.ts';
import { createZip, crc32 } from '@root/src/zip.ts';

function sceneData(...names: string[]) {
  const s = new Scene();
  for (const n of names) s.add(new GameObject(n));
  return serializeScene(s);
}

function project(): Project {
  const p = new Project();
  p.name = 'Game';
  p.scenes = [
    { id: 'a', name: 'Menu', data: sceneData('Title') },
    { id: 'b', name: 'Level', data: sceneData('Player') },
    { id: 'c', name: 'Test', data: sceneData('Junk') },
  ];
  p.startScene = 'a';
  return p;
}

// ---- build settings: order and inclusion, kept in the manifest
{
  const p = project();
  eq('every scene is in the build by default, in project order', p.buildList().map((e) => `${e.scene.name}:${e.enabled}`), ['Menu:true', 'Level:true', 'Test:true']);
  p.build.scenes = [
    { id: 'b', enabled: true },
    { id: 'gone', enabled: true },
    { id: 'c', enabled: false },
  ];
  eq('stored order first, unknown ids dropped, unlisted scenes appended', p.buildList().map((e) => `${e.scene.name}:${e.enabled}`), ['Level:true', 'Test:false', 'Menu:true']);
  eq('buildScenes() skips excluded ones', p.buildScenes().map((s) => s.name), ['Level', 'Menu']);
  p.build.title = 'My Game';
  const back = Project.decode(p.encode());
  eq('build settings survive encode/decode', back.build, p.build);
  const old = Project.fromManifest({ ...p.manifest(), build: undefined }, () => null);
  eq('projects without build settings get defaults', old.build, { title: '', scenes: [] });
  const bad = Project.fromManifest({ ...p.manifest(), build: { title: 3, scenes: [{ id: 'a', enabled: 'no' }, 'x', { enabled: false }] } }, () => null);
  eq('mistyped build settings are ignored', bad.build, { title: '', scenes: [{ id: 'a', enabled: true }] });
}

// ---- the graphics report's address: kept with the project, http(s) only, and in the page
{
  eq('report addresses are absolute http(s) URLs', [' https://a.example/r?k=1 ', 'http://localhost:8080', 'javascript:alert(1)', '/report', '', 3].map(readReportUrl),
    ['https://a.example/r?k=1', 'http://localhost:8080/', undefined, undefined, undefined, undefined]);
  const p = project();
  check('no address, no key', !('reportUrl' in p.manifest().build));
  p.build.reportUrl = 'https://a.example/r';
  eq('it survives encode/decode', Project.decode(p.encode()).build.reportUrl, 'https://a.example/r');
  const io = new MemoryFolder();
  await writeProjectFolder(io, p);
  eq('and a project folder', (await loadProjectFolder(io)).project.build.reportUrl, 'https://a.example/r');
  const page = gameHTML('G', '', { bytes: new Uint8Array(), encoding: null }, undefined, 'https://a.example/</script>');
  check('the page carries it, unable to end the script', page.includes('var url = "https://a.example/\\u003c/script>"'));
  check('a page without one has no address', gameHTML('G', '', { bytes: new Uint8Array(), encoding: null }).includes('var url = "";'));
}

// ---- subset: what a built game ships
{
  const p = project();
  const withAsset = sceneData('Model');
  withAsset.objects[0].mesh = { asset: 'used', index: 0 };
  p.scenes[1].data = withAsset;
  p.scripts = [{ name: 'Spin', source: 'export default class Spin {}' }];
  p.assets = [
    { id: 'unused', name: 'a.obj', files: [{ name: 'a.obj', bytes: new Uint8Array([1]) }] },
    { id: 'used', name: 'b.obj', files: [{ name: 'b.obj', bytes: new Uint8Array([2, 3]) }] },
  ];
  const sub = p.subset([p.scenes[1], p.scenes[0]]);
  eq('only the given scenes, in that order', sub.scenes.map((s) => s.name), ['Level', 'Menu']);
  check('the first one starts', sub.startScene === 'b');
  eq('only the assets they use', sub.assets.map((a) => a.id), ['used']);
  eq('all scripts', sub.scripts.map((s) => s.name), ['Spin']);
  const back = Project.decode(sub.encode());
  check('subset encodes and decodes', back.scenes.length === 2 && back.assets[0]?.files[0].bytes.join() === '2,3');
  check('the original is untouched', p.scenes.length === 3 && p.assets.length === 2);
}

// ---- a sound file a scene plays ships with the build
{
  const p = project();
  const withSound = sceneData('Speaker');
  withSound.objects[0].audioSource = { volume: 1, clip: { asset: 'song', index: 0 } };
  p.scenes[0].data = withSound;
  p.assets = [{ id: 'song', name: 'song', files: [{ name: 'song.ogg', bytes: new Uint8Array([4, 5]) }] }];
  eq('audio assets are included', p.subset([p.scenes[0]]).assets.map((a) => a.id), ['song']);
  eq('...and only when used', p.subset([p.scenes[1]]).assets.map((a) => a.id), []);
}

// ---- sceneManager: load by name or index, last load wins, replaced scenes are disposed
await (async () => {
  const p = project();
  const resources = new ProjectResources(p);
  const engine = { scene: new Scene(), setActiveScene(s: Scene) { this.scene = s; } } as unknown as Engine;
  const sm = new SceneManager();
  const warnings: string[] = [];
  sm.onWarning = (m) => warnings.push(m);

  eq('not attached: loading warns', await sm.loadScene(0), null);
  check('…with a message', warnings.length === 1 && /no game is running/.test(warnings[0]), warnings[0]);

  const first = engine.scene;
  sm.attach(engine, { names: p.scenes.map((s) => s.name), load: (i) => resources.instantiate(p.scenes[i], first.scripts) });
  check('names and count', sm.sceneCount === 3 && sm.sceneName(1) === 'Level' && sm.sceneName(5) === null && sm.activeSceneIndex === -1);

  const level = await sm.loadScene('Level');
  check('load by name makes it active', level !== null && engine.scene === level && level.findByName('Player') !== null);
  check('…and tracks the index', sm.activeSceneIndex === 1 && sm.activeSceneName === 'Level');
  check('scenes it did not load are left alone', first.root.children.length === 0 && sm.isLoading === false);
  check('the new scene shares the script library', level!.scripts === first.scripts);

  let loaded = -1;
  sm.sceneLoaded.connect((_s, i) => (loaded = i));
  const menu = await sm.loadScene(0);
  check('load by index', engine.scene === menu && loaded === 0);
  check('the replaced scene it loaded is disposed', level!.root.children.length === 0);

  eq('unknown name', await sm.loadScene('Nope'), null);
  eq('index out of range', await sm.loadScene(3), null);
  check('…warn and keep the scene', engine.scene === menu && warnings.length === 3 && /isn't in the build/.test(warnings[1]), warnings.join(' | '));

  const a = sm.loadScene('Level');
  const b = sm.loadScene('Test');
  check('overlapping loads are in progress', sm.isLoading);
  const [ra, rb] = await Promise.all([a, b]);
  check('the last load wins', ra === null && rb !== null && engine.scene === rb && sm.activeSceneName === 'Test');

  const pending = sm.loadScene('Menu');
  sm.detach();
  check('detach drops a load in progress', (await pending) === null && engine.scene === rb && sm.sceneCount === 0);
})();

// ---- zip: valid archive, deflated where it helps
await (async () => {
  const text = 'hello hello hello hello hello hello hello hello\n'.repeat(50);
  const bin = new Uint8Array([0, 1, 2, 3, 255]);
  const zip = Buffer.from(await createZip([{ name: 'index.html', data: text }, { name: 'dir/ä.bin', data: bin }], new Date(2026, 10, 14, 12, 30, 10)));
  eq('crc32 matches zlib', crc32(bin), zlibCrc32(bin));

  const end = zip.length - 22;
  check('end of central directory', zip.readUInt32LE(end) === 0x06054b50 && zip.readUInt16LE(end + 10) === 2);
  const files: Record<string, { method: number; data: Buffer; crc: number }> = {};
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < 2; i++) {
    check(`central header ${i}`, zip.readUInt32LE(at) === 0x02014b50);
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    check(`local header ${name}`, zip.readUInt32LE(local) === 0x04034b50 && zip.readUInt16LE(local + 8) === method);
    const start = local + 30 + zip.readUInt16LE(local + 26);
    const raw = zip.subarray(start, start + size);
    files[name] = { method, crc: zip.readUInt32LE(at + 16), data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw) };
    at += 46 + nameLen;
  }
  check('text is deflated and round-trips', files['index.html']?.method === 8 && files['index.html'].data.toString('utf8') === text);
  check('tiny binary is stored (deflate would grow it), UTF-8 name', files['dir/ä.bin']?.method === 0 && files['dir/ä.bin'].data.equals(Buffer.from(bin)));
  check('CRCs of the uncompressed data', files['index.html']?.crc === zlibCrc32(text));
  check('DOS date and time', zip.readUInt16LE(12) === ((2026 - 1980) << 9 | 11 << 5 | 14) && zip.readUInt16LE(10) === (12 << 11 | 30 << 5 | 5));
})();

// ---- physics only when used: what decides it
{
  const { projectUsesPhysics } = await import('@root/src/engine/buildInfo.ts');
  const p = project();
  eq('no physics anywhere: left out', projectUsesPhysics(p), false);
  const withBody = sceneData('Crate');
  withBody.objects[0].rigidBody = { type: 'dynamic' };
  p.scenes[1].data = withBody;
  eq('a rigid body in a built scene: included', projectUsesPhysics(p), true);
  eq('…but not when that scene isn\'t built', projectUsesPhysics(p, [p.scenes[0]]), false);
  const q = project();
  q.assets = [{ id: 'pf', name: 'Barrel', files: [{ name: 'Barrel.prefab', bytes: new TextEncoder().encode(JSON.stringify({ root: { name: 'Barrel', children: [{ name: 'Body', characterController: {} }] } })) }] }];
  eq('a prefab with a physics component (scripts instantiate prefabs): included', projectUsesPhysics(q), true);
  const r = project();
  r.scenes[0].data.objects[0].overrides = { 'joint.motorSpeed': 2 };
  eq('a prefab instance overriding a physics field: included', projectUsesPhysics(r), true);
  const s = project();
  s.scripts = [{ name: 'Thrower', source: "import { RigidBody } from 'messier';\nexport default class Thrower { start() { new RigidBody('dynamic'); } }" }];
  eq('a script that uses physics: included', projectUsesPhysics(s), true);
  const t = project();
  t.build.physics = 'always';
  eq('Always includes it whatever the content', projectUsesPhysics(t), true);
  eq('…and survives encode/decode, saved only when set', [Project.decode(t.encode()).build.physics, 'physics' in project().manifest().build], ['always', false]);
}

// ---- the page: the project deflated, and inflated as the player does
{
  const { compressProject, gameHTML } = await import('@root/src/gamePage.ts');
  const p = project();
  p.scripts = [{ name: 'Big', source: 'export default class Big {}\n'.repeat(2000) }];
  const raw = p.encode();
  const packed = await compressProject(raw);
  check('the project is deflated, and much smaller', packed.encoding === 'deflate-raw' && packed.bytes.byteLength < raw.byteLength / 4, `${raw.byteLength} → ${packed.bytes.byteLength}`);
  const html = gameHTML('Game', '/* runtime */', packed);
  const m = /<script id="messier-project" type="application\/octet-stream" data-encoding="([^"]+)">([^<]*)<\/script>/.exec(html);
  // The player's steps: base64, then DecompressionStream with the element's encoding.
  const bytes = Uint8Array.from(atob(m?.[2] ?? ''), (c) => c.charCodeAt(0));
  const inflated = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(m![1] as CompressionFormat))).arrayBuffer());
  eq('the page names the encoding, and the player gets the project back', [m?.[1], Project.decode(inflated).scripts[0].source.length], ['deflate-raw', p.scripts[0].source.length]);
  const tiny = await compressProject(new Uint8Array([1, 2, 3]));
  eq('bytes that don\'t compress are embedded as they are, with no encoding', [tiny.encoding, /data-encoding/.test(gameHTML('x', '', tiny))], [null, false]);
}

// ---- `messier build`: a game without physics gets the runtime without Rapier, one with physics the full one
{
  const { spawnSync } = await import('node:child_process');
  const { existsSync, statSync, mkdirSync, readFileSync } = await import('node:fs');
  const repo = process.env.PROJECT_ROOT!;
  const out = `${repo}/tests/.out/builds`;
  mkdirSync(out, { recursive: true });
  const build = (example: string, ...args: string[]) => {
    const r = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/examples/${example}`, '--out', `${out}/${example}.html`, ...args], { cwd: repo, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout + r.stderr, size: existsSync(`${out}/${example}.html`) ? statSync(`${out}/${example}.html`).size : 0 };
  };
  if (existsSync(`${repo}/examples/MaterialLab/project.json`) && existsSync(`${repo}/examples/Waterworks/project.json`)) {
    const lite = build('MaterialLab');
    const liteHtml = readFileSync(`${out}/MaterialLab.html`, 'utf8');
    const full = build('Waterworks');
    check('a game that uses no physics builds without Rapier (no license notice, no WebAssembly)', lite.status === 0 && /without physics/.test(lite.stdout) && !liteHtml.includes('Apache License') && lite.size < 2.5e6,
      `${lite.size} bytes: ${lite.stdout.trim()}`);
    check('a game with physics gets it', full.status === 0 && !/without physics/.test(full.stdout) && full.size > lite.size + 4e6, `${full.size} bytes: ${full.stdout.trim()}`);
    const forced = build('MaterialLab', '--physics', 'always');
    check('--physics always includes it anyway', forced.status === 0 && forced.size > lite.size + 4e6, `${forced.size}`);
    console.log(`build sizes: MaterialLab ${lite.size} (with physics ${forced.size}), Waterworks ${full.size}`);
  } else console.log('skip: examples/MaterialLab or examples/Waterworks missing');
}

// ---- KTX2 textures: the transcoder goes into games that need it, and only those
{
  const { assetsUseKTX2 } = await import('@root/src/engine/buildInfo.ts');
  const file = (name: string, bytes: Uint8Array = new Uint8Array(4)) => ({ id: name, name, files: [{ name, bytes }] });
  const glb = (json: object) => {
    const text = new TextEncoder().encode(JSON.stringify(json));
    const out = new Uint8Array(20 + text.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.length, true); v.setUint32(12, text.length, true); v.setUint32(16, 0x4e4f534a, true);
    out.set(text, 20);
    return out;
  };
  eq('PNGs and plain models need no transcoder', assetsUseKTX2([file('a.png'), file('b.glb', glb({ asset: { version: '2.0' } }))]), false);
  eq('a .ktx2 image does', assetsUseKTX2([file('a.png'), file('stone.ktx2')]), true);
  eq('a glTF model using KHR_texture_basisu does', assetsUseKTX2([file('m.glb', glb({ extensionsUsed: ['KHR_texture_basisu'] }))]), true);

  const { spawnSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const repo = process.env.PROJECT_ROOT!;
  const out = `${repo}/tests/.out/builds/ktx2.html`;
  const r = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/tests/fixtures/ktx2-project`, '--out', out], { cwd: repo, encoding: 'utf8' });
  const html = r.status === 0 ? readFileSync(out, 'utf8') : '';
  check('a game with a KTX2 texture carries the transcoder and its license', r.status === 0 && html.includes('id="messier-basis"') && html.includes('by Binomial LLC') && html.includes('Apache License'),
    r.stdout + r.stderr);
  // The Material Lab build above, made only where the example projects are (not in CI).
  const plainPath = `${repo}/tests/.out/builds/MaterialLab.html`;
  const { existsSync } = await import('node:fs');
  if (existsSync(`${repo}/examples/MaterialLab/project.json`) && existsSync(plainPath)) {
    const plain = readFileSync(plainPath, 'utf8');
    eq('…and one without doesn\'t', plain.includes('id="messier-basis"') || plain.includes('by Binomial LLC'), false);
  }
}

// ---- split builds: large assets as files beside the page, fetched when a scene needs them
{
  const { streamsSeparately } = await import('@root/src/engine/buildInfo.ts');
  const big = (name: string) => ({ id: name, name, files: [{ name, bytes: new Uint8Array(20_000).fill(7) }] });
  eq('models, images and sounds of 16 kB or more stream; small files, prefabs and clips stay in the page', [
    streamsSeparately(big('m.glb')), streamsSeparately(big('t.png')), streamsSeparately({ id: 's', name: 's', files: [{ name: 's.png', bytes: new Uint8Array(100) }] }),
    streamsSeparately(big('Crate.prefab')), streamsSeparately(big('Run.anim')),
  ], [true, true, false, false, false]);

  const p = project();
  const withAsset = sceneData('Model');
  withAsset.objects[0].mesh = { asset: 'tex', index: 0 };
  p.scenes[0].data = withAsset;
  p.assets = [big('heavy.png'), { id: 'tex', name: 'small.png', files: [{ name: 'small.png', bytes: new Uint8Array([1, 2, 3]) }] }];
  p.assets[0].id = 'heavy';
  withAsset.objects.push({ ...withAsset.objects[0], name: 'Other', mesh: { asset: 'heavy', index: 0 } });
  const packed = p.encodeSplit(streamsSeparately);
  eq('the large asset becomes a file beside the page, with a plain name', packed.files.map((f) => [f.path, f.bytes.byteLength]), [['data/1-heavy.png', 20000]]);
  check('…and isn\'t inside the packed project', packed.project.byteLength < 10_000, `${packed.project.byteLength}`);
  const back = Project.decode(packed.project);
  const heavy = back.getAsset('heavy')!;
  eq('decoded, it waits for its file (Asset.pending), the small one is there', [heavy.pending, heavy.files[0].bytes.byteLength, back.getAsset('tex')?.pending, back.getAsset('tex')?.files[0].bytes.byteLength], [['data/1-heavy.png'], 0, undefined, 3]);
  const res = new ProjectResources(back);
  const warnings: string[] = [];
  await res.load('heavy', warnings);
  check('without a way to fetch it, loading it warns', warnings.some((w) => /separate/.test(w)), warnings.join());
  const fetched: string[] = [];
  back.fetchFile = async (url) => {
    fetched.push(url);
    return packed.files.find((f) => f.path === url)!.bytes;
  };
  await back.fetchAsset(heavy);
  eq('fetching fills its file and clears pending, once', [fetched, heavy.files[0].bytes.byteLength, heavy.pending], [['data/1-heavy.png'], 20000, undefined]);
  eq('the split setting survives encode/decode, saved only when on', [(() => { const q = project(); q.build.split = true; return Project.decode(q.encode()).build.split; })(), 'split' in project().manifest().build], [true, false]);

  const { spawnSync } = await import('node:child_process');
  const { existsSync, statSync, readdirSync } = await import('node:fs');
  const repo = process.env.PROJECT_ROOT!;
  if (existsSync(`${repo}/examples/MaterialLab/project.json`)) {
    const dir = `${repo}/tests/.out/builds/split`;
    const r = spawnSync(process.execPath, [`${repo}/scripts/messier.mjs`, 'build', `${repo}/examples/MaterialLab`, '--split', '--out', `${dir}/index.html`], { cwd: repo, encoding: 'utf8' });
    const files = existsSync(`${dir}/data`) ? readdirSync(`${dir}/data`) : [];
    check('`messier build --split` writes the page and its asset files beside it', r.status === 0 && files.length > 0 && /beside the page/.test(r.stdout) && statSync(`${dir}/index.html`).size < 650_000,
      `${r.stdout.trim()} ${files.join()}`);
  }
}

// ---- a split build loads each scene's files as that scene loads, not before
{
  const { streamsSeparately } = await import('@root/src/engine/buildInfo.ts');
  const { ScriptLibrary } = await import('@root/src/engine/scripting.ts');
  const image = (id: string) => ({ id, name: id, files: [{ name: `${id}.png`, bytes: new Uint8Array(20_000).fill(id.length) }] });
  const p = project();
  for (const [i, id] of [[0, 'forest'], [1, 'desert']] as const) {
    const data = sceneData('Sky');
    data.settings.sky = { mode: 'image', texture: { asset: id, index: 0 } };
    p.scenes[i].data = data;
  }
  p.assets = [image('forest'), image('desert')];
  const packed = p.encodeSplit(streamsSeparately);
  const game = Project.decode(packed.project);
  const fetched: string[] = [];
  game.fetchFile = async (url) => {
    fetched.push(url.replace(/^data\/\d+-/, ''));
    return packed.files.find((f) => f.path === url)!.bytes;
  };
  const res = new ProjectResources(game);
  await res.instantiate(game.scenes[0], new ScriptLibrary(), []);
  const afterFirst = [...fetched];
  await res.instantiate(game.scenes[1], new ScriptLibrary(), []);
  eq('the first scene fetches only its own files; the next scene its own as it loads', [afterFirst, fetched], [['forest.png'], ['forest.png', 'desert.png']]);
}
