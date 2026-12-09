import { FakeAudioContext } from './fakeAudio';
import { check, eq } from './harness';
import { GameObject, Scene } from '@root/src/engine/scene.ts';
import { audio } from '@root/src/engine/audio.ts';
import { AudioClip } from '@root/src/engine/audioClip.ts';
import { AudioSource } from '@root/src/engine/audioSource.ts';
import { SFX_PRESETS } from '@root/src/engine/sfx.ts';
import { LOWPASS_OFF_HZ, audioSettingsJSON, readAudioSettings } from '@root/src/engine/audioBus.ts';
import { applySceneData, serializeScene } from '@root/src/engine/serialize.ts';

// The mixer: buses sounds play through, with volume, mute, solo, a low-pass filter and fades, against a fake Web
// Audio context; the project's bus settings; an Audio Source's bus.

type Nodes = { filter: { frequency: { value: number }; connections: unknown[] }; gain: { gain: { value: number; events: unknown[] }; connections: unknown[] } };
const nodes = (name: string): Nodes => (audio as unknown as { busNodes: Map<unknown, Nodes> }).busNodes.get(audio.bus(name))!;
const master = () => (audio as unknown as { master: unknown }).master;
const clip = AudioClip.synth(SFX_PRESETS.blip, 'blip');

// ---- buses are data until audio runs, then nodes: filter → gain → master
const music = audio.bus('music');
music.volume = 0.5;
check('a bus before audio runs is just its settings', audio.buses.includes(music) && music.volume === 0.5 && audio.bus('music') === music);
audio.resume();
const ctx = FakeAudioContext.last!;
const m = nodes('music');
check('once it runs, a bus is a filter into a gain into the master', !!m && m.filter.connections[0] === m.gain && m.gain.connections[0] === master());
eq('volume and an open filter', [m.gain.gain.value, m.filter.frequency.value], [0.5, LOWPASS_OFF_HZ]);

// ---- sounds route through their bus, or straight to the master
const through = audio.play(clip, { bus: 'music' })!;
const straight = audio.play(clip)!;
check('a sound on a bus goes into its filter; one without, into the master', through._gain.connections[0] === m.filter && straight._gain.connections[0] === master());
const sfxVoice = audio.play(clip, { bus: 'sfx' })!;
check('a bus named for the first time is made on the spot', sfxVoice._gain.connections[0] === nodes('sfx').filter && audio.bus('sfx').volume === 1);

// ---- mute, solo, low-pass
music.muted = true;
eq('mute silences it', m.gain.gain.value, 0);
music.muted = false;
audio.bus('sfx').solo = true;
eq('solo: the soloed bus plays, the others go quiet', [nodes('sfx').gain.gain.value, m.gain.gain.value], [1, 0]);
audio.bus('sfx').solo = false;
eq('unsoloed, all back', m.gain.gain.value, 0.5);
music.lowpass = 800;
eq('a low-pass cutoff', m.filter.frequency.value, 800);
music.lowpass = 0;
eq('0 opens it again', m.filter.frequency.value, LOWPASS_OFF_HZ);

// ---- fades ride the audio clock; changing another bus doesn't cut one short
ctx.currentTime = 10;
music.fadeTo(0, 2);
eq('fadeTo schedules a ramp from where it is', m.gain.gain.events, [['set', 0.5, 10], ['ramp', 0, 12]]);
eq('volume reads the target', music.volume, 0);
audio.bus('sfx').volume = 0.3;
eq('another bus changing leaves the fade alone', m.gain.gain.events, [['set', 0.5, 10], ['ramp', 0, 12]]);
music.volume = 0.7;
check('setting the volume ends a fade', m.gain.gain.events.length === 0 && m.gain.gain.value === 0.7);

// ---- a project's buses
audio.bus('sfx').solo = true;
audio.setBuses([{ name: 'music', volume: 0.8, muted: true, lowpass: 1200 }, { name: 'ui', volume: 0.6, muted: false, lowpass: 0 }]);
eq('setBuses sets the project\'s up', [music.volume, music.muted, music.lowpass, audio.bus('ui').volume], [0.8, true, 1200, 0.6]);
eq('and puts the others back as they start, solos off', [audio.bus('sfx').volume, audio.bus('sfx').solo, nodes('sfx').gain.gain.value], [1, false, 1]);

// ---- an Audio Source's bus
{
  const scene = new Scene();
  const o = scene.add(new GameObject('Radio'));
  const src = o.attachComponent(new AudioSource({ clip, bus: 'ui', spatial: false }));
  scene.setRunning(true);
  src.play();
  check('an Audio Source plays through its bus', src._voice?._gain.connections[0] === nodes('ui').filter);
  const data = serializeScene(scene);
  eq('saved with it', (data.objects[0].audioSource as Record<string, unknown>).bus, 'ui');
  src.bus = '';
  check('and not saved without one', !('bus' in (serializeScene(scene).objects[0].audioSource as object)));
  const back = new Scene();
  applySceneData(back, data, { mesh: () => null, texture: () => null, clip: () => clip });
  eq('loads back', back.findByName('Radio')!.getComponent(AudioSource)!.bus, 'ui');
  scene.setRunning(false);
}

// ---- project.json's "audio"
{
  const warnings: string[] = [];
  const s = readAudioSettings({ buses: [{ name: ' music ', volume: 0.5 }, { name: 'music' }, { volume: 1 }, { name: 'sfx', volume: -2, muted: 'yes', lowpass: 99999 }] }, warnings);
  eq('cleaned up: trimmed, unique, bad values at their defaults, the cutoff capped', s.buses, [
    { name: 'music', volume: 0.5, muted: false, lowpass: 0 },
    { name: 'sfx', volume: 1, muted: false, lowpass: LOWPASS_OFF_HZ },
  ]);
  eq('a warning per dropped bus', warnings.length, 2);
  eq('no buses: nothing written', audioSettingsJSON({ buses: [] }), undefined);
  const w2: string[] = [];
  eq('not an object', [readAudioSettings('loud', w2).buses.length, w2.length], [0, 1]);
}
