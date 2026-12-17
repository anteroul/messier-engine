// Tools for the project's 2D layers (src/engine/layers2D.ts): named draw layers, bottom to top, that 2D renderers pick
// with their `layer` field. Both hosts keep them with the project (project.json), through AgentHost.
import { DEFAULT_LAYER_2D, DEFAULT_LAYERS_2D, layerNameProblem } from '../engine/layers2D';
import { array, object, string } from './schema';
import type { AgentTool, ToolOutput } from './tools';

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });
const error = (text: string): ToolOutput => ({ text: `${text}. Nothing was changed.`, isError: true });

const getLayers: AgentTool = {
  name: 'get_2d_layers',
  description:
    "The project's 2D layers, bottom to top. A Shape 2D, Image 2D, Text 2D or UI widget draws in the layer its `layer` field names, over " +
    'every layer before it in this list; within a layer by `order`, then the hierarchy (children over their parents). World-space and ' +
    "screen-space 2D are sorted apart (the HUD is always over the world). Scripts draw into one with draw2d.layer('UI').rect(…).",
  input: object({}),
  mutates: false,
  scoped: false,
  run: (_input, ctx) => json({ layers: ctx.host.layers2D() }),
};

const setLayers: AgentTool = {
  name: 'set_2d_layers',
  description:
    "Replaces the project's 2D layers (saved with the project): the whole list, bottom to top. It must keep 'Default', where 2D " +
    `renderers start. The default list is ${DEFAULT_LAYERS_2D.join(', ')}. Renderers naming a layer that isn't listed draw as Default, ` +
    'so set their layer fields when renaming one.',
  input: object({ layers: array(string('A layer name'), 'Layer names, bottom (drawn first) to top', 1) }, ['layers']),
  mutates: true,
  scoped: false,
  run(input, ctx) {
    const layers: string[] = [];
    for (const name of input.layers as string[]) {
      const problem = layerNameProblem(name, layers);
      if (problem) return error(problem);
      layers.push(name);
    }
    if (!layers.includes(DEFAULT_LAYER_2D)) return error(`The list must keep '${DEFAULT_LAYER_2D}'`);
    const before = ctx.host.layers2D();
    ctx.host.setLayers2D(layers, ctx.changes);
    const removed = before.filter((n) => !layers.includes(n));
    return json({ layers, ...(removed.length ? { removed } : {}) });
  },
};

export const LAYER_TOOLS: readonly AgentTool[] = [getLayers, setLayers];
