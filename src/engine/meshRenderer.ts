import { Component } from './component';
import type { Material } from './material';
import type { Mesh } from './mesh';
import type { Skin } from './skin';
import { Transform } from './transform';

/**
 * Draws a mesh with a material at its object's transform. Needs both to draw. A skinned mesh (mesh.skin) follows the
 * joints its skin names, found from this object (see skin.ts).
 */
export class MeshRenderer extends Component {
  mesh: Mesh | null = null;
  material: Material | null = null;
  castShadows = true;

  // The joints of the skin they were resolved for, and the hierarchy version then (any reparenting looks again).
  private _joints: (Transform | null)[] = [];
  private _jointsSkin: Skin | null = null;
  private _jointsVersion = -1;

  /** The joint objects of the mesh's skin (null where a path doesn't resolve); empty for rigid meshes. */
  get joints(): readonly (Transform | null)[] {
    const skin = this.mesh?.skin ?? null;
    if (!skin) return EMPTY;
    if (skin !== this._jointsSkin || this._jointsVersion !== Transform._hierarchyVersion) {
      this._joints = skin.resolve(this.gameObject);
      this._jointsSkin = skin;
      this._jointsVersion = Transform._hierarchyVersion;
    }
    return this._joints;
  }

  /** Shares the mesh and copies the material, so per-object material edits stay per object. */
  clone(): MeshRenderer {
    const r = new MeshRenderer();
    r.mesh = this.mesh;
    r.material = this.material?.clone() ?? null;
    r.castShadows = this.castShadows;
    r.enabled = this.enabled;
    return r;
  }
}

const EMPTY: readonly (Transform | null)[] = [];
