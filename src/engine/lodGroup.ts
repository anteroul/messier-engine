import { Component } from './component';
import { MeshRenderer } from './meshRenderer';
import { worldBounds } from './raycast';
import type { Camera } from './camera';
import type { Scene } from './scene';

// Hand-made levels of detail: an LODGroup's children are its levels, the first the most detailed, and only one is drawn,
// by the group's size on screen. (A single mesh's automatic chain is MeshRenderer.lod, lod.ts.) Each frame, before the
// renderer gathers its draws, updateLODGroups() picks every group's level and marks the other levels' mesh renderers
// hidden for that frame only, so nothing saved changes and their scripts keep running.

/** Fields saved with a scene. Keep in sync with clone(). */
export const LOD_GROUP_FIELDS = ['levels', 'cull'] as const;

type LODGroupOptions = Partial<Pick<LODGroup, (typeof LOD_GROUP_FIELDS)[number]>>;

export class LODGroup extends Component {
  /**
   * Per level (the object's children, in order): the screen size down to which it's drawn, largest first. Screen size
   * is the group's bounding sphere's radius over its distance, times the projection's cot(fov / 2): about the share of
   * half the screen's height it covers (see lod.ts). Children past the list are always drawn.
   */
  levels: number[] = [0.25, 0.1, 0.03];
  /** Below the last level's size: nothing is drawn (true), or the last level stays (false). */
  cull = false;
  /** The level drawn last (−1: none), for hysteresis. */
  _level = 0;

  constructor(opts: LODGroupOptions = {}) {
    super();
    Object.assign(this, opts);
  }

  /** The level for a screen size, given the one drawn last: it only changes a tenth past a boundary. */
  levelFor(screenSize: number, count: number): number {
    if (count <= 0) return 0;
    const current = this._level;
    const size = (i: number) => this.levels[i] ?? 0;
    let level = 0;
    while (level < count && screenSize < size(level)) level++;
    if (level >= count) level = this.cull ? -1 : count - 1;
    // Hysteresis: stay at the current level while within 10% of its boundaries.
    if (current >= 0 && current < count && level !== current) {
      const lower = size(current), upper = current > 0 ? size(current - 1) : Infinity;
      if (screenSize >= lower * 0.9 && screenSize < upper * 1.1) return current;
    } else if (current === -1 && level === count - 1 && screenSize < size(count - 1) * 1.1) return -1;
    return level;
  }

  clone(): LODGroup {
    const g = new LODGroup({ levels: [...this.levels], cull: this.cull });
    g.enabled = this.enabled;
    return g;
  }
}

/** Incremented every frame updateLODGroups() runs; a renderer hidden this frame carries its value. */
let lodFrame = 0;

/** Whether an LODGroup hides this renderer this frame (it's on a level other than its group's). */
export function lodHidden(r: MeshRenderer): boolean {
  return r._lodHiddenFrame === lodFrame;
}

/**
 * Picks every live LODGroup's level for a view from `camera`, and hides the other levels' mesh renderers this frame.
 * `bias` multiplies the size on screen (the quality tier's: below 1, coarser levels come nearer).
 */
export function updateLODGroups(scene: Scene, camera: Camera, bias = 1): void {
  lodFrame++;
  const groups = scene.query(LODGroup);
  if (!groups.length) return;
  const scale = camera.orthographic ? 0 : bias / Math.tan((camera.fovDeg * Math.PI) / 360);
  for (const g of groups) {
    const children = g.gameObject.children;
    const count = Math.min(g.levels.length, children.length);
    if (!count) continue;
    const box = worldBounds(g.gameObject);
    let level = 0;
    if (box && scale > 0) {
      const radius = Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]) / 2;
      const cx = (box.min[0] + box.max[0]) / 2, cy = (box.min[1] + box.max[1]) / 2, cz = (box.min[2] + box.max[2]) / 2;
      const distance = Math.max(1e-6, Math.hypot(cx - camera.position[0], cy - camera.position[1], cz - camera.position[2]));
      level = g.levelFor((radius / distance) * scale, count);
    }
    g._level = level;
    for (let i = 0; i < count; i++) {
      if (i === level) continue;
      children[i].traverse((o) => {
        for (const c of o.components) if (c instanceof MeshRenderer) c._lodHiddenFrame = lodFrame;
      });
    }
  }
}
