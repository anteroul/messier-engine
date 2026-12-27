// Where `messier mcp` runs each tool call: in an editor attached through the bridge (docs/design/editor-bridge.md),
// or on the project's files. Scene tools run in the editor, as undo steps the user sees, and so do the tools that
// drive it; what needs a whole project runs here: on the files, after the editor wrote what it hadn't yet, or on a copy
// of the editor's project when that isn't the server's folder. Engine-only: the HTTP side is scripts/bridge-server.mjs,
// behind EditorLink.
import type { BridgeMessage, BridgeOutput, EditorState } from '../agent/bridgeProtocol';
import { EDITOR_TOOLS, PAIR_TOOL } from '../agent/editorTools';
import { string } from '../agent/schema';
import { SCENE_TOOLS, type AgentTool, type Json, type ToolOutput } from '../agent/tools';
import { Project } from '../engine/project';
import { MemoryFolder, writeProjectFolder, type FolderIO } from '../engine/projectFolder';
import type { ProjectSession } from './session';

/** How long a call waits for the editor (a model may be slow to load, a big scene slow to change). */
export const EDITOR_TIMEOUT_MS = 60_000;

type Unnumbered<T extends BridgeMessage['type']> = Omit<Extract<BridgeMessage, { type: T }>, 'id'>;
/** A call, a flush or a snapshot before the link numbers it. */
export type BridgeRequest = Unnumbered<'call'> | Unnumbered<'flush'> | Unnumbered<'snapshot'>;

/** An answer; a snapshot's has the packed project and its hash, or neither when it hasn't changed. */
export type BridgeAnswer = BridgeOutput & { data?: Uint8Array<ArrayBuffer>; hash?: string };

/** The connection to an editor, as the router sees it. */
export interface EditorLink {
  /** What the attached editor has open, or null when none is attached. */
  readonly editor: EditorState | null;
  /** Sends a request and waits for the answer; rejects when the editor goes away or doesn't answer in time. */
  request(message: BridgeRequest, timeoutMs?: number): Promise<BridgeAnswer>;
  /** The code to pair an editor by hand; `fresh` makes a new one and lets go of the editor. */
  pair?(fresh: boolean): string;
}

/** What McpServer runs tools on. ProjectSession is one (files only). */
export interface ToolTarget {
  call(tool: AgentTool, input: Json): Promise<ToolOutput>;
  /** The MCP client's name from initialize, for the editor's undo labels. */
  setClient?(name: string): void;
}

/** A project opened from a folder, with its tools (they belong to the session they were made for). */
export interface OpenProject {
  session: ProjectSession;
  tools: readonly AgentTool[];
}

const SCENE_TOOL_NAMES = new Set(SCENE_TOOLS.map((t) => t.name));
const EDITOR_TOOL_NAMES = new Set(EDITOR_TOOLS.map((t) => t.name));
const PLAY_TOOLS = new Set(['play', 'stop', 'send_input', 'get_play_state']);
/** Tools that write files of the project: a copy of the editor's project would lose what they write. */
const WRITES_FILES = new Set(['create_scene', 'build_game']);
const PAIR_HINT = 'an editor connects by itself when it has this project folder open, or by hand with a code from pair_editor';

/** `tools` plus the ones an attached editor adds: driving it, pairing it, and looking through its view. */
export function bridgeTools(tools: readonly AgentTool[]): AgentTool[] {
  // The router answers these before anything would run them.
  const run = async () => ({ text: 'No editor is attached', isError: true });
  const view = string("With an editor attached: the game's camera (default when there is one) or the editor's view", ['camera', 'editor']);
  return [
    ...tools.map((t) => (t.name === 'screenshot' ? { ...t, input: { ...t.input, properties: { ...t.input.properties, view } } } : t)),
    ...EDITOR_TOOLS.map((t) => ({ ...t, run })),
    { ...PAIR_TOOL, run },
  ];
}

export class ToolRouter implements ToolTarget {
  /** Shown in the editor's undo labels ("Claude Code: set transform Cube"). */
  client = 'Agent';
  /** The editor's project, copied here, while it isn't the server's folder. */
  private copy: (OpenProject & { hash: string }) | null = null;

  constructor(
    /** The server's folder, or null without one (`messier mcp --editor`). */
    private readonly session: ProjectSession | null,
    private readonly link: EditorLink | null,
    /** Opens a copy of the editor's project. */
    private readonly open: ((io: FolderIO) => OpenProject) | null = null,
  ) {}

  setClient(name: string): void {
    this.client = name;
  }

  async call(tool: AgentTool, input: Json): Promise<ToolOutput> {
    if (tool.name === PAIR_TOOL.name) return this.pair(input.new === true);
    const editor = this.link?.editor;
    if (!this.link || !editor) {
      this.copy = null;
      if (EDITOR_TOOL_NAMES.has(tool.name)) {
        const instead = PLAY_TOOLS.has(tool.name) ? ' To play the scene without one, use run_scene with input.' : '';
        return { text: `No editor is attached: ${PAIR_HINT}.${instead}`, isError: true };
      }
      if (!this.session) return { text: `There's no project: this server has no folder and no editor is attached (${PAIR_HINT}).`, isError: true };
      return this.session.call(tool, forFiles(input));
    }
    const place = inEditor(tool, input, editor);
    if (place) return this.inEditor(this.link, tool, input, editor, place.scene);
    return editor.own && this.session ? this.onFiles(this.link, this.session, tool, input) : this.onCopy(this.link, tool, input, editor);
  }

  private async inEditor(link: EditorLink, tool: AgentTool, input: Json, editor: EditorState, scene: string | undefined): Promise<ToolOutput> {
    // open_scene's `scene` is its own input; a scene tool's says where to run it.
    const rest = EDITOR_TOOL_NAMES.has(tool.name) ? input : Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'scene' && k !== 'force'));
    try {
      const out = await link.request({ type: 'call', tool: tool.name, input: rest, client: this.client, ...(scene ? { scene } : {}) });
      return { ...out, text: `[${place('editor', editor)}] ${out.text}` };
    } catch (err) {
      // Not retried on the files: the editor may have applied it before it went away.
      return {
        text: `The editor didn't answer (${(err as Error).message}), so the change may or may not have been made. Look before trying again.`,
        isError: true,
      };
    }
  }

  private async onFiles(link: EditorLink, session: ProjectSession, tool: AgentTool, input: Json): Promise<ToolOutput> {
    let note = '';
    try {
      const flushed = await link.request({ type: 'flush' });
      if (flushed.isError) note = `\n(Note: ${flushed.text}.)`;
    } catch {
      // The editor went away: the files are what it last wrote.
    }
    const out = await session.call(tool, forFiles(input));
    return { ...out, text: `[files] ${out.text}${note}` };
  }

  private async onCopy(link: EditorLink, tool: AgentTool, input: Json, editor: EditorState): Promise<ToolOutput> {
    const where = `[${place('copy of the editor', editor)}]`;
    if (WRITES_FILES.has(tool.name) || !this.open) {
      return { text: `${where} ${tool.name} writes files, but the editor has a project open that isn't in this server's folder. Ask the user to do it in the editor.`, isError: true };
    }
    let copy = this.copy;
    try {
      const got = await link.request({ type: 'snapshot', ...(copy ? { have: copy.hash } : {}) });
      if (got.isError) return { ...got, text: `${where} ${got.text}` };
      if (got.data) {
        const io = new MemoryFolder();
        await writeProjectFolder(io, Project.decode(got.data));
        copy = this.copy = { ...this.open(io), hash: got.hash ?? '' };
      }
    } catch (err) {
      return { text: `The editor didn't send its project (${(err as Error).message}).`, isError: true };
    }
    const own = copy?.tools.find((t) => t.name === tool.name);
    if (!copy || !own) return { text: `${where} ${tool.name} can't run on it`, isError: true };
    // Without a scene, the one the editor shows.
    const scene = typeof input.scene === 'string' && input.scene.trim() ? input.scene : editor.scene?.name;
    const out = await copy.session.call(own, forFiles(own.scoped && scene ? { ...input, scene } : input));
    return { ...out, text: `${where} ${out.text}` };
  }

  private pair(fresh: boolean): ToolOutput {
    const code = this.link?.pair?.(fresh);
    if (!code) return { text: 'This server runs without the editor bridge (--no-bridge)', isError: true };
    return { text: `${code}\nIn the Messier editor: ☰ → Connect to an Agent…, paste the code, Connect. It works until this server stops, for an editor on this computer. Whoever has it can change the project, so don't share it.` };
  }
}

const place = (what: string, editor: EditorState) => (editor.own ? what : `${what}: ${editor.project}`);

/** The files' tools have no `view`: there is only the game's camera. */
function forFiles(input: Json): Json {
  return Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'view'));
}

/**
 * Whether a call runs in the editor, and on which scene when that isn't the open one (the editor opens it first): the
 * tools that drive it, project-wide scene tools, and scene tools on a scene it has. A screenshot does on the open scene,
 * unless the scene should be played first.
 */
export function inEditor(tool: AgentTool, input: Json, editor: EditorState): { scene?: string } | null {
  if (EDITOR_TOOL_NAMES.has(tool.name)) return {};
  const shot = tool.name === 'screenshot';
  if (!shot && !SCENE_TOOL_NAMES.has(tool.name)) return null;
  if (shot && (input.seconds || input.input)) return null;
  if (!tool.scoped) return {};
  const open = editor.scene;
  if (!open) return null;
  const key = typeof input.scene === 'string' ? input.scene.trim() : '';
  // Without one, a scene tool works on the start scene, which the editor keeps at the one it shows.
  const wanted = key ? findScene(editor.scenes, key) : open;
  if (wanted?.id === open.id) return {};
  return wanted && !shot ? { scene: wanted.id } : null;
}

/** A scene by id, name, or name in any case. */
export function findScene<T extends { id: string; name: string }>(scenes: readonly T[], key: string): T | undefined {
  const k = key.trim();
  return scenes.find((s) => s.id === k) ?? scenes.find((s) => s.name === k) ?? scenes.find((s) => s.name.toLowerCase() === k.toLowerCase());
}
