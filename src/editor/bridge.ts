// The editor's end of the bridge to `messier mcp` (docs/design/editor-bridge.md). While a project folder is open, it
// looks for .messier/bridge.json, which the server writes there, and connects to the port it names with the token
// in it: the folder is the rendezvous and the token the key. Then the server's calls run here, on the open scene, one
// undo step each, through an EditorAgent of their own (so the assistant's "undo this reply" leaves them alone).
import { BRIDGE_FILE, BRIDGE_PROTOCOL, bridgeRetryDelay, readBridgeFile, type BridgeFile, type BridgeMessage, type BridgeOutput, type EditorState } from '../agent/bridgeProtocol';
import { SCENE_TOOLS, type Json } from '../agent/tools';
import type { FolderIO } from '../engine';
import { EditorAgent } from './assistant/editorHost';
import type { Editor } from './editor';
import { el } from './ui';

/** How often the open folder is checked for a server. */
const DISCOVER_MS = 2000;
/** Calls listed in the status menu. */
const RECENT = 8;

interface Connection {
  io: FolderIO;
  /** bridge.json as read: a server that restarts writes a new token, so a new text means a new server. */
  raw: string;
  file: BridgeFile;
  source: EventSource;
  open: boolean;
}

export class EditorBridge {
  /** Who the server says is calling (the MCP client), for the chip and undo labels. */
  client = '';
  /** The last calls, newest last. */
  readonly recent: { label: string; ok: boolean }[] = [];
  private conn: Connection | null = null;
  /** A bridge.json the user disconnected from, or a server that said bye: not connected to again. */
  private declined = '';
  private failed = { raw: '', at: 0, count: 0 };
  private queue: Promise<unknown> = Promise.resolve();
  private sentState = '';
  private readonly tab = Math.random().toString(36).slice(2, 10);
  private readonly agent: EditorAgent;

  constructor(
    private readonly editor: Editor,
    /** The toolbar's chip (a details menu), hidden while not connected. */
    private readonly menu: HTMLDetailsElement | null,
  ) {
    this.agent = new EditorAgent(editor, () => this.client || 'Agent');
    setInterval(() => void this.discover(), DISCOVER_MS);
  }

  get connected(): boolean {
    return !!this.conn?.open;
  }

  /** Looks for a server in the open folder; drops the connection when the folder isn't the one it was made for. */
  async discover(): Promise<void> {
    const io = this.editor.project.folderIO;
    if (this.conn && this.conn.io !== io) this.close('the project was closed');
    if (!io || this.conn) return;
    let raw: string;
    try {
      raw = new TextDecoder().decode(await io.read(BRIDGE_FILE));
    } catch {
      return; // No server for this folder.
    }
    if (this.conn || io !== this.editor.project.folderIO) return;
    const f = this.failed;
    if (raw === this.declined || (raw === f.raw && Date.now() - f.at < bridgeRetryDelay(f.count))) return;
    const file = readBridgeFile(raw);
    if (!file) return;
    if (file.protocol !== BRIDGE_PROTOCOL) {
      this.failed = { raw, at: Infinity, count: 1 };
      this.editor.notify(`messier mcp ${file.version} speaks another bridge protocol than this editor: use the same version of both`, 'error');
      return;
    }
    this.connect(io, raw, file);
  }

  /** Lets go of the server and doesn't connect to it again (until it restarts). */
  disconnect(): void {
    const c = this.conn;
    if (!c) return;
    this.declined = c.raw;
    void this.post('/bye', { tab: this.tab }).catch(() => undefined);
    this.close('');
    this.editor.notify('Disconnected from messier mcp');
  }

  /** Called when what the editor shows may have changed (toolbar updates): tells the server when it did. */
  stateChanged(): void {
    if (!this.conn?.open) return;
    const state = this.state();
    const text = JSON.stringify(state);
    if (text === this.sentState) return;
    this.sentState = text;
    void this.post('/state', state).catch(() => undefined);
  }

  private connect(io: FolderIO, raw: string, file: BridgeFile): void {
    const source = new EventSource(`${this.base(file)}/events?token=${file.token}&tab=${this.tab}`);
    const conn: Connection = { io, raw, file, source, open: false };
    this.conn = conn;
    source.onopen = () => {
      if (this.conn !== conn) return;
      conn.open = true;
      this.failed = { raw: '', at: 0, count: 0 };
      this.sentState = '';
      this.stateChanged();
      this.render();
      this.editor.notify('Connected to messier mcp: the agent changes the open scene, one undo step per change', 'success');
    };
    source.onmessage = (e) => {
      if (this.conn !== conn) return;
      let message: BridgeMessage;
      try {
        message = JSON.parse(e.data as string) as BridgeMessage;
      } catch {
        return;
      }
      this.handle(message);
    };
    source.onerror = () => {
      if (this.conn !== conn) return;
      const was = conn.open;
      this.failed = { raw, at: Date.now(), count: !was && this.failed.raw === raw ? this.failed.count + 1 : 1 };
      this.close(was ? 'messier mcp stopped' : '');
    };
  }

  private close(reason: string): void {
    const c = this.conn;
    if (!c) return;
    c.source.close();
    this.conn = null;
    this.render();
    if (reason && c.open) this.editor.notify(`Disconnected from messier mcp: ${reason}`, 'error');
  }

  private handle(message: BridgeMessage): void {
    if (message.type === 'bye') {
      if (this.conn) this.declined = this.conn.raw;
      this.close(message.reason);
      return;
    }
    const id = message.id;
    const work = message.type === 'call' ? () => this.run(message.tool, message.input, message.client) : () => this.flush();
    // One at a time, in order, like the server sends them.
    this.queue = this.queue.then(work).then(
      (output) => this.post('/reply', { id, output }),
      (err: unknown) => this.post('/reply', { id, error: (err as Error)?.message ?? String(err) }),
    ).catch(() => undefined);
  }

  private async run(name: string, input: Json, client: string): Promise<BridgeOutput> {
    if (client && client !== this.client) {
      this.client = client;
      this.render();
    }
    const tool = SCENE_TOOLS.find((t) => t.name === name);
    if (!tool) return { text: `The editor has no tool ${name}`, isError: true };
    const runner = this.agent.runner([tool], false);
    const blocked = runner.blocked(tool);
    let out: BridgeOutput;
    if (blocked) out = { text: blocked, isError: true };
    else {
      try {
        const o = await runner.run(tool, input);
        out = { text: o.text, ...(o.image ? { image: o.image } : {}), ...(o.isError ? { isError: true } : {}) };
      } catch (err) {
        out = { text: (err as Error)?.message ?? String(err), isError: true };
      }
      // The agent keeps its undo steps for the assistant's "undo this reply", which the bridge has no use for: kept
      // here, they'd hold every object a call deleted for the whole session, long after the history let go of them.
      this.agent.commands.length = 0;
    }
    this.recent.push({ label: `${name.replace(/_/g, ' ')}${typeof input.object === 'string' ? ` ${input.object}` : ''}`, ok: !out.isError });
    if (this.recent.length > RECENT) this.recent.shift();
    this.render();
    return out;
  }

  private async flush(): Promise<BridgeOutput> {
    if (await this.editor.project.writeNow()) return { text: 'written' };
    return { text: "the editor is still loading a scene, so the files may not have its latest changes", isError: true };
  }

  private state(): EditorState {
    const pm = this.editor.project;
    const s = pm.currentScene;
    return {
      protocol: BRIDGE_PROTOCOL,
      tab: this.tab,
      project: pm.project.name,
      folder: pm.folderName,
      scene: s ? { id: s.id, name: s.name } : null,
      scenes: pm.project.scenes.map((x) => ({ id: x.id, name: x.name })),
      playing: this.editor.engine.playing,
    };
  }

  private base(file: BridgeFile): string {
    return `http://127.0.0.1:${file.port}`;
  }

  private async post(path: string, body: unknown): Promise<void> {
    const c = this.conn;
    if (!c) return;
    await fetch(`${this.base(c.file)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c.file.token}` },
      body: JSON.stringify(body),
    });
  }

  /** The toolbar chip: shown while connected, with the recent calls and Disconnect in its menu. */
  private render(): void {
    const menu = this.menu;
    if (!menu) return;
    const on = this.connected;
    menu.hidden = !on;
    if (!on) {
      menu.removeAttribute('open');
      return;
    }
    const who = this.client || 'Agent';
    const chip = menu.querySelector('summary')!;
    chip.title = `${who} is connected through messier mcp`;
    const items = menu.querySelector('.menu-items')!;
    const calls = this.recent.length
      ? [...this.recent].reverse().map((c) => el('div', { class: `bridge-call${c.ok ? '' : ' failed'}`, text: c.label }))
      : [el('div', { class: 'bridge-call muted', text: 'No changes yet' })];
    const disconnect = el('button', { type: 'button', text: 'Disconnect' });
    disconnect.addEventListener('click', () => this.disconnect());
    items.replaceChildren(
      el('div', { class: 'menu-title', text: 'messier mcp' }),
      el('div', { class: 'bridge-note', text: `${who} works on the open scene through messier mcp. Its changes are undo steps.` }),
      el('div', { class: 'menu-title', text: 'Recent' }),
      ...calls,
      el('hr'),
      disconnect,
    );
  }
}
