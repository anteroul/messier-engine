import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, eq } from './harness';
import { BRIDGE_PROTOCOL, bridgeRetryDelay, pairingCode, readBridgeFile, readPairingCode, type BridgeMessage, type EditorState } from '@root/src/agent/bridgeProtocol.ts';
import { object } from '@root/src/agent/schema.ts';
import { SCENE_TOOLS, type AgentTool } from '@root/src/agent/tools.ts';
import { ToolRouter, bridgeTools, inEditor, type BridgeAnswer, type BridgeRequest, type EditorLink } from '@root/src/cli/bridge.ts';
import { clientName } from '@root/src/cli/mcp.ts';
import { projectTools } from '@root/src/cli/projectTools.ts';
import { newProject } from '@root/src/cli/newProject.ts';
import { ProjectSession } from '@root/src/cli/session.ts';
import type { Project } from '@root/src/engine/project.ts';
import { MemoryFolder, writeProjectFolder, type FolderIO } from '@root/src/engine/projectFolder.ts';
// @ts-expect-error: plain JavaScript, no declarations
import { startBridge } from '@root/scripts/bridge-server.mjs';

// ---- names, files and scenes
eq('a client title is used as is', clientName({ name: 'claude-code', title: 'Claude Code' }), 'Claude Code');
eq('a client name is made readable', clientName({ name: 'claude-code' }), 'Claude Code');
eq('no client info', clientName(undefined), '');
const token = 'ab'.repeat(16);
eq('a bridge file', readBridgeFile(JSON.stringify({ port: 4321, token, protocol: 1, version: '0.13.0', pid: 7 })), { port: 4321, token, protocol: 1, version: '0.13.0', pid: 7 });
check('a bad port is refused', readBridgeFile(JSON.stringify({ port: 70000, token })) === null);
check('a short token is refused', readBridgeFile(JSON.stringify({ port: 4321, token: 'abc' })) === null);
check('not JSON', readBridgeFile('{') === null);
eq('a pairing code', readPairingCode(` ${pairingCode(4321, token)}\n`), { port: 4321, token });
check('not a pairing code', ['', token, `messier-bridge:0:${token}`, `messier-bridge:70000:${token}`, 'messier-bridge:4321:abc'].every((c) => readPairingCode(c) === null));

function editorState(over: Partial<EditorState> = {}): EditorState {
  return {
    protocol: BRIDGE_PROTOCOL, own: true, selection: [], tab: 't', project: 'Agents', folder: 'agents', playing: false,
    scene: { id: 'scenes/Main.messier', name: 'Main' },
    scenes: [{ id: 'scenes/Main.messier', name: 'Main' }, { id: 'scenes/Level 2.messier', name: 'Level 2' }],
    ...over,
  };
}
const scoped = SCENE_TOOLS.find((t) => t.name === 'set_transform')!;
const shot = { name: 'screenshot', scoped: true } as AgentTool;
eq('no scene: the open one', inEditor(scoped, {}, editorState()), {});
eq('the open scene by name, any case', inEditor(scoped, { scene: 'main' }, editorState()), {});
eq('the open scene by path', inEditor(scoped, { scene: 'scenes/Main.messier' }, editorState()), {});
eq('another scene is opened first', inEditor(scoped, { scene: 'level 2' }, editorState()), { scene: 'scenes/Level 2.messier' });
eq('a scene the editor lacks is left to the files', inEditor(scoped, { scene: 'Level 3' }, editorState()), null);
eq('project-wide scene tools always run there', inEditor(SCENE_TOOLS.find((t) => t.name === 'write_script')!, {}, editorState({ scene: null })), {});
eq('nothing open: scene tools do not', inEditor(scoped, {}, editorState({ scene: null })), null);
eq('a screenshot of the open scene does, of another or after playing not', [{}, { scene: 'Level 2' }, { seconds: 1 }].map((i) => inEditor(shot, i, editorState())), [{}, null, null]);

// ---- routing
async function session(): Promise<{ s: ProjectSession; io: MemoryFolder }> {
  const io = new MemoryFolder();
  await writeProjectFolder(io, newProject('Agents', 'starter'));
  const s = new ProjectSession(io);
  await s.sync();
  return { s, io };
}

class FakeLink implements EditorLink {
  editor: EditorState | null = editorState();
  sent: BridgeRequest[] = [];
  fail = false;
  /** What the editor has open, for snapshots. */
  project: (() => Project) | null = null;
  /** The editor is loading a scene and can't write its changes in time. */
  busy = false;
  async request(message: BridgeRequest): Promise<BridgeAnswer> {
    this.sent.push(message);
    if (this.fail) throw new Error('the editor closed the connection');
    if (message.type === 'flush' && this.busy) return { text: 'the editor is still loading a scene', isError: true };
    if (message.type === 'snapshot') {
      const data = this.project!().encode();
      const hash = createHash('sha256').update(data).digest('hex');
      return hash === message.have ? { text: 'same' } : { text: '', data, hash };
    }
    return message.type === 'call' ? { text: `did ${message.tool}` } : { text: 'written' };
  }
}

{
  const { s, io } = await session();
  const tools = s.tools();
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  const link = new FakeLink();
  const router = new ToolRouter(s, link);
  router.setClient('Claude Code');
  const sceneText = async () => new TextDecoder().decode(await io.read(s.entry().id));
  const before = await sceneText();

  const out = await router.call(tool('set_transform'), { object: 'Cube', position: [1, 2, 3], scene: 'Main', force: true });
  eq('a scene tool on the open scene goes to the editor', link.sent, [{ type: 'call', tool: 'set_transform', input: { object: 'Cube', position: [1, 2, 3] }, client: 'Claude Code' }]);
  eq('and says where it ran', out.text, '[editor] did set_transform');
  check('the files are left to the editor', (await sceneText()) === before);

  link.sent = [];
  await router.call(tool('get_scene'), { scene: 'Level 2' });
  eq('another scene is named to the editor', link.sent, [{ type: 'call', tool: 'get_scene', input: {}, client: 'Claude Code', scene: 'scenes/Level 2.messier' }]);

  link.sent = [];
  const other = await router.call(tool('get_scene'), { scene: 'Nowhere' });
  eq('a scene the editor lacks: it writes first', link.sent, [{ type: 'flush' }]);
  check('then the files answer', other.text.startsWith('[files] ') && !!other.isError, other.text);

  link.sent = [];
  const runScene: AgentTool = { name: 'run_scene', description: '', input: object({}), mutates: false, scoped: false, run: async () => ({ text: 'ran' }) };
  const ran = await router.call(runScene, {});
  eq('a project tool runs on the files after a flush', [link.sent, ran.text], [[{ type: 'flush' }], '[files] ran']);
  link.busy = true;
  const stale = await router.call(runScene, {});
  check('a flush the editor could not finish is noted in the result', !stale.isError && stale.text.startsWith('[files] ran') && stale.text.includes('still loading'), stale.text);
  link.busy = false;

  link.sent = [];
  link.fail = true;
  const lost = await router.call(tool('set_transform'), { object: 'Cube', position: [9, 9, 9] });
  check('an editor that goes away mid-call is an error', !!lost.isError && lost.text.includes('may or may not'), lost.text);
  check('and the call is not tried on the files', (await sceneText()) === before && link.sent.length === 1);

  link.editor = null;
  link.sent = [];
  const alone = await router.call(tool('set_transform'), { object: 'Cube', position: [4, 5, 6] });
  check('without an editor, the files as before', !alone.isError && link.sent.length === 0 && !alone.text.startsWith('['), alone.text);
  check('and the scene file is saved', (await sceneText()) !== before);

  const all = bridgeTools(tools);
  const undriven = await router.call(all.find((t) => t.name === 'play')!, {});
  check('driving the editor needs one, and Play points to run_scene', !!undriven.isError && undriven.text.includes('pair_editor') && undriven.text.includes('run_scene'), undriven.text);
  check('every tool is listed once', new Set(all.map((t) => t.name)).size === all.length);
}

// ---- an editor with another project: its scene tools run there, the rest on a copy of its project
{
  const { s, io } = await session();
  const opened: ProjectSession[] = [];
  const open = (folder: FolderIO) => {
    const copy = new ProjectSession(folder);
    opened.push(copy);
    return { session: copy, tools: copy.tools(projectTools(copy, { check: () => Promise.reject(new Error('unused')) })) };
  };
  const theirs = newProject('Gem Rush', 'starter');
  const link = new FakeLink();
  link.editor = editorState({ project: 'Gem Rush', own: false, folder: null });
  link.project = () => theirs;
  const router = new ToolRouter(s, link, open);
  const extra = projectTools(s, { check: () => Promise.reject(new Error('unused')) });
  const tool = (name: string) => [...s.tools(), ...extra].find((t) => t.name === name)!;
  const moved = await router.call(tool('set_transform'), { object: 'Cube' });
  eq('results say which project they are about', moved.text, '[editor: Gem Rush] did set_transform');
  const about = await router.call(tool('get_project'), {});
  check('a project tool reads the copy', about.text.startsWith('[copy of the editor: Gem Rush] ') && about.text.includes('"Gem Rush"') && !about.text.includes('Agents'), about.text);
  const ran = await router.call(tool('run_scene'), { seconds: 0.1 });
  check('and plays it', !ran.isError && ran.text.includes('"frames":6'), ran.text);
  eq('an unchanged project is copied once', [opened.length, link.sent.filter((m) => m.type === 'snapshot').map((m) => 'have' in m)], [1, [false, true]]);
  theirs.name = 'Gem Rush 2';
  const again = await router.call(tool('get_project'), {});
  check('a changed one again', opened.length === 2 && again.text.includes('"Gem Rush 2"'), again.text);
  const files = JSON.stringify(await io.list('scenes'));
  const refused = await router.call(tool('create_scene'), { name: 'New' });
  check('what writes files is refused, not lost', !!refused.isError && JSON.stringify(await io.list('scenes')) === files && theirs.scenes.length === 1, refused.text);

  const alone = new ToolRouter(null, link, open);
  link.editor = null;
  const nothing = await alone.call(tool('get_scene'), {});
  check('without a folder and an editor there is no project', !!nothing.isError && nothing.text.includes('pair_editor'), nothing.text);
}

// ---- the HTTP side
{
  const dir = mkdtempSync(join(tmpdir(), 'messier-bridge-'));
  const bridge = await startBridge({ dir, version: '0.0.0' });
  const file = join(dir, '.messier/bridge.json');
  const announced = readBridgeFile(readFileSync(file, 'utf8'));
  check('the server announces itself in the folder', announced?.port === bridge.port && announced?.token === bridge.token);
  const base = `http://127.0.0.1:${bridge.port}`;
  const auth = { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' };

  eq('no token, no entry', (await fetch(`${base}/events`)).status, 401);
  eq('a wrong token, no entry', (await fetch(`${base}/state`, { method: 'POST', headers: { ...auth, authorization: 'Bearer nope' }, body: '{}' })).status, 401);
  const cors = await fetch(`${base}/state`, { method: 'OPTIONS' });
  check('pages may ask (the token is the key)', cors.status === 204 && cors.headers.get('access-control-allow-private-network') === 'true');

  /** An editor tab: the event stream, read as it comes. */
  async function tab(name: string) {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/events?token=${bridge.token}&tab=${name}`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const next = async (): Promise<BridgeMessage | null> => {
      for (;;) {
        const at = buffer.indexOf('\n\n');
        if (at >= 0) {
          const chunk = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (data) return JSON.parse(data.slice(6)) as BridgeMessage;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
    };
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return { next, post, close: () => ctrl.abort() };
  }

  const a = await tab('a');
  check('a stream alone is not an editor yet', bridge.link.editor === null);
  eq('another tab\'s state is refused', (await a.post('/state', editorState({ tab: 'b' }))).status, 409);
  eq('a state from the stream\'s tab is taken', (await a.post('/state', editorState({ tab: 'a' }))).status, 204);
  eq('the editor is attached', bridge.link.editor?.scene?.name, 'Main');

  const answer = bridge.link.request({ type: 'call', tool: 'set_transform', input: { object: 'Cube' }, client: 'Test' });
  const call = await a.next();
  check('the call reaches the editor', call?.type === 'call' && call.tool === 'set_transform' && call.client === 'Test', JSON.stringify(call));
  await a.post('/reply', { id: call && 'id' in call ? call.id : 0, output: { text: 'moved' } });
  eq('and its answer comes back', await answer, { text: 'moved' });

  const failing = bridge.link.request({ type: 'flush' }).then(() => '', (e: Error) => e.message);
  const flush = await a.next();
  await a.post('/reply', { id: flush && 'id' in flush ? flush.id : 0, error: 'disk full' });
  const failed = await failing;
  eq('an error answer is an error', failed, 'disk full');

  const copying = bridge.link.request({ type: 'snapshot' });
  const asked = await a.next();
  await fetch(`${base}/snapshot?id=${asked && 'id' in asked ? asked.id : 0}&hash=h1`, { method: 'POST', headers: { authorization: auth.authorization }, body: new Uint8Array([1, 2, 250]) });
  const copied = await copying;
  eq('a project comes over as bytes', [copied.hash, [...copied.data!]], ['h1', [1, 2, 250]]);

  const timedOut = await bridge.link.request({ type: 'flush' }, 50).then(() => '', (e: Error) => e.message);
  check('no answer in time is an error', timedOut.startsWith('no answer'), timedOut);
  await a.next(); // the flush nobody answered

  const pendingCall = bridge.link.request({ type: 'call', tool: 'get_scene', input: {}, client: 'Test' }).then(() => '', (e: Error) => e.message);
  await a.next();
  const b = await tab('b');
  const bye = await a.next();
  check('a newer tab takes over, and the old one is told', bye?.type === 'bye' && bye.reason.includes('Another editor tab'), JSON.stringify(bye));
  check('calls the old tab had are dropped', (await pendingCall).includes('another tab'));
  check('until the new tab says what it has open, no editor', bridge.link.editor === null);
  await b.post('/state', editorState({ tab: 'b', protocol: 99 }));
  const mismatch = await b.next();
  check('another protocol is refused with a reason', mismatch?.type === 'bye' && mismatch.reason.includes('protocol') && bridge.link.editor === null, JSON.stringify(mismatch));

  const c = await tab('c');
  await c.post('/state', editorState({ tab: 'c' }));
  c.close();
  await new Promise((r) => setTimeout(r, 100));
  check('a closed tab detaches', bridge.link.editor === null);
  const none = await bridge.link.request({ type: 'flush' }).then(() => '', (e: Error) => e.message);
  eq('and calls fail at once', none, 'no editor is attached');

  const code = bridge.link.pair(false);
  eq('the pairing code names the port and token', readPairingCode(code), { port: bridge.port, token: bridge.token });
  const d = await tab('d');
  await d.post('/state', editorState({ tab: 'd' }));
  const fresh = readPairingCode(bridge.link.pair(true));
  const released = await d.next();
  check('a new code lets go of the editor', released?.type === 'bye' && bridge.link.editor === null, JSON.stringify(released));
  eq('the old one stops working', (await fetch(`${base}/events?token=${bridge.token}&tab=e`)).status, 401);
  check('and the folder has the new one', readBridgeFile(readFileSync(file, 'utf8'))?.token === fresh?.token && fresh?.token !== bridge.token);

  d.close();
  a.close();
  b.close();
  bridge.close();
  check('stopping removes the announcement', !existsSync(file));
  rmSync(dir, { recursive: true, force: true });
}

// ---- an editor backs off a bridge.json that keeps failing (a killed server's), and tries a new one at once
eq('retry delays double up to five minutes', [1, 2, 3, 6, 20].map(bridgeRetryDelay), [10_000, 20_000, 40_000, 300_000, 300_000]);
