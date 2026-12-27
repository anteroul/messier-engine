// The editor's end of the bridge to `messier mcp` (docs/design/editor-bridge.md). While a project folder is open, it
// looks for .messier/bridge.json, which the server writes there, and connects to the port it names with the token
// in it: the folder is the rendezvous and the token the key. Then the server's calls run here, on the open scene, one
// undo step each, through an EditorAgent of their own (so the assistant's "undo this reply" leaves them alone). Any
// other project pairs by hand, with a code (bridgeDialog.ts), and is sent whole when a tool needs its files.
import {
  BRIDGE_FILE, BRIDGE_PROTOCOL, bridgeRetryDelay, pairingCode, readBridgeFile, readPairingCode, type BridgeFile, type BridgeMessage, type BridgeOutput, type EditorState,
} from '../agent/bridgeProtocol';
import { SCENE_TOOLS, type Json } from '../agent/tools';
import type { FolderIO } from '../engine';
import { objectRef } from '../agent/describe';
import { EditorAgent } from './assistant/editorHost';
import { EditorTools } from './bridgeTools';
import type { Editor } from './editor';
import { el } from './ui';

/** How often the open folder is checked for a server. */
const DISCOVER_MS = 2000;
/** The code this tab was paired with by hand, so a reload connects again. It dies with the tab, like the server's token does with the server. */
const CODE_KEY = 'messier.bridge.code';
/** Calls listed in the status menu. */
const RECENT = 8;

interface Connection {
  /** The folder the server was found in, or null when paired by hand. */
  io: FolderIO | null;
  /** bridge.json as read: a server that restarts writes a new token, so a new text means a new server. */
  raw: string;
  file: Pick<BridgeFile, 'port' | 'token'>;
  source: EventSource;
  open: boolean;
  /** Whether it got through, once that's known. */
  opened: Promise<boolean>;
  settle(open: boolean): void;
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
  /** Whether the code this tab was paired with before a reload was tried again. */
  private resumed = false;
  /** The project a snapshot was taken of before this connection's first change. */
  private snapshotOf = '';
  private readonly tab = Math.random().toString(36).slice(2, 10);
  private readonly agent: EditorAgent;
  private readonly tools: EditorTools;
  /** For a pairing by hand: the open folder, when it turned out to be the server's after all. */
  private ownFolder: FolderIO | null = null;

  constructor(
    private readonly editor: Editor,
    /** The toolbar's chip (a details menu), hidden while not connected. */
    private readonly menu: HTMLDetailsElement | null,
  ) {
    this.agent = new EditorAgent(editor, () => this.client || 'Agent');
    this.tools = new EditorTools(editor, () => this.client || 'Agent', () => this.state());
    setInterval(() => void this.discover(), DISCOVER_MS);

  }

  get connected(): boolean {
    return !!this.conn?.open;
  }

  /** Looks for a server in the open folder; drops the connection when the folder isn't the one it was made for. */
  async discover(): Promise<void> {
    if (this.editor.project.loading) return;
    if (!this.resumed) {
      this.resumed = true;
      const code = sessionStorage.getItem(CODE_KEY);
      if (code && !this.conn) await this.pair(code);
    }
    const io = this.editor.project.folderIO;
    if (this.conn?.io && this.conn.io !== io) this.close('the project was closed');
    if (this.conn && !this.conn.io) await this.findOwn(this.conn);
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

  /** Connects to the server a code names; what went wrong, or null once connected. */
  async pair(text: string): Promise<string | null> {
    const file = readPairingCode(text);
    if (!file) return "That isn't a pairing code (messier-bridge:…)";
    if (this.conn) {
      void this.post('/bye', { tab: this.tab }).catch(() => undefined);
      this.close('');
    }
    const conn = this.connect(null, pairingCode(file.port, file.token), file);
    await this.findOwn(conn);
    const open = await conn.opened;
    if (open) sessionStorage.setItem(CODE_KEY, conn.raw);
    else sessionStorage.removeItem(CODE_KEY);
    return open ? null : 'No agent answers to this code: it may have stopped, or made a new one';
  }

  /** Paired by hand: whether the open folder is the server's own, which its bridge.json tells. */
  private async findOwn(conn: Connection): Promise<void> {
    const io = this.editor.project.folderIO;
    let own = false;
    try {
      own = !!io && readBridgeFile(new TextDecoder().decode(await io.read(BRIDGE_FILE)))?.token === conn.file.token;
    } catch {
      // No server announced itself in this folder.
    }
    this.ownFolder = own ? io : null;
    this.stateChanged();
  }

  /** Lets go of the server and doesn't connect to it again (until it restarts). */
  disconnect(): void {
    const c = this.conn;
    if (!c) return;
    this.declined = c.raw;
    sessionStorage.removeItem(CODE_KEY);
    void this.post('/bye', { tab: this.tab }).catch(() => undefined);
    this.close('');
    this.editor.notify('Disconnected from messier mcp');
  }

  /** Called when what the editor shows may have changed (toolbar updates): tells the server when it did. */
  stateChanged(): void {
    this.tools.playChanged(this.connected);
    if (!this.conn?.open) return;
    const state = this.state();
    const text = JSON.stringify(state);
    if (text === this.sentState) return;
    this.sentState = text;
    void this.post('/state', state).catch(() => undefined);
  }

  private connect(io: FolderIO | null, raw: string, file: Connection['file']): Connection {
    const source = new EventSource(`${this.base(file)}/events?token=${file.token}&tab=${this.tab}`);
    let settle!: (open: boolean) => void;
    const opened = new Promise<boolean>((resolve) => (settle = resolve));
    const conn: Connection = { io, raw, file, source, open: false, opened, settle };
    this.conn = conn;
    this.snapshotOf = '';
    source.onopen = () => {
      if (this.conn !== conn) return;
      conn.open = true;
      settle(true);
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
      // A code stays: leaving the page looks the same as a server that stopped, and pair() drops one that fails.
      this.close(was ? 'messier mcp stopped' : '');
    };
    return conn;
  }

  private close(reason: string): void {
    const c = this.conn;
    if (!c) return;
    c.source.close();
    c.settle(false);
    this.conn = null;
    this.render();
    if (reason && c.open) this.editor.notify(`Disconnected from messier mcp: ${reason}`, 'error');
  }

  private handle(message: BridgeMessage): void {
    if (message.type === 'bye') {
      if (this.conn) this.declined = this.conn.raw;
      sessionStorage.removeItem(CODE_KEY);
      this.close(message.reason);
      return;
    }
    const id = message.id;
    const work = (): Promise<BridgeOutput | null> => {
      if (message.type === 'call') return this.run(message.tool, message.input, message.client, message.scene);
      return message.type === 'flush' ? this.flush() : this.sendProject(id, message.have);
    };
    // One at a time, in order, like the server sends them.
    this.queue = this.queue.then(work).then(
      (output) => (output ? this.post('/reply', { id, output }) : undefined),
      (err: unknown) => this.post('/reply', { id, error: (err as Error)?.message ?? String(err) }),
    ).catch(() => undefined);
  }

  private async run(name: string, input: Json, client: string, scene?: string): Promise<BridgeOutput> {
    if (client && client !== this.client) {
      this.client = client;
      this.render();
    }
    if (this.tools.has(name)) {
      const out = await this.tools.run(name, input);
      this.note(name, input, out);
      return out;
    }
    const tool = [...SCENE_TOOLS, this.agent.screenshotTool()].find((t) => t.name === name);
    if (!tool) return { text: `The editor has no tool ${name}`, isError: true };
    let opened = '';
    if (scene && scene !== this.editor.project.sceneId) {
      const failed = await this.tools.showScene(scene);
      if (failed) {
        this.note(name, input, failed);
        return failed;
      }
      opened = `(Opened ${this.editor.project.currentScene?.name} in the editor.) `;
    }
    const runner = this.agent.runner([tool], false);
    const blocked = runner.blocked(tool);
    let out: BridgeOutput;
    if (blocked) out = { text: blocked, isError: true };
    else {
      try {
        if (tool.mutates && this.snapshotOf !== this.editor.project.key) {
          this.snapshotOf = this.editor.project.key;
          await this.editor.project.snapshot(`Before ${this.client || 'an agent'}'s changes`).catch((err: unknown) => this.editor.notify(`Couldn't take a snapshot before the agent's changes: ${(err as Error).message}`, 'error'));
        }
        // Agents get what a player sees, as from messier mcp without an editor.
        const args = name === 'screenshot' ? { pose: input.pose, view: input.view ?? (this.editor.scene.activeCamera() ? 'camera' : 'editor') } : input;
        const o = await runner.run(tool, args as Json, new AbortController().signal);
        out = { text: `${opened}${o.text}`, ...(o.image ? { image: o.image } : {}), ...(o.isError ? { isError: true } : {}) };
      } catch (err) {
        out = { text: (err as Error)?.message ?? String(err), isError: true };
      }
      // The agent keeps its undo steps for the assistant's "undo this reply", which the bridge has no use for: kept
      // here, they'd hold every object a call deleted for the whole session, long after the history let go of them.
      this.agent.commands.length = 0;
    }
    this.note(name, input, out);
    return out;
  }

  /** Lists a call in the status menu. */
  private note(name: string, input: Json, out: BridgeOutput): void {
    this.recent.push({ label: `${name.replace(/_/g, ' ')}${typeof input.object === 'string' ? ` ${input.object}` : ''}`, ok: !out.isError });
    if (this.recent.length > RECENT) this.recent.shift();
    this.render();
  }

  /** Posts the whole project as it is now, unless its hash is still `have`: then it only says so. */
  private async sendProject(id: number, have: string | undefined): Promise<BridgeOutput | null> {
    const data = this.editor.project.packed();
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (hash === have) return { text: 'same' };
    const c = this.conn;
    if (!c) return null;
    const res = await fetch(`${this.base(c.file)}/snapshot?id=${id}&hash=${hash}`, { method: 'POST', headers: { authorization: `Bearer ${c.file.token}` }, body: data });
    if (!res.ok) throw new Error(`the server refused the project (HTTP ${res.status})`);
    return null;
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
      own: !!pm.folderIO && (this.conn?.io ?? this.ownFolder) === pm.folderIO,
      selection: this.editor.selection.items.slice(0, 20).map(objectRef),
    };
  }

  private base(file: Connection['file']): string {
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
