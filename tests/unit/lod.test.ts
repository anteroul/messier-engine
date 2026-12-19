import { check, eq } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Material } from '@root/src/engine/material.ts';
import { MeshRenderer } from '@root/src/engine/meshRenderer.ts';
import { Camera } from '@root/src/engine/camera.ts';
import { DrawList } from '@root/src/engine/batching.ts';
import { LOD_LEVELS, LOD_SCREEN_SIZE, lodLevel, meshLods } from '@root/src/engine/lod.ts';
import { createCube, createSphere } from '@root/src/engine/primitives.ts';

// Levels of detail: the chain a mesh gets, the level a screen size picks (with hysteresis), and the draw list drawing
// each renderer at its level, shadows one coarser.

// ---- chains
{
  const sphere = createSphere(1, 48, 24);
  const chain = meshLods(sphere);
  eq('a sphere gets its full chain, each about half the one before', chain.length, LOD_LEVELS);
  check('…with fewer triangles at every level', chain.every((m, i) => m.triangleCount <= (i ? chain[i - 1].triangleCount : sphere.triangleCount) * 0.75),
    [sphere.triangleCount, ...chain.map((m) => m.triangleCount)].join(' → '));
  check('…compacted (only the vertices they use), and bounded by the base mesh\'s box',
    chain.every((m) => m.vertexCount < sphere.vertexCount && m.boundsMin.join() === sphere.boundsMin.join() && m.boundsMax.join() === sphere.boundsMax.join()));
  check('…built once and shared', meshLods(sphere) === chain);
  eq('a cube (all hard edges) and small meshes get none', [meshLods(createCube(1)).length, meshLods(createSphere(1, 6, 4)).length], [0, 0]);
}

// ---- picking a level
{
  const L = LOD_SCREEN_SIZE;
  eq('big on screen: level 0; each halving one more, up to the last', [lodLevel(1, 3, 0), lodLevel(L * 0.7, 3, 0), lodLevel(L * 0.3, 3, 0), lodLevel(L * 0.01, 3, 0)], [0, 1, 2, 3]);
  eq('…never past the chain', lodLevel(L * 0.01, 1, 0), 1);
  eq('just past a boundary it keeps the level it had (hysteresis), further on it changes',
    [lodLevel(L * 0.97, 3, 0), lodLevel(L * 0.9, 3, 0), lodLevel(L * 1.03, 3, 1), lodLevel(L * 1.1, 3, 1)], [0, 1, 1, 0]);
}

// ---- the draw list
{
  const scene = new Scene();
  const sphere = createSphere(1, 48, 24);
  const chain = meshLods(sphere);
  const add = (name: string, z: number, lod: boolean) => {
    const o = scene.add(new GameObject(name));
    o.mesh = sphere;
    o.material = new Material('m');
    o.getComponent(MeshRenderer)!.lod = lod;
    o.transform.position = [0, 0, z];
    return o.getComponent(MeshRenderer)!;
  };
  const near = add('near', 0, true), far = add('far', -60, true), plain = add('plain', -60.5, false);
  scene.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 0, 5];
  cam.target = [0, 0, 0];
  cam.fovDeg = 60;
  cam.aspect = 1;
  cam.far = 200;
  const list = new DrawList();
  const scale = 1 / Math.tan(Math.PI / 6);
  const renderers = [near, far, plain];
  const meshesOf = (batches: { mesh: unknown; count: number }[]) => batches.map((b) => [b.mesh === sphere ? 0 : chain.indexOf(b.mesh as never) + 1, b.count]);
  list.build(renderers, cam.viewProjection(), cam.position, [cam.viewProjection()], true, scale);
  // Near: radius √3 at 5 m is about 0.6 of half the screen (level 0); far at 65 m about 0.046 (level 3). The plain one,
  // as far, has lod off.
  eq('each renderer draws at its level (the one with lod off at level 0, batched with the near one)', meshesOf(list.main), [[0, 2], [3, 1]]);
  eq('shadow casters one level coarser, never past the chain', meshesOf(list.shadows[0]), [[0, 1], [1, 1], [3, 1]]);
  list.build(renderers, cam.viewProjection(), cam.position, [], true, 0);
  eq('without a scale (orthographic views) everything is level 0', meshesOf(list.main), [[0, 3]]);
  const regroups = list.regroups;
  far.lod = false;
  list.build(renderers, cam.viewProjection(), cam.position, [], true, scale);
  eq('turning lod off regroups, and it draws the mesh itself again', [list.regroups - regroups, meshesOf(list.main)], [1, [[0, 3]]]);
  check('a renderer\'s clone keeps lod', (() => {
    near.lod = true;
    return (near.clone() as MeshRenderer).lod;
  })());
}

// ---- saving: `lod` only when on, and back
{
  const { serializeScene, applySceneData } = await import('@root/src/engine/serialize.ts');
  const { Project, ProjectResources } = await import('@root/src/engine/project.ts');
  const scene = new Scene();
  const on = scene.add(new GameObject('On')), off = scene.add(new GameObject('Off'));
  for (const o of [on, off]) {
    o.mesh = createSphere(1, 24, 12);
    o.material = new Material('m');
  }
  on.getComponent(MeshRenderer)!.lod = true;
  const data = serializeScene(scene, []);
  eq('saved only when on', data.objects.map((o) => o.lod), [true, undefined]);
  const loaded = new Scene();
  applySceneData(loaded, JSON.parse(JSON.stringify(data)), new ProjectResources(new Project()), []);
  eq('and loaded back', loaded.root.children.map((o) => o.getComponent(MeshRenderer)!.lod), [true, false]);
}

// ---- built ahead: while a scene loads, not on the first frame that draws it
{
  const { prepareLods } = await import('@root/src/engine/lod.ts');
  const { Mesh } = await import('@root/src/engine/mesh.ts');
  const fresh = () => {
    const m = createSphere(1, 40, 20);
    return new Mesh('fresh', m.vertices, m.indices);
  };
  const scene = new Scene();
  const on = scene.add(new GameObject('On')), pooled = scene.add(new GameObject('Pooled')), off = scene.add(new GameObject('Off'));
  for (const o of [on, pooled, off]) {
    o.mesh = fresh();
    o.material = new Material('m');
  }
  on.getComponent(MeshRenderer)!.lod = true;
  pooled.getComponent(MeshRenderer)!.lod = true;
  pooled.setActive(false);
  // A spy: meshLods() builds a chain at most once per mesh, so building ahead means the later call is instant.
  await prepareLods(scene.root);
  const t0 = performance.now();
  const chains = [on, pooled].map((o) => meshLods(o.mesh!));
  const later = performance.now() - t0;
  check('prepareLods builds the chains of lod renderers ahead, inactive ones too, so drawing them later costs nothing', chains.every((c) => c.length === 3) && later < 5, `${later.toFixed(2)} ms`);

  const { Project, ProjectResources } = await import('@root/src/engine/project.ts');
  const { serializeScene } = await import('@root/src/engine/serialize.ts');
  const { ScriptLibrary } = await import('@root/src/engine/scripting.ts');
  const src = new Scene();
  const rock = src.add(new GameObject('Rock'));
  rock.mesh = createSphere(1, 44, 22);
  rock.material = new Material('m');
  rock.getComponent(MeshRenderer)!.lod = true;
  const p = new Project();
  p.scenes = [{ id: 's', name: 'Main', data: serializeScene(src, []) }];
  const loaded = await new ProjectResources(p).instantiate(p.scenes[0], new ScriptLibrary());
  const mesh = loaded.findByName('Rock')!.mesh!;
  const t1 = performance.now();
  const chain = meshLods(mesh);
  check('a scene instantiated for play comes with its chains built', chain.length > 0 && performance.now() - t1 < 5);
}
