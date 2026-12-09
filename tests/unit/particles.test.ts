import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { ParticleSystem, updateParticles, type ParticleStep } from '@root/src/engine/particles.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import { bindField } from '@root/src/engine/animatedFields.ts';
import { Texture } from '@root/src/engine/material.ts';

// Particle systems, the CPU half: when and how many particles spawn (the GPU half runs in tests/render), playing in a
// running scene and previewing in the editor, saving and cloning.

const total = (steps: ParticleStep[]) => steps.reduce((a, s) => ({ dt: a.dt + s.dt, spawn: a.spawn + s.spawn, burst: a.burst + s.burst }), { dt: 0, spawn: 0, burst: 0 });

// ---- the rate, cycles and bursts (steps of 1/64 s, which add up exactly)
{
  const ps = new ParticleSystem({ rate: 16, burst: 5, duration: 1, looping: true, lifetime: [2, 2] });
  check('not playing until play()', !ps.isPlaying && ps.particleCount === 0);
  ps.play();
  for (let i = 0; i < 64; i++) ps._advance(1 / 64);
  const a = ps._takeSteps();
  const t = total(a.steps);
  eq('a second of steps', t.dt, 1);
  // The start's burst, 16 by the rate, and the next cycle's burst at its start (the end of this second).
  eq('the rate spreads over the steps; bursts are their own', [t.spawn, t.burst], [16, 10]);
  check('steps are taken once', ps._takeSteps().steps.length === 0 && !a.clear);
  eq('particleCount: what spawned within a lifetime', ps.particleCount, 26);
  for (let i = 0; i < 160; i++) ps._advance(1 / 64);
  ps._takeSteps();
  // 3.5 s in, with a 2 s lifetime: the rate's last two seconds (32) and the bursts at 2 s and 3 s.
  eq('particles older than their lifetime no longer count', ps.particleCount, 42);

  ps.stop();
  ps._advance(0.5);
  eq('stopped: no more spawns, time still passes', total(ps._takeSteps().steps), { dt: 0.5, spawn: 0, burst: 0 });
  ps.emit(3);
  eq('emit() is a burst, playing or not', total(ps._takeSteps().steps), { dt: 0, spawn: 0, burst: 3 });
  ps.clear();
  const cleared = ps._takeSteps();
  check('clear() empties it on the next step', cleared.clear && ps.particleCount === 0);
}

// ---- a one-shot stops emitting after its duration; the fractions of the rate add up
{
  const ps = new ParticleSystem({ rate: 7, burst: 0, duration: 0.5, looping: false });
  ps.play();
  for (let i = 0; i < 60; i++) ps._advance(1 / 60);
  const t = total(ps._takeSteps().steps);
  eq('a one-shot emits for its duration only', [t.spawn, ps.isPlaying], [3, false]);
  const slow = new ParticleSystem({ rate: 1.5, duration: 100 });
  slow.play();
  let spawned = 0;
  // A renderer takes the steps every frame.
  for (let i = 0; i < 640; i++) {
    slow._advance(1 / 64);
    spawned += total(slow._takeSteps().steps).spawn;
  }
  eq('fractional rates carry over between frames', spawned, 15);
}

// ---- nobody drawing: only the last couple of seconds wait for the renderer
{
  const ps = new ParticleSystem({ rate: 100, duration: 100 });
  ps.play();
  for (let i = 0; i < 600; i++) ps._advance(1 / 60);
  const { steps } = ps._takeSteps();
  const t = total(steps);
  check('ten seconds without a render keep about the last two', t.dt >= 2 - 1e-9 && t.dt < 2.05 && steps.length <= 240, `${t.dt} s in ${steps.length} steps`);
}

// ---- autoplay in a running scene, previews in the editor
{
  const scene = new Scene();
  const obj = scene.add(new GameObject('Fx'));
  const ps = obj.attachComponent(new ParticleSystem({ rate: 0, burst: 4, looping: false, duration: 0.2, lifetime: [0.3, 0.3] }));
  const manual = scene.add(new GameObject('Manual')).attachComponent(new ParticleSystem({ playOnStart: false }));
  updateParticles(scene, 1 / 60);
  check('the editor previews every system, even without play on start', ps.isPlaying && manual.isPlaying);
  let frames = 0;
  while (ps.isPlaying && frames++ < 100) updateParticles(scene, 1 / 60);
  check('a one-shot finishes', !ps.isPlaying && frames > 10 && frames < 15, String(frames));
  let waited = 0;
  while (!ps.isPlaying && waited++ < 100) updateParticles(scene, 1 / 60);
  check('then, once its particles are gone, plays again half a second later', ps.isPlaying && waited >= 30 && waited <= 32, String(waited));
  manual.stop();
  manual._takeSteps();
  ps.stop();

  const game = new Scene();
  const live = game.add(new GameObject('Fx')).attachComponent(new ParticleSystem({ burst: 2 }));
  const waits = game.add(new GameObject('Waits')).attachComponent(new ParticleSystem({ playOnStart: false }));
  game.setRunning(true);
  updateParticles(game, 1 / 60);
  check('Play: play on start starts it', live.isPlaying && !waits.isPlaying);
  eq('with its burst', total(live._takeSteps().steps).burst, 2);
  live.stop();
  updateParticles(game, 1 / 60);
  check('it starts once, not every frame', !live.isPlaying);
  live.gameObject.setActive(false);
  updateParticles(game, 1 / 60);
  live.gameObject.setActive(true);
  updateParticles(game, 1 / 60);
  check('and again when its object is activated', live.isPlaying);
  game.setRunning(false);
}

// ---- saving, cloning, animating
{
  const scene = new Scene();
  const sprite = new Texture({ width: 1, height: 1 } as ImageBitmap, 'spark');
  sprite.ref = { asset: 'spark-png', index: 0 };
  const ps = new ParticleSystem({ rate: 12, lifetime: [0.5, 1.5], color: [0.2, 0.4, 1, 1], shape: 'sphere', blend: 'alpha', space: 'local', box: [2, 1, 3], texture: sprite });
  scene.add(new GameObject('Fx')).attachComponent(ps);
  const data = serializeScene(scene);
  const saved = data.objects[0].particles as Record<string, unknown>;
  eq('saved fields, the texture as a ref', [saved.rate, saved.lifetime, saved.shape, saved.texture], [12, [0.5, 1.5], 'sphere', { asset: 'spark-png', index: 0 }]);
  const back = new Scene();
  const warnings: string[] = [];
  applySceneData(back, data, { mesh: () => null, texture: (r) => ('asset' in r && r.asset === 'spark-png' ? sprite : null) }, warnings);
  const loaded = back.findByName('Fx')!.getComponent(ParticleSystem)!;
  eq('loads back', [loaded.rate, loaded.lifetime, loaded.color, loaded.shape, loaded.blend, loaded.space, loaded.box, loaded.texture === sprite, warnings], [
    12, [0.5, 1.5], [0.2, 0.4, 1, 1], 'sphere', 'alpha', 'local', [2, 1, 3], true, [],
  ]);
  const odd = serializeScene(scene);
  Object.assign(odd.objects[0].particles!, { shape: 'torus', blend: 'glow', space: 'galaxy', lifetime: [1], texture: { asset: 'gone', index: 0 } });
  const fixed = new Scene();
  const w2: string[] = [];
  applySceneData(fixed, odd, { mesh: () => null, texture: () => null }, w2);
  const f = fixed.findByName('Fx')!.getComponent(ParticleSystem)!;
  eq('unknown values fall back, a missing texture warns', [f.shape, f.blend, f.space, f.lifetime, f.texture, w2.length], ['cone', 'additive', 'world', [0.8, 1.6], null, 1]);

  const copy = ps.clone();
  copy.lifetime[0] = 9;
  copy.color[0] = 0;
  check('clone copies the lists', ps.lifetime[0] === 0.5 && ps.color[0] === 0.2 && copy.texture === sprite && copy.rate === 12);
  const rate = bindField(ps.gameObject, 'particles.rate');
  const out = new Float32Array(1);
  rate?.read(out, 0);
  check('particle fields can be animated', !!rate && out[0] === 12);
  rate?.write([30], 0);
  eq('and written by a clip', ps.rate, 30);
}
