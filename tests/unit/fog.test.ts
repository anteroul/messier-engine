import { check, eq } from './harness';
import { Scene } from '@root/src/engine/scene.ts';
import { Fog } from '@root/src/engine/fog.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { Project, ProjectResources } from '@root/src/engine/project.ts';

// Fog: how much light it takes (Fog.amount, the CPU twin of the shaders' fogFactor), and how it saves.

// ---- amount
{
  const fog = new Fog();
  eq('off at density 0', fog.amount(0, 0, 1000), 0);
  fog.density = 0.01;
  const near = fog.amount(0, 0, 10), far = fog.amount(0, 0, 200);
  check('without a height falloff it is plain exponential fog', Math.abs(near - (1 - Math.exp(-0.1))) < 1e-9 && Math.abs(far - (1 - Math.exp(-2))) < 1e-9, JSON.stringify([near, far]));
  fog.start = 50;
  eq('nothing before the start distance, and the distance counts from there', [fog.amount(0, 0, 40), +fog.amount(0, 0, 150).toFixed(9)], [0, +(1 - Math.exp(-1)).toFixed(9)]);
  fog.start = 0;
  fog.heightFalloff = 0.05;
  const level = fog.amount(0, 0, 100), up = fog.amount(0, 0.5, 100), down = fog.amount(0, -0.5, 100);
  check('with a height falloff: looking up meets less fog than level, looking down more', up < level && level < down, JSON.stringify({ up, level, down }));
  check('…and a camera high above the fog sees through more of it', fog.amount(100, 0, 100) < level * 0.05);
  check('…and level, the falloff changes nothing at the fog\'s own height', Math.abs(level - (1 - Math.exp(-1))) < 1e-9);
  const tiny = fog.amount(0, 1e-7, 100);
  check('a nearly level ray takes the plain formula, without dividing by zero', Number.isFinite(tiny) && Math.abs(tiny - level) < 1e-6);
  const sky = fog.amount(0, 0.3, 1e30);
  check('a ray that never ends gathers a finite amount upward and all of it downward', sky > 0 && sky < 1 && fog.amount(0, -0.3, 1e30) === 1, String(sky));
}

// ---- saving
{
  const scene = new Scene();
  check('a scene without fog saves no fog key', !('fog' in serializeScene(scene, []).settings));
  Object.assign(scene.fog, { density: 0.004, color: [0.1, 0.12, 0.2], start: 20, heightFalloff: 0.03, height: -5, sky: 0.6 });
  const data = serializeScene(scene, []);
  eq('a set fog saves its fields', data.settings.fog, { density: 0.004, color: [0.1, 0.12, 0.2], start: 20, heightFalloff: 0.03, height: -5, sky: 0.6 });
  const loaded = new Scene();
  applySceneData(loaded, JSON.parse(JSON.stringify(data)), new ProjectResources(new Project()), []);
  eq('and loads them back', { ...loaded.fog }, { ...scene.fog });
  eq('clones copy it', { ...scene.clone().fog }, { ...scene.fog });
  const bad = JSON.parse(JSON.stringify(data));
  Object.assign(bad.settings.fog, { density: -1, heightFalloff: -2, sky: 3, color: 'red' });
  applySceneData(loaded, bad, new ProjectResources(new Project()), []);
  eq('bad values are clamped or keep the default', [loaded.fog.density, loaded.fog.heightFalloff, loaded.fog.sky, loaded.fog.color], [0, 0, 1, [0.5, 0.6, 0.7]]);
  delete bad.settings.fog;
  applySceneData(loaded, bad, new ProjectResources(new Project()), []);
  eq('an older scene without fog loads without it', loaded.fog.density, 0);
}
