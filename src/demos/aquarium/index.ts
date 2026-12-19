import { Project, Scene, ScriptLibrary, encodeAnimationClip, loadModelAsset, scenePath, serializeScene, type ResourceResolver } from '../../engine';
import { aquariumClips } from './clips';
import { buildReef } from './scene';

// The Aquarium example project: a reef under water whose creatures show off the animation system (skinning, glTF
// clips, morph targets, blend trees, layers, state machines, root motion, and timeline clips with events and field
// channels). scripts/generate-aquarium.mjs saves it as the project folder examples/Aquarium/. Like the other examples
// it only uses the engine and everything in it is fixed, so its files only change when the builder or a model does.

/** The sample models it's built from (in public/models/). */
export const AQUARIUM_MODELS = { tentacle: 'tentacle.glb', blob: 'blob.glb' } as const;

/** Scene names, in build order. */
export const AQUARIUM_SCENES = ['Reef'] as const;

/** Builds the project. `readModelFile` supplies the sample models by name. */
export async function buildAquariumProject(readModelFile: ResourceResolver): Promise<Project> {
  const project = new Project();
  project.name = 'Aquarium';
  project.build.title = 'Messier Aquarium';
  const scripts = new ScriptLibrary();

  const models: Partial<Record<keyof typeof AQUARIUM_MODELS, Awaited<ReturnType<typeof loadModelAsset>>['model']>> = {};
  for (const [key, file] of Object.entries(AQUARIUM_MODELS) as [keyof typeof AQUARIUM_MODELS, string][]) {
    const { model, asset } = await loadModelAsset(file, await readModelFile(file), readModelFile, key);
    project.assets.push({ ...asset, path: `models/${file}` });
    models[key] = model;
  }

  // The project's own clips, one .anim file each (what the timeline's "New clip" would make).
  const clips: Record<string, ReturnType<typeof aquariumClips>[number]['clip']> = {};
  for (const { id, clip } of aquariumClips()) {
    const file = `${clip.name}.anim`;
    project.assets.push({ id, name: clip.name, path: `animations/${file}`, files: [{ name: file, bytes: new TextEncoder().encode(encodeAnimationClip(clip)) }] });
    clip.ref = { asset: id, index: 0 };
    clips[clip.name] = clip;
  }

  const scene = new Scene(scripts);
  buildReef(scene, { tentacle: models.tentacle!, blob: models.blob!, clips });
  const warnings: string[] = [];
  const data = serializeScene(scene, warnings);
  if (warnings.length) throw new Error(`Aquarium: ${warnings.join('; ')}`);
  project.scenes.push({ id: scenePath(AQUARIUM_SCENES[0]), name: AQUARIUM_SCENES[0], data });

  project.scripts = scripts.scripts.map((s) => ({ name: s.name, source: s.source }));
  project.startScene = scenePath(AQUARIUM_SCENES[0]);
  project.build.scenes = AQUARIUM_SCENES.map((name) => ({ id: scenePath(name), enabled: true }));
  return project;
}
