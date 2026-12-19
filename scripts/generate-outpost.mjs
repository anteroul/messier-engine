// Writes examples/Outpost/: the Outpost example project (src/demos/outpost/), a first-person shooter built from an imported
// model kit (outpost.glb) and prefabs, as a project folder. Like examples/Demo/ it is a git repository of its own. Run
// via `npm run generate:outpost` after changing its builder, its scripts or outpost.glb (`npm run generate:outpost-glb`);
// tests/unit checks it's current.
import { importTS, readModelFile, writeExampleFolder } from './example-project.mjs';

const { buildOutpostProject } = await importTS(`export { buildOutpostProject } from './src/demos/outpost/index.ts';`);
await writeExampleFolder('examples/Outpost', await buildOutpostProject(readModelFile));
