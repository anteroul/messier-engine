// What the assistant's providers have in common: a conversation in a provider-neutral form, one streamed request (a
// "turn") at a time, and the errors that can come back. The adapters (anthropic.ts, openai.ts, responses.ts, gemini.ts) translate.
// Nothing here touches the DOM, so tests run it under Node with a fake fetch.
import type { ObjectSchema } from '../schema';
import type { Price } from './prices';

export type ProviderKind = 'anthropic' | 'openai' | 'gemini';

export type Effort = 'low' | 'medium' | 'high';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

export interface ModelInfo {
  id: string;
  name: string;
  /** Most output tokens per response, when the provider says. */
  maxOutput?: number;
  contextWindow?: number;
  /** Accepts images (screenshots). */
  vision: boolean;
  /** Anthropic: adaptive thinking; Gemini: thinking. Reasoning is then streamed as it comes. */
  thinking?: boolean;
  /** Effort levels the model takes (Anthropic). */
  efforts?: Effort[];
  /** What it costs, when the provider's model list says (else see prices.ts). */
  price?: Price;
}

export interface ImagePart {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  /** Base64, no data: prefix. */
  data: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** The model's arguments when they weren't a JSON object: the call isn't run, the model is told. */
  invalid?: string;
}

export interface ToolResult {
  callId: string;
  name: string;
  text: string;
  image?: ImagePart;
  isError?: boolean;
}

export type ChatMessage =
  | { role: 'user'; text: string; images?: ImagePart[]; context?: string }
  | {
      role: 'assistant';
      text: string;
      toolCalls: ToolCall[];
      /** The provider's own record of the reply (thinking, signatures), sent back as is to the same provider. */
      raw?: { provider: ProviderKind; content: unknown };
    }
  | { role: 'tool'; results: ToolResult[] };

export interface ToolSpec {
  name: string;
  description: string;
  schema: ObjectSchema;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; id: string; name: string }
  /** The model answering, when the response says (it can differ: a fallback after a refusal). */
  | { type: 'model'; model: string };

export interface ChatRequest {
  model: ModelInfo;
  system: string;
  tools: ToolSpec[];
  messages: ChatMessage[];
  effort?: Effort;
  signal: AbortSignal;
  onEvent(event: StreamEvent): void;
}

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause' | 'other';

export interface Turn {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  /** Why the model declined (refusal), or what else stopped it. */
  stopDetail?: string;
  raw: unknown;
  model: string;
  usage: Usage;
}

export interface Usage {
  /** All input tokens, the cached ones included. */
  input: number;
  output: number;
  cacheRead: number;
  /** Input written to the provider's cache, where that's billed apart (Anthropic). */
  cacheWrite?: number;
}

export interface Adapter {
  readonly kind: ProviderKind;
  /** Lists the models the account can use; fails (an auth LLMError) when the key is wrong. */
  models(signal?: AbortSignal): Promise<ModelInfo[]>;
  chat(request: ChatRequest): Promise<Turn>;
}

export type ErrorKind = 'auth' | 'rate' | 'overloaded' | 'network' | 'request' | 'aborted' | 'other';

export class LLMError extends Error {
  constructor(
    message: string,
    readonly kind: ErrorKind = 'other',
    readonly status = 0,
    /** Seconds to wait before retrying (rate limits). */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'LLMError';
  }

  /** Worth trying again (after a pause): rate limits and overloaded or failing servers. */
  get retryable(): boolean {
    return this.kind === 'rate' || this.kind === 'overloaded';
  }
}

export interface HttpOptions {
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  /** Who is being called, for error messages. */
  service: string;
}

/** fetch, overridable by tests. */
export let fetchImpl: typeof fetch = (...args) => fetch(...args);
export function setFetch(f: typeof fetch): void {
  fetchImpl = f;
}

/**
 * Sends a request, retrying rate limits and overloaded servers a few times (only before anything was received), and
 * turns failures into LLMErrors with the provider's own message.
 */
export async function http(url: string, opts: HttpOptions): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
        headers: opts.headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted) throw new LLMError('Stopped', 'aborted');
      throw new LLMError(
        `Couldn't reach ${opts.service} (${(err as Error)?.message ?? err}). Check your connection${url.startsWith('http://') ? ', that the server is running and allows requests from this page (CORS)' : ''}.`,
        'network',
      );
    }
    if (res.ok) return res;
    const error = await errorFrom(res, opts.service);
    if (!error.retryable || attempt >= 2 || opts.signal?.aborted) throw error;
    await sleep(Math.min(30, error.retryAfter ?? 2 * (attempt + 1)) * 1000, opts.signal);
  }
}

/** An LLMError for a failed response, with the message the provider put in its body. */
export async function errorFrom(res: Response, service: string): Promise<LLMError> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      const e = Array.isArray(json) ? json[0]?.error : json?.error;
      detail = typeof e === 'string' ? e : (e?.message ?? json?.message ?? '');
    } catch {
      detail = text.slice(0, 300);
    }
  } catch {
    // No body.
  }
  const status = res.status;
  const retryAfter = Number(res.headers.get('retry-after')) || undefined;
  const kind: ErrorKind =
    status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate' : status === 529 || status >= 500 ? 'overloaded' : status >= 400 ? 'request' : 'other';
  const what =
    kind === 'auth'
      ? `${service} rejected the key`
      : kind === 'rate'
        ? `${service} is rate limiting requests`
        : kind === 'overloaded'
          ? `${service} is overloaded or failing`
          : `${service} refused the request`;
  return new LLMError(`${what} (HTTP ${status})${detail ? `: ${detail}` : ''}`, kind, status, retryAfter);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LLMError('Stopped', 'aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LLMError('Stopped', 'aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface SSEMessage {
  event: string;
  data: string;
}

/** Server-sent events from a response body, as the EventSource spec parses them. */
export async function* readSSE(res: Response, signal?: AbortSignal): AsyncGenerator<SSEMessage> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (signal?.aborted) throw new LLMError('Stopped', 'aborted');
        throw new LLMError(`The connection broke off (${(err as Error)?.message ?? err})`, 'network');
      }
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buffer);
        // A lone \r at the end may be half of a \r\n: wait for more.
        if (!m || (m[0] === '\r' && m.index === buffer.length - 1 && !chunk.done)) break;
        const line = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        if (line === '') {
          if (data.length) yield { event: event || 'message', data: data.join('\n') };
          event = '';
          data = [];
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (chunk.done) {
        if (buffer) {
          // A last line without its newline.
          const line = buffer;
          buffer = '';
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) yield { event: event || 'message', data: data.join('\n') };
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Parses a stream event's JSON, or fails saying which provider sent something else. */
export function parseEvent(data: string, service: string): Record<string, unknown> {
  try {
    const v = JSON.parse(data);
    if (typeof v === 'object' && v !== null) return v as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new LLMError(`${service} sent something unexpected: ${data.slice(0, 200)}`, 'other');
}

/** Tool arguments as an object, or the reason they aren't one. */
export function parseArguments(text: string): { input: Record<string, unknown> } | { invalid: string } {
  if (!text.trim()) return { input: {} };
  try {
    const v = JSON.parse(text);
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return { input: v as Record<string, unknown> };
  } catch {
    // Reported below.
  }
  return { invalid: text };
}

/** Model ids sorted so the newest of a family comes first: compares the version numbers in them. */
export function newestFirst(ids: string[]): string[] {
  const version = (id: string) => (id.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  return [...ids].sort((a, b) => {
    const va = version(a), vb = version(b);
    for (let i = 0; i < Math.max(va.length, vb.length); i++) {
      const d = (vb[i] ?? -1) - (va[i] ?? -1);
      if (d) return d;
    }
    return a.localeCompare(b);
  });
}
