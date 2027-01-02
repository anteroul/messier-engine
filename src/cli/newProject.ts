// `messier new` and the MCP server's create_scene: a project folder (or one scene) to start from, built with the engine
// and saved like any other, so it opens in the editor as it was written.
import { CameraComponent } from '../engine/camera';
import { Light } from '../engine/light';
import { Material } from '../engine/material';
import { quat } from '../engine/math';
import { fitCollider, RigidBody } from '../engine/physics';
import { getPrimitive } from '../engine/primitives';
import { Project } from '../engine/project';
import { scenePath } from '../engine/projectFolder';
import { GameObject, Scene } from '../engine/scene';
import { serializeScene, type SceneData } from '../engine/serialize';

export type SceneTemplate = 'starter' | 'empty';
export const SCENE_TEMPLATES: readonly SceneTemplate[] = ['starter', 'empty'];

/**
 * A scene to start from. `empty`: a camera and a sun under a gradient sky. `starter` adds a ground with a static
 * body and a cube on it.
 */
export function templateScene(template: SceneTemplate = 'starter'): SceneData {
  const scene = new Scene();
  scene.sky.mode = 'gradient';
  const camera = scene.add(new GameObject('Main Camera'));
  camera.camera = new CameraComponent();
  camera.transform.position = [0, 3, 8];
  camera.transform.lookAt([0, 0.5, 0]);
  const sun = scene.add(new GameObject('Sun'));
  sun.light = new Light('directional', [1, 0.96, 0.9], 3);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.fromEulerDeg(-50, 30, 0);
  if (template === 'starter') {
    const ground = scene.add(new GameObject('Ground'));
    ground.mesh = getPrimitive('plane');
    ground.material = new Material('Ground', { baseColor: [0.3, 0.32, 0.35, 1], roughness: 0.95 });
    ground.rigidBody = new RigidBody('static');
    fitCollider(ground.rigidBody, ground.mesh);
    const cube = scene.add(new GameObject('Cube'));
    cube.mesh = getPrimitive('cube');
    cube.material = new Material('Cube', { baseColor: [0.13, 0.62, 0.78, 1], roughness: 0.4 });
    cube.transform.position = [0, 0.5, 0];
  }
  scene.updateMatrices();
  return serializeScene(scene);
}

/** A new project with one scene, `Main`, made from `template`. */
export function newProject(name: string, template: SceneTemplate = 'starter'): Project {
  const p = new Project();
  p.name = name;
  const id = scenePath('Main');
  p.scenes = [{ id, name: 'Main', data: templateScene(template) }];
  p.startScene = id;
  return p;
}

/** Written next to a new project's files: how coding agents work on it. */
export function agentsGuide(projectName: string): string {
  return `# ${projectName}

A Messier game project. Open this folder in the Messier editor (☰ → Open Project…): the editor writes your changes back here and
picks up changes made outside it.

## Layout

- \`project.json\`: the project name, the start scene, the build settings (scene order) and the input actions.
- \`scenes/<Name>.messier\`: one scene each, as JSON (objects, components, settings).
- \`scripts/<Name>.ts\`: one script each: \`export default class <Name> extends Script { … }\`, importing from \`'messier'\` and from each other (\`'./Name'\`).
- \`assets/**\`: imported models, images, sounds and prefabs; every file has a \`<file>.meta\` holding its id. Move or rename an asset
  together with its \`.meta\`, or scenes lose it.
- \`.messier/messier.d.ts\` and \`tsconfig.json\`: the script API's types, so editors and \`tsc\` can check \`scripts/\`.

## For coding agents

\`messier\` below is the engine's command line (\`node scripts/messier.mjs\` in the Messier engine repository).

- Check the project after changing files: \`messier check .\` (\`--json\` for a machine-readable report).
- Run a scene headlessly: \`messier run . --scene Main --seconds 5\` (script errors, logs and where objects ended up).
- The MCP server (\`messier mcp .\`) reads and edits scenes through tools (\`get_scene\`, \`set_transform\`, \`set_material\`,
  \`write_script\`, \`run_scene\`…), validating every value, instead of editing scene JSON by hand.
- Units are meters with +Y up; rotations are Euler degrees (XYZ). Lights and cameras face their local -Z axis. Material and light
  colors are linear RGB, 2D colors display-space RGBA.
- Build what a scene starts with as objects in the scene (walls, doors, enemies, pickups, lights, HUD), not from a script's \`start()\`, so
  it can be seen and edited in the editor. Scripts create only what appears during play, or levels meant to be generated.
- Write one small script per kind of thing (Player, Enemy, Door, Pickup, and one for score and winning), attached to each object it drives,
  not one script for the whole game. Use colliders, triggers, character controllers and NavMesh agents before writing your own.
- Read controls through input actions, so keyboards and gamepads both work: \`input.vector('move')\`, \`input.axis('horizontal')\`
  (built in) or your own (\`input.pressed('jump')\`), defined in \`project.json\` under \`"input"\` (the MCP tool \`set_input_action\`).
- Animate from scripts with \`this.tween(this.transform, { position: [0, 2, 0] }, 0.5)\`, wait with \`await this.after(1)\` or repeat with
  \`this.every(2, fn)\` (they stop with the behaviour), and keep progress between sessions with \`save.get('best', 0)\` / \`save.set('best', n)\`.
- For characters that walk round walls: a NavMesh Surface (\`set_nav_mesh_surface\`) and NavMesh Agents (\`set_nav_mesh_agent\`); scripts call
  \`agent.setDestination(point)\`. Check a level with \`bake_nav_mesh\` and \`find_path\`.
`;
}
