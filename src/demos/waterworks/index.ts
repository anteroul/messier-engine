import { Project, Scene, ScriptLibrary, scenePath, serializeScene } from '../../engine';
import { buildWaterworks } from './scene';

// The Waterworks example project: a physics platformer in an old waterworks yard, built to show off the physics
// (the character controller, triggers, collision layers and events, joints and motors, water, CCD and ray casts).
// scripts/generate-waterworks.mjs saves it as the project folder examples/Waterworks/. Like the other examples it only
// uses the engine, and it's built from primitives, so its files only change when the builder does.

/** Scene names, in build order. */
export const WATERWORKS_SCENES = ['Waterworks'] as const;

export function buildWaterworksProject(): Project {
  const project = new Project();
  project.name = 'Waterworks';
  project.build.title = 'Waterworks';
  const scripts = new ScriptLibrary();
  const builders = { Waterworks: buildWaterworks };
  for (const name of WATERWORKS_SCENES) {
    const scene = new Scene(scripts);
    builders[name](scene);
    const warnings: string[] = [];
    const data = serializeScene(scene, warnings);
    if (warnings.length) throw new Error(`Waterworks: ${warnings.join('; ')}`);
    project.scenes.push({ id: scenePath(name), name, data });
  }
  project.scripts = scripts.scripts.map((s) => ({ name: s.name, source: s.source }));
  project.startScene = scenePath(WATERWORKS_SCENES[0]);
  project.build.scenes = WATERWORKS_SCENES.map((name) => ({ id: scenePath(name), enabled: true }));
  return project;
}
