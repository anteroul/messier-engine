import { readFileSync } from 'node:fs';
import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { mat4, quat, vec3, type Quat, type Vec3 } from '@root/src/engine/math.ts';
import { AnimationClip, sampleChannel, type AnimationChannel } from '@root/src/engine/animation.ts';
import { Animator } from '@root/src/engine/animator.ts';
import { MAX_INFLUENCES, SkinPalettes, relativePath, resolvePath } from '@root/src/engine/skin.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';
import { Material } from '@root/src/engine/material.ts';
import { Camera } from '@root/src/engine/camera.ts';
import { DrawList, OBJECT_FLOATS } from '@root/src/engine/batching.ts';
import { loadModelAsset } from '@root/src/engine/loaders/index.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { meshVariantKey } from '@root/src/engine/pipelines.ts';

// Skins and keyframe animation without a GPU: sampling, the Animator's playback, the glTF loader's skins and clips,
// joint palettes and posed bounds, copies and saved scenes.

const tentacle = readFileSync(`${process.env.PROJECT_ROOT}/public/models/tentacle.glb`);
const noFiles = async (uri: string): Promise<ArrayBuffer> => {
  throw new Error(`unexpected companion file ${uri}`);
};
const loadTentacle = () => loadModelAsset('tentacle.glb', tentacle.buffer.slice(tentacle.byteOffset, tentacle.byteOffset + tentacle.byteLength) as ArrayBuffer, noFiles, 'tentacle');

const channel = (property: AnimationChannel['property'], interpolation: AnimationChannel['interpolation'], times: number[], values: number[]): AnimationChannel => ({
  path: '',
  property,
  interpolation,
  times: new Float32Array(times),
  values: new Float32Array(values),
});
const rotZ = (deg: number): Quat => quat.fromAxisAngle([0, 0, 1], (deg * Math.PI) / 180);
const sameRotation = (a: Readonly<Quat>, b: Readonly<Quat>) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) > 1 - 1e-5;

// ---- slerp
{
  const a = rotZ(0), b = rotZ(90);
  near('slerp starts at a', quat.slerp(a, b, 0), a);
  near('and ends at b', quat.slerp(a, b, 1), b);
  near('halfway is 45°', quat.slerp(a, b, 0.5), rotZ(45));
  const flipped: Quat = [-b[0], -b[1], -b[2], -b[3]];
  check('it takes the shorter way when b is negated', sameRotation(quat.slerp(a, flipped, 0.5), rotZ(45)));
  near('nearly equal rotations still give unit quaternions', Math.hypot(...quat.slerp(rotZ(10), rotZ(10.001), 0.3)), 1);
}

// ---- sampling keys
{
  const pos = channel('position', 'linear', [0, 1, 3], [0, 0, 0, 2, 4, 6, 2, 4, 10]);
  near('linear: between keys', sampleChannel(pos, 0.5).slice(0, 3), [1, 2, 3]);
  near('linear: the second interval', sampleChannel(pos, 2).slice(0, 3), [2, 4, 8]);
  near('clamped before the first key', sampleChannel(pos, -1).slice(0, 3), [0, 0, 0]);
  near('and after the last', sampleChannel(pos, 9).slice(0, 3), [2, 4, 10]);
  const step = channel('scale', 'step', [0, 1], [1, 1, 1, 3, 3, 3]);
  near('step holds the earlier key', sampleChannel(step, 0.99).slice(0, 3), [1, 1, 1]);
  near('until the next one', sampleChannel(step, 1).slice(0, 3), [3, 3, 3]);
  const rot = channel('rotation', 'linear', [0, 2], [...rotZ(0), ...rotZ(120)]);
  check('linear rotations are slerped', sameRotation(sampleChannel(rot, 0.5) as Quat, rotZ(30)));
  // Cubic: [in-tangent, value, out-tangent] per key. Zero tangents ease in and out; the middle is the average.
  const cubic = channel('position', 'cubic', [0, 2], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0]);
  near('cubic with flat tangents: halfway', sampleChannel(cubic, 1)[0], 2);
  near('eases in (slower than linear at a quarter)', sampleChannel(cubic, 0.5)[0], 0.625);
  // A tangent of 4 units/s at both keys over 2 s is the straight line through them: linear motion.
  const straight = channel('position', 'cubic', [0, 2], [0, 0, 0, 0, 0, 0, 2, 0, 0, 2, 0, 0, 4, 0, 0, 0, 0, 0]);
  near('cubic tangents are per second', sampleChannel(straight, 0.5)[0], 1);
}

// ---- the Animator plays clips while the scene runs
{
  const scene = new Scene();
  const root = scene.add(new GameObject('Rig'));
  const arm = root.add(new GameObject('Arm'));
  const move = new AnimationClip('Move', [{ ...channel('position', 'linear', [0, 1], [0, 0, 0, 10, 0, 0]), path: 'Arm' }]);
  const lift = new AnimationClip('Lift', [{ ...channel('position', 'linear', [0, 2], [0, 0, 0, 0, 4, 0]), path: 'Arm' }]);
  eq('a clip lasts until its last key', [move.duration, lift.duration], [1, 2]);
  const animator = root.addComponent(Animator, { clips: [move, lift], clip: 'Lift' });
  scene.update(0.25, 0, false);
  eq('nothing moves while the scene isn\'t running', arm.transform.position, [0, 0, 0]);
  scene.update(0.25, 0, true);
  eq('playOnStart plays `clip` from its start', [animator.current?.name, animator.isPlaying, animator.time], ['Lift', true, 0]);
  scene.update(0.5, 0, true);
  near('then advances with time', arm.transform.position, [0, 1, 0]);
  animator.speed = 2;
  scene.update(0.5, 0, true);
  near('speed scales it', arm.transform.position, [0, 3, 0]);
  scene.update(0.5, 0, true);
  near('loops past the end', [animator.time, arm.transform.position[1]], [0.5, 1]);
  eq('play() of a missing clip changes nothing', [animator.play('Nope'), animator.current?.name], [false, 'Lift']);
  animator.speed = 1;
  animator.loop = false;
  animator.play('Move', 0.5);
  scene.update(0.25, 0, true);
  near('play(name, time) starts there', arm.transform.position, [7.5, 0, 0]);
  scene.update(1, 0, true);
  eq('without loop it holds the last pose and stops', [arm.transform.position, animator.isPlaying], [[10, 0, 0], false]);
  arm.transform.position = [1, 2, 3];
  scene.update(1, 0, true);
  eq('a stopped animator leaves the objects alone', arm.transform.position, [1, 2, 3]);
  animator.speed = -1;
  animator.play('Move', 1);
  scene.update(0.5, 0, true);
  near('negative speed plays backwards', arm.transform.position, [5, 0, 0]);
  scene.update(1, 0, true);
  eq('down to the start', [arm.transform.position, animator.isPlaying], [[0, 0, 0], false]);

  // Copies play on their own objects.
  animator.speed = 1;
  animator.loop = true;
  const copy = GameObject.instantiate(root);
  const copyAnimator = copy.getComponent(Animator)!;
  eq('a copy shares the clips', copyAnimator.clips[0] === move, true);
  // Its playOnStart starts its clip first.
  scene.update(0, 0, true);
  copyAnimator.play('Move', 0);
  scene.update(0.5, 0, true);
  near('and moves its own arm', [copy.find('Arm')!.transform.position[0], arm.transform.position[0]], [5, 0]);

  // Reactivation plays it again from the start.
  root.visible = false;
  scene.update(0.1, 0, true);
  root.visible = true;
  animator.clip = 'Move';
  animator.play('Lift', 1.5);
  scene.update(0.1, 0, true);
  eq('playOnStart again when it becomes live', [animator.current?.name, animator.time], ['Move', 0]);
}

// ---- paths
{
  const a = new GameObject('A');
  const b = a.add(new GameObject('B'));
  const c = b.add(new GameObject('C'));
  const d = a.add(new GameObject('D'));
  eq('relative paths go up and down', [relativePath(a, c), relativePath(c, d), relativePath(c, c), relativePath(c, a)], ['B/C', '../../D', '', '../..']);
  eq('and resolve back', [resolvePath(a, 'B/C') === c, resolvePath(c, '../../D') === d, resolvePath(c, '') === c, resolvePath(a, 'B/X')], [true, true, true, null]);
  eq('no path between separate hierarchies', relativePath(a, new GameObject('E')), null);
}

// ---- the glTF loader: skins and clips
const loaded = await loadTentacle();
{
  const model = loaded.model;
  const body = model.find('Body')!;
  const skin = body.mesh?.skin;
  eq('the model root is the scene\'s root node', model.name, 'Tentacle');
  eq('the skinned mesh has its joints', skin?.joints, ['../Armature/Bone0', '../Armature/Bone0/Bone1', '../Armature/Bone0/Bone1/Bone2', '../Armature/Bone0/Bone1/Bone2/Bone3']);
  const renderer = body.getComponent(MeshRenderer)!;
  eq('which resolve to the bones', renderer.joints.map((t) => t?.gameObject.name), ['Bone0', 'Bone1', 'Bone2', 'Bone3']);
  const weights = skin!.jointWeights;
  let sums = true;
  for (let v = 0; v < weights.length; v += MAX_INFLUENCES) sums &&= Math.abs(weights[v] + weights[v + 1] + weights[v + 2] + weights[v + 3] - 1) < 1e-5;
  check('every vertex\'s weights sum to 1', sums);
  eq('the vertex data is 24 bytes a vertex', skin!.vertexData().byteLength, body.mesh!.vertexCount * 24);
  const animator = model.getComponent(Animator)!;
  eq('the root gets an Animator with every clip', animator.clips.map((c) => `${c.name}:${c.duration}`), ['Sway:2', 'Curl:2', 'Pulse:1']);
  eq('first clip plays on start', [animator.clip, animator.playOnStart], ['Sway', true]);
  eq('interpolations come through', animator.clips.map((c) => c.channels[0].interpolation), ['linear', 'cubic', 'step']);
  eq('clips are tagged as the asset\'s animations', loaded.model.getComponent(Animator)!.clips.map((c) => c.ref), [
    { asset: 'tentacle', index: 0 }, { asset: 'tentacle', index: 1 }, { asset: 'tentacle', index: 2 },
  ]);
  eq('skinned pipelines are their own variant', [
    meshVariantKey('main', new Material(), body.mesh, { colorFormats: ['rgba16float'], depthFormat: 'depth32float', sampleCount: 4 }).skinned,
    meshVariantKey('shadow', new Material(), null, { colorFormats: [], depthFormat: 'depth32float', sampleCount: 1 }).skinned,
  ], [true, false]);
}

// ---- palettes, posed bounds and culling
{
  const scene = new Scene();
  const model = scene.add(loaded.model.clone());
  model.transform.position = [5, 0, 0];
  const body = model.find('Body')!;
  const renderer = body.getComponent(MeshRenderer)!;
  eq('a copy\'s skin follows the copy\'s bones', renderer.joints[3]?.gameObject === model.find('Armature/Bone0/Bone1/Bone2/Bone3'), true);
  const skins = new SkinPalettes();
  skins.prepare([renderer], false);
  let identity = true;
  for (let i = 0; i < skins.count * 16; i++) identity &&= Math.abs(skins.data[i] - (i % 16 % 5 === 0 ? 1 : 0)) < 1e-5;
  check('in the bind pose every joint matrix is the identity', skins.count === 4 && identity);
  // Copied: the entry's boxes are updated in place each frame.
  const bind = { min: [...skins.get(renderer)!.min], max: [...skins.get(renderer)!.max] };
  near('and the posed bounds are the mesh\'s', [...bind.min, ...bind.max], [...body.mesh!.boundsMin, ...body.mesh!.boundsMax]);

  // Bend the tentacle: the tip ring follows Bone3 alone, 0.5 above it.
  const animator = model.getComponent(Animator)!;
  scene.update(0, 0, true);
  scene.update(0.5, 0, true);
  eq('Sway is playing', [animator.current?.name, animator.time], ['Sway', 0.5]);
  skins.prepare([renderer], false);
  const posed = skins.get(renderer)!;
  const v = body.mesh!.vertices, last = body.mesh!.vertexCount - 1;
  const tip: Vec3 = [v[last * 8], v[last * 8 + 1], v[last * 8 + 2]];
  const p = skins.data.subarray(posed.first * 16 + 3 * 16, posed.first * 16 + 4 * 16);
  const skinned = vec3.transformPoint(mat4.multiply(body.worldMatrix, p as never), tip);
  const expected = vec3.transformPoint(model.find('Armature/Bone0/Bone1/Bone2/Bone3')!.worldMatrix, [tip[0], tip[1] - 1.5, tip[2]]);
  near('a skinned vertex lands where its joint carries it', skinned, expected, 1e-4);
  check('the tip leans over: the posed box is wider than the bind pose\'s', posed.max[0] - posed.min[0] > bind.max[0] - bind.min[0] + 0.1);
  check('and contains the tip', [0, 1, 2].every((k) => {
    const local = vec3.transformPoint(mat4.invert(body.worldMatrix)!, skinned);
    return local[k] >= posed.min[k] - 1e-4 && local[k] <= posed.max[k] + 1e-4;
  }));

  // Culling uses the pose: move the skeleton out of the view while the renderer itself stays in it.
  const camera = new Camera();
  camera.position = [5, 1, 8];
  camera.target = [5, 1, 0];
  camera.aspect = 1;
  const list = new DrawList();
  list.skins = skins;
  skins.prepare([renderer], false);
  list.build([renderer], camera.viewProjection(), camera.position);
  eq('drawn while the skeleton is in view', [list.main.length, list.culled], [1, 0]);
  const words = new Uint32Array(list.objects.buffer);
  eq('its object says where its palette is', [words[48], words[49]], [posed.first, posed.first]);
  eq('objects are 52 floats', OBJECT_FLOATS, 52);
  model.find('Armature')!.transform.position = [0, 50, 0];
  skins.prepare([renderer], false);
  list.build([renderer], camera.viewProjection(), camera.position);
  eq('culled when its bones carry it out, though its own transform is in view', [list.main.length, list.culled], [0, 1]);
  model.find('Armature')!.transform.position = [0, 0, 0];

  // Motion vectors: the previous frame's palette follows the current ones.
  const prev = new SkinPalettes();
  prev.prepare([renderer], true);
  eq('the first frame has no previous palette', [prev.count, prev.get(renderer)!.previous], [4, 0]);
  const before = prev.data.slice(0, 64);
  scene.update(0.25, 0, true);
  prev.prepare([renderer], true);
  const e = prev.get(renderer)!;
  eq('then the last one is kept after the current ones', [prev.count, e.first, e.previous], [8, 0, 4]);
  near('unchanged', prev.data.subarray(64, 128), before);
  check('while the current one moved on', prev.data.subarray(0, 64).some((x, i) => Math.abs(x - before[i]) > 1e-4));
}

// ---- saved scenes keep the animator and the skin
{
  const scene = new Scene();
  const model = scene.add(loaded.model.clone());
  const animator = model.getComponent(Animator)!;
  animator.clip = 'Curl';
  animator.speed = 0.5;
  const warnings: string[] = [];
  const data = serializeScene(scene, warnings);
  eq('saving warns about nothing', warnings, []);
  eq('the animator is saved with refs to its clips', (data.objects[0] as { animator?: unknown }).animator, {
    clip: 'Curl', speed: 0.5, loop: true, playOnStart: true, rootMotion: false, rootBone: '',
    clips: [{ asset: 'tentacle', index: 0 }, { asset: 'tentacle', index: 1 }, { asset: 'tentacle', index: 2 }],
  });
  // What ProjectResources would hand out: the asset loaded again, its resources by index.
  const res = await loadTentacle();
  const meshes = [res.model.find('Body')!.mesh!];
  const clips = res.model.getComponent(Animator)!.clips;
  const resources = {
    mesh: (r: { index: number }) => meshes[r.index] ?? null,
    texture: () => null,
    animation: (r: { index: number }) => clips[r.index] ?? null,
  };
  const loadedScene = new Scene();
  const loadWarnings: string[] = [];
  applySceneData(loadedScene, JSON.parse(JSON.stringify(data)), resources as never, loadWarnings);
  eq('loading warns about nothing', loadWarnings, []);
  const copy = loadedScene.findByName('Tentacle')!;
  const a = copy.getComponent(Animator)!;
  eq('the animator comes back', [a.clips.map((c) => c.name), a.clip, a.speed], [['Sway', 'Curl', 'Pulse'], 'Curl', 0.5]);
  const r = copy.find('Body')!.getComponent(MeshRenderer)!;
  eq('the mesh brings its skin, bound to the loaded bones', r.joints.map((t) => t && copy.isAncestorOf(t.gameObject) && t.gameObject.name), ['Bone0', 'Bone1', 'Bone2', 'Bone3']);
  loadedScene.update(0, 0, true);
  loadedScene.update(1, 0, true);
  const bone1 = copy.find('Armature/Bone0/Bone1')!.transform.rotation;
  check('and it plays: Curl bends Bone1 around X', Math.abs(bone1[0]) > 0.1 && Math.abs(bone1[2]) < 1e-6);
  eq('a missing clip is a warning', (() => {
    const w: string[] = [];
    applySceneData(new Scene(), JSON.parse(JSON.stringify(data)), { ...resources, animation: () => null } as never, w);
    return w;
  })(), ['Tentacle: animation not found', 'Tentacle: animation not found', 'Tentacle: animation not found']);
}

// ---- glTF details: animated roots get a wrapper, sibling names are made unique
{
  // Key times 0 and 1, then two VEC3 values.
  const floats = new Float32Array([0, 1, 0, 0, 0, 1, 0, 0]);
  const uri = `data:application/octet-stream;base64,${Buffer.from(floats.buffer).toString('base64')}`;
  const gltf = {
    asset: { version: '2.0' },
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Spinner', children: [1, 2] }, { name: 'Bone' }, { name: 'Bone' }],
    buffers: [{ uri, byteLength: 32 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 8 }, { buffer: 0, byteOffset: 8, byteLength: 24 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 2, type: 'SCALAR' },
      { bufferView: 1, componentType: 5126, count: 2, type: 'VEC3' },
    ],
    animations: [{
      name: 'Spin',
      samplers: [{ input: 0, output: 1 }],
      channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }, { sampler: 0, target: { node: 2, path: 'scale' } }],
    }],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(gltf));
  const { model } = await loadModelAsset('spinner.gltf', bytes.buffer as ArrayBuffer, noFiles, 'spinner');
  eq('a root an animation moves is wrapped, so placing the model doesn\'t fight the animation', [model.name, model.children.map((c) => c.name)], ['spinner', ['Spinner']]);
  eq('siblings with one name get distinct names', model.find('Spinner')!.children.map((c) => c.name), ['Bone', 'Bone 2']);
  eq('channels point at them by path', model.getComponent(Animator)!.clips[0].channels.map((c) => c.path), ['Spinner', 'Spinner/Bone 2']);
}
