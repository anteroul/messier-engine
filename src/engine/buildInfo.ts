import type { Project, ProjectScene } from './project';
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
