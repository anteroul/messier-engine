import { packSfx, renderSfx, unpackSfx, type SfxParams } from './sfx';

/**
 * Where a clip comes from, so a saved scene can rebuild it: the sound file of an imported project asset, or the
 * synthesizer parameters (`packSfx`) of a generated effect.
 */
export type ClipRef = { asset: string; index: number } | { sfx: number[] };

const SYNTH_RATE = 44100;
const SYNTH_CACHE_SIZE = 256;
const synthCache = new Map<string, AudioClip>();

/** MIME types of the sound file extensions, for the media element a streamed clip plays through. */
const MIME_TYPES: Record<string, string> = {
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac',
};

/** The encoded file a streamed clip plays from. */
interface StreamSource {
  bytes: Uint8Array<ArrayBuffer>;
  type: string;
  url: string | null;
  /** Seconds, once a media element read the file's header; 0 until then. */
  duration: number;
}

type MediaClass = new () => HTMLAudioElement;

// The stream the constructor gives the clip it's making (only `streamed()` sets it).
let constructing: StreamSource | null = null;

/** The browser's audio element, where there is one (not under Node). */
export function mediaElementClass(): MediaClass | null {
  return (globalThis as { Audio?: MediaClass }).Audio ?? null;
}

/**
 * A sound: sample data (one or two channels) at a sample rate, or, for a streamed clip, the encoded sound file, which
 * plays through a media element that decodes it bit by bit (long music without decoding it all into memory). Clips are
 * immutable, so objects share them freely.
 */
export class AudioClip {
  /** Source of the clip, or null when it was made at runtime from raw samples and can't be saved. */
  ref: ClipRef | null = null;
  /** The Web Audio buffer, created on first play. */
  _buffer: AudioBuffer | null = null;
  readonly _stream: StreamSource | null;

  readonly name: string;
  /** The samples; empty for a streamed clip. */
  readonly channels: readonly Float32Array<ArrayBuffer>[];
  /** Samples per second; 0 for a streamed clip. */
  readonly sampleRate: number;

  constructor(name: string, channels: Float32Array<ArrayBuffer>[], sampleRate: number) {
    this._stream = constructing;
    constructing = null;
    if (channels.length === 0 && !this._stream) throw new Error('An audio clip needs at least one channel');
    this.name = name;
    this.channels = channels;
    this.sampleRate = sampleRate;
  }

  /**
   * A clip that streams an encoded sound file (`fileName` gives its type) instead of holding its samples. Its
   * duration is 0 until the file's header has been read, which starts here where a browser can play it.
   */
  static streamed(name: string, fileName: string, bytes: Uint8Array<ArrayBuffer>): AudioClip {
    const ext = fileName.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
    constructing = { bytes, type: MIME_TYPES[ext] ?? 'application/octet-stream', url: null, duration: 0 };
    const clip = new AudioClip(name, [], 0);
    const Media = mediaElementClass();
    if (Media) {
      const probe = new Media();
      probe.preload = 'metadata';
      probe.onloadedmetadata = () => {
        if (Number.isFinite(probe.duration)) clip._stream!.duration = probe.duration;
        probe.removeAttribute('src');
      };
      probe.src = clip._url();
    }
    return clip;
  }

  /** Whether the clip streams its sound file (see `streamed()`). */
  get streamed(): boolean {
    return this._stream !== null;
  }

  /** Length in seconds (for a streamed clip, 0 until known). */
  get duration(): number {
    return this._stream ? this._stream.duration : this.channels[0].length / this.sampleRate;
  }

  /** A URL a media element can load a streamed clip's file from, made once. */
  _url(): string {
    const s = this._stream!;
    return (s.url ??= URL.createObjectURL(new Blob([s.bytes], { type: s.type })));
  }

  /**
   * A synthesized sound effect (see `SFX_PRESETS`). The same parameters give the same clip instance, so calling this
   * every time a sound plays is cheap.
   */
  static synth(params: Readonly<SfxParams> | readonly number[], name = 'Sound'): AudioClip {
    const packed = isPacked(params) ? unpackSfx(params) : params;
    const values = packSfx(packed);
    const key = values.join(',');
    let clip = synthCache.get(key);
    if (!clip) {
      clip = new AudioClip(name, [renderSfx(packed, SYNTH_RATE)], SYNTH_RATE);
      clip.ref = { sfx: values };
      if (synthCache.size >= SYNTH_CACHE_SIZE) synthCache.delete(synthCache.keys().next().value!);
      synthCache.set(key, clip);
    }
    return clip;
  }

  /** The synthesizer parameters of a clip made by `synth()`, or null for other clips. */
  get sfx(): SfxParams | null {
    return this.ref && 'sfx' in this.ref ? unpackSfx(this.ref.sfx) : null;
  }

  /** Copies a decoded Web Audio buffer. */
  static fromAudioBuffer(buffer: AudioBuffer, name: string): AudioClip {
    const channels: Float32Array<ArrayBuffer>[] = [];
    for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) channels.push(new Float32Array(buffer.getChannelData(c)));
    const clip = new AudioClip(name, channels, buffer.sampleRate);
    clip._buffer = buffer;
    return clip;
  }
}

function isPacked(p: Readonly<SfxParams> | readonly number[]): p is readonly number[] {
  return Array.isArray(p);
}
