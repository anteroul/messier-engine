// Writes examples/Aquarium/: the Aquarium example project (src/demos/aquarium/), a reef whose creatures show off the
// animation system, as a project folder. Like examples/Demo/ it is a git repository of its own. Run via
// `npm run generate:aquarium` after changing its builder, its scripts or the sample models it uses; tests/unit checks
// it's current.
import { importTS, readModelFile, writeExampleFolder } from './example-project.mjs';

const { buildAquariumProject } = await importTS(`export { buildAquariumProject } from './src/demos/aquarium/index.ts';`);
await writeExampleFolder('examples/Aquarium', await buildAquariumProject(readModelFile));
