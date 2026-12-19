import { check, eq } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Material } from '@root/src/engine/material.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';
import { Camera } from '@root/src/engine/camera.ts';
import { LODGroup, lodHidden, updateLODGroups } from '@root/src/engine/lodGroup.ts';
import { createCube, createSphere } from '@root/src/engine/primitives.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { Project, ProjectResources } from '@root/src/engine/project.ts';
import { loadModelFromBytes } from '@root/src/engine/loaders/index.ts';

// Hand-made levels of detail: an LODGroup's children are levels, one drawn by the group's size on screen.

// ---- picking a level
{
  const g = new LODGroup({ levels: [0.25, 0.1, 0.03] });
  const pick = (size: number) => (g._level = g.levelFor(size, 3));
  eq('big: level 0; smaller: the next ones; tiny: the last one stays', [pick(1), pick(0.15), pick(0.05), pick(0.001)], [0, 1, 2, 2]);
  g.cull = true;
  g._level = 0;
  eq('with cull, tiny is nothing', [pick(1), pick(0.001)], [0, -1]);
  g._level = 0;
  eq('it holds a level a tenth past its boundary, then moves', [pick(0.24), pick(0.2), pick(0.105)], [0, 1, 1]);
  g._level = 1;
  eq('…both ways', [pick(0.26), pick(0.3)], [1, 0]);
  eq('no levels: level 0', new LODGroup({ levels: [] }).levelFor(0.01, 0), 0);
}

// ---- in a scene: one level drawn, marks only for this frame
const scene = new Scene();
const group = scene.add(new GameObject('Rock'));
const lods = group.attachComponent(new LODGroup({ levels: [0.25, 0.1, 0.03], cull: true }));
const levels = [createSphere(1, 48, 24), createSphere(1, 16, 8), createCube(1.6)].map((mesh, i) => {
  const o = group.add(new GameObject(`LOD${i}`));
  o.mesh = mesh;
  o.material = new Material('m');
  return o.getComponent(MeshRenderer)!;
});
scene.updateMatrices();
const cam = new Camera();
cam.fovDeg = 60;
const viewFrom = (z: number) => {
  cam.position = [0, 0, z];
  cam.target = [0, 0, 0];
  updateLODGroups(scene, cam);
  return levels.map((r) => (lodHidden(r) ? '-' : 'x')).join('');
};
// Radius √3 (the cube's box), cot(30°) ≈ 1.73: size ≈ 3 / distance.
eq('near: the detailed level only; farther: the next; far: the last; beyond: nothing (cull)', [viewFrom(5), viewFrom(20), viewFrom(60), viewFrom(500)], ['x--', '-x-', '--x', '---']);
viewFrom(5);
lods.enabled = false;
eq('a disabled group hides nothing from the next frame on', viewFrom(500), 'xxx');
lods.enabled = true;
cam.orthographic = true;
eq('an orthographic view draws level 0', viewFrom(500), 'x--');
cam.orthographic = false;

// ---- saving
{
  const data = serializeScene(scene, []);
  eq('saved as lodGroup', data.objects[0].lodGroup, { levels: [0.25, 0.1, 0.03], cull: true });
  const back = new Scene();
  applySceneData(back, JSON.parse(JSON.stringify(data)), new ProjectResources(new Project()), []);
  const g = back.root.children[0].getComponent(LODGroup)!;
  eq('and loaded back', [g.levels, g.cull], [[0.25, 0.1, 0.03], true]);
  const bad = JSON.parse(JSON.stringify(data));
  bad.objects[0].lodGroup.levels = [0.2, 'x'];
  applySceneData(back, bad, new ProjectResources(new Project()), []);
  eq('bad levels keep the defaults', back.root.children[0].getComponent(LODGroup)!.levels, new LODGroup().levels);
  eq('clones copy it', (lods.clone() as LODGroup).levels, [0.25, 0.1, 0.03]);
}

// ---- glTF MSFT_lod: the node becomes a group, its mesh LOD0, the listed node LOD1
{
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const b64 = Buffer.from(new Uint8Array(positions.buffer)).toString('base64');
  const gltf = {
    asset: { version: '2.0' },
    extensionsUsed: ['MSFT_lod'],
    buffers: [{ uri: `data:application/octet-stream;base64,${b64}`, byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    meshes: [{ name: 'High', primitives: [{ attributes: { POSITION: 0 } }] }, { name: 'Low', primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [
      { name: 'Tree', mesh: 0, translation: [5, 0, 0], extensions: { MSFT_lod: { ids: [1] } }, extras: { MSFT_screencoverage: [0.5, 0.2] } },
      { name: 'TreeLow', mesh: 1, translation: [5, 0, 0] },
    ],
    scenes: [{ nodes: [0, 1] }],
  };
  const model = await loadModelFromBytes('tree.gltf', new TextEncoder().encode(JSON.stringify(gltf)).buffer as ArrayBuffer, async (u) => {
    throw new Error(u);
  });
  const g = model.getComponent(LODGroup);
  eq('MSFT_lod: the node is an LOD group at its place, levels from MSFT_screencoverage, culling below the last', [
    model.name, model.transform.position, g?.levels, g?.cull, model.children.map((c) => `${c.name}:${c.mesh?.name ?? '-'}:${c.transform.position.join()}`),
  ], ['Tree', [5, 0, 0], [0.5, 0.2], true, ['LOD0:High:0,0,0', 'LOD1 TreeLow:Low:0,0,0']]);
  check('…and the level node isn\'t built a second time as a root', !model.mesh);
}
