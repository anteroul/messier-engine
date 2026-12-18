import type { ScriptList } from '../demos/shared';
import type { Vec3 } from '../engine';

// Lanternfall's scripts (source strings, as they'd be written in the Scripts tab). tsc never sees them here:
// tests/unit/lanternfall.test.ts type-checks them against the script types and plays them.

const FREE_FLY_SCRIPT = `import { Script, input } from 'messier';

/**
 * A free camera for looking around the valley: WASD / arrows to fly where it looks, Q / E down and up, Shift to go
 * faster; hold the right mouse button (or click to lock the pointer) and move the mouse to look.
 */
export default class FreeFly extends Script {
  /** Meters per second. */
  speed = 25;
  /** Speed while Shift is held. */
  fast = 120;
  /** Degrees turned per pixel of mouse movement. */
  sensitivity = 0.15;
  private _yaw = 0;
  private _pitch = 0;

  start(): void {
    const [pitch, yaw] = this.transform.getEulerDeg();
    this._pitch = pitch;
    this._yaw = yaw;
  }

  update(dt: number): void {
    if (input.pressed('MouseLeft')) input.lockPointer();
    if (input.isDown('MouseRight') || input.pointerLocked) {
      const [dx, dy] = input.mouseDelta;
      this._yaw -= dx * this.sensitivity;
      this._pitch = Math.max(-89, Math.min(89, this._pitch - dy * this.sensitivity));
      this.transform.setEulerDeg(this._pitch, this._yaw, 0);
    }
    const speed = (input.isDown('ShiftLeft', 'ShiftRight') ? this.fast : this.speed) * dt;
    const forward = (input.isDown('KeyW', 'ArrowUp') ? 1 : 0) - (input.isDown('KeyS', 'ArrowDown') ? 1 : 0);
    const right = (input.isDown('KeyD', 'ArrowRight') ? 1 : 0) - (input.isDown('KeyA', 'ArrowLeft') ? 1 : 0);
    const up = (input.isDown('KeyE') ? 1 : 0) - (input.isDown('KeyQ') ? 1 : 0);
    const m = this.transform.worldMatrix;
    const p = this.transform.position;
    // The camera looks along its local −Z; its right is local +X.
    for (let i = 0; i < 3; i++) p[i] += (right * m[i] - forward * m[8 + i]) * speed + (i === 1 ? up * speed : 0);
    this.transform.position = p;
  }
}
`;

/**
 * The benchmark flight: `path` is a list of [camera position, look target] pairs the camera passes through at even
 * times, smoothly (Catmull-Rom).
 */
function benchmarkScript(path: readonly (readonly [Vec3, Vec3])[]): string {
  const keys = JSON.stringify(path.map(([p, l]) => [p.map((v) => +v.toFixed(2)), l.map((v) => +v.toFixed(2))]));
  return `import { Script, Text2D, profiler, sceneManager, type Vec3 } from 'messier';

/** [camera position, look target] pairs the flight passes through at even times. */
const PATH: [Vec3, Vec3][] = ${keys};

/** What a benchmark run measured. Frame times are milliseconds between frames. */
interface BenchmarkResult {
  seconds: number;
  frames: number;
  avgMs: number;
  avgFps: number;
  /** The average of the slowest 1% of frames, as frames per second. */
  low1Fps: number;
  worstMs: number;
  /** The engine's CPU time per frame (its top-level profiler sections together). */
  cpuMs: number;
  /** GPU time per frame (all passes), where the device can time passes; -1 otherwise. */
  gpuMs: number;
  /** Average milliseconds per frame of each CPU section ('parent > child') and each GPU pass. */
  sections: Record<string, number>;
  passes: Record<string, number>;
}

/** Where a page running the benchmark (tests/benchmark/run.mjs) watches it: its state, and the result at the end. */
interface BenchmarkStatus {
  state: 'loading' | 'settling' | 'running' | 'done' | 'failed';
  result?: BenchmarkResult;
}

const catmullRom = (a: number, b: number, c: number, d: number, t: number) =>
  0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t);

function along(path: Vec3[], u: number): Vec3 {
  const n = path.length - 1;
  const f = Math.min(n - 1e-6, Math.max(0, u * n));
  const i = Math.floor(f), t = f - i;
  const at = (k: number) => path[Math.min(n, Math.max(0, k))];
  const out: Vec3 = [0, 0, 0];
  for (let c = 0; c < 3; c++) out[c] = catmullRom(at(i - 1)[c], at(i)[c], at(i + 1)[c], at(i + 2)[c], t);
  return out;
}

/**
 * Lanternfall's benchmark: loads the Valley scene into this one, waits for it to settle, then flies the camera along a
 * fixed path for \`duration\` seconds while the profiler records every frame. At the end it shows the numbers and
 * logs them as JSON (a line starting with "[benchmark]").
 */
export default class Benchmark extends Script {
  /** Seconds of flight. */
  duration = 60;
  /** Seconds to wait once the valley is in, before measuring (pipelines, uploads, the first shadow maps). */
  settle = 2;
  private _clock = 0;
  private status: BenchmarkStatus = { state: 'loading' };
  private frameMs: number[] = [];
  private cpuMs = 0;
  private gpuMs = 0;
  private gpuFrames = 0;
  private sections = new Map<string, number>();
  private passes = new Map<string, number>();
  private label: Text2D | null = null;

  async start(): Promise<void> {
    (globalThis as { messierBenchmark?: BenchmarkStatus }).messierBenchmark = this.status;
    this.label = this.scene.findByName('Benchmark Status')?.getComponent(Text2D) ?? null;
    this.show('Loading the valley…');
    this.fly(0);
    if (!this.scene.findByName('Lanterns') && !(await sceneManager.loadAdditive('Valley'))) {
      this.status.state = 'failed';
      this.show('The Valley scene did not load: play the Benchmark from a build, or from the editor with both scenes in the build.');
      return;
    }
    // The Valley's own hint is for its free camera.
    this.scene.findByName('Controls')?.setActive(false);
    profiler.enabled = true;
    this.status.state = 'settling';
  }

  update(dt: number): void {
    const state = this.status.state;
    if (state === 'settling') {
      this._clock += dt;
      this.show('Settling…');
      if (this._clock >= this.settle) {
        this._clock = 0;
        this.status.state = 'running';
      }
    } else if (state === 'running') {
      this.record();
      this._clock += dt;
      this.show('Benchmark ' + Math.min(this.duration, this._clock).toFixed(0) + ' / ' + this.duration + ' s');
      if (this._clock >= this.duration) this.finish();
    }
  }

  lateUpdate(): void {
    this.fly(this.status.state === 'running' ? this._clock / this.duration : this.status.state === 'done' ? 1 : 0);
  }

  private fly(u: number): void {
    this.transform.position = along(PATH.map((k) => k[0]), u);
    this.transform.lookAt(along(PATH.map((k) => k[1]), u));
  }

  /** Adds the profiler's last finished frame. */
  private record(): void {
    this.frameMs.push(profiler.frameMs);
    this.cpuMs += profiler.cpuMs;
    const parents: string[] = [];
    for (const s of profiler.sections) {
      parents[s.depth] = s.name;
      if (s.depth > 1) continue;
      const key = s.depth ? parents[0] + ' > ' + s.name : s.name;
      this.sections.set(key, (this.sections.get(key) ?? 0) + s.ms);
    }
    if (profiler.gpuSupported && profiler.gpu.length) {
      this.gpuMs += profiler.gpuMs;
      this.gpuFrames++;
      for (const p of profiler.gpu) this.passes.set(p.name, (this.passes.get(p.name) ?? 0) + p.ms);
    }
  }

  private finish(): void {
    profiler.enabled = false;
    const frames = this.frameMs.length || 1;
    const sorted = [...this.frameMs].sort((a, b) => b - a);
    const slowest = sorted.slice(0, Math.max(1, Math.round(frames / 100)));
    const avgMs = this.frameMs.reduce((a, b) => a + b, 0) / frames;
    const low1Ms = slowest.reduce((a, b) => a + b, 0) / slowest.length;
    const round = (v: number) => Math.round(v * 100) / 100;
    const per = (m: Map<string, number>, n: number) => Object.fromEntries([...m].map(([k, v]) => [k, round(v / Math.max(1, n))]));
    const result: BenchmarkResult = {
      seconds: round(this._clock),
      frames: this.frameMs.length,
      avgMs: round(avgMs),
      avgFps: round(1000 / avgMs),
      low1Fps: round(1000 / low1Ms),
      worstMs: round(sorted[0] ?? 0),
      cpuMs: round(this.cpuMs / frames),
      gpuMs: this.gpuFrames ? round(this.gpuMs / this.gpuFrames) : -1,
      sections: per(this.sections, frames),
      passes: per(this.passes, this.gpuFrames),
    };
    this.status.result = result;
    this.status.state = 'done';
    console.log('[benchmark] ' + JSON.stringify(result));
    this.show(
      'Average ' + result.avgFps.toFixed(1) + ' fps (' + result.avgMs.toFixed(2) + ' ms)   1% low ' + result.low1Fps.toFixed(1) +
        ' fps   worst ' + result.worstMs.toFixed(1) + ' ms\\nCPU ' + result.cpuMs.toFixed(2) + ' ms   GPU ' +
        (result.gpuMs < 0 ? 'not timed' : result.gpuMs.toFixed(2) + ' ms'),
    );
  }

  private show(text: string): void {
    if (this.label) this.label.text = text;
  }
}
`;
}

export function lanternfallScripts(benchmarkPath: readonly (readonly [Vec3, Vec3])[]): ScriptList {
  return [
    ['FreeFly', FREE_FLY_SCRIPT],
    ['Benchmark', benchmarkScript(benchmarkPath)],
  ];
}
