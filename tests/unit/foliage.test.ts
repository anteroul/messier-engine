import { check, eq } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Material } from '@root/src/engine/material.ts';
import { createCube, createPlane } from '@root/src/engine/primitives.ts';
import { quat, vec3, mat4 } from '@root/src/engine/math.ts';
import { Camera } from '@root/src/engine/camera.ts';
import { frustumPlanes } from '@root/src/engine/culling.ts';
import { FOLIAGE_INSTANCE_FLOATS, Foliage, MASK_SIZE, cullFoliage, decodeMask, encodeMask, fadeAmount, fadeThreshold, sampleMask } from '@root/src/engine/foliage.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';

// Foliage without the GPU: the seeded scatter over a surface (how many, where, which way up), what it's scattered
// over, when it's scattered again, and the CPU reference of the cull pass.

const scene = new Scene();
const ground = scene.add(new GameObject('Ground'));
ground.mesh = createPlane(20, 10); // 20 × 20 m, level, at y = 0
ground.material = new Material('grass ground');
const tuft = ground.add(new GameObject('Tuft'));
tuft.mesh = createCube(0.2);
tuft.material = new Material('tuft', { baseColor: [0.2, 0.5, 0.1, 1] });
tuft.setActive(false);
const foliage = ground.attachComponent(new Foliage({ source: 'Tuft', density: 2, seed: 7 }));
scene.updateMatrices();

// ---- the scatter
const first = foliage.instances();
check('about area × density instances', Math.abs(first.count - 800) < 80, `${first.count}`);
eq('the source is what\'s scattered, and not scattered over', [foliage.look()?.mesh === tuft.mesh, foliage.surface().map((r) => r.gameObject.name)], [true, ['Ground']]);
const again = new Foliage({ source: 'Tuft', density: 2, seed: 7 });
ground.attachComponent(again);
eq('the same settings and surface scatter the same instances', [...again.instances().data.subarray(0, again.instances().count * FOLIAGE_INSTANCE_FLOATS)], [...first.data.subarray(0, first.count * FOLIAGE_INSTANCE_FLOATS)]);
ground.detachComponent(again);
let inside = true, upright = true, scaled = true;
for (let i = 0; i < first.count; i++) {
  const o = i * FOLIAGE_INSTANCE_FLOATS, d = first.data;
  if (Math.abs(d[o]) > 10 || Math.abs(d[o + 2]) > 10 || Math.abs(d[o + 1]) > 1e-5) inside = false;
  const up = quat.rotateVec3([d[o + 4], d[o + 5], d[o + 6], d[o + 7]], [0, 1, 0]);
  if (up[1] < 0.9999) upright = false;
  if (d[o + 3] < 0.8 - 1e-6 || d[o + 3] > 1.2 + 1e-6) scaled = false;
}
check('instances stand on the surface, upright, scaled between scaleMin and scaleMax', inside && upright && scaled);
check('the same key while nothing changed', foliage.instances() === first);
foliage.windStrength = 0.2;
foliage.fadeEnd = 150;
foliage.castShadows = true;
check('wind, the fade and shadows don\'t scatter again', foliage.instances() === first);
foliage.windStrength = 0;
foliage.fadeEnd = 100;
foliage.castShadows = false;
foliage.seed = 8;
const reseeded = foliage.instances();
check('another seed scatters elsewhere', reseeded !== first && reseeded.data[0] !== first.data[0]);
foliage.seed = 7;
ground.transform.position = [0, 2, 0];
scene.updateMatrices();
const moved = foliage.instances();
check('moving the surface scatters again, where it is now', Math.abs(moved.data[1] - 2) < 1e-5, `${moved.data[1]}`);
ground.transform.position = [0, 0, 0];
scene.updateMatrices();

// ---- slopes and heights
const hill = scene.add(new GameObject('Hill'));
const ramp = hill.add(new GameObject('Ramp'));
ramp.mesh = createPlane(10, 4);
ramp.material = new Material('ramp');
ramp.transform.rotation = quat.fromEulerDeg(0, 0, 40); // a 40° slope
const step = hill.add(new GameObject('Step'));
step.mesh = createPlane(10, 4);
step.material = new Material('step');
step.transform.position = [0, 5, 20];
const stone = hill.add(new GameObject('Stone'));
stone.mesh = createCube(0.3);
stone.material = new Material('stone');
stone.setActive(false);
const onHill = hill.attachComponent(new Foliage({ source: 'Stone', density: 1, maxSlope: 35 }));
scene.updateMatrices();
const heights = () => {
  const s = onHill.instances(), out: number[] = [];
  for (let i = 0; i < s.count; i++) out.push(s.data[i * FOLIAGE_INSTANCE_FLOATS + 1]);
  return out;
};
check('slopes steeper than maxSlope stay bare', heights().every((y) => Math.abs(y - 5) < 1e-4) && heights().length > 50, `${heights().length}`);
onHill.maxSlope = 45;
check('…gentler ones don\'t', heights().some((y) => Math.abs(y - 5) > 0.1));
onHill.maxHeight = 4;
check('nothing above maxHeight', heights().every((y) => y <= 4) && heights().length > 20);
onHill.maxHeight = 10000;
onHill.alignToNormal = 1;
const leaned = onHill.instances();
let leans = false;
for (let i = 0; i < leaned.count; i++) {
  const o = i * FOLIAGE_INSTANCE_FLOATS, d = leaned.data;
  const up = quat.rotateVec3([d[o + 4], d[o + 5], d[o + 6], d[o + 7]], [0, 1, 0]);
  if (Math.abs(up[1] - Math.cos((40 * Math.PI) / 180)) < 1e-3) leans = true;
}
check('alignToNormal 1 leans instances with the surface', leans);
step.setActive(false);
check('inactive parts of the surface aren\'t scattered over', heights().every((y) => Math.abs(y - 5) > 0.1));

// ---- saved and loaded
foliage.windStrength = 0.15;
foliage.windDirection = 30;
const windy = serializeScene(scene, []);
foliage.windStrength = 0;
foliage.windDirection = 0;
const loadedWindy = new Scene();
applySceneData(loadedWindy, windy, { mesh: () => createPlane(20, 10), texture: () => null } as never, []);
const back = loadedWindy.findByName('Ground')?.getComponent(Foliage);
eq('settings round-trip', back && { source: back.source, density: back.density, seed: back.seed, fadeEnd: back.fadeEnd, wind: back.windStrength, toward: back.windDirection }, { source: 'Tuft', density: 2, seed: 7, fadeEnd: 100, wind: 0.15, toward: 30 });
const copy = foliage.clone();
eq('clone() copies the settings', [copy.source, copy.density, copy.seed], ['Tuft', 2, 7]);

// ---- the density mask, painted
const cells = new Uint8Array(64 * 64).map((_, i) => (i % 64 < 20 ? 0 : i % 7 === 0 ? 128 : 255));
const text = encodeMask({ size: 64, cells });
eq('a mask encodes to text and back', [...(decodeMask(text)?.cells ?? [])], [...cells]);
check('…run-length encoded, so a painted mask stays small', text.length < 64 * 64, `${text.length} characters`);
eq('text that isn\'t a whole mask doesn\'t decode', [decodeMask('64:'), decodeMask('x:AAAA'), decodeMask(text.slice(0, -8))], [null, null, null]);
eq('sampling: a cell\'s center, and outside the area its edge', [sampleMask({ size: 2, cells: new Uint8Array([0, 255, 0, 255]) }, [0, 0, 2, 2], 0.5, 0.5), sampleMask({ size: 2, cells: new Uint8Array([0, 255, 0, 255]) }, [0, 0, 2, 2], 9, 9)], [0, 1]);
const plain = foliage.instances();
const inCircle = (s: { data: Float32Array; count: number }, x: number, z: number, r: number) => {
  let n = 0;
  for (let i = 0; i < s.count; i++) if (Math.hypot(s.data[i * FOLIAGE_INSTANCE_FLOATS] - x, s.data[i * FOLIAGE_INSTANCE_FLOATS + 2] - z) < r) n++;
  return n;
};
const beforeErase = inCircle(plain, 3, -2, 2);
foliage.paint(3, -2, 3, 1, true);
eq('painting makes a mask over the surface\'s bounds, full everywhere else', [foliage.maskArea, decodeMask(foliage.mask)?.size, foliage.maskAt(-8, 8)], [[-10, -10, 10, 10], MASK_SIZE, 1]);
const erased = foliage.instances();
const middle = inCircle(plain, 3, -2, 1);
check('erasing leaves the brush\'s middle nearly bare, its edge thinned', inCircle(erased, 3, -2, 1) <= middle * 0.25 && inCircle(erased, 3, -2, 2) < beforeErase * 0.7 && middle > 3,
  `${inCircle(erased, 3, -2, 1)} of ${middle} in the middle, ${inCircle(erased, 3, -2, 2)} of ${beforeErase} within 2 m`);
const far = (s: { data: Float32Array; count: number }) => {
  const out: string[] = [];
  for (let i = 0; i < s.count; i++) if (Math.hypot(s.data[i * 8] - 3, s.data[i * 8 + 2] + 2) > 3.5) out.push([...s.data.subarray(i * 8, i * 8 + 3)].join());
  return out;
};
eq('…and the copies away from the brush exactly as they were', far(erased), far(plain));
foliage.paint(3, -2, 3, 1, false);
check('painting back brings them back', inCircle(foliage.instances(), 3, -2, 2) > beforeErase * 0.8, `${inCircle(foliage.instances(), 3, -2, 2)} of ${beforeErase}`);
const painted = foliage.mask;
foliage.mask = '';
eq('without the mask, the same scatter as before it', [...foliage.instances().data.subarray(0, plain.count * FOLIAGE_INSTANCE_FLOATS)], [...plain.data.subarray(0, plain.count * FOLIAGE_INSTANCE_FLOATS)]);
foliage.mask = painted;
check('setting the text back (undo) brings the painted mask back', foliage.maskAt(3, -2) > 0.9 && foliage.instances().count > 0);
foliage.paint(0, 0, 4, 1, true);
const maskedData = serializeScene(scene, []);
const maskedScene = new Scene();
applySceneData(maskedScene, maskedData, { mesh: () => createPlane(20, 10), texture: () => null } as never, []);
const maskedBack = maskedScene.findByName('Ground')!.getComponent(Foliage)!;
eq('the mask is saved with the scene', [maskedBack.mask === foliage.mask, maskedBack.maskArea], [true, [-10, -10, 10, 10]]);
foliage.mask = '';
foliage.maskArea = [0, 0, 0, 0];

// ---- the CPU reference of the cull pass
check('fade thresholds are spread over 0…1', (() => {
  let sum = 0;
  for (let i = 0; i < 10000; i++) sum += fadeThreshold(i);
  return Math.abs(sum / 10000 - 0.5) < 0.02;
})());
eq('the fade: none before its start, all past its end', [fadeAmount(5, 10, 20), fadeAmount(15, 10, 20), fadeAmount(25, 10, 20)], [0, 0.5, 1]);
const cam = new Camera();
cam.position = [0, 3, 12];
cam.target = [0, 0, 0];
cam.aspect = 1;
const planes = frustumPlanes(cam.viewProjection());
const all = cullFoliage(first.data, first.count, planes, cam.position, 1000, 2000, [0, 0, 0], 0.2);
const behind = new Camera();
behind.position = [0, 3, 12];
behind.target = [0, 3, 30];
behind.aspect = 1;
eq('looking away, none are in view', cullFoliage(first.data, first.count, frustumPlanes(behind.viewProjection()), behind.position, 1000, 2000, [0, 0, 0], 0.2).length, 0);
check('looking at them, most are', all.length > first.count * 0.6 && all.length <= first.count, `${all.length} of ${first.count}`);
const faded = cullFoliage(first.data, first.count, planes, cam.position, 10, 20, [0, 0, 0], 0.2);
check('the fade thins them out with distance', faded.length < all.length * 0.8 && faded.length > all.length * 0.1, `${faded.length} of ${all.length}`);
const near = cullFoliage(first.data, first.count, planes, cam.position, 0, 0.001, [0, 0, 0], 0.2);
eq('a fade that ends at the camera leaves none', near.length, 0);
const farList: number[] = [];
const nearList = cullFoliage(first.data, first.count, planes, cam.position, 1000, 2000, [0, 0, 0], 0.2, farList, 12);
check('with a LOD distance, the ones past it are the far level\'s, the rest near', nearList.length + farList.length === all.length && nearList.length > 50 && farList.length > 50, `${nearList.length} near, ${farList.length} far`);

// ---- the LOD level
const low = ground.add(new GameObject('Tuft Low'));
low.mesh = createCube(0.1);
low.material = new Material('tuft low');
low.setActive(false);
foliage.lodSource = 'Tuft Low';
eq('a LOD source gives the far level its mesh, and isn\'t scattered over', [foliage.lodLook()?.mesh === low.mesh, foliage.surface().map((r) => r.gameObject.name)], [true, ['Ground']]);
foliage.lodSource = 'nothing';
eq('a missing LOD source means no far level', foliage.lodLook(), null);
foliage.lodSource = '';
void vec3;
void mat4;
