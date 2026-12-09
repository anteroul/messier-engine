import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Behaviour } from '@root/src/engine/behaviours.ts';
import { sceneManager, type SceneSource } from '@root/src/engine/sceneManager.ts';
import { SceneStreamer, updateStreaming } from '@root/src/engine/streaming.ts';
import { CameraComponent } from '@root/src/engine/camera.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';
import type { Engine } from '@root/src/engine/engine.ts';

// Loading scenes asynchronously: progress, preloading, overlapping loads; streaming scenes into the running one
// (additively), by hand and with SceneStreamer.

const events: string[] = [];
class Probe extends Behaviour {
  static readonly typeName = 'Probe';
  awake(): void {
    events.push(`awake ${this.gameObject.name}`);
  }
  start(): void {
    events.push(`start ${this.gameObject.name}`);
  }
  onDestroy(): void {
    events.push(`destroy ${this.gameObject.name}`);
  }
}

/** A stand-in for the engine: an active scene that runs, as the game page has it. */
function stage(first: Scene) {
  first.setRunning(true);
  return {
    scene: first,
    setActiveScene(next: Scene) {
      this.scene.setRunning(false);
      next.setRunning(true);
      this.scene = next;
    },
  };
}

/** A build of scenes whose loads finish when the test says so, reporting progress on the way. */
function source(names: string[]) {
  const loads: { index: number; finish: () => void; progress?: (f: number) => void }[] = [];
  const src: SceneSource = {
    names,
    load(index, progress) {
      return new Promise((resolve) => {
        progress?.(0);
        loads.push({
          index,
          progress,
          finish: () => {
            progress?.(1);
            const s = new Scene();
            const o = s.add(new GameObject(`${names[index]} Thing`));
            o.transform.position = [1, 2, 3];
            o.attachComponent(new Probe());
            resolve(s);
          },
        });
      });
    },
  };
  return { src, loads };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

// ---- progress, preloading and overlapping loads
{
  const first = new Scene();
  const engine = stage(first);
  const { src, loads } = source(['A', 'B', 'C']);
  sceneManager.attach(engine as unknown as Engine, src, 0);
  const seen: number[] = [];
  const off = sceneManager.loadProgress.connect((f) => seen.push(Math.round(f * 100) / 100));
  const b = sceneManager.loadScene('B');
  check('loading', sceneManager.isLoading && sceneManager.progress === 0);
  loads[0].progress!(0.5);
  near('progress follows the load', sceneManager.progress, 0.5);
  loads[0].finish();
  const scene = await b;
  check('the loaded scene is active and running', engine.scene === scene && scene!.running && !first.running && sceneManager.activeSceneName === 'B');
  check('and nothing loads any more', !sceneManager.isLoading && sceneManager.progress === 1);
  eq('loadProgress reported each step and the end', seen, [0, 0.5, 1, 1]);
  off();

  // Preloading: the scene loads in the background; loading it later is instant (no second load).
  const pre = sceneManager.preload('C');
  check('a preload loads in the background', loads.length === 2 && sceneManager.isLoading && engine.scene === scene);
  loads[1].finish();
  check('and resolves to whether it loaded', (await pre) === true);
  const c = await sceneManager.loadScene('C');
  check('loadScene takes the preloaded scene, without loading again', loads.length === 2 && engine.scene === c && c!.findByName('C Thing') !== null);

  // Overlapping loads: the last one wins, the other is thrown away.
  const toA = sceneManager.loadScene('A');
  const toB = sceneManager.loadScene('B');
  loads[3].finish();
  loads[2].finish();
  const [a2, b2] = await Promise.all([toA, toB]);
  check('the last load wins', a2 === null && b2 !== null && engine.scene === b2);
  eq('unknown scenes warn and resolve to null', await sceneManager.loadScene('Nowhere'), null);
  sceneManager.detach();
}

// ---- additive: a scene's objects join the running one under their own root, and go again
{
  events.length = 0;
  const main = new Scene();
  const engine = stage(main);
  const { src, loads } = source(['Main', 'Chunk']);
  sceneManager.attach(engine as unknown as Engine, src, 0);
  const added: string[] = [];
  sceneManager.sceneAdded.connect((root, i) => added.push(`${root.name}:${i}`));
  const p = sceneManager.loadAdditive('Chunk', { position: [10, 0, 0] });
  loads[0].finish();
  const root = await p;
  check('the root is named after the scene, in the active scene, where it was asked', !!root && root.name === 'Chunk' && root.scene === main && root.transform.position[0] === 10);
  const thing = main.findByName('Chunk Thing')!;
  check('its objects keep their own positions under it', !!thing && thing.parent === root && thing.worldPosition()[0] === 11);
  main.updateBehaviours(1 / 60, 0);
  eq('they run with the active scene', events, ['awake Chunk Thing', 'start Chunk Thing']);
  eq('sceneAdded', added, ['Chunk:1']);
  check('listed as an additive scene', sceneManager.additiveScenes.length === 1 && sceneManager.additiveScenes[0] === root);
  check('unloading by name', sceneManager.unloadAdditive('Chunk') && sceneManager.additiveScenes.length === 0);
  main.processDestroyed();
  check('takes its objects away (onDestroy)', events.at(-1) === 'destroy Chunk Thing' && main.findByName('Chunk Thing') === null);
  check('a second unload finds nothing', !sceneManager.unloadAdditive('Chunk'));

  // A scene switch while an additive load is under way: the load is thrown away.
  const late = sceneManager.loadAdditive('Chunk');
  const other = new Scene();
  engine.setActiveScene(other);
  loads[1].finish();
  eq('an additive load finishing after a scene switch is dropped', await late, null);
  // Stopping the game drops loads in progress.
  const stopped = sceneManager.loadAdditive('Chunk');
  sceneManager.detach();
  loads[2].finish();
  eq('and so does detach()', await stopped, null);
}

// ---- SceneStreamer: in when the target comes near, out when it's gone a quarter further
{
  events.length = 0;
  const world = new Scene();
  const engine = stage(world);
  const { src, loads } = source(['World', 'Cave']);
  sceneManager.attach(engine as unknown as Engine, src, 0);
  const cam = world.add(new GameObject('Camera'));
  cam.camera = new CameraComponent();
  cam.transform.position = [0, 0, 100];
  const zone = world.add(new GameObject('Cave Zone'));
  zone.transform.position = [0, 0, 0];
  const streamer = zone.attachComponent(new SceneStreamer({ sceneName: 'Cave', radius: 20 }));
  world.updateMatrices();
  updateStreaming(world);
  check('far away: nothing loads', loads.length === 0 && !streamer.isLoaded);
  cam.transform.position = [0, 0, 15];
  world.updateMatrices();
  updateStreaming(world);
  updateStreaming(world);
  check('within the radius: one load', loads.length === 1);
  loads[0].finish();
  await tick();
  check('then it\'s in, at the streamer', streamer.isLoaded && world.findByName('Cave')?.worldPosition()[2] === 0 && world.findByName('Cave Thing') !== null);
  cam.transform.position = [0, 0, 24];
  world.updateMatrices();
  updateStreaming(world);
  check('just past the radius it stays (no flicker)', streamer.isLoaded);
  cam.transform.position = [0, 0, 26];
  world.updateMatrices();
  updateStreaming(world);
  world.processDestroyed();
  check('a quarter further it goes', !streamer.isLoaded && world.findByName('Cave Thing') === null);
  const player = world.add(new GameObject('Player'));
  player.transform.position = [0, 0, 5];
  streamer.target = 'Player';
  world.updateMatrices();
  updateStreaming(world);
  loads[1].finish();
  await tick();
  check('a named target counts instead of the camera', streamer.isLoaded);
  streamer.enabled = false;
  updateStreaming(world);
  world.processDestroyed();
  check('switched off, it takes its scene away', !streamer.isLoaded && world.findByName('Cave Thing') === null);
  sceneManager.detach();

  const data = serializeScene(world);
  const back = new Scene();
  applySceneData(back, data, { mesh: () => null, texture: () => null });
  const s = back.findByName('Cave Zone')!.getComponent(SceneStreamer)!;
  eq('a streamer saves and loads', [s.sceneName, s.radius, s.target], ['Cave', 20, 'Player']);
}
