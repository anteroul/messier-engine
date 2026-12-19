import type { Asset, Project, ProjectScene } from './project';
import { isPrefabFile } from './prefab';

// What a build of a project needs from the runtime. Builds leave Rapier (4.4 MB of inlined WebAssembly) out of games
// that never simulate anything: scripts/player-plugin.mjs makes a runtime without it, and the hosts (the editor's Build
// dialog, `messier build`) pick it when this says physics isn't used.

/** Components that need Rapier (a terrain's collider is a rigid body too). */
const PHYSICS_KEYS = ['rigidBody', 'characterController', 'joint', 'waterVolume'];
/** Script words that reach physics: its components, created at run time, and `scene.physics` (raycasts, gravity). */
const PHYSICS_WORDS = /\b(RigidBody|CharacterController|Joint|WaterVolume|physics)\b/;

/**
 * Whether a build of `scenes` might use physics. Conservative: any physics component in those scenes or in any prefab
 * (scripts instantiate prefabs by name), including prefab instances' overrides and added objects, or a script that
 * mentions physics. `project.build.physics === 'always'` forces it.
 */
export function projectUsesPhysics(project: Project, scenes: readonly ProjectScene[] = project.buildScenes()): boolean {
  if (project.build.physics === 'always') return true;
  if (scenes.some((s) => mentionsPhysics(s.data))) return true;
  for (const asset of project.assets) {
    const file = asset.files[0];
    if (!file || !isPrefabFile(file.name)) continue;
    try {
      if (mentionsPhysics(JSON.parse(new TextDecoder().decode(file.bytes)))) return true;
    } catch {
      return true; // can't tell: keep physics
    }
  }
  return project.scripts.some((s) => PHYSICS_WORDS.test(s.source));
}

/** Whether a document has a physics component anywhere: as a key, or as a prefab override `<component>.<field>`. */
function mentionsPhysics(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(mentionsPhysics);
  if (!value || typeof value !== 'object') return false;
  for (const [key, v] of Object.entries(value)) {
    const component = key.split('.')[0];
    if (PHYSICS_KEYS.includes(component) && v !== null && v !== undefined) return true;
    if (mentionsPhysics(v)) return true;
  }
  return false;
}

/**
 * Whether a build's assets include KTX2 textures, so the game needs Basis Universal's transcoder (about 1 MB, inlined
 * only then): `.ktx2` image assets, or glTF models that use KHR_texture_basisu.
 */
export function assetsUseKTX2(assets: readonly Asset[]): boolean {
  return assets.some((a) =>
    a.files.some((f) => {
      const name = f.name.toLowerCase();
      if (name.endsWith('.ktx2')) return true;
      if (name.endsWith('.gltf')) return new TextDecoder().decode(f.bytes).includes('KHR_texture_basisu');
      if (name.endsWith('.glb')) return glbJson(f.bytes).includes('KHR_texture_basisu');
      return false;
    }),
  );
}

/** A GLB file's JSON chunk as text ('' when it isn't one). */
function glbJson(bytes: Uint8Array): string {
  if (bytes.byteLength < 20) return '';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(16, true) !== 0x4e4f534a) return '';
  return new TextDecoder().decode(bytes.subarray(20, 20 + Math.min(view.getUint32(12, true), bytes.byteLength - 20)));
}

/** Files smaller than this stay in a split build's page: a request costs more than the bytes. */
const SPLIT_MIN_BYTES = 16 * 1024;

/**
 * Whether a split build (Project.build.split) leaves an asset in a file of its own: models, images, sounds and terrain
 * of SPLIT_MIN_BYTES or more. Prefabs and animation clips stay in the page (small, and prefabs are read when a script
 * instantiates one, without waiting).
 */
export function streamsSeparately(asset: Asset): boolean {
  const name = asset.files[0]?.name.toLowerCase() ?? '';
  if (isPrefabFile(name) || name.endsWith('.anim')) return false;
  return asset.files.reduce((n, f) => n + f.bytes.byteLength, 0) >= SPLIT_MIN_BYTES;
}
