// Where `messier mcp` runs each tool call: in an editor attached through the bridge (docs/design/editor-bridge.md),
// or on the project's files. Scene tools on the scene the editor has open run there, as undo steps the user sees;
// everything else runs on the files, after the editor wrote what it hadn't yet. Engine-only: the HTTP side is
// scripts/bridge-server.mjs, behind EditorLink.
import type { BridgeMessage, BridgeOutput, EditorState } from '../agent/bridgeProtocol';
import { SCENE_TOOLS, type AgentTool, type Json, type ToolOutput } from '../agent/tools';
import type { ProjectSession } from './session';

/** How long a call waits for the editor (a model may be slow to load, a big scene slow to change). */
export const EDITOR_TIMEOUT_MS = 60_000;

/** The connection to an editor, as the router sees it. */
export interface EditorLink {
  /** What the attached editor has open, or null when none is attached. */
  readonly editor: EditorState | null;
  /** Sends a call or a flush and waits for the answer; rejects when the editor goes away or doesn't answer in time. */
  request(message: BridgeRequest, timeoutMs?: number): Promise<BridgeOutput>;
}

/** A call or a flush before the link numbers it. */
export type BridgeRequest = Omit<Extract<BridgeMessage, { type: 'call' }>, 'id'> | Omit<Extract<BridgeMessage, { type: 'flush' }>, 'id'>;

/** What McpServer runs tools on. ProjectSession is one (files only). */
export interface ToolTarget {
  call(tool: AgentTool, input: Json): Promise<ToolOutput>;
  /** The MCP client's name from initialize, for the editor's undo labels. */
  setClient?(name: string): void;
}

/** The tools the editor runs itself (its EditorAgent has the same list). */
const EDITOR_TOOLS = new Set(SCENE_TOOLS.map((t) => t.name));

export class ToolRouter implements ToolTarget {
  /** Shown in the editor's undo labels ("Claude Code: set transform Cube"). */
  client = 'Agent';

  constructor(
    private readonly session: ProjectSession,
    private readonly link: EditorLink | null,
  ) {}

  setClient(name: string): void {
    this.client = name;
  }

  async call(tool: AgentTool, input: Json): Promise<ToolOutput> {
    const editor = this.link?.editor;
    if (!this.link || !editor) return this.session.call(tool, input);
    if (EDITOR_TOOLS.has(tool.name) && inOpenScene(tool, input, editor)) {
      const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'scene' && k !== 'force'));
      try {
        const out = await this.link.request({ type: 'call', tool: tool.name, input: rest, client: this.client });
        return { ...out, text: `[editor] ${out.text}` };
      } catch (err) {
        // Not retried on the files: the editor may have applied it before it went away.
        return {
          text: `The editor didn't answer (${(err as Error).message}), so the change may or may not have been made. Look before trying again.`,
          isError: true,
        };
      }
    }
    let note = '';
    try {
      const flushed = await this.link.request({ type: 'flush' });
      if (flushed.isError) note = `\n(Note: ${flushed.text}.)`;
    } catch {
      // The editor went away: the files are what it last wrote.
    }
    const out = await this.session.call(tool, input);
    return { ...out, text: `[files] ${out.text}${note}` };
  }
}

/** Whether a call is about the scene the editor has open: project-wide tools are, and scene tools naming no other. */
export function inOpenScene(tool: AgentTool, input: Json, editor: EditorState): boolean {
  if (!tool.scoped) return true;
  const open = editor.scene;
  if (!open) return false;
  const key = typeof input.scene === 'string' ? input.scene.trim() : '';
  // Without one, a scene tool works on the start scene, which the editor keeps at the one it shows.
  if (!key) return true;
  return key === open.id || key === open.name || key.toLowerCase() === open.name.toLowerCase();
}
