import { Component } from './component';
import type { GameObject, Scene } from './scene';
import { sceneManager } from './sceneManager';

// Scene streaming: a level split into scenes of the build that come and go with the player. Each SceneStreamer marks
// where a chunk belongs; `updateStreaming()` (every frame while the scene runs) loads its scene into the running one
// when the target comes near, and unloads it when the target has gone a quarter further than that.

/** Fields saved with a scene. Keep in sync with clone(). */
export const STREAMER_FIELDS = ['sceneName', 'radius', 'target'] as const;

/** How much further than `radius` the target goes before a chunk unloads, so it doesn't flicker at the edge. */
export const UNLOAD_MARGIN = 1.25;

type StreamerInit = Partial<Pick<SceneStreamer, (typeof STREAMER_FIELDS)[number]>>;

/**
 * Streams a scene of the build in around its object: it's loaded into the running scene (under its own root object,
 * at this object's position) when the target comes within `radius`, and unloaded when the target is a quarter further
 * away than that. The target is the object named `target` (the player), or the active camera.
 */
export class SceneStreamer extends Component {
  /** The build scene to stream in, by name. */
  sceneName = '';
  /** How near the target comes before it loads (meters). */
  radius = 50;
  /** The object whose distance counts, by name; empty: the active camera. */
  target = '';

  /** The root of its loaded scene, or null. */
  _root: GameObject | null = null;
  _loading = false;

  constructor(init: StreamerInit = {}) {
    super();
    Object.assign(this, init);
  }

  /** Whether its scene is in the running scene now. */
  get isLoaded(): boolean {
    return !!this._root && !this._root.isDestroyed;
  }

  /** Takes its scene away now (it comes back when the target comes near again). */
  unload(): void {
    const root = this._root;
    this._root = null;
    if (root && !root.isDestroyed) sceneManager.unloadAdditive(root);
  }

  clone(): SceneStreamer {
    const s = new SceneStreamer({ sceneName: this.sceneName, radius: this.radius, target: this.target });
    s.enabled = this.enabled;
    return s;
  }
}

let lastLive = new Set<SceneStreamer>();

/** Loads and unloads the scenes of every live SceneStreamer by distance. `Engine.step` calls it while playing. */
export function updateStreaming(scene: Scene): void {
  const live = new Set(scene.query(SceneStreamer));
  // A streamer that went away (disabled, deactivated, destroyed) takes its scene with it.
  for (const s of lastLive) if (!live.has(s)) s.unload();
  lastLive = live;
  let camera: GameObject | null | undefined;
  for (const s of live) {
    if (s._root?.isDestroyed) s._root = null;
    if (!s.sceneName || s._loading) continue;
    const target = s.target ? scene.findByName(s.target) : (camera ??= scene.activeCamera());
    if (!target) continue;
    const at = s.gameObject.worldPosition();
    const p = target.worldPosition();
    const d = Math.hypot(p[0] - at[0], p[1] - at[1], p[2] - at[2]);
    const radius = Number.isFinite(s.radius) ? Math.max(0, s.radius) : 0;
    if (!s._root && d <= radius) {
      s._loading = true;
      void sceneManager.loadAdditive(s.sceneName, { position: at }).then((root) => {
        s._loading = false;
        if (!root) return;
        // Gone or switched off while it loaded: it isn't wanted any more.
        if (!lastLive.has(s)) sceneManager.unloadAdditive(root);
        else s._root = root;
      });
    } else if (s._root && d > radius * UNLOAD_MARGIN) s.unload();
  }
}
