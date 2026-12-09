// Tools for the project's mixer buses (src/engine/audioBus.ts): named channels sounds play through, with their own
// volume, mute and low-pass filter. Both hosts keep them with the project (project.json), through AgentHost.
import { LOWPASS_OFF_HZ, busNameProblem, type BusSettings } from '../engine/audioBus';
import { boolean, number, object, string } from './schema';
import type { AgentTool, ToolOutput } from './tools';

const json = (v: unknown): ToolOutput => ({ text: JSON.stringify(v) });
const error = (text: string): ToolOutput => ({ text: `${text}. Nothing was changed.`, isError: true });

const getAudioBuses: AgentTool = {
  name: 'get_audio_buses',
  description:
    "The project's mixer buses: named channels sounds play through (an Audio Source's bus, or audio.play(clip, { bus }) in scripts), " +
    'each with a volume, mute and a low-pass filter. Any bus name works; these are the ones set up.',
  input: object({}),
  mutates: false,
  scoped: false,
  run: (_input, ctx) => json({ buses: ctx.host.audioBuses() }),
};

const setAudioBus: AgentTool = {
  name: 'set_audio_bus',
  description:
    'Sets up a mixer bus, or changes one (saved with the project): its volume (1 as recorded, 0 silent), mute, and a low-pass cutoff ' +
    'in Hz that muffles what is above it (0: off). Point Audio Sources at it with set_audio_source bus. Scripts: ' +
    "audio.bus('music').fadeTo(0.2, 1.5).",
  input: object(
    {
      name: string('The bus name, e.g. music, sfx, ui, voice'),
      volume: number('1 as recorded, 0 silent, above 1 louder', 0, 4),
      muted: boolean('Silenced'),
      lowpass: number('Low-pass cutoff in Hz (0: off)', 0, LOWPASS_OFF_HZ),
    },
    ['name'],
  ),
  mutates: true,
  scoped: false,
  run(input, ctx) {
    const name = String(input.name);
    const problem = busNameProblem(name);
    if (problem) return error(problem);
    const buses = ctx.host.audioBuses();
    const i = buses.findIndex((b) => b.name === name);
    const before: BusSettings = i >= 0 ? buses[i] : { name, volume: 1, muted: false, lowpass: 0 };
    const bus: BusSettings = {
      name,
      volume: typeof input.volume === 'number' ? input.volume : before.volume,
      muted: typeof input.muted === 'boolean' ? input.muted : before.muted,
      lowpass: typeof input.lowpass === 'number' ? input.lowpass : before.lowpass,
    };
    if (i >= 0) buses[i] = bus;
    else buses.push(bus);
    ctx.host.setAudioBuses(buses, ctx.changes);
    return json({ bus, ...(i < 0 ? { created: true } : {}) });
  },
};

const removeAudioBus: AgentTool = {
  name: 'remove_audio_bus',
  description: 'Removes a mixer bus from the project. Sounds that name it still play through it, at full volume.',
  input: object({ name: string('The bus name') }, ['name']),
  mutates: true,
  scoped: false,
  run(input, ctx) {
    const name = String(input.name);
    const buses = ctx.host.audioBuses();
    if (!buses.some((b) => b.name === name)) return error(`There's no audio bus "${name}"`);
    ctx.host.setAudioBuses(
      buses.filter((b) => b.name !== name),
      ctx.changes,
    );
    return json({ removed: name });
  },
};

export const AUDIO_TOOLS: readonly AgentTool[] = [getAudioBuses, setAudioBus, removeAudioBus];
