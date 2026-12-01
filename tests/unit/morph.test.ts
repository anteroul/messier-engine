import { readFileSync } from 'node:fs';
import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Mesh } from '@root/src/engine/mesh.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';
import { Material } from '@root/src/engine/material.ts';
import { MORPH_DELTA_FLOATS, MorphBuffers, MorphTargets } from '@root/src/engine/morph.ts';
import { Animator } from '@root/src/engine/animator.ts';
import { DrawList, OBJECT_FLOATS } from '@root/src/engine/batching.ts';
import { animatableProperties, readProperty } from '@root/src/engine/animatedFields.ts';
import { loadModelAsset } from '@root/src/engine/loaders/index.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { mat4 } from '@root/src/engine/math.ts';

// Morph targets without a GPU: the delta layout, morphed bounds, the frame's weight records, the glTF loader's targets
// and weight animations, and saved weights.

// A triangle with one target that lifts its first vertex and another that pushes every vertex out along x.
function triangle(): Mesh {
  const mesh = Mesh.fromArrays('Tri', [0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 0, 1, 0, 0, 1, 0, 0, 1], null, [0, 1, 2]);
  mesh.morph = new MorphTargets(['Lift'], [[0, 0, 2, 0, 0, 0, 0, 0, 0], [1, 0, 0, 1, 0, 0, 1, 0, 0]], [[0, 1, 0, 0, 0, 0, 0, 0, 0], null], 3, [0.5]);
  return mesh;
}

{
  const m = triangle().morph!;
  eq('targets get names and default weights', [m.names, m.defaultWeights, m.count], [['Lift', 'Target 1'], [0.5, 0], 2]);
  eq('deltas are per vertex, then per target', [m.deltas.length, Array.from(m.deltas.subarray(0, MORPH_DELTA_FLOATS * 2))], [3 * 2 * 8, [0, 0, 2, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]]);
  const min: [number, number, number] = [0, 0, 0], max: [number, number, number] = [0, 0, 0];
  m.bounds([0, 0, 0], [1, 1, 0], [0.5, -1], min, max);
  eq('morphed bounds grow by each weighted target (a negative weight flips it)', [min, max], [[-1, 0, 0], [1, 1, 1]]);
  const out = m.apply(triangle().vertices, 8, [0.5, 1], new Float32Array(24));
  near('apply() morphs positions and normals', Array.from(out.subarray(0, 6)), [1, 0, 1, 0, 0.5, 1]);
}

// The frame's records: renderers with weights get one, the rest don't; deltas go in once per mesh.
{
  const mesh = triangle();
  const make = (weights: number[]) => {
    const o = new GameObject('Tri');
    o.mesh = mesh;
    o.material = new Material();
    const r = o.getComponent(MeshRenderer)!;
    r.morphWeights = weights;
    return r;
  };
  const a = make([1, 0.25]), still = make([0, 0]), wrong = make([]);
  const plain = new GameObject('Plain');
  plain.mesh = Mesh.fromArrays('Plain', [0, 0, 0, 1, 0, 0, 0, 1, 0], null, null, null);
  plain.material = new Material();
  const b = new MorphBuffers();
  b.prepare([a, still, wrong, plain.getComponent(MeshRenderer)!], false);
  eq('weights are sized to the mesh (its defaults)', wrong.morphWeights, [0.5, 0]);
  eq('morphing renderers get records: count, weights, last weights', Array.from(b.weights.subarray(0, b.weightCount)), [0, 2, 1, 0.25, 1, 0.25, 2, 0.5, 0, 0.5, 0]);
  eq('the rest get none', [b.get(a)?.weights, b.get(wrong)?.weights, b.get(still), b.get(plain.getComponent(MeshRenderer)!)], [1, 6, null, null]);
  eq('the mesh\'s deltas are uploaded once', [b.get(a)!.deltas, b.get(wrong)!.deltas, b.uploads, b.deltaCount], [0, 0, [[0, 48]], 12]);
  a.morphWeights[0] = 0;
  b.prepare([a], true);
  eq('then the previous frame\'s weights come after the current ones', Array.from(b.weights.subarray(1, 6)), [2, 0, 0.25, 1, 0.25]);
  eq('and nothing is uploaded again', b.uploads, []);
  a.morphWeights[1] = 0;
  b.prepare([a], true);
  check('weights that just went to 0 still have a record (the motion from last frame)', b.get(a) !== null);
  b.prepare([a], true);
  check('then it stops morphing', b.get(a) === null);

  // DrawList puts the offsets into the instance's Object and culls by the morphed bounds: pushed 1 along x by the
  // second target, the triangle reaches into a view its own bounds miss.
  const list = new DrawList();
  const view = mat4.ortho(-0.4, 0.4, -0.4, 0.4, -10, 10);
  a.transform.position = [-1.5, 0, 0];
  a.morphWeights = [0, 0];
  list.build([a], view, [0, 0, 5], [], true);
  eq('unmorphed it is culled', list.culled, 1);
  a.morphWeights = [0, 1];
  b.prepare([a], false);
  list.morphs = b;
  list.build([a], view, [0, 0, 5], [], true);
  const words = new Uint32Array(list.objects.buffer);
  eq('morphed it is drawn, its Object pointing at the deltas and the weight record', [list.culled, words[50], words[51]], [0, 0, 1]);
  check('OBJECT_FLOATS still ends with them', OBJECT_FLOATS === 52);

  // A full delta buffer is repacked with what's in use.
  const big = new MorphBuffers();
  const meshes = [0, 1, 2].map(() => {
    const m = triangle();
    m.morph = new MorphTargets([], [new Float32Array(3 * 30)], [null], 30); // 30 vertices: 60 vec4s each
    return m;
  });
  big.deltas = new Float32Array(new ArrayBuffer(150 * 4 * 4));
  const draw = (m: Mesh) => {
    const o = new GameObject('M');
    o.mesh = m;
    const r = o.getComponent(MeshRenderer)!;
    r.morphWeights = [1];
    return r;
  };
  big.prepare([draw(meshes[0]), draw(meshes[1])], false);
  eq('meshes are appended', [big.deltaCount, big.repacked], [120, false]);
  big.prepare([draw(meshes[2])], false);
  check('a mesh that doesn\'t fit repacks (and grows when needed)', big.repacked && big.deltas.length >= big.deltaCount * 4 && big.deltaCount === 180);
}

// ---- the sample model: targets on both primitives, the node's weights, clips that animate them
const blob = readFileSync(`${process.env.PROJECT_ROOT}/public/models/blob.glb`);
const noFiles = async (uri: string): Promise<ArrayBuffer> => {
  throw new Error(`unexpected companion file ${uri}`);
};
const loaded = await loadModelAsset('blob.glb', blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength) as ArrayBuffer, noFiles, 'blob');
{
  const model = loaded.model;
  const parts = ['Body/Body [0]', 'Body/Body [1]'].map((p) => model.find(p)!.getComponent(MeshRenderer)!);
  eq('every primitive has the targets, by name', parts.map((r) => r.mesh?.morph?.names), [['Squash', 'Spikes'], ['Squash', 'Spikes']]);
  eq('the node\'s weights override the mesh\'s', parts.map((r) => r.morphWeights), [[0.25, 0], [0.25, 0]]);
  const animator = model.getComponent(Animator)!;
  eq('weight animations load, one channel per primitive', animator.clips.map((c) => [c.name, c.channels.map((ch) => `${ch.path}:${ch.property}:${ch.interpolation}`)]), [
    ['Wobble', ['Body/Body [0]:morphWeights:linear', 'Body/Body [1]:morphWeights:linear']],
    ['Pop', ['Body/Body [0]:morphWeights:step', 'Body/Body [1]:morphWeights:step']],
  ]);
  const v: number[] = [];
  check('morphWeights is an animatable property', animatableProperties(parts[0].gameObject).includes('morphWeights') && readProperty(parts[0].gameObject, 'morphWeights', v) && v.join() === '0.25,0');

  const scene = new Scene();
  const copy = scene.add(model.clone());
  const live = ['Body/Body [0]', 'Body/Body [1]'].map((p) => copy.find(p)!.getComponent(MeshRenderer)!);
  check('a copy has weights of its own', live[0].morphWeights !== parts[0].morphWeights && live[0].morphWeights.join() === '0.25,0');
  const a = copy.getComponent(Animator)!;
  const held = live[0].morphWeights;
  scene.update(0, 0, true);
  scene.update(0.75, 0, true);
  near('Wobble blends the weights', live.flatMap((r) => r.morphWeights), [0.5, 0, 0.5, 0]);
  check('written into the live array', live[0].morphWeights === held);
  a.play('Pop');
  scene.update(0.6, 0, true);
  near('Pop steps them', live[0].morphWeights, [0, 1]);
  a.stop();
}

// ---- saved with the scene
{
  const scene = new Scene();
  const copy = scene.add(loaded.model.clone());
  const r = copy.find('Body/Body [1]')!.getComponent(MeshRenderer)!;
  r.morphWeights[1] = 0.75;
  const data = serializeScene(scene);
  const node = JSON.stringify(data).match(/"name":"Body \[1\]".*?"morphWeights":\[([^\]]*)\]/);
  eq('weights are saved', node?.[1], '0.25,0.75');
  const back = new Scene();
  applySceneData(back, data, { mesh: () => r.mesh, texture: () => null, animation: () => null });
  eq('and read back', back.findByName('Body [1]')?.getComponent(MeshRenderer)?.morphWeights, [0.25, 0.75]);
}
