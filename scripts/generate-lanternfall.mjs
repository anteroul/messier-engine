// Writes examples/Lanternfall/: the Lanternfall example project (src/demos/lanternfall/), a night valley sized past today's
// renderer limits and the benchmark Phase 5 is measured with, as a project folder. Like examples/Demo/ it is a git
// repository of its own. Run via `npm run generate:lanternfall` after changing its builder, its scripts or
// lanternfall.glb (`npm run generate:lanternfall-glb`); tests/unit checks it's current.
import { importTS, readModelFile, writeExampleFolder } from './example-project.mjs';

const { buildLanternfallProject } = await importTS(`export { buildLanternfallProject } from './src/demos/lanternfall/index.ts';`);
await writeExampleFolder('examples/Lanternfall', await buildLanternfallProject(readModelFile));
