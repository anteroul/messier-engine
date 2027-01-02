import { deflateSync } from 'node:zlib';
import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { AUDIO_SOURCE_FIELDS } from '@root/src/engine/audioSource.ts';
import { POST_FIELDS } from '@root/src/engine/postProcessing.ts';
import { FOG_FIELDS } from '@root/src/engine/fog.ts';
import { SKY_FIELDS } from '@root/src/engine/sky.ts';
import { serializeScene } from '@root/src/engine/serialize.ts';
import { MemoryFolder, writeProjectFolder, sceneText } from '@root/src/engine/projectFolder.ts';
import { Project } from '@root/src/engine/project.ts';
import { quat } from '@root/src/engine/math.ts';
import { COMPONENTS, FOG_SPEC, POST_SPEC, SCENE_FIELDS, SKY_SPEC, fieldSchema } from '@root/src/agent/fields.ts';
import { validate } from '@root/src/agent/schema.ts';
import { findObject, objectRef } from '@root/src/agent/describe.ts';
import { runTool, SCENE_TOOLS, type AgentTool } from '@root/src/agent/tools.ts';
import { ProjectSession, lostReferences } from '@root/src/cli/session.ts';
import { McpServer, MCP_VERSIONS } from '@root/src/cli/mcp.ts';
import { projectTools } from '@root/src/cli/projectTools.ts';
import { runScene } from '@root/src/cli/run.ts';
import { newProject, templateScene } from '@root/src/cli/newProject.ts';
import { decodePNG, encodePNG } from '@root/src/cli/png.ts';

// The agent tools (src/agent/), the project session and MCP server they run in for coding agents (src/cli/), headless
// runs. The `messier` command line around them is in agent-cli.test.ts.

const tool = (name: string): AgentTool => SCENE_TOOLS.find((t) => t.name === name)!;

// ---- component metadata stays in step with what scenes save
{
  for (const spec of COMPONENTS) {
    eq(`${spec.key}: fields match the engine's saved list`, spec.fields.filter((f) => !f.extra).map((f) => f.key), [...spec.saved]);
  }
  eq('sky fields', SKY_SPEC.filter((f) => !f.extra).map((f) => f.key), [...SKY_FIELDS]);
  eq('post-processing fields', POST_SPEC.map((f) => f.key), [...POST_FIELDS]);
  eq('fog fields', FOG_SPEC.map((f) => f.key), [...FOG_FIELDS]);
  // Every setting a scene can save, the ones saved only when set included.
  const full = new Scene();
  full.uiHeight = 720;
  full.uiWidth = 1280;
  const settings = Object.keys(serializeScene(full).settings).filter((k) => !['sky', 'post', 'physics'].includes(k));
  eq('scene settings', SCENE_FIELDS.map((f) => f.key), settings);
  check('audio source fields', COMPONENTS.find((c) => c.key === 'audioSource')!.saved === AUDIO_SOURCE_FIELDS);
  // A project session adds `scene` (and `force`) to scoped tools' inputs: a field of that name would be lost.
  const shadowed = SCENE_TOOLS.filter((t) => t.scoped && ('scene' in t.input.properties || 'force' in t.input.properties)).map((t) => t.name);
  eq('no scoped tool has an input named scene or force', shadowed, []);
  // Every component's default values are valid input for its own tool: the schemas describe what the engine holds.
  const o = new GameObject('Probe');
  const bad: string[] = [];
  for (const spec of COMPONENTS) {
    const c = spec.create(o, {}) as Record<string, unknown>;
    for (const f of spec.fields) {
      if (f.extra) continue;
      const problems = validate(fieldSchema(f), c[f.key], `${spec.key}.${f.key}`);
      if (problems.length) bad.push(...problems);
    }
  }
  eq('defaults validate against the schemas', bad, []);
}

// ---- the schema validator
{
  const s = tool('set_transform').input;
  eq('valid input', validate(s, { object: 'A', position: [1, 2, 3] }), []);
  eq('missing and mistyped', validate(s, { position: [1, 2] }), ['object is required', 'position must have exactly 3 items']);
  eq('unknown key', validate(s, { object: 'A', positon: [1, 2, 3] })[0].startsWith('positon is not a known property'), true);
  eq('enum', validate(s, { object: 'A', space: 'galaxy' }), ['space must be one of "local", "world"']);
  eq('numbers must be finite', validate(s, { object: 'A', scale: [1, NaN, 1] }), ['scale[1] must be a finite number']);
}

/** A project folder in memory with one scene holding a parent with a child, two cubes and a light. */
async function project(): Promise<MemoryFolder> {
  const p = newProject('Agents', 'starter');
  const io = new MemoryFolder();
  await writeProjectFolder(io, p);
  return io;
}

async function session(io?: MemoryFolder) {
  const s = new ProjectSession(io ?? (await project()));
  await s.sync();
  const entry = s.entry();
  const scene = (await s.scene(entry)).scene;
  return { s, entry, scene, host: s.host(entry, scene) };
}

// ---- objects are found by path, by sibling index and by id
{
  const { scene } = await session();
  const a = scene.add(new GameObject('Twin'));
  const b = scene.add(new GameObject('Twin'));
  const child = a.add(new GameObject('Arm'));
  eq('paths of same-named siblings', [objectRef(a), objectRef(b), objectRef(child)], ['Twin[0]', 'Twin[1]', 'Twin[0]/Arm']);
  check('found by path', findObject(scene, 'Twin[1]') === b && findObject(scene, 'Twin[0]/Arm') === child);
  check('found by id', findObject(scene, `#${b.id}`) === b);
  check('found by a unique name anywhere', findObject(scene, 'Arm') === child);
  const ambiguous = findObject(scene, 'Twin');
  check('an ambiguous name lists the paths', typeof ambiguous === 'string' && ambiguous.includes('Twin[0]') && ambiguous.includes('Twin[1]'), String(ambiguous));
  const slash = scene.add(new GameObject('A/B'));
  check('a name with a slash is referred to by id', objectRef(slash) === `#${slash.id}` && findObject(scene, objectRef(slash)) === slash);
  const missing = findObject(scene, 'Nope');
  check('a missing object says what there is', typeof missing === 'string' && missing.includes('Main Camera'), String(missing));
}

// ---- tools change the scene, and each call's changes undo and redo exactly
{
  const { scene, host } = await session();
  const before = JSON.stringify(serializeScene(scene));
  const calls: [string, Record<string, unknown>][] = [
    ['create_object', { name: 'Box', mesh: 'cube', position: [1, 2, 3], rotation: [0, 90, 0], color: [1, 0, 0, 1] }],
    ['create_object', { name: 'Lamp', parent: 'Box', position: [0, 1, 0] }],
    ['set_light', { object: 'Box/Lamp', type: 'spot', color: [1, 0.5, 0.2], castShadows: true }],
    ['set_material', { object: 'Cube', roughness: 0.1, metallic: 1, blend: 'alpha', baseColor: [0.2, 0.4, 0.6, 0.5] }],
    ['set_rigid_body', { object: 'Cube', type: 'dynamic', mass: 3 }],
    ['set_transform', { object: 'Cube', position: [0, 5, 0], scale: [2, 2, 2] }],
    ['set_transform', { object: 'Box/Lamp', lookAt: [0, 0, 0] }],
    ['update_object', { object: 'Box', name: 'Crate', active: false, castShadows: false }],
    ['update_object', { object: 'Cube', parent: 'Crate' }],
    ['duplicate_objects', { objects: ['Ground'], offset: [20, 0, 0] }],
    ['add_behaviour', { object: 'Crate', behaviour: 'Rotator', params: [{ name: 'speedY', value: 90 }] }],
    ['update_behaviour', { object: 'Crate', behaviour: 'Rotator', enabled: false, params: [{ name: 'speedX', value: 5 }] }],
    ['set_shape2d', { object: 'Sun', shape: 'path', points: [0, 0, 1, 0, 0, 1] }],
    ['set_text2d', { object: 'Main Camera', space: 'screen', text: 'Score: 0' }],
    ['set_audio_source', { object: 'Crate', clip: 'coin', loop: true }],
    ['set_scene_settings', { exposure: 1.4, sky: { mode: 'gradient', top: [0.1, 0.2, 0.6] }, post: { bloom: 0.3 }, gravity: [0, -5, 0] }],
    ['remove_component', { object: 'Ground', component: 'rigidBody' }],
    ['delete_objects', { objects: ['Ground (1)'] }],
  ];
  const changeSets = [];
  for (const [name, input] of calls) {
    const { output, changes } = await runTool(tool(name), input, host);
    check(`${name} runs`, !output.isError, output.text);
    changeSets.push(changes);
  }
  const crate = scene.findByName('Crate')!;
  const lamp = crate.find('Lamp')!;
  const cube = scene.findByName('Cube')!;
  check('created with mesh, material, transform', !!crate.mesh && crate.material!.baseColor[0] === 1 && crate.transform.position[2] === 3 && !crate.activeSelf);
  near('rotation from Euler degrees', quat.toEulerDeg(crate.transform.rotation), [0, 90, 0], 1e-4);
  check('a new spot light gets its range', lamp.light?.type === 'spot' && lamp.light.range === 15 && lamp.light.castShadows);
  near('lookAt aims -Z at the point', lamp.forward(), (() => {
    const p = lamp.worldPosition();
    const d = Math.hypot(...p);
    return [-p[0] / d, -p[1] / d, -p[2] / d];
  })(), 1e-4);
  check('material fields', cube.material!.roughness === 0.1 && cube.material!.blend === 'alpha');
  check('reparented keeping the world position', cube.parent === crate && Math.abs(cube.worldPosition()[1] - 5) < 1e-4);
  check('a behaviour with parameters', crate.behaviours[0]?.getParam('speedY') === 90 && crate.behaviours[0].getParam('speedX') === 5 && !crate.behaviours[0].enabled);
  check('scene settings', scene.exposure === 1.4 && scene.sky.top[2] === 0.6 && scene.post.bloom === 0.3 && scene.physics.gravity[1] === -5);
  check('the duplicate was named and deleted again', !scene.findByName('Ground (1)') && !scene.findByName('Ground')!.rigidBody);
  const after = JSON.stringify(serializeScene(scene));
  for (const c of [...changeSets].reverse()) c.undo();
  eq('undoing every call restores the scene exactly', JSON.stringify(serializeScene(scene)), before);
  for (const c of changeSets) c.redo();
  eq('redoing them gives the same scene again', JSON.stringify(serializeScene(scene)), after);
}

// ---- many objects in one call, and prefabs made of objects
{
  const io = await project();
  const { s, scene } = await session(io);
  const t = (name: string) => s.tools().find((x) => x.name === name)!;
  const call = (name: string, input: Record<string, unknown>) => s.call(t(name), input);
  await call('create_objects', { objects: [{ name: 'Level' }, { name: 'Wall', parent: 'Level', mesh: 'cube', color: [0.5, 0.1, 0.1, 1], scale: [2, 3, 2] }] });
  await call('set_rigid_body', { object: 'Level/Wall', type: 'static' });
  const walls = await call('create_objects', { objects: [1, 2, 3].map((i) => ({ name: 'Wall', parent: 'Level', copy: 'Level/Wall', position: [i * 2, 0, 0] })) });
  eq('copies get names of their own', JSON.parse(walls.text).created, ['Level/Wall (1)', 'Level/Wall (2)', 'Level/Wall (3)']);
  const last = scene.findByName('Wall (3)')!;
  check('a copy has the components and the size of its original, and its own place', last.rigidBody?.type === 'static' && last.material!.baseColor[0] === 0.5 && last.transform.scale[1] === 3 && last.transform.position[0] === 6);

  await call('create_objects', { objects: [{ name: 'Coin', mesh: 'cylinder', position: [1, 2, 3] }, { name: 'Glow', parent: 'Coin' }] });
  await call('add_behaviour', { object: 'Coin', behaviour: 'Rotator', params: [{ name: 'speedY', value: 45 }] });
  const index = scene.root.children.indexOf(scene.findByName('Coin')!);
  const made = await call('create_prefab', { object: 'Coin', name: 'Gold Coin' });
  const coin = scene.findByName('Coin')!;
  check('the object becomes an instance in its place', !made.isError && !!coin.prefab && !!coin.find('Glow') && coin.transform.position[2] === 3 && scene.root.children.indexOf(coin) === index, made.text);
  const placed = await call('create_objects', { objects: [{ name: 'Coin A', asset: 'Gold Coin', position: [5, 1, 0] }, { name: 'Coin B', asset: 'Gold Coin' }] });
  check('instances of it can be placed', !placed.isError && scene.findByName('Coin A')!.behaviours[0].getParam('speedY') === 45 && scene.findByName('Coin B')!.transform.position[1] === 2, placed.text);
  check('scripts can spawn it', !!scene.instantiate('Gold Coin'));
  check('a second prefab of that name gets a number', JSON.parse((await call('create_prefab', { object: 'Level/Wall', name: 'Gold Coin' })).text).path === 'Gold Coin 2.prefab');

  // The files alone bring it all back.
  const again = await session(io);
  check('the prefab and its instances are saved', again.s.loadWarnings.length === 0 && again.scene.findByName('Coin A')!.prefab === coin.prefab && again.scene.findByName('Wall (2)')!.rigidBody?.type === 'static', again.s.loadWarnings.join());

  const before = JSON.stringify(serializeScene(scene));
  const failed = await call('create_objects', { objects: [{ name: 'Fine' }, { name: 'Bad', copy: 'Nobody' }] });
  check('one bad object and none are made, saying which', !!failed.isError && /^objects\[1\] \(Bad\): .*"Nobody"/.test(failed.text) && JSON.stringify(serializeScene(scene)) === before, failed.text);
  const both = await call('create_objects', { objects: [{ name: 'Both', mesh: 'cube', copy: 'Coin' }] });
  check('one source per object', !!both.isError && both.text.includes('one of mesh, copy and asset'), both.text);

  const { changes } = await runTool(tool('create_prefab'), { object: 'Cube' }, s.host(s.entry(), scene));
  changes.undo();
  check('undo turns the object back', !scene.findByName('Cube')!.prefab && JSON.stringify(serializeScene(scene)) === before);
}

// ---- a change to one instance goes to all of them
{
  const io = await project();
  const { s, scene } = await session(io);
  const t = (name: string) => s.tools(projectTools(s, { check: async () => ({}) as never })).find((x) => x.name === name)!;
  const call = (name: string, input: Record<string, unknown>) => s.call(t(name), input);
  await call('create_objects', { objects: [{ name: 'Guard', mesh: 'cube', position: [1, 0, 0] }, { name: 'Head', parent: 'Guard', mesh: 'sphere' }] });
  await call('create_prefab', { object: 'Guard' });
  await call('create_objects', { objects: [{ name: 'Guard B', asset: 'Guard', position: [5, 0, 0] }, { name: 'Chief', asset: 'Guard', position: [9, 0, 0], scale: [3, 3, 3] }] });
  await call('set_material', { object: 'Chief', baseColor: [1, 0, 0, 1] });
  await call('create_scene', { name: 'Two' });
  const second = await call('create_objects', { scene: 'Two', objects: [{ name: 'Elsewhere', asset: 'Guard' }] });
  check('an instance in another scene', !second.isError, second.text);

  await call('set_transform', { object: 'Guard B', scale: [1.5, 1.5, 1.5] });
  await call('set_material', { object: 'Guard B', baseColor: [0, 0, 1, 1] });
  await call('create_objects', { objects: [{ name: 'Hat', parent: 'Guard B', mesh: 'cylinder' }] });
  await call('add_behaviour', { object: 'Guard B', behaviour: 'Rotator', params: [{ name: 'speedY', value: 45 }] });
  const before = JSON.stringify(serializeScene(scene));
  const applied = await call('apply_prefab', { object: 'Guard B/Head' });
  const get = (name: string, from = scene) => from.findByName(name)!;
  const kids = (o: GameObject) => o.children.map((c) => c.name);
  check('apply_prefab, from an object inside the instance', !applied.isError && JSON.parse(applied.text).instancesUpdated === 3, applied.text);
  eq('every instance has the added object once', ['Guard', 'Guard B', 'Chief'].map((n) => kids(get(n))), [['Head', 'Hat'], ['Head', 'Hat'], ['Head', 'Hat']]);
  eq('and the behaviour', ['Guard', 'Guard B', 'Chief'].map((n) => get(n).behaviours[0]?.getParam('speedY')), [45, 45, 45]);
  eq('places stay, and the size goes to those that had the prefab\'s', ['Guard', 'Guard B', 'Chief'].map((n) => [get(n).transform.position[0], get(n).transform.scale[0]]), [[1, 1.5], [5, 1.5], [9, 3]]);
  eq("an instance's own change stays", [get('Guard').material!.baseColor, get('Chief').material!.baseColor], [[0, 0, 1, 1], [1, 0, 0, 1]]);
  const spawned = scene.instantiate('Guard')!;
  eq('scripts spawn the new version, where and named as before', [spawned.name, spawned.transform.position[0], spawned.transform.scale[0], kids(spawned)], ['Guard', 1, 1.5, ['Head', 'Hat']]);
  scene.root.remove(spawned);
  eq('the applied instance has no changes left', Object.keys((serializeScene(scene).objects as { name: string }[]).find((o) => o.name === 'Guard B')!), ['prefab', 'name', 'position', 'rotation', 'scale']);

  const again = await session(io);
  eq('saved, in the other scene too', [kids(get('Chief', again.scene)), kids(get('Elsewhere', (await again.s.scene(again.s.entry('Two'))).scene))], [['Head', 'Hat'], ['Head', 'Hat']]);
  const live = await call('get_objects', { scene: 'Two', objects: ['Elsewhere/Hat'] });
  check('a loaded scene shows it at once', !live.isError, live.text);

  await call('set_material', { object: 'Guard', roughness: 0.3 });
  const file = () => new TextDecoder().decode(s.project.assets.find((a) => a.name === 'Guard')!.files[0].bytes);
  const [was, sceneWas] = [file(), JSON.stringify(serializeScene(scene))];
  const { changes } = await runTool(tool('apply_prefab'), { object: 'Guard' }, s.host(s.entry(), scene));
  const changed = file() !== was;
  changes.undo();
  check('undo puts the prefab and the instances back', changed && file() === was && JSON.stringify(serializeScene(scene)) === sceneWas && before !== sceneWas);

  await call('create_objects', { objects: [{ name: 'Room' }, { name: 'Sentry', parent: 'Room', asset: 'Guard' }] });
  await call('create_prefab', { object: 'Room' });
  const nested = await call('apply_prefab', { object: 'Room/Sentry' });
  check('an instance inside another is refused, saying which to apply', !!nested.isError && nested.text.includes('apply Room'), nested.text);
  await call('set_material', { object: 'Guard', metallic: 0.9 });
  const through = await call('apply_prefab', { object: 'Guard' });
  check('instances nested in other prefabs follow', !through.isError && get('Sentry').material!.metallic === 0.9, through.text);
}

// ---- mistakes change nothing and say what's wrong
{
  const { scene, host } = await session();
  const before = JSON.stringify(serializeScene(scene));
  const tries: [string, Record<string, unknown>, RegExp][] = [
    ['set_material', { object: 'Cube', roughness: 0.2, baseColorTexture: 'nope.png' }, /no image "nope.png"/],
    ['set_light', { object: 'Cube', intensity: -1 }, /intensity must be at least 0/],
    ['set_transform', { object: 'Nobody', position: [0, 0, 0] }, /no object "Nobody"/],
    ['update_object', { object: 'Ground', parent: 'Ground' }, /can't be moved under itself/],
    ['add_behaviour', { object: 'Cube', behaviour: 'Teleporter' }, /no script or built-in behaviour "Teleporter"/],
    ['add_behaviour', { object: 'Cube', behaviour: 'Rotator', params: [{ name: 'warp', value: 1 }] }, /no parameter "warp"/],
    ['set_shape2d', { object: 'Cube', points: [1, 2, 3] }, /even count/],
    ['create_object', { name: 'X', color: [1, 0, 0, 1] }, /color needs a mesh/],
    ['apply_prefab', { object: 'Cube' }, /isn't an instance of a prefab/],
    ['place_asset', { asset: 'Robot' }, /no model or prefab or sound "Robot"/],
  ];
  for (const [name, input, pattern] of tries) {
    const { output, changes } = await runTool(tool(name), input, host);
    check(`${name}: ${pattern.source}`, !!output.isError && pattern.test(output.text) && changes.empty, output.text);
  }
  eq('the scene is untouched', JSON.stringify(serializeScene(scene)), before);
}

// ---- a project session saves what tools change, and won't silently drop what didn't load
{
  const io = await project();
  const { s } = await session(io);
  const tools = s.tools();
  const t = (name: string) => tools.find((x) => x.name === name)!;
  const out = await s.call(t('create_object'), { name: 'Saved', mesh: 'sphere' });
  const saved = JSON.parse(new TextDecoder().decode(await io.read('scenes/Main.messier')));
  check('a change is saved to the scene file', !out.isError && saved.objects.some((o: { name: string }) => o.name === 'Saved'), out.text);
  const read = await s.call(t('get_objects'), { objects: ['Saved'] });
  check('reads leave the file alone', !read.isError && (await io.stat('scenes/Main.messier'))!.size === new TextEncoder().encode(sceneText(saved)).length);

  // Outside edits are picked up before the next call.
  saved.objects = saved.objects.filter((o: { name: string }) => o.name !== 'Cube');
  await io.write('scenes/Main.messier', sceneText(saved));
  const found = await s.call(t('find_objects'), { name: 'cube' });
  eq('a file changed outside is read again', JSON.parse(found.text).count, 0);

  // A scene using a script that's gone would lose it when saved: refused, unless forced.
  saved.objects[0].behaviours = [{ script: 'Gone', enabled: true, overrides: {} }];
  await io.write('scenes/Main.messier', sceneText(saved));
  const refused = await s.call(t('set_transform'), { object: 'Main Camera', position: [0, 4, 9] });
  check('saving over a missing script is refused', !!refused.isError && refused.text.includes('script "Gone"') && refused.text.includes('force'), refused.text);
  const forced = await s.call(t('set_transform'), { object: 'Main Camera', position: [0, 4, 9], force: true });
  check('force saves anyway', !forced.isError);
  eq('lostReferences counts what went missing', lostReferences({ a: [{ primitive: 'cube', args: [1] }, { primitive: 'cube', args: [1] }] }, { a: [{ primitive: 'cube', args: [1] }] }), ['primitive cube(1)']);

  // Scripts: a script that doesn't compile isn't written; deleting one removes its uses from every scene.
  const src = (body: string) => `import { Script } from 'messier';\nexport default class Mover extends Script {\n  speed = 1;\n${body}\n}\n`;
  const broken = await s.call(t('write_script'), { name: 'Mover', source: src('  update(dt: number) { this.object.transform.position[0] += ; }') });
  check("a script that doesn't compile isn't written", !!broken.isError && !(await io.stat('scripts/Mover.ts')), broken.text);
  const ok = await s.call(t('write_script'), { name: 'Mover', source: src('  update(dt: number) { this.object.transform.position[0] += this.speed * dt; }') });
  check('a script that compiles is written', !ok.isError && !!(await io.stat('scripts/Mover.ts')), ok.text);
  await s.call(t('add_behaviour'), { object: 'Ground', behaviour: 'Mover', params: [{ name: 'speed', value: 4 }] });
  const second = await s.call(projectTools(s, { check: async () => ({}) as never }).find((x) => x.name === 'create_scene')!, { name: 'Second' });
  check('create_scene', !second.isError && !!(await io.stat('scenes/Second.messier')), second.text);
  const usesMover = JSON.parse(new TextDecoder().decode(await io.read('scenes/Main.messier')));
  check('the behaviour is saved with its override', JSON.stringify(usesMover).includes('"speed":4'));
  const del = await s.call(t('delete_script'), { name: 'Mover' });
  const cleaned = new TextDecoder().decode(await io.read('scenes/Main.messier'));
  check('delete_script removes the file and its uses', !del.isError && !(await io.stat('scripts/Mover.ts')) && !cleaned.includes('Mover'), del.text);
}

// ---- headless runs: input, seeded randomness, script errors, scene loads
{
  const io = await project();
  const { s } = await session(io);
  const tools = s.tools();
  const t = (name: string) => tools.find((x) => x.name === name)!;
  const script = `import { Script, input, sceneManager } from 'messier';
export default class Player extends Script {
  speed = 2;
  update(dt: number) {
    if (input.isDown('KeyD')) this.object.transform.position[0] += this.speed * dt;
    if (input.pressed('Space')) console.log('jump', Math.random().toFixed(6));
    if (input.pressed('KeyX')) throw new Error('boom');
    if (input.pressed('KeyL')) void sceneManager.loadScene('Level');
  }
}
`;
  check('player script written', !(await s.call(t('write_script'), { name: 'Player', source: script })).isError);
  await s.call(t('add_behaviour'), { object: 'Cube', behaviour: 'Player' });
  const level = newProject('x', 'empty').scenes[0].data;
  await io.write('scenes/Level.messier', sceneText(level));
  await s.sync();
  const entry = s.entry('Main');
  const source = { resources: s.resources, scripts: s.scripts, buildScenes: () => s.project.buildScenes() };
  const input = [
    { time: 0, down: ['KeyD'] },
    { time: 1, up: ['KeyD'], down: ['Space'] },
    { frame: 61, up: ['Space'] },
  ];
  const a = await runScene(source, entry, { seconds: 2, input, watch: ['Cube'] });
  a.scene.setRunning(false);
  near('holding D for a second moves the player 2 m', a.report.objects[0].position as number[], [2, 0.5, 0], 0.05);
  const b = await runScene(source, entry, { seconds: 2, input, watch: ['Cube'] });
  b.scene.setRunning(false);
  check('a run logs', a.report.log.length === 1 && a.report.log[0].message.startsWith('jump '), JSON.stringify(a.report.log));
  eq('runs repeat exactly (seeded Math.random)', b.report.log, a.report.log);
  const c = await runScene(source, entry, { seconds: 2, input, watch: ['Cube'], seed: 7 });
  c.scene.setRunning(false);
  check('another seed, other numbers', c.report.log[0].message !== a.report.log[0].message);
  const err = await runScene(source, entry, { seconds: 0.5, input: [{ time: 0.1, down: ['KeyX'] }] });
  err.scene.setRunning(false);
  check('script errors are reported with the script and object', err.report.errors.length === 1 && err.report.errors[0].script === 'Player' && err.report.errors[0].object === 'Cube' && /boom/.test(err.report.errors[0].message), JSON.stringify(err.report.errors));
  const load = await runScene(source, entry, { seconds: 0.5, input: [{ time: 0.1, down: ['KeyL'] }] });
  load.scene.setRunning(false);
  eq('scripts load other scenes of the build', load.report.sceneLoads, ['Level']);
  check('the run left Math.random and the console alone', Math.random !== undefined && console.log.name !== '');
  const tooled = await s.call(t('get_scene'), { scene: 'Level' });
  check('scene tools take a scene name', !tooled.isError && JSON.parse(tooled.text).scene === 'Level');
}

// ---- input actions: the tools keep them in project.json; runs read them, with a scripted gamepad and touches
{
  const io = await project();
  const { s } = await session(io);
  const tools = s.tools(projectTools(s, { check: async () => ({}) as never }));
  const t = (name: string) => tools.find((x) => x.name === name)!;
  const manifest = async () => JSON.parse(new TextDecoder().decode(await io.read('project.json')));

  const listed = JSON.parse((await s.call(t('get_input_actions'), {})).text) as { actions: { name: string; builtIn?: boolean }[] };
  eq('get_input_actions: the built-in ones', listed.actions.map((a) => `${a.name}${a.builtIn ? '*' : ''}`), ['horizontal*', 'vertical*', 'move*']);
  check('a new project has no "input" in project.json', !('input' in (await manifest())));
  const jump = await s.call(t('set_input_action'), { name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth', 'Space'] });
  check('set_input_action adds one', !jump.isError && JSON.parse(jump.text).created === true, jump.text);
  eq('saved to project.json, without repeats', (await manifest()).input, { actions: [{ name: 'jump', type: 'button', controls: ['Space', 'GamepadSouth'] }] });
  const wrongSlot = await s.call(t('set_input_action'), { name: 'steer', type: 'axis', controls: ['KeyA'] });
  check('lists must fit the type', !!wrongSlot.isError && wrongSlot.text.includes('takes negative, positive, not controls'), wrongSlot.text);
  const unknown = await s.call(t('set_input_action'), { name: 'fire', type: 'button', controls: ['Spacebar'] });
  check('unknown controls are refused', !!unknown.isError && unknown.text.includes('"Spacebar"'), unknown.text);
  const asCode = await s.call(t('set_input_action'), { name: 'KeyW', type: 'button', controls: ['KeyW'] });
  check("a control's code can't be an action's name", !!asCode.isError, asCode.text);
  eq('mistakes leave project.json alone', (await manifest()).input.actions.length, 1);
  const redefined = await s.call(t('set_input_action'), { name: 'horizontal', type: 'axis', negative: ['KeyJ'], positive: ['KeyL'] });
  check('a built-in one can be redefined', !redefined.isError && JSON.parse(redefined.text).builtIn === true, redefined.text);
  eq('and is saved after the others', (await manifest()).input.actions.map((a: { name: string }) => a.name), ['jump', 'horizontal']);
  const shown = JSON.parse((await s.call(t('get_input_actions'), {})).text).actions[0];
  check('get_input_actions marks it redefined', shown.redefined === true && shown.negative[0] === 'KeyJ', JSON.stringify(shown));
  const reset = await s.call(t('remove_input_action'), { name: 'horizontal' });
  check('removing a built-in one puts its defaults back', !reset.isError && reset.text.includes('default'), reset.text);
  const none = await s.call(t('remove_input_action'), { name: 'vertical' });
  check('nothing to remove from an unchanged built-in one', !!none.isError, none.text);
  const missing = await s.call(t('remove_input_action'), { name: 'dash' });
  check('or a missing one', !!missing.isError && missing.text.includes('"dash"'), missing.text);
  eq('project.json keeps only what differs', (await manifest()).input.actions.map((a: { name: string }) => a.name), ['jump']);
  check('get_project lists the actions', JSON.stringify(await s.describe()).includes('jump (button)'));

  // project.json edited outside is read again before the next call.
  const m = await manifest();
  m.input.actions.push({ name: 'dash', type: 'button', controls: ['ShiftLeft'] });
  await io.write('project.json', JSON.stringify(m, null, 2));
  const after = JSON.parse((await s.call(t('get_input_actions'), {})).text).actions.map((a: { name: string }) => a.name);
  check('an action added outside shows up', after.includes('dash'), after.join());

  // Mixer buses: the tools keep them in project.json; an Audio Source names its bus.
  eq('no buses yet', JSON.parse((await s.call(t('get_audio_buses'), {})).text).buses, []);
  const music = await s.call(t('set_audio_bus'), { name: 'music', volume: 0.6, lowpass: 1500 });
  check('set_audio_bus sets one up', !music.isError && JSON.parse(music.text).created === true, music.text);
  eq('saved to project.json', (await manifest()).audio, { buses: [{ name: 'music', volume: 0.6, muted: false, lowpass: 1500 }] });
  await s.call(t('set_audio_bus'), { name: 'music', muted: true });
  eq('changing one keeps what it was not given', (await manifest()).audio.buses[0], { name: 'music', volume: 0.6, muted: true, lowpass: 1500 });
  check('a bus needs a name', !!(await s.call(t('set_audio_bus'), { name: ' ' })).isError);
  await s.call(t('create_object'), { name: 'Speaker' });
  const speaker = await s.call(t('set_audio_source'), { object: 'Speaker', bus: 'music' });
  check('set_audio_source takes a bus', !speaker.isError, speaker.text);
  const described = JSON.parse((await s.call(t('get_objects'), { objects: ['Speaker'] })).text);
  check('and get_objects shows it', JSON.stringify(described).includes('"bus":"music"'), JSON.stringify(described));
  const removedBus = await s.call(t('remove_audio_bus'), { name: 'music' });
  check('remove_audio_bus', !removedBus.isError && !('audio' in (await manifest())), removedBus.text);
  check('removing one that is not there fails', !!(await s.call(t('remove_audio_bus'), { name: 'music' })).isError);

  // A script reads actions, touches and an analog trigger; a run plays them with a scripted gamepad.
  const script = `import { Script, input } from 'messier';
export default class Pad extends Script {
  update(dt: number) {
    const [x, y] = input.vector('move');
    this.object.transform.position[0] += x * 2 * dt;
    this.object.transform.position[2] -= y * 2 * dt;
    if (input.pressed('jump')) console.log('jump', input.gamepads.length, input.gamepad()?.id);
    for (const t of input.touches) if (t.began) console.log('touch', t.id, t.position.join(','));
    if (input.value('GamepadRightTrigger') > 0.7) console.log('trigger');
  }
}
`;
  check('a script reading actions compiles', !(await s.call(t('write_script'), { name: 'Pad', source: script })).isError);
  await s.call(t('add_behaviour'), { object: 'Cube', behaviour: 'Pad' });
  const steps = [
    { time: 0, sticks: { left: [1, 0] } },
    { time: 1, sticks: { left: [0, 0] }, down: ['GamepadSouth'] },
    { frame: 62, up: ['GamepadSouth'], touches: [{ id: 4, x: 30, y: 40, phase: 'start' }] },
    { frame: 63, touches: [{ id: 4, phase: 'end' }], triggers: { right: 0.9 } },
    { frame: 64, triggers: { right: 0 }, down: ['GamepadLeftStickUp', 'Spacebar'] },
  ];
  const ran = await s.call(t('run_scene'), { seconds: 1.5, input: steps, watch: ['Cube'] });
  const report = JSON.parse(ran.text);
  near('a full stick to the right moves it 2 m in a second; the stick pushed up, 26 frames forward', report.objects[0].position, [2, 0.5, -2 * 26 / 60], 0.01);
  eq('the gamepad presses the jump action, the finger and the trigger come through once', report.log.map((l: { message: string }) => l.message), [
    'jump 1 Scripted gamepad (messier run)',
    'touch 4 30,40',
    'trigger',
  ]);
  check('unknown codes are pressed but reported', JSON.stringify(report.warnings ?? []).includes('Spacebar'), JSON.stringify(report.warnings));
  // A UI button in the run's 1280 × 720 view, clicked at its middle: the script hears it, the game's click doesn't happen.
  const ui = `import { Button, Script, input } from 'messier';
export default class Clicky extends Script {
  start() {
    this.object.getComponent(Button)?.clicked.connect(() => console.log('clicked'));
  }
  update() {
    if (input.pressed('MouseLeft')) console.log('game click');
  }
}
`;
  check('a script listening to a button compiles', !(await s.call(t('write_script'), { name: 'Clicky', source: ui })).isError);
  const created = await s.call(t('create_object'), { name: 'Ok' });
  check('an object for the button', !created.isError, created.text);
  check('set_button adds one', !(await s.call(t('set_button'), { object: 'Ok', text: 'OK' })).isError);
  await s.call(t('add_behaviour'), { object: 'Ok', behaviour: 'Clicky' });
  const clicked = await s.call(t('run_scene'), {
    seconds: 0.2,
    input: [
      { frame: 1, mouse: { x: 640, y: 360 }, down: ['MouseLeft'] },
      { frame: 3, up: ['MouseLeft'] },
      { frame: 5, mouse: { x: 100, y: 100 }, down: ['MouseLeft'] },
      { frame: 6, up: ['MouseLeft'] },
    ],
  });
  eq('a scripted click on the button reaches its script, one elsewhere the game', JSON.parse(clicked.text).log.map((l: { message: string }) => l.message), ['clicked', 'game click']);

  // Streaming: a SceneStreamer in Main brings Chunk in while the camera is near; its objects' scripts start.
  check('a chunk scene', !(await s.call(t('create_scene'), { name: 'Chunk', template: 'empty' })).isError);
  const probe = `import { Script } from 'messier';
export default class ChunkProbe extends Script {
  start() {
    console.log('chunk in', this.object.name, this.object.parent?.name);
  }
}
`;
  check('its probe compiles', !(await s.call(t('write_script'), { name: 'ChunkProbe', source: probe })).isError);
  await s.call(t('create_object'), { scene: 'Chunk', name: 'Rock' });
  await s.call(t('add_behaviour'), { scene: 'Chunk', object: 'Rock', behaviour: 'ChunkProbe' });
  await s.call(t('create_object'), { name: 'Zone' });
  const streamerSet = await s.call(t('set_scene_streamer'), { object: 'Zone', sceneName: 'Chunk', radius: 100 });
  check('set_scene_streamer', !streamerSet.isError, streamerSet.text);
  const streamed = JSON.parse((await s.call(t('run_scene'), { seconds: 0.2 })).text);
  check('a run streams the chunk in near the camera, under a root named after it', streamed.log.some((l: { message: string }) => l.message === 'chunk in Rock Chunk'), JSON.stringify(streamed.log));
  await s.call(t('remove_component'), { object: 'Zone', component: 'sceneStreamer' });

  const plain = await s.call(t('run_scene'), { seconds: 0.1 });
  check('a run without gamepad steps has no gamepad', !JSON.parse(plain.text).log?.length && !(await s.call(t('run_scene'), { seconds: 0.1, input: [{ frame: 0, down: ['Space'] }] })).text.includes('Scripted'));

  // A run starts with the save data it's given and reports what's saved at the end; a script's timers and tweens run.
  const saver = `import { Script, save } from 'messier';

export default class Saver extends Script {
  start() {
    save.set('runs', save.get('runs', 0) + 1);
    this.tween(this.transform, { position: [0, 2, 0] }, 0.2, { ease: 'linear' });
    this.after(0.1, () => console.log('after ' + save.get('runs', 0)));
  }
}
`;
  check('a script using save data, a timer and a tween compiles', !(await s.call(t('write_script'), { name: 'Saver', source: saver })).isError);
  await s.call(t('create_object'), { name: 'Saved' });
  await s.call(t('add_behaviour'), { object: 'Saved', behaviour: 'Saver' });
  const saved = JSON.parse((await s.call(t('run_scene'), { seconds: 0.5, save: '{"runs": 41}', watch: ['Saved'] })).text);
  eq('the save data it was given, and what it holds at the end', saved.save, { runs: 42 });
  check('the timer fired and the tween moved the object', saved.log.some((l: { message: string }) => l.message === 'after 42') && Math.abs(saved.objects[0].position[1] - 2) < 1e-6, JSON.stringify(saved));
  const badSave = await s.call(t('run_scene'), { seconds: 0.1, save: '[1, 2]' });
  check('save must be a JSON object', !!badSave.isError && badSave.text.startsWith('save must be'), badSave.text);
  eq('runs don\'t share save data', JSON.parse((await s.call(t('run_scene'), { seconds: 0.1 })).text).save, { runs: 1 });
  await s.call(t('delete_objects'), { objects: ['Saved'] });
}

// ---- navigation: a surface baked by the tools, paths found over it, an agent walking it in a run
{
  const io = await project();
  const { s } = await session(io);
  const tools = s.tools(projectTools(s, { check: async () => ({}) as never }));
  const t = (name: string) => tools.find((x) => x.name === name)!;
  check('without a surface, bake_nav_mesh says so', !!(await s.call(t('bake_nav_mesh'), {})).isError);
  await s.call(t('create_object'), { name: 'Ground', mesh: 'plane', scale: [2, 1, 2] });
  await s.call(t('create_object'), { name: 'Wall', mesh: 'cube', position: [-2, 1, 0], scale: [16, 2, 0.4] });
  await s.call(t('create_object'), { name: 'Navigation' });
  const added = await s.call(t('set_nav_mesh_surface'), { object: 'Navigation', agentRadius: 0.3 });
  check('set_nav_mesh_surface', !added.isError, added.text);
  const baked = JSON.parse((await s.call(t('bake_nav_mesh'), {})).text);
  const surface = baked.surfaces[0];
  check('bake_nav_mesh reports the walkable area', surface.object === 'Navigation' && surface.area > 300 && surface.islands === 1, JSON.stringify(baked));
  const path = JSON.parse((await s.call(t('find_path'), { from: [-4, 0, -5], to: [-4, 0, 5] })).text);
  check('find_path goes round the wall', path.found && !path.partial && path.length > 14 && path.points.some((p: number[]) => p[0] > 6), JSON.stringify(path));
  const off = JSON.parse((await s.call(t('find_path'), { from: [-4, 0, -5], to: [-4, 20, 5] })).text);
  check('a point off the navmesh is said to be', !off.found && off.reason.startsWith('to not within') && Array.isArray(off.nearestTo), JSON.stringify(off));
  check('another agent type has no surface', !!(await s.call(t('find_path'), { from: [0, 0, 0], to: [1, 0, 1], agentType: 'big' })).isError);

  const guard = `import { Script, NavMeshAgent } from 'messier';

export default class Guard extends Script {
  start() {
    const agent = this.object.getComponent(NavMeshAgent)!;
    agent.arrived.connect(() => console.log('arrived'), this);
    agent.setDestination([-4, 0, 5]);
  }
}
`;
  check('a script steering an agent compiles', !(await s.call(t('write_script'), { name: 'Guard', source: guard })).isError);
  await s.call(t('create_object'), { name: 'Walker', position: [-4, 0, -5] });
  check('set_nav_mesh_agent', !(await s.call(t('set_nav_mesh_agent'), { object: 'Walker', speed: 5 })).isError);
  await s.call(t('add_behaviour'), { object: 'Walker', behaviour: 'Guard' });
  const ran = JSON.parse((await s.call(t('run_scene'), { seconds: 9, watch: ['Walker'] })).text);
  const walker = ran.objects[0];
  check('in a run, the agent walks round the wall to its destination', Math.hypot(walker.position[0] + 4, walker.position[2] - 5) < 0.2 && ran.log.some((l: { message: string }) => l.message === 'arrived'), JSON.stringify(ran));
  const tags = JSON.parse((await s.call(t('find_objects'), { component: 'navMeshAgent' })).text);
  check('find_objects by navigation component', JSON.stringify(tags).includes('Walker'), JSON.stringify(tags));
}

// ---- the MCP server: handshake, tool list, calls, errors
{
  const io = await project();
  const s = new ProjectSession(io);
  const server = new McpServer(s, s.tools(projectTools(s, { check: async () => ({ ok: true }) as never })), { name: 'messier', version: '9.9.9' });
  const ask = async (msg: unknown) => JSON.parse((await server.handleLine(JSON.stringify(msg)))!);
  const init = await ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  check('initialize agrees on the version asked for', init.result.protocolVersion === '2025-03-26' && init.result.capabilities.tools && init.result.serverInfo.version === '9.9.9');
  const newer = await ask({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  eq('an unknown version gets the newest', newer.result.protocolVersion, MCP_VERSIONS[0]);
  eq('notifications get no answer', await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), null);
  const list = await ask({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const names = list.result.tools.map((x: { name: string }) => x.name);
  check('tools/list has scene and project tools', names.includes('set_material') && names.includes('run_scene') && names.includes('get_project'));
  const setMat = list.result.tools.find((x: { name: string }) => x.name === 'set_material');
  check('scene tools take a scene and force', 'scene' in setMat.inputSchema.properties && 'force' in setMat.inputSchema.properties && setMat.annotations.readOnlyHint === false);
  const runSchema = list.result.tools.find((x: { name: string }) => x.name === 'run_scene').inputSchema;
  const projectSchema = list.result.tools.find((x: { name: string }) => x.name === 'get_project').inputSchema;
  check('project tools that play a scene take one too; project-wide ones none', 'scene' in runSchema.properties && !('force' in runSchema.properties) && !('scene' in projectSchema.properties));
  const call = await ask({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_project', arguments: {} } });
  check('tools/call returns text content', call.result.isError === false && JSON.parse(call.result.content[0].text).name === 'Agents');
  const toolErr = await ask({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'set_transform', arguments: { object: 'Nope', position: [0, 0, 0] } } });
  check('a failing tool is a result with isError', toolErr.result.isError === true && !toolErr.error);
  eq('an unknown tool is a protocol error', (await ask({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'fly' } })).error.code, -32602);
  eq('an unknown method', (await ask({ jsonrpc: '2.0', id: 7, method: 'prompts/list' })).error.code, -32601);
  eq('bad JSON', JSON.parse((await server.handleLine('{nope'))!).error.code, -32700);
  const batch = await server.handle([{ jsonrpc: '2.0', id: 8, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }]);
  eq('a batch answers its requests', batch, [{ jsonrpc: '2.0', id: 8, result: {} }]);
}

// ---- PNG: what the encoder writes decodes back; other color types, bit depths and interlacing decode
{
  const w = 7, h = 5;
  const px = new Uint8Array(w * h * 4).map((_, i) => (i * 37 + (i >> 2) * 11) & 255);
  const back = await decodePNG(await encodePNG(w, h, px));
  check('PNG round trip', back.width === w && back.height === h && back.data.every((v, i) => v === px[i]));
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, 'latin1');
    let c = 0xffffffff;
    for (const b of [...head.subarray(4), ...data]) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
    return Buffer.concat([head, data, crc]);
  };
  const png = (width: number, height: number, depth: number, colorType: number, rows: number[][], extra: Buffer[] = [], interlace = 0) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = depth;
    ihdr[9] = colorType;
    ihdr[12] = interlace;
    const raw = Buffer.from(rows.flatMap((r) => [0, ...r]));
    return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), ...extra, chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  };
  // 2-bit palette with transparency: pixels 0, 1, 2, 3.
  const pal = await decodePNG(png(4, 1, 2, 3, [[0b00011011]], [chunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 9, 9, 9])), chunk('tRNS', Buffer.from([255, 128]))]));
  eq('palette', [...pal.data], [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 9, 9, 9, 255]);
  const gray16 = await decodePNG(png(2, 1, 16, 4, [[0x12, 0x34, 0xff, 0xff, 0xab, 0xcd, 0x00, 0x00]]));
  eq('16-bit gray with alpha', [...gray16.data], [0x12, 0x12, 0x12, 255, 0xab, 0xab, 0xab, 0]);
  const gray1 = await decodePNG(png(3, 1, 1, 0, [[0b10100000]]));
  eq('1-bit gray', [...gray1.data], [255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
  // Adam7 on a 2 × 2 RGB image: pass 1 holds (0,0), pass 6 (1,0), pass 7 row 1 (0,1) and (1,1).
  const inter = await decodePNG(png(2, 2, 8, 2, [[1, 2, 3], [4, 5, 6], [7, 8, 9, 10, 11, 12]], [], 1));
  eq('interlaced', [...inter.data], [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
}

// The starter scene is what `messier new` writes: a camera that sees the cube.
{
  const data = templateScene('starter');
  check('the starter scene has a camera, a sun, a ground and a cube', ['Main Camera', 'Sun', 'Ground', 'Cube'].every((n) => data.objects.some((o) => 'name' in o && o.name === n)));
  const p = new Project();
  check('a new project has one scene', newProject('N').scenes.length === 1 && p.scenes.length === 0);
}
