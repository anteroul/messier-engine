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
  /**
   * Draws coarser copies of the mesh as it gets small on screen (lod.ts; built on first use, and not for skinned or
   * morphing meshes). Shadows use one level coarser than the camera's.
   */
  lod = false;
  /** A weight per morph target of the mesh (mesh.morph), sized to it by syncMorphWeights(); empty without targets. */
  morphWeights: number[] = [];

  /** The frame an LODGroup hid this renderer for (lodGroup.ts); hidden only while it's the current one. */
  _lodHiddenFrame = -1;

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

  /**
   * The morph weights, first sized to the mesh's targets (the mesh's default weights when the count differs, e.g. a
   * new mesh). Kept in place otherwise, so animations and the inspector write into the live array.
   */
  syncMorphWeights(): number[] {
    const morph = this.mesh?.morph;
    const count = morph?.count ?? 0;
    if (this.morphWeights.length !== count) this.morphWeights = morph ? [...morph.defaultWeights] : [];
    return this.morphWeights;
  }

  /** Shares the mesh and copies the material, so per-object material edits stay per object. */
  clone(): MeshRenderer {
    const r = new MeshRenderer();
    r.mesh = this.mesh;
    r.material = this.material?.clone() ?? null;
    r.castShadows = this.castShadows;
    r.lod = this.lod;
    r.morphWeights = [...this.morphWeights];
    r.enabled = this.enabled;
    return r;
  }
}

const EMPTY: readonly (Transform | null)[] = [];
