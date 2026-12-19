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
import { benchmarkPath, buildBenchmark, buildLanternfallPrefabs, buildValley, type LanternfallKit } from './scene';
import { lanternfallScripts } from './scripts';
import { valleyTerrain } from './valley';
import { nightPanorama } from './sky';
import { encodeHDR, loadImageTexture } from '../../engine/loaders';
import { encodeTerrain } from '../../engine/terrain';

// The Lanternfall example project (greybox): a night valley sized past today's renderer limits, and the benchmark
// Phase 5 is measured with (docs/design/lanternfall.md). scripts/generate-lanternfall.mjs saves it as the project
// folder examples/Lanternfall/. Like the other examples it only uses the engine and everything in it is fixed, so its
// files only change when a builder, a script or the kit does.

/** The model kit (in public/models/, made by scripts/generate-lanternfall-glb.mjs). */
export const LANTERNFALL_MODEL = 'lanternfall.glb';

/** Scene names, in build order. */
export const LANTERNFALL_SCENES = ['Valley', 'Benchmark'] as const;

/** Asset ids: fixed, so the folder doesn't change between builds. */
const KIT_ID = 'lanternfall-kit';
const TERRAIN_ID = 'lanternfall-valley';
const SKY_ID = 'lanternfall-night-sky';
const prefabId = (name: string) => `prefab-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

/** Builds the project. `readModelFile` supplies lanternfall.glb by name. */
export async function buildLanternfallProject(readModelFile: ResourceResolver): Promise<Project> {
  const project = new Project();
  project.name = 'Lanternfall';
  project.build.title = 'Lanternfall';
  const scripts = new ScriptLibrary();
  const scriptList = lanternfallScripts(benchmarkPath());

  const { model, asset } = await loadModelAsset(LANTERNFALL_MODEL, await readModelFile(LANTERNFALL_MODEL), readModelFile, KIT_ID);
  project.assets.push({ ...asset, path: `models/${LANTERNFALL_MODEL}` });
  const resources = new ProjectResources(project);
  const loadWarnings: string[] = [];
  if (!(await resources.load(KIT_ID, loadWarnings))) throw new Error(`Lanternfall: ${loadWarnings.join('; ')}`);

  const kit: LanternfallKit = {
    part(name) {
      let found: GameObject | null = null;
      model.traverse((o) => void (o.name === name && !found && (found = o)));
      if (!found) throw new Error(`${LANTERNFALL_MODEL} has no part "${name}"`);
      const copy = (found as GameObject).clone();
      copy.transform.position = [0, 0, 0];
      return copy;
    },
  };

  const workshop = new Scene(scripts);
  workshop.prefabs = resources;
  buildLanternfallPrefabs((name, source) => {
    workshop.add(source);
    const warnings: string[] = [];
    const data = prefabFromObject(source, resources, warnings);
    if (warnings.length) throw new Error(`Lanternfall prefab ${name}: ${warnings.join('; ')}`);
    renumber(data.root);
    const file = `${name}.prefab`;
    project.assets.push({ id: prefabId(name), name, path: `prefabs/${file}`, files: [{ name: file, bytes: new TextEncoder().encode(prefabText(data)) }] });
    GameObject.destroy(source);
  });

  // The valley's ground: a terrain asset (its heights and layer weights), referenced by the Valley scene.
  const valley = valleyTerrain();
  valley.ref = { asset: TERRAIN_ID, index: 0 };
  project.assets.push({ id: TERRAIN_ID, name: 'Valley', path: 'terrain/Valley.terrain', files: [{ name: 'Valley.terrain', bytes: encodeTerrain(valley) }] });

  // The night sky: an HDR panorama with a bright moon, generated here (sky.ts) and kept as an image asset.
  const skyFile = encodeHDR(nightPanorama());
  const sky = await loadImageTexture('Night.hdr', skyFile.buffer);
  sky.ref = { asset: SKY_ID, index: 0 };
  project.assets.push({ id: SKY_ID, name: 'Night', path: 'sky/Night.hdr', files: [{ name: 'Night.hdr', bytes: skyFile }] });

  const builders = { Valley: (s: Scene) => buildValley(s, kit, valley, sky, scriptList), Benchmark: (s: Scene) => buildBenchmark(s, sky, scriptList) };
  for (const name of LANTERNFALL_SCENES) {
    const scene = new Scene(scripts);
    scene.prefabs = resources;
    builders[name](scene);
    const warnings: string[] = [];
    const data = serializeScene(scene, warnings);
    if (warnings.length) throw new Error(`Lanternfall: ${warnings.join('; ')}`);
    project.scenes.push({ id: scenePath(name), name, data });
  }

  project.scripts = scripts.scripts.map((s) => ({ name: s.name, source: s.source }));
  project.startScene = scenePath(LANTERNFALL_SCENES[0]);
  project.build.scenes = LANTERNFALL_SCENES.map((name) => ({ id: scenePath(name), enabled: true }));
  return project;
}

/** Gives a prefab's objects ids by their order (`prefabFromObject()` makes random ones), so the files are the same every build. */
function renumber(root: NodeData): void {
  let next = 0;
  const visit = (node: NodeData) => {
    (node as { id?: string }).id = `n${next++}`;
    for (const child of (node as { children?: NodeData[] }).children ?? []) visit(child);
  };
  visit(root);
}
