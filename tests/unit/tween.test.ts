import { check, eq, near } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { Behaviour } from '@root/src/engine/behaviours.ts';
import { quat } from '@root/src/engine/math.ts';
import { EASINGS, after, activeTweens, clearTweens, every, tween, updateTweens } from '@root/src/engine/tween.ts';
import { MemoryStorage, SaveData, type SaveStorage } from '@root/src/engine/saveData.ts';

// Tweens, timers and save data.

const step = (seconds: number, unscaled = seconds) => updateTweens(seconds, unscaled);
const settle = () => new Promise((r) => setTimeout(r, 0));

// ---- easing curves go from 0 to 1
for (const [name, f] of Object.entries(EASINGS)) near(`${name} starts at 0 and ends at 1`, [f(0), f(1)], [0, 1], 1e-9);
check('easeOut is ahead of linear halfway, easeIn behind', EASINGS.easeOut(0.5) > 0.5 && EASINGS.easeIn(0.5) < 0.5);
check('backOut overshoots', Math.max(...Array.from({ length: 50 }, (_, i) => EASINGS.backOut(i / 49))) > 1);

// ---- numbers and lists on any object; awaiting a tween
{
  clearTweens();
  const o = { x: 0, color: [0, 0, 0, 1] };
  const t = tween(o, { x: 10, color: [1, 0.5, 0, 1] }, 1, { ease: 'linear' });
  step(0.25);
  near('a quarter of the way', [o.x, ...o.color], [2.5, 0.25, 0.125, 0, 1]);
  let finished: boolean | null = null;
  void t.then((f) => (finished = f));
  step(0.8);
  await settle();
  check('it ends exactly where asked, and resolves true', o.x === 10 && o.color[1] === 0.5 && finished === true && !t.isPlaying);
  check('and is gone', activeTweens().tweens === 0);
  check('awaiting a finished one resolves at once', (await t) === true);
}

// ---- delay, yoyo repeats, forever, stop
{
  clearTweens();
  const o = { v: 0 };
  tween(o, { v: 1 }, 1, { ease: 'linear', delay: 0.5, repeat: 1, yoyo: true });
  step(0.4);
  eq('waits out its delay', o.v, 0);
  step(0.6); // 0.5 s into the first run
  near('then runs', o.v, 0.5);
  step(0.75); // 0.25 s into the way back
  near('a yoyo repeat comes back', o.v, 0.75);
  step(1);
  eq('and ends at the start', o.v, 0);
  const loop = { v: 0 };
  const forever = tween(loop, { v: 1 }, 1, { ease: 'linear', repeat: -1 });
  for (let i = 0; i < 10; i++) step(0.5);
  check('repeat -1 goes on', forever.isPlaying);
  forever.stop(true);
  check('stop(true) ends it at its end', loop.v === 1 && !forever.isPlaying);
  const p = { v: 0 };
  const paused = tween(p, { v: 1 }, 1, { ease: 'linear' });
  step(0.5);
  paused.pause();
  step(1);
  paused.resume();
  step(0.25);
  near('pause holds it', p.v, 0.75);
  let stopped: boolean | null = null;
  void paused.then((f) => (stopped = f));
  paused.stop();
  await settle();
  check('stop() leaves it where it is and resolves false', p.v === 0.75 && stopped === false);
  const y = { v: 0 };
  const there = tween(y, { v: 1 }, 1, { ease: 'linear', repeat: 2, yoyo: true });
  step(0.5);
  there.stop(true);
  const back = { v: 0 };
  const yoyoOnce = tween(back, { v: 1 }, 1, { ease: 'linear', repeat: 1, yoyo: true });
  step(0.5);
  yoyoOnce.stop(true);
  eq('stop(true) ends a yoyo where it would have: out and back twice ends out, once ends back', [y.v, back.v], [1, 0]);
  const fast = { v: 0 };
  tween(fast, { v: 1 }, 0.01, { ease: 'linear', repeat: -1, yoyo: true });
  step(10.005);
  near('a long frame skips the runs it covers at once', fast.v, 0.5, 1e-6);
  const zero = { v: 0 };
  tween(zero, { v: 3 }, 0);
  step(0);
  eq('no duration: it jumps there', zero.v, 3);
  clearTweens();
}

// ---- transforms: positions by lists, rotations the short way round
{
  clearTweens();
  const scene = new Scene();
  const o = scene.add(new GameObject('Door'));
  scene.setRunning(true);
  const position = o.transform.position;
  tween(o.transform, { position: [0, 4, 0], rotation: quat.fromEulerDeg(0, 90, 0) }, 1, { ease: 'linear' });
  step(0.5);
  near('the position moves, in the same array', o.transform.position, [0, 2, 0], 1e-6);
  check('(still the same array)', o.transform.position === position);
  near('the rotation turns halfway, and stays a unit quaternion', [quat.toEulerDeg(o.transform.rotation)[1], Math.hypot(...o.transform.rotation)], [45, 1], 1e-4);
  scene.setRunning(false);
}

// ---- owners: a behaviour's tweens and timers wait while it's off and go with it
class Spinner extends Behaviour {
  static readonly typeName = 'Spinner';
}
{
  clearTweens();
  const scene = new Scene();
  const o = scene.add(new GameObject('Spinner'));
  const b = o.attachComponent(new Spinner());
  scene.setRunning(true);
  const box = { v: 0 };
  const t = b.tween(box, { v: 1 }, 1, { ease: 'linear' });
  let fired = 0;
  b.after(0.5, () => fired++);
  b.enabled = false;
  step(1);
  check('switched off, they wait', box.v === 0 && fired === 0 && t.isPlaying);
  b.enabled = true;
  step(0.5);
  check('switched on, they go on', box.v === 0.5 && fired === 1);
  let finished: boolean | null = null;
  void t.then((f) => (finished = f));
  let resumed = false;
  void (async () => {
    await b.after(5);
    resumed = true;
  })();
  GameObject.destroy(o);
  scene.processDestroyed();
  step(10);
  await settle();
  check('destroyed, they\'re dropped: code awaiting them doesn\'t go on', finished === null && !resumed && activeTweens().tweens === 0 && activeTweens().timers === 0);

  const plain = new GameObject('Not in a scene yet');
  const free = tween(plain.transform, { position: [1, 1, 1] }, 1);
  step(0.5);
  check('an object not in a scene yet holds its tweens', plain.transform.position[0] === 0 && free.isPlaying);
  scene.add(plain);
  step(1);
  near('and they run once it\'s added', plain.transform.position, [1, 1, 1]);

  const other = scene.add(new GameObject('Left behind'));
  const leftBehind = tween(other.transform, { position: [5, 0, 0] }, 1);
  scene.setRunning(false); // another scene loaded, or Play stopped
  step(0.5);
  check('a scene that stopped drops its objects\' tweens', !leftBehind.isPlaying && other.transform.position[0] === 0);
  clearTweens();
}

// ---- async hooks and callbacks: an error after an await is reported like any other
class Waiter extends Behaviour {
  static readonly typeName = 'Waiter';
  async start(): Promise<void> {
    await this.after(0.5);
    throw new Error('late');
  }
}
{
  clearTweens();
  const scene = new Scene();
  const o = scene.add(new GameObject('Waiter'));
  const w = o.attachComponent(new Waiter());
  const errors: string[] = [];
  scene.behaviourError.connect((_b, err, hook) => errors.push(`${hook}: ${(err as Error).message}`));
  scene.setRunning(true);
  scene.updateBehaviours(0.016, 0); // runs start()
  step(0.5);
  await settle();
  eq('an async start() that throws after awaiting a timer', errors, ['start: late']);
  check('pauses its behaviour', w._failed);
  scene.setRunning(false);

  const scene2 = new Scene();
  const b = scene2.add(new GameObject('Async')).attachComponent(new Spinner());
  const errors2: string[] = [];
  scene2.behaviourError.connect((_b, err, hook) => errors2.push(`${hook}: ${(err as Error).message}`));
  scene2.setRunning(true);
  b.after(0.1, async () => {
    await null;
    throw new Error('async');
  });
  step(0.1);
  await settle();
  eq('an async timer callback', errors2, ['after: async']);
  scene2.setRunning(false);
  clearTweens();
}

// ---- errors: a callback that throws is reported to its behaviour, which pauses; the rest go on
{
  clearTweens();
  const scene = new Scene();
  const o = scene.add(new GameObject('Thrower'));
  const b = o.attachComponent(new Spinner());
  const errors: string[] = [];
  scene.behaviourError.connect((_b, err, hook) => errors.push(`${hook}: ${(err as Error).message}`));
  scene.setRunning(true);
  let ticks = 0;
  b.every(0.5, () => ticks++);
  b.after(1, () => {
    throw new Error('boom');
  });
  const box = { v: 0 };
  tween(box, { v: 1 }, 4, { ease: 'linear' });
  step(1);
  eq('reported with what threw', errors, ['after: boom']);
  check('the behaviour is paused, and so are its timers', b._failed && ticks === 2);
  step(1);
  check('while others go on', ticks === 2 && box.v === 0.5);
  const getterOnly = { get v() { return 0; } };
  const error = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => logged.push(args);
  const bad = tween(getterOnly, { v: 1 }, 1);
  step(0.5);
  console.error = error;
  check('a tween that can\'t write its target ends, with the error in the console', !bad.isPlaying && logged.length === 1 && box.v === 0.625);
  scene.setRunning(false);
  clearTweens();
}

// ---- timers, scaled and unscaled time
{
  clearTweens();
  let once = 0, ticks = 0, unscaledTicks = 0;
  after(1, () => once++);
  const t = every(0.25, () => ticks++);
  every(0.25, () => unscaledTicks++, { unscaled: true });
  for (let i = 0; i < 8; i++) step(0.125);
  eq('after fires once; every on each interval', [once, ticks, unscaledTicks], [1, 4, 4]);
  for (let i = 0; i < 4; i++) step(0, 0.125);
  eq('a paused game (no scaled time) holds scaled timers, not unscaled ones', [ticks, unscaledTicks], [4, 6]);
  t.cancel();
  step(1);
  eq('cancelled, it stops', ticks, 4);
  let resolved = false;
  void after(0.5).then(() => (resolved = true));
  step(0.5);
  await settle();
  check('awaiting after() waits that long', resolved);
  let chained = 0;
  after(0.1, () => void after(0.1, () => chained++));
  step(0.1);
  step(0.1);
  eq('a timer started from a timer runs from the next frame', chained, 1);
  let later = 0;
  after(0.05, () => {
    clearTweens();
    after(0.1, () => (later += 10));
  });
  const skipped = after(0.1, () => later++);
  step(0.1);
  check('(the one after it is dropped)', !skipped.isPending);
  eq('clearTweens from a callback drops the rest of that frame, and keeps what it starts', [later, activeTweens().timers], [0, 1]);
  step(0.1);
  eq('which runs', later, 10);
  clearTweens();
  eq('clearTweens stops everything', activeTweens(), { tweens: 0, timers: 0 });
}

// ---- save data
{
  const storage = new MemoryStorage();
  const a = new SaveData();
  a.setStorage(storage, 'Game A');
  const b = new SaveData();
  b.setStorage(storage, 'Game B');
  a.set('best', 1200);
  a.set('settings', { volume: 0.5, invert: true });
  a.set('levels', [1, 2, 3]);
  b.set('best', 7);
  eq('values come back as they went in', [a.get('best', 0), a.get('settings', {}), a.get('levels', [])], [1200, { volume: 0.5, invert: true }, [1, 2, 3]]);
  eq('missing keys give the fallback', a.get('nothing', 'x'), 'x');
  eq('each game has its own', [b.get('best', 0), a.keys().sort(), b.keys()], [7, ['best', 'levels', 'settings'], ['best']]);
  a.delete('levels');
  a.set('best', undefined);
  eq('delete, and setting undefined deletes', a.keys(), ['settings']);
  let threw = false;
  try {
    a.set('fn', () => 1);
  } catch {
    threw = true;
  }
  check('a function can\'t be saved', threw && !a.has('fn'));
  storage.setItem('messier.save/Game A/broken', '{not json');
  eq('a corrupt value gives the fallback', a.get('broken', 5), 5);
  eq('all()', b.all(), { best: 7 });
  a.clear();
  eq('clear() takes only that game\'s', [a.keys(), b.keys()], [[], ['best']]);

  // A browser that refuses to store (full, blocked) keeps values in memory, with one warning.
  const refusing: SaveStorage = {
    length: 0,
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {},
    key: () => null,
  };
  const c = new SaveData();
  c.setStorage(refusing, 'Game C');
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (m: string) => warnings.push(m);
  c.set('a', 1);
  c.set('b', 2);
  console.warn = warn;
  eq('refused: kept in memory, warned once', [c.get('a', 0), c.get('b', 0), warnings.length], [1, 2, 1]);
}
