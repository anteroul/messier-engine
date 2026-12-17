import { check, eq } from './harness';
import { Camera } from '@root/src/engine/camera.ts';
import { frustumPlanes, selectLights } from '@root/src/engine/culling.ts';
import { Light } from '@root/src/engine/light.ts';
import type { Vec3 } from '@root/src/engine/math.ts';
import { GameObject, Scene } from '@root/src/engine/scene.ts';

// Which lights a frame draws: every directional light, then the point and spot lights in view, the most relevant first
// once they don't all fit, whatever order the scene added them in.

// Looking down -Z from the origin.
const camera = Object.assign(new Camera(), { position: [0, 0, 0] as Vec3, target: [0, 0, -1] as Vec3, fovDeg: 60, aspect: 1, near: 0.1, far: 500 });
const planes = frustumPlanes(camera.viewProjection());
const scene = new Scene();
const light = (name: string, type: Light['type'], at: Vec3, intensity = 25, range = 12): Light => {
  const o = scene.add(new GameObject(name));
  o.transform.position = at;
  const l = o.attachComponent(new Light(type, [1, 1, 1], intensity));
  l.range = range;
  return l;
};
const names = (ls: Light[]) => ls.map((l) => l.gameObject.name);

const far = light('Far', 'point', [0, 0, -80]);
const behind = light('Behind', 'point', [0, 0, 40]);
const near = light('Near', 'point', [1, 0, -5]);
const sun = light('Sun', 'directional', [0, 10, 0]);
const off = light('Off', 'point', [0, 0, -6], 0);
const spot = light('Spot', 'spot', [0, 3, -10]);
const moon = light('Moon', 'directional', [0, 10, 0]);
const all = [far, behind, near, sun, off, spot, moon];

const out: Light[] = [];
let dropped = selectLights(all, camera.position, planes, 128, out);
eq('directional lights first, then the local lights in view, in the order given', names(out), ['Sun', 'Moon', 'Far', 'Near', 'Spot']);
eq('nothing in view was dropped (out of view and dark lights light nothing)', dropped, 0);

dropped = selectLights(all, camera.position, planes, 4, out);
eq('over the cap, the faint far light goes', names(out), ['Sun', 'Moon', 'Near', 'Spot']);
eq('and counts as dropped', dropped, 1);

// A light added last still beats earlier ones when it's closer (the old cap kept the first ones added).
const lanterns = Array.from({ length: 10 }, (_, i) => light(`Lantern ${i}`, 'point', [0, 0, -30 - i * 5]));
const late = light('Late', 'point', [0, -1, -3]);
selectLights([...lanterns, late], camera.position, planes, 3, out);
eq('the nearest win, not the first added', names(out), ['Lantern 0', 'Lantern 1', 'Late']);

const bright = light('Bright', 'point', [0, 0, -60], 5000, 12);
selectLights([...lanterns, bright], camera.position, planes, 1, out);
eq('a much stronger light can beat nearer ones', names(out), ['Bright']);

const wide = light('Wide', 'point', [0, 0, 30], 25, 50);
selectLights([behind, wide], camera.position, planes, 128, out);
eq('a light behind the camera whose range reaches into the view stays', names(out), ['Wide']);

selectLights([sun, moon, near], camera.position, planes, 1, out);
check('the cap holds even for directional lights', out.length === 1 && out[0] === sun);
