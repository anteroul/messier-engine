import { Renderer, type RenderStats } from './renderer';
import { Scene, type GameObject } from './scene';
import { Camera } from './camera';
import { OverlayBuilder } from './overlay';
import { input } from './input';
import { audio } from './audio';
import { updateAudioSources } from './audioSource';
import { updateAnimators } from './animator';
import { updateParticles } from './particles';
import { layoutUI, ui, updateUI } from './gameUI';
import { updateStreaming } from './streaming';
import { clearTweens, updateTweens } from './tween';
import { updateNavigation } from './navigation';
import { draw2d } from './draw2d';
import { Signal } from './signal';
import { Time } from './time';
import { profiler } from './profiler';
import { quality } from './quality';
import { initPhysics } from './physics';

export interface FrameInfo {
  dt: number;
  /** Seconds since the engine started. */
  time: number;
  /** Seconds since Play mode started (Time.time; 0 when not playing). */
  playTime: number;
  /** Fixed-step interpolation factor (Time.alpha). */
  alpha: number;
}

type FrameCallback = (frame: FrameInfo) => void;

/**
 * Owns the main loop. Each frame: gamepads are read and UI layouts placed; while playing, the UI handles its input, then
 * fixed steps (fixedUpdate, physics) → update → tweens and timers → navigation → animators → lateUpdate → scene streaming; then
 * particle emitters, input edges reset,
 * world matrices sync, hooks, render, and deferred destroys. Keys, the mouse and touches arrive as DOM events between
 * frames, so they're current before the frame starts.
 */
export class Engine {
  /** Emitted after the active scene changes. */
  readonly sceneChanged = new Signal<[scene: Scene, previous: Scene]>();
  /** Free view (the editor's viewport camera), used when no scene camera is in use. */
  readonly camera = new Camera();
  /** Render through the scene's active camera (Scene.activeCamera) when it has one, instead of `camera`. */
  useSceneCamera = true;
  /** The scene camera the current frame is rendered through, or null when it uses `camera`. */
  viewObject: GameObject | null = null;
  readonly overlay = new OverlayBuilder();
  playing = false;
  showGrid = true;
  /** Draws screen-space 2D (HUD, UI). The editor hides it in its 3D view, so the UI doesn't cover the world. */
  showScreen2D = true;
  fps = 0;

  private _scene = new Scene();
  private time = 0;
  private last = 0;
  private frameHandle = 0;
  private fpsAccum = 0;
  private fpsFrames = 0;
  private readonly sceneView = new Camera();
  private readonly beforeRenderHooks: FrameCallback[] = [];
  private readonly afterRenderHooks: ((stats: RenderStats) => void)[] = [];

  private constructor(readonly renderer: Renderer) {}

  static async create(canvas: HTMLCanvasElement): Promise<Engine> {
    const [renderer] = await Promise.all([Renderer.create(canvas), initPhysics()]);
    return new Engine(renderer);
  }

  /** Called every frame after the scene update and before rendering (build overlay here). */
  /** The view the current frame is rendered from: the scene camera's, or `camera`. */
  get view(): Camera {
    return this.viewObject ? this.sceneView : this.camera;
  }

  /** The active scene: the one that updates and renders. */
  get scene(): Scene {
    return this._scene;
  }

  /**
   * Makes `scene` the active one. While playing, the previous scene stops running (onDisable/onDestroy) and the new
   * one starts. Scenes are plain objects, so keep the ones you want to return to.
   */
  setActiveScene(scene: Scene): void {
    const prev = this._scene;
    if (scene === prev) return;
    // Pointers held and the focus belong to the old scene's widgets.
    ui.reset();
    if (this.playing) {
      prev.setRunning(false);
      scene.physics.reset(scene);
      scene.setRunning(true);
    }
    this._scene = scene;
    this.viewObject = null;
    this.sceneChanged.emit(scene, prev);
  }

  onBeforeRender(cb: FrameCallback): void {
    this.beforeRenderHooks.push(cb);
  }

  onAfterRender(cb: (stats: RenderStats) => void): void {
    this.afterRenderHooks.push(cb);
  }

  setPlaying(playing: boolean): void {
    if (playing === this.playing) return;
    this.playing = playing;
    Time.reset();
    // Keys held across Play/Stop would otherwise stay down in the next session; so would a pressed button.
    input.reset();
    ui.reset();
    // Tweens and timers belong to the session that started them.
    clearTweens();
    // Stop silences everything, including sounds with no owner.
    if (!playing) audio.stopAll();
    if (playing) this.scene.physics.reset(this.scene);
    this.scene.setRunning(playing);
  }

  start(): void {
    if (this.frameHandle) return;
    this.last = performance.now();
    const tick = (now: number) => {
      this.frameHandle = requestAnimationFrame(tick);
      const frameMs = now - this.last;
      const dt = Math.min(0.1, frameMs / 1000);
      this.last = now;
      this.step(dt, frameMs);
    };
    this.frameHandle = requestAnimationFrame(tick);
  }

  stop(): void {
    cancelAnimationFrame(this.frameHandle);
    this.frameHandle = 0;
  }

  /** `frameMs`: the real time since the previous frame (`dt` is capped), for the profiler. */
  private step(dt: number, frameMs = dt * 1000): void {
    this.time += dt;
    this.fpsAccum += dt;
    this.fpsFrames++;
    if (this.fpsAccum >= 0.5) {
      this.fps = this.fpsFrames / this.fpsAccum;
      this.fpsAccum = 0;
      this.fpsFrames = 0;
    }

    // Profiler sections (no-ops unless profiler.enabled): the frame's phases, in order.
    const p = profiler;
    const scene = this._scene;
    // Keys and the mouse arrive as events between frames; gamepads are read now. Layouts place their children, and
    // while playing the UI takes its share of the input before the scripts see it.
    input.beginFrame();
    layoutUI(scene);
    if (this.playing) updateUI(scene);
    if (this.playing) {
      p.begin('fixed update');
      const steps = Time.beginFrame(dt);
      for (let i = 0; i < steps; i++) {
        scene.fixedUpdate(Time.fixedDeltaTime);
        Time.fixedStepDone();
      }
      p.end();
      p.begin('update');
      scene.updateBehaviours(Time.deltaTime, Time.time);
      p.end();
      p.begin('tweens');
      updateTweens(Time.deltaTime, Time.unscaledDeltaTime);
      p.end();
      p.begin('navigation');
      updateNavigation(scene, Time.deltaTime);
      p.end();
      p.begin('animation');
      updateAnimators(scene, Time.deltaTime);
      p.end();
      p.begin('late update');
      scene.lateUpdate(Time.deltaTime);
      p.end();
      // Streamed scenes come and go by where things ended up this frame.
      updateStreaming(scene);
    }
    // Particles follow game time in Play (a paused game freezes them); the editor previews them in real time.
    p.begin('particles');
    updateParticles(scene, this.playing ? Time.deltaTime : dt);
    p.end();
    input.endFrame();
    p.begin('matrices');
    scene.updateMatrices();
    p.end();
    p.begin('render');
    this.render(scene, dt, frameMs);
    p.end();
    // Scripts' mouse rays go through the view this frame was rendered from.
    input.setView(this.view, this.renderer.canvas.clientWidth, this.renderer.canvas.clientHeight);
    p.begin('audio');
    // After render() placed the scene camera: the listener is where the picture is taken from.
    updateAudioSources(scene);
    audio.update(scene, this.view);
    p.end();
    p.begin('cleanup');
    // Immediate 2D drawing lasts one frame, rendered or not.
    draw2d.clear();
    scene.processDestroyed();
    p.end();
    p.endFrame(frameMs);
  }

  private render(scene: Scene, dt: number, frameMs: number): void {
    // After the update, so a camera moved by a behaviour is rendered where it is now.
    const camObj = this.useSceneCamera ? scene.activeCamera() : null;
    this.viewObject = camObj;
    camObj?.camera!.applyTo(this.sceneView, camObj.worldMatrix);
    const view = this.view;
    const canvas = this.renderer.canvas;
    // Hidden viewport (e.g. the editor's Scripts tab): keep simulating, skip drawing.
    if (canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    // `auto` quality follows the frame rate of the frames actually drawn.
    quality.frame(frameMs / 1000);
    view.aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    this.overlay.begin(view, canvas.clientHeight);
    const frame: FrameInfo = { dt, time: this.time, playTime: this.playing ? Time.time : 0, alpha: this.playing ? Time.alpha : 0 };
    profiler.begin('hooks');
    for (const cb of this.beforeRenderHooks) cb(frame);
    profiler.end();

    const stats = this.renderer.render(scene, view, {
      time: this.time,
      alpha: frame.alpha,
      // The grid is an editing aid, not part of the game's view.
      grid: this.showGrid && !camObj,
      overlay: this.overlay,
      draw2d,
      screen2D: this.showScreen2D,
    });
    for (const cb of this.afterRenderHooks) cb(stats);
  }
}
