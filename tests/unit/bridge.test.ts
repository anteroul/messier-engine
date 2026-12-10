import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, eq } from './harness';
import { bridgeRetryDelay, readBridgeFile, type BridgeMessage, type EditorState } from '@root/src/agent/bridgeProtocol.ts';
import { object } from '@root/src/agent/schema.ts';
import type { AgentTool } from '@root/src/agent/tools.ts';
import { ToolRouter, inOpenScene, type BridgeRequest, type EditorLink } from '@root/src/cli/bridge.ts';
import { clientName } from '@root/src/cli/mcp.ts';
import { newProject } from '@root/src/cli/newProject.ts';
import { ProjectSession } from '@root/src/cli/session.ts';
import { MemoryFolder, writeProjectFolder } from '@root/src/engine/projectFolder.ts';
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

function editorState(over: Partial<EditorState> = {}): EditorState {
  return {
    protocol: 1, tab: 't', project: 'Agents', folder: 'agents', playing: false,
    scene: { id: 'scenes/Main.messier', name: 'Main' },
    scenes: [{ id: 'scenes/Main.messier', name: 'Main' }, { id: 'scenes/Level 2.messier', name: 'Level 2' }],
    ...over,
  };
}
const scoped = { scoped: true } as AgentTool;
check('no scene: the open one', inOpenScene(scoped, {}, editorState()));
check('the open scene by name, any case', inOpenScene(scoped, { scene: 'main' }, editorState()));
check('the open scene by path', inOpenScene(scoped, { scene: 'scenes/Main.messier' }, editorState()));
check('another scene is not', !inOpenScene(scoped, { scene: 'Level 2' }, editorState()));
check('project-wide tools always are', inOpenScene({ scoped: false } as AgentTool, { scene: 'Level 2' }, editorState()));
check('nothing open: scene tools are not', !inOpenScene(scoped, {}, editorState({ scene: null })));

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
  /** The editor is loading a scene and can't write its changes in time. */
  busy = false;
  async request(message: BridgeRequest) {
    this.sent.push(message);
    if (this.fail) throw new Error('the editor closed the connection');
    if (message.type === 'flush' && this.busy) return { text: 'the editor is still loading a scene', isError: true };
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
  const other = await router.call(tool('get_scene'), { scene: 'Nowhere' });
  eq('another scene: the editor writes first', link.sent, [{ type: 'flush' }]);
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

  a.close();
  b.close();
  bridge.close();
  check('stopping removes the announcement', !existsSync(file));
  rmSync(dir, { recursive: true, force: true });
}

// ---- an editor backs off a bridge.json that keeps failing (a killed server's), and tries a new one at once
eq('retry delays double up to five minutes', [1, 2, 3, 6, 20].map(bridgeRetryDelay), [10_000, 20_000, 40_000, 300_000, 300_000]);
