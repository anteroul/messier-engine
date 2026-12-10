// The editor bridge's messages (docs/design/editor-bridge.md): `messier mcp` serves HTTP on 127.0.0.1 and an editor
// with the same project folder open connects to it, finding the port and the token in BRIDGE_FILE. The server sends
// calls as Server-Sent Events (GET /events); the editor answers with POST /reply and reports what it has open with
// POST /state. Shared by the server (src/cli/bridge.ts, scripts/bridge-server.mjs) and the editor (src/editor/bridge.ts).
import type { Json, ToolImage } from './tools';

/** Bumped when either side would misread the other's messages. */
export const BRIDGE_PROTOCOL = 1;

/** Where the server announces itself, in the project folder (`.messier/` is left out of git and of folder syncing). */
export const BRIDGE_FILE = '.messier/bridge.json';

/** The contents of BRIDGE_FILE. */
export interface BridgeFile {
  port: number;
  token: string;
  protocol: number;
  /** The server's Messier version, for messages. */
  version: string;
  pid: number;
}

/** What the server sends, one per event. */
export type BridgeMessage =
  /** Run an agent tool on the open scene; `client` is who asked (the MCP client's name), for undo labels. */
  | { type: 'call'; id: number; tool: string; input: Json; client: string }
  /** Write pending changes to the folder now, before the server reads it. */
  | { type: 'flush'; id: number }
  /** The server lets go of this editor (another tab took over, a protocol mismatch). */
  | { type: 'bye'; reason: string };

/** A tool's output as it crosses the bridge (no live objects). */
export interface BridgeOutput {
  text: string;
  image?: ToolImage;
  isError?: boolean;
}

/** The editor's answer to a call or a flush. */
export type BridgeReply = { id: number; output: BridgeOutput } | { id: number; error: string };

export interface BridgeScene {
  /** The scene's id: its path in the folder. */
  id: string;
  name: string;
}

/** What the editor has open, sent on connecting and whenever it changes. */
export interface EditorState {
  protocol: number;
  /** Which of the editor's connections this is (a tab), so a replaced one's late messages are ignored. */
  tab: string;
  project: string;
  folder: string | null;
  scene: BridgeScene | null;
  scenes: BridgeScene[];
  playing: boolean;
}

/**
 * How long an editor leaves a bridge.json alone after `failures` failed connections in a row: 10 s, doubling up to five
 * minutes. A killed server leaves its file behind; one that starts again writes a new token, which is tried at once.
 */
export function bridgeRetryDelay(failures: number): number {
  return Math.min(5 * 60_000, 10_000 * 2 ** Math.max(0, failures - 1));
}

/** BRIDGE_FILE's text as a BridgeFile, or null when it isn't one. */
export function readBridgeFile(text: string): BridgeFile | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const f = v as Record<string, unknown>;
  if (!Number.isInteger(f.port) || (f.port as number) <= 0 || (f.port as number) > 65535) return null;
  if (typeof f.token !== 'string' || !/^[0-9a-f]{32,}$/.test(f.token)) return null;
  return {
    port: f.port as number,
    token: f.token,
    protocol: typeof f.protocol === 'number' ? f.protocol : 0,
    version: typeof f.version === 'string' ? f.version : '',
    pid: typeof f.pid === 'number' ? f.pid : 0,
  };
}
