// Writes examples/Waterworks/: the Waterworks example project (src/demos/waterworks/), a physics platformer that shows off
// the character controller, triggers, layers, joints, water and CCD, as a project folder. Like examples/Demo/ it is a
// git repository of its own. Run via `npm run generate:waterworks` after changing its builder; tests/unit checks it's current.
import { importTS, writeExampleFolder } from './example-project.mjs';

const { buildWaterworksProject } = await importTS(`export { buildWaterworksProject } from './src/demos/waterworks/index.ts';`);
await writeExampleFolder('examples/Waterworks', buildWaterworksProject());
