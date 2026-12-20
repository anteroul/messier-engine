// Tools for the project's quality level (src/engine/quality.ts): the tier a built game starts at, or `auto`. Both hosts
// keep it with the project (project.json), through AgentHost.
import { QUALITY_LEVELS, QUALITY_PRESETS, type QualityLevel } from '../engine/quality';
import { object, string } from './schema';
import type { AgentTool, ToolOutput } from './tools';

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });

const getQuality: AgentTool = {
  name: 'get_quality',
  description:
    "The quality level a built game starts at ('auto', the default, or a tier), and what each tier sets. Tiers scale the renderer " +
    "down (resolution, shadow maps, cascades, lights, levels of detail, particles, bloom) without changing the scenes; 'high' draws " +
    "scenes as they're set up. 'auto' starts at medium on phones and low without a GPU, then steps down after slow frames and back up after a stretch at full speed.",
  input: object({}),
  mutates: false,
  scoped: false,
  run: (_input, ctx) => json({ level: ctx.host.quality(), tiers: QUALITY_PRESETS }),
};

const setQuality: AgentTool = {
  name: 'set_quality',
  description:
    "Sets the quality level a built game starts at (saved with the project): 'auto' (follows the device and the frame rate), 'high', " +
    "'medium' or 'low'. The editor's own view stays at high; scripts can change it at run time with quality.set('low') (quality.current is the tier in use).",
  input: object({ level: string('The level', QUALITY_LEVELS) }, ['level']),
  mutates: true,
  scoped: false,
  run(input, ctx) {
    const level = input.level as QualityLevel;
    ctx.host.setQuality(level, ctx.changes);
    return json({ level });
  },
};

export const QUALITY_TOOLS: readonly AgentTool[] = [getQuality, setQuality];
