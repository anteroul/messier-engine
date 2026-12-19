import {
  GameObject,
  Project,
  ProjectResources,
  Scene,
  ScriptLibrary,
  loadModelAsset,
  prefabFromObject,
  prefabText,
  scenePath,
  serializeScene,
  type NodeData,
  type ResourceResolver,
} from '../../engine';
import { buildOutpost, buildOutpostPrefabs, type OutpostKit } from './scene';

// The Outpost example project: a first-person shooter built from an imported model kit and prefabs.
// scripts/generate-outpost.mjs saves it as the project folder examples/Outpost/. Like the other examples it only uses
// the engine and everything in it is fixed, so its files only change when a builder, a script or the kit does.

/** The model kit (in public/models/, made by scripts/generate-outpost-glb.mjs). */
export const OUTPOST_MODEL = 'outpost.glb';

/** Scene names, in build order. */
export const OUTPOST_SCENES = ['Outpost'] as const;

/** Asset ids: fixed, so the folder doesn't change between builds. */
const KIT_ID = 'outpost-kit';
const prefabId = (name: string) => `prefab-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

/** Builds the project. `readModelFile` supplies outpost.glb by name. */
export async function buildOutpostProject(readModelFile: ResourceResolver): Promise<Project> {
  const project = new Project();
  project.name = 'Outpost';
  project.build.title = 'Outpost';
  const scripts = new ScriptLibrary();

  const { model, asset } = await loadModelAsset(OUTPOST_MODEL, await readModelFile(OUTPOST_MODEL), readModelFile, KIT_ID);
  project.assets.push({ ...asset, path: `models/${OUTPOST_MODEL}` });
  // Prefab instances are made the way a game makes them: from the project's files, through its resources.
  const resources = new ProjectResources(project);
  const loadWarnings: string[] = [];
  if (!(await resources.load(KIT_ID, loadWarnings))) throw new Error(`Outpost: ${loadWarnings.join('; ')}`);

  const kit: OutpostKit = {
    part(name) {
      const found = model.children.flatMap((c) => [c, ...c.children]).find((o) => o.name === name);
      if (!found) throw new Error(`${OUTPOST_MODEL} has no part "${name}"`);
      const copy = found.clone();
      copy.transform.position = [0, 0, 0];
      return copy;
    },
  };

  const workshop = new Scene(scripts);
  workshop.prefabs = resources;
  buildOutpostPrefabs(workshop, kit, (name, source) => {
    if (!source.scene) workshop.add(source);
    const warnings: string[] = [];
    const data = prefabFromObject(source, resources, warnings);
    if (warnings.length) throw new Error(`Outpost prefab ${name}: ${warnings.join('; ')}`);
    renumber(data.root);
    const file = `${name}.prefab`;
    project.assets.push({ id: prefabId(name), name, path: `prefabs/${file}`, files: [{ name: file, bytes: new TextEncoder().encode(prefabText(data)) }] });
    GameObject.destroy(source);
  });

  for (const name of OUTPOST_SCENES) {
    const scene = new Scene(scripts);
    scene.prefabs = resources;
    buildOutpost(scene);
    const warnings: string[] = [];
    const data = serializeScene(scene, warnings);
    if (warnings.length) throw new Error(`Outpost: ${warnings.join('; ')}`);
    project.scenes.push({ id: scenePath(name), name, data });
  }

  project.scripts = scripts.scripts.map((s) => ({ name: s.name, source: s.source }));
  project.startScene = scenePath(OUTPOST_SCENES[0]);
  project.build.scenes = OUTPOST_SCENES.map((name) => ({ id: scenePath(name), enabled: true }));
  return project;
}

/**
 * Gives a prefab's objects ids by their order (`prefabFromObject()` makes random ones), so the files are the same
 * every build. A variant's own root is renumbered; the ids its overrides use belong to the prefab it extends.
 */
function renumber(root: NodeData): void {
  let next = 0;
  const visit = (node: NodeData) => {
    (node as { id?: string }).id = `n${next++}`;
    for (const child of (node as { children?: NodeData[] }).children ?? []) visit(child);
    for (const added of (node as { added?: { object: NodeData }[] }).added ?? []) visit(added.object);
  };
  visit(root);
}
