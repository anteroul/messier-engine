import { check, eq, near } from './harness';
import { AnimationClip } from '@root/src/engine/animation.ts';
import { Animator } from '@root/src/engine/animator.ts';
import { readAnimationClip } from '@root/src/engine/animFile.ts';
import { quat } from '@root/src/engine/math.ts';
import { MemoryFolder, writeProjectFolder } from '@root/src/engine/projectFolder.ts';
import { GameObject } from '@root/src/engine/scene.ts';
import { applyPose } from '@root/src/agent/animationTools.ts';
import { runTool, SCENE_TOOLS, type AgentTool } from '@root/src/agent/tools.ts';
import { ProjectSession } from '@root/src/cli/session.ts';
import { newProject } from '@root/src/cli/newProject.ts';

// The animation tools (src/agent/animationTools.ts) on a project folder, as the MCP server runs them: clips are .anim
// assets written next to the scene, edits rebuild the clip and swap it into the animators, and failed calls change nothing.

const io = new MemoryFolder();
await writeProjectFolder(io, newProject('Anim', 'empty'));
const s = new ProjectSession(io);
const tools = s.tools();
const tool = (name: string): AgentTool => tools.find((t) => t.name === name)!;
const call = async (name: string, input: Record<string, unknown>) => {
  const out = await s.call(tool(name), input);
  return { ...out, data: out.isError ? null : (JSON.parse(out.text) as Record<string, any>) };
};
const read = async (path: string) => new TextDecoder().decode(await io.read(path));
const scene = async () => (await s.scene(s.entry())).scene;

eq('every animation tool is offered', ['get_animation_clip', 'create_animation_clip', 'set_animation_keys', 'remove_animation_keys', 'set_animation_clip', 'add_animator_clip', 'remove_animator_clip'].filter((n) => !SCENE_TOOLS.some((t) => t.name === n)), []);

// ---- a door with a hinge: a new clip on its animator, keyed
{
  await call('create_object', { name: 'Door', mesh: 'cube' });
  await call('create_object', { name: 'Hinge', parent: 'Door' });
  const made = await call('create_animation_clip', { name: 'Open', object: 'Door', playFirst: true });
  eq('create_animation_clip makes an .anim asset', made.data, { created: 'Open.anim', name: 'Open', object: 'Door', clips: ['Open'] });
  const meta = JSON.parse(await read('assets/Open.anim.meta')) as { id: string };
  check('its file and .meta are written', (await read('assets/Open.anim')).includes('"messier-animation"') && typeof meta.id === 'string');
  const door = (await scene()).findByName('Door')!;
  const animator = door.getComponent(Animator)!;
  eq('the door gets an animator playing it', [animator.clips.map((c) => c.name), animator.clip, animator.playOnStart], [['Open'], 'Open', true]);
  check('the saved scene refers to the asset', (await read('scenes/Main.messier')).includes(meta.id));

  const keyed = await call('set_animation_keys', {
    clip: 'Open', path: 'Hinge', property: 'rotation', keys: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [0, 90, 0] }],
  });
  eq('rotations are keyed from Euler degrees', keyed.data, { clip: 'Open.anim', channel: { path: 'Hinge', property: 'rotation', interpolation: 'linear', keys: 2 }, duration: 1 });
  const file = readAnimationClip(await read('assets/Open.anim'), 'Open');
  near('stored as quaternions', file.channels[0].values.subarray(4, 8), quat.fromEulerDeg(0, 90, 0), 1e-6);
  check('the animator plays the new clip', animator.clips[0].channels.length === 1 && animator.clips[0].ref !== null);

  const got = await call('get_animation_clip', { clip: 'Open.anim' });
  eq('get_animation_clip reads the keys back in degrees', got.data!.channels, [{ path: 'Hinge', property: 'rotation', interpolation: 'linear', keys: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [0, 90, 0] }] }]);
  eq('and who uses it', got.data!.usedBy, ['Door']);
  for (const angles of [[30, -45, 60], [-170, 10, 95], [0, -90, 0]]) {
    const probe = await call('set_animation_keys', { clip: 'Open', path: 'Hinge', property: 'rotation', keys: [{ time: 0.5, value: angles }] });
    const back = (await call('get_animation_clip', { clip: 'Open', property: 'rotation' })).data!.channels[0].keys[1].value;
    near(`Euler ${angles} reads back`, back, angles, 1e-3);
    check(`(${angles} keyed)`, !probe.isError, probe.text);
  }
  await call('remove_animation_keys', { clip: 'Open', path: 'Hinge', property: 'rotation', times: [0.5] });
  eq('reading through the animator gives the same', (await call('get_animation_clip', { object: 'Door' })).data!.channels, got.data!.channels);

  // Mistakes are refused with what would work, and leave the file as it was.
  const before = await read('assets/Open.anim');
  const badPath = await call('set_animation_keys', { clip: 'Open', path: 'Hnge', property: 'position', keys: [{ time: 0, value: [0, 0, 0] }] });
  check('a path that is not under the animator is refused', !!badPath.isError && badPath.text.includes('Hinge'), badPath.text);
  const badProp = await call('set_animation_keys', { clip: 'Open', path: 'Hinge', property: 'light.intensity', keys: [{ time: 0, value: [1] }] });
  check('a property the object lacks is refused with its own', !!badProp.isError && badProp.text.includes('position') && badProp.text.includes('active'), badProp.text);
  const badWidth = await call('set_animation_keys', { clip: 'Open', path: '', property: 'scale', keys: [{ time: 0, value: [1, 1] }] });
  check('a value of the wrong size is refused', !!badWidth.isError && badWidth.text.includes('3 numbers'), badWidth.text);
  const tangents = await call('set_animation_keys', { clip: 'Open', path: '', property: 'scale', keys: [{ time: 0, value: [1, 1, 1], in: [0, 0, 0] }] });
  check('tangents need cubic keys', !!tangents.isError && tangents.text.includes('cubic'), tangents.text);
  check('nothing was written', (await read('assets/Open.anim')) === before);

  // Cubic keys with tangents, a stepped field, and keys replaced.
  const cubic = await call('set_animation_keys', {
    clip: 'Open', path: '', property: 'scale', interpolation: 'cubic',
    keys: [{ time: 0, value: [1, 1, 1] }, { time: 0.5, value: [1.2, 1.2, 1.2], in: [0, 1, 0], out: [0, -1, 0] }, { time: 1, value: [1, 1, 1] }],
  });
  eq('cubic keys', cubic.data!.channel, { path: '', property: 'scale', interpolation: 'cubic', keys: 3 });
  const scale = (await call('get_animation_clip', { clip: 'Open', property: 'scale' })).data!.channels[0].keys[1];
  eq('tangents are kept', scale, { time: 0.5, value: [1.2, 1.2, 1.2], in: [0, 1, 0], out: [0, -1, 0] });
  const active = await call('set_animation_keys', { clip: 'Open', path: 'Hinge', property: 'active', keys: [{ time: 0, value: [1] }, { time: 0.8, value: [0] }] });
  eq('active steps', active.data!.channel.interpolation, 'step');
  const replaced = await call('set_animation_keys', { clip: 'Open', path: 'Hinge', property: 'active', replace: true, keys: [{ time: 0.2, value: [0] }] });
  eq('replace drops the other keys', replaced.data!.channel.keys, 1);

  // Removing keys, then a whole channel.
  const one = await call('remove_animation_keys', { clip: 'Open', path: 'Hinge', property: 'rotation', times: [1] });
  eq('a key by its time', [one.data!.removed, one.data!.channelLeft], [1, true]);
  const missingKey = await call('remove_animation_keys', { clip: 'Open', path: 'Hinge', property: 'rotation', times: [3] });
  check('a time with no key is refused', !!missingKey.isError && missingKey.text.includes('0'), missingKey.text);
  const all = await call('remove_animation_keys', { clip: 'Open', path: 'Hinge', property: 'active' });
  eq('a whole channel', [all.data!.removed, all.data!.channelLeft], [1, false]);

  // Labels and events; an event's argument is a number when it reads as one.
  const marked = await call('set_animation_clip', {
    clip: 'Open', frameRate: 24, labels: [{ name: 'open', time: 1 }], events: [{ time: 0.5, name: 'creak', arg: '2' }, { time: 1, name: 'opened', arg: 'wide' }],
  });
  eq('set_animation_clip', marked.data, { clip: 'Open.anim', frameRate: 24, duration: 1, labels: 1, events: 2 });
  const marks = readAnimationClip(await read('assets/Open.anim'), 'Open');
  eq('saved labels and events', [marks.labels, marks.events], [[{ name: 'open', time: 1 }], [{ time: 0.5, name: 'creak', arg: 2 }, { time: 1, name: 'opened', arg: 'wide' }]]);
  const dup = await call('set_animation_clip', { clip: 'Open', labels: [{ name: 'a', time: 0 }, { name: 'a', time: 1 }] });
  check('two labels of one name are refused', !!dup.isError, dup.text);
}

// ---- a fresh session reads it all back from the files
{
  const again = new ProjectSession(io);
  await again.sync();
  const door = (await again.scene(again.entry())).scene.findByName('Door')!;
  const clip = door.getComponent(Animator)!.clips[0];
  eq('the animator keeps the clip after a reload', [clip.name, clip.channels.map((c) => `${c.path}.${c.property}`), clip.frameRate], ['Open', ['Hinge.rotation', '.scale'], 24]);
}

// ---- clips on other animators, and taking them off
{
  await call('create_object', { name: 'Lamp' });
  const added = await call('add_animator_clip', { object: 'Lamp', clip: 'Open' });
  check('add_animator_clip makes the animator and warns about paths it lacks', added.data!.clips[0] === 'Open' && String(added.data!.warning).includes('Hinge'), JSON.stringify(added.data));
  const lamp = (await scene()).findByName('Lamp')!.getComponent(Animator)!;
  lamp.layers = [{ name: 'Base', states: [{ name: 'Opening', clip: 'Open' }], transitions: [] } as unknown as (typeof lamp.layers)[number]];
  const removed = await call('remove_animator_clip', { object: 'Lamp', name: 'Open' });
  check('remove_animator_clip says which states still name it', removed.data!.clips.length === 0 && String(removed.data!.warning).includes('Opening'), JSON.stringify(removed.data));
  const notThere = await call('remove_animator_clip', { object: 'Lamp', name: 'Open' });
  check('a clip it lacks is refused', !!notThere.isError, notThere.text);
}

// ---- a model's clip is read-only until copied into an .anim
{
  const sc = await scene();
  const rig = sc.add(new GameObject('Rig'));
  rig.add(new GameObject('Bone'));
  const baked = new AnimationClip('Wave', [{ path: 'Bone', property: 'position', interpolation: 'linear', times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 0, 1, 0]) }]);
  rig.attachComponent(new Animator({ clips: [baked] }));
  const host = s.host(s.entry(), sc);
  const ro = await runTool(tool('get_animation_clip'), { object: 'Rig' }, host);
  check("a model's clip says it isn't editable", JSON.parse(ro.output.text).editable === false, ro.output.text);
  const copied = await runTool(tool('create_animation_clip'), { name: 'Wave', object: 'Rig', copy: true }, host);
  const clip = rig.getComponent(Animator)!.clips[0];
  check('copy makes an editable .anim used in its place', !copied.output.isError && clip !== baked && clip.ref !== null && clip.channels[0].times.length === 2, copied.output.text);
  const noSuch = await runTool(tool('create_animation_clip'), { name: 'Jump', object: 'Rig', copy: true }, host);
  check('copying a clip the animator lacks is refused', !!noSuch.output.isError && noSuch.output.text.includes('Wave'), noSuch.output.text);

  // Each call's changes undo and redo: the clip in the animators goes back too.
  const keyed = await runTool(tool('set_animation_keys'), { clip: 'Wave', path: 'Bone', property: 'position', keys: [{ time: 2, value: [0, 2, 0] }] }, host);
  const after = rig.getComponent(Animator)!.clips[0];
  keyed.changes.undo();
  check('undo puts the previous clip back in the animator', rig.getComponent(Animator)!.clips[0] === clip && host.animation(clip.ref!.asset, 0) === clip);
  keyed.changes.redo();
  check('redo brings the edit back', rig.getComponent(Animator)!.clips[0] === after && after.duration === 2);

  // A pose for screenshots: the animator shows the clip at a time, and everything goes back after.
  const bone = rig.find('Bone')!;
  const unpose = applyPose(sc, { object: 'Rig', time: 1.5 });
  check('a pose shows the clip at that time', typeof unpose === 'function' && Math.abs(bone.transform.position[1] - 1.5) < 1e-5, String(bone.transform.position));
  if (typeof unpose === 'function') unpose();
  near('and the scene is left as it was', bone.transform.position, [0, 0, 0]);
  const badPose = applyPose(sc, { object: 'Rig', clip: 'Nope', time: 0 });
  check('a pose of a clip the animator lacks says what it has', typeof badPose === 'string' && badPose.includes('Wave'), String(badPose));
}
