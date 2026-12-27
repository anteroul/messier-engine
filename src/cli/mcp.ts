// `messier mcp`: a Model Context Protocol server for a project folder, so coding agents (Claude Code, Cursor…) can
// read and edit its scenes with the same tools as the editor's assistant. This is the protocol: JSON-RPC 2.0
// messages, one per line, on stdin and stdout (scripts/messier.mjs is the transport). Only tools are offered; tool
// calls run one at a time, since they share the loaded project.
import type { AgentTool, ToolOutput } from '../agent/tools';
import type { ToolTarget } from './bridge';

/** Protocol versions this server speaks, newest first. */
export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** What MCP clients are told about the server. */
export const INSTRUCTIONS =
  'Tools for a Messier game project folder. Start with get_project and get_scene. Scene tools work on one scene: pass its name as ' +
  '`scene` (default: the start scene); a change is saved to the scene file right away. Objects are addressed by path from the top ' +
  "level ('Player/Body'; 'Cube[1]' is the second sibling named Cube) or by '#id' from get_scene. Units are meters with +Y up, " +
  'rotations Euler degrees (XYZ); lights and cameras face their local -Z axis. Material, light and sky colors are linear RGB(A), ' +
  '2D colors display-space RGBA. Scripts are TypeScript classes extending Script (write_script); test them with run_scene. Files ' +
  'changed outside (by you or the editor) are read again before the next call. When a Messier editor is attached, scene tools run in it, ' +
  'on what the user sees, and get_editor_state, open_scene, select, frame, set_view, play, send_input and get_play_state drive it; each ' +
  'result starts with where it ran ([editor] or [files]).';

export interface McpServerInfo {
  name: string;
  version: string;
}

type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

export class McpServer {
  /** The version agreed in initialize. */
  protocol: string = MCP_VERSIONS[0];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    /** The project session, or a ToolRouter that also reaches an attached editor. */
    private readonly target: ToolTarget,
    private readonly tools: readonly AgentTool[],
    private readonly info: McpServerInfo,
  ) {}

  /** One line from the client: the line to answer with, or null (notifications, blank lines). */
  async handleLine(line: string): Promise<string | null> {
    if (!line.trim()) return null;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify(error(null, PARSE_ERROR, 'Parse error'));
    }
    const reply = await this.handle(message);
    return reply === null ? null : JSON.stringify(reply);
  }

  /** A parsed message or batch: the response to send, or null when nothing is owed. */
  async handle(message: unknown): Promise<unknown> {
    if (Array.isArray(message)) {
      if (!message.length) return error(null, INVALID_REQUEST, 'Empty batch');
      const replies = (await Promise.all(message.map((m) => this.handleOne(m)))).filter((r) => r !== null);
      return replies.length ? replies : null;
    }
    return this.handleOne(message);
  }

  private async handleOne(raw: unknown): Promise<unknown> {
    if (typeof raw !== 'object' || raw === null) return error(null, INVALID_REQUEST, 'Invalid request');
    const m = raw as Message;
    const id = m.id;
    const isRequest = id !== undefined && id !== null;
    if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      // A response from the client (we send no requests) or garbage: nothing to answer unless it had an id.
      return isRequest && typeof m.method !== 'undefined' ? error(id, INVALID_REQUEST, 'Invalid request') : null;
    }
    if (!isRequest) return null; // notifications: initialized, cancelled… need no answer
    const params = (typeof m.params === 'object' && m.params !== null ? m.params : {}) as Record<string, unknown>;
    switch (m.method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        this.protocol = (MCP_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_VERSIONS[0];
        const client = clientName(params.clientInfo);
        if (client) this.target.setClient?.(client);
        return result(id, {
          protocolVersion: this.protocol,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.info.name, ...(this.at('2025-06-18') ? { title: 'Messier' } : {}), version: this.info.version },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, { tools: this.tools.map((t) => this.describe(t)) });
      case 'tools/call': {
        const name = params.name;
        const tool = this.tools.find((t) => t.name === name);
        if (!tool) return error(id, INVALID_PARAMS, `Unknown tool: ${String(name)}`);
        const args = params.arguments ?? {};
        if (typeof args !== 'object' || args === null || Array.isArray(args)) return error(id, INVALID_PARAMS, 'Tool arguments must be an object');
        const output = await this.serially(() => this.target.call(tool, args as Record<string, unknown>));
        return result(id, toolResult(output));
      }
      default:
        return error(id, METHOD_NOT_FOUND, `Method not found: ${m.method}`);
    }
  }

  /** Whether the agreed protocol is `version` or newer (versions are dates, so strings compare). */
  private at(version: string): boolean {
    return this.protocol >= version;
  }

  private describe(t: AgentTool): Record<string, unknown> {
    const d: Record<string, unknown> = { name: t.name };
    if (this.at('2025-06-18')) d.title = titleOf(t.name);
    d.description = t.description;
    d.inputSchema = t.input;
    if (this.at('2025-03-26')) {
      d.annotations = {
        title: titleOf(t.name),
        readOnlyHint: !t.mutates,
        ...(t.mutates ? { destructiveHint: !!t.confirm || t.name.startsWith('remove_'), idempotentHint: false } : {}),
        openWorldHint: false,
      };
    }
    return d;
  }

  private serially<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function toolResult(out: ToolOutput): Record<string, unknown> {
  const content: Record<string, unknown>[] = [{ type: 'text', text: out.text }];
  if (out.image) content.push({ type: 'image', data: out.image.data, mimeType: out.image.mediaType });
  return { content, isError: !!out.isError };
}

/** The client's name to show people: its title, or its name made readable ('claude-code' → 'Claude Code'). */
export function clientName(info: unknown): string {
  if (typeof info !== 'object' || info === null) return '';
  const { title, name } = info as { title?: unknown; name?: unknown };
  if (typeof title === 'string' && title.trim()) return title.trim().slice(0, 40);
  if (typeof name !== 'string' || !name.trim()) return '';
  return name
    .trim()
    .slice(0, 40)
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

function titleOf(name: string): string {
  const words = name.split('_');
  return [words[0][0].toUpperCase() + words[0].slice(1), ...words.slice(1)].join(' ');
}

function result(id: unknown, value: unknown) {
  return { jsonrpc: '2.0', id, result: value };
}

function error(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
