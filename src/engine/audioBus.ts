import { isObject } from './data';

// The mixer's buses: named channels sounds play through (music, effects, voices, UI…), each with its own volume, mute,
// solo and a low-pass filter (muffled: under water, behind a wall, a pause menu), and fades for scripts. A project
// keeps the buses it sets up in project.json ("audio"); any other name works too and starts at full volume.

/** One bus as a project sets it up (project.json). */
export interface BusSettings {
  name: string;
  /** 1 plays as recorded, 0 is silent, above 1 is louder. */
  volume: number;
  muted: boolean;
  /** Low-pass cutoff in Hz: sounds above it are muffled. 0: off. */
  lowpass: number;
}

/** The project's mixer, saved as "audio" in project.json. */
export interface AudioSettings {
  buses: BusSettings[];
}

/** Low-pass cutoffs at or above this are off: no filtering anyone would hear. */
export const LOWPASS_OFF_HZ = 20000;

/**
 * A mixer channel. Sounds go through one when an AudioSource's `bus` or `audio.play(…, { bus })` names it: its
 * volume, mute and low-pass apply to all of them, and `solo` silences the other buses. Get one with `audio.bus(name)`.
 */
export class AudioBus {
  private _volume = 1;
  private _muted = false;
  private _solo = false;
  private _lowpass = 0;
  /** Called when something that shapes the output changed (`all`: the other buses too, as solo does). */
  _changed: ((all: boolean) => void) | null = null;
  /** A fade set by fadeTo(): applied to the gain node (the context's clock), and to `volume` when it's over. */
  _fade: { to: number; seconds: number } | null = null;

  constructor(readonly name: string) {}

  /** 1 plays as recorded, 0 is silent, above 1 is louder. Setting it stops a fade. */
  get volume(): number {
    return this._volume;
  }
  set volume(v: number) {
    this._fade = null;
    this._volume = Math.max(0, Number.isFinite(v) ? v : 0);
    this._changed?.(false);
  }

  get muted(): boolean {
    return this._muted;
  }
  set muted(v: boolean) {
    this._muted = !!v;
    this._changed?.(false);
  }

  /** While any bus is soloed, the buses that aren't are silent (a mixing aid; not saved). */
  get solo(): boolean {
    return this._solo;
  }
  set solo(v: boolean) {
    this._solo = !!v;
    this._changed?.(true);
  }

  /** Low-pass cutoff in Hz: sounds above it are muffled. 0: off. */
  get lowpass(): number {
    return this._lowpass;
  }
  set lowpass(hz: number) {
    this._lowpass = Number.isFinite(hz) && hz > 0 ? Math.min(hz, LOWPASS_OFF_HZ) : 0;
    this._changed?.(false);
  }

  /** Moves the volume smoothly to `volume` over `seconds` (music cross-fades, ducking under dialogue). */
  fadeTo(volume: number, seconds: number): void {
    const to = Math.max(0, Number.isFinite(volume) ? volume : 0);
    const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    this._volume = to;
    this._fade = s > 0 ? { to, seconds: s } : null;
    this._changed?.(false);
  }

  /** Back to how a bus starts: full volume, not muted or soloed, no filter. */
  reset(): void {
    this._volume = 1;
    this._muted = this._solo = false;
    this._lowpass = 0;
    this._fade = null;
    this._changed?.(true);
  }

  settings(): BusSettings {
    return { name: this.name, volume: this._volume, muted: this._muted, lowpass: this._lowpass };
  }
}

/**
 * Reads the "audio" part of project.json. Buses that aren't `{ name, … }` or whose name is taken are dropped with a
 * warning; values of the wrong type keep their defaults.
 */
export function readAudioSettings(json: unknown, warnings: string[] = []): AudioSettings {
  const out: AudioSettings = { buses: [] };
  if (json === undefined || json === null) return out;
  if (!isObject(json) || (json.buses !== undefined && !Array.isArray(json.buses))) {
    warnings.push('project.json: "audio" should be an object with a list of buses');
    return out;
  }
  for (const raw of (json.buses as unknown[] | undefined) ?? []) {
    const name = isObject(raw) && typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!isObject(raw) || !name) {
      warnings.push('project.json: skipped an audio bus without a name');
      continue;
    }
    if (out.buses.some((b) => b.name === name)) {
      warnings.push(`project.json: two audio buses are called "${name}"; the first one is used`);
      continue;
    }
    const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback);
    out.buses.push({ name, volume: num(raw.volume, 1), muted: raw.muted === true, lowpass: Math.min(num(raw.lowpass, 0), LOWPASS_OFF_HZ) });
  }
  return out;
}

/** The project's mixer for project.json: left out when it has no buses. */
export function audioSettingsJSON(settings: AudioSettings): AudioSettings | undefined {
  return settings.buses.length ? { buses: settings.buses.map((b) => ({ ...b })) } : undefined;
}

/** What's wrong with a bus name (for the editor and agents), or null. */
export function busNameProblem(name: string): string | null {
  if (!name.trim()) return 'A bus needs a name';
  if (name !== name.trim()) return `"${name}" starts or ends with a space`;
  return null;
}
