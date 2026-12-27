// The Claude API (Messages), called straight from the browser: the key goes in x-api-key and the
// anthropic-dangerous-direct-browser-access header opts into CORS. Responses stream as server-sent events. A reply is
// kept exactly as it came (thinking blocks and their signatures included) and sent back unchanged, so the model keeps
// its reasoning across tool calls; the conversation is only ever appended to.
import {
  http, LLMError, parseArguments, parseEvent, readSSE, type Adapter, type ChatMessage, type ChatRequest, type ModelInfo, type StopReason, type ToolCall, type Turn, type Usage,
} from './llm';

const VERSION = '2023-06-01';
/** Room for thinking and the reply; capped by what the model allows. */
const MAX_OUTPUT = 64000;
/**
 * Models that take server-side fallbacks: a request their safety classifiers decline is retried on the model Anthropic
 * recommends for that case, in the same call.
 */
const FALLBACK_MODELS = new Set([
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5',
]);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Models that summarized their thinking without being asked (and predate `display`). */
const SUMMARIZED_BY_DEFAULT = /^claude-(opus|sonnet)-4-6/;

type Block = Record<string, unknown> & { type: string };

export class AnthropicAdapter implements Adapter {
  readonly kind = 'anthropic';

  constructor(
    private readonly key: string,
    private readonly baseUrl = 'https://api.anthropic.com',
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'x-api-key': this.key,
      'anthropic-version': VERSION,
      'anthropic-dangerous-direct-browser-access': 'true',
      'content-type': 'application/json',
      ...extra,
    };
  }

  async models(signal?: AbortSignal): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    let after = '';
    for (let page = 0; page < 20; page++) {
      const res = await http(`${this.baseUrl}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, {
        headers: this.headers(),
        signal,
        service: 'Anthropic',
      });
      const json = (await res.json()) as { data?: Record<string, unknown>[]; has_more?: boolean; last_id?: string };
      for (const m of json.data ?? []) if (typeof m.id === 'string') out.push(modelInfo(m));
      if (!json.has_more || !json.last_id) break;
      after = json.last_id;
    }
    return out;
  }

  async chat(req: ChatRequest): Promise<Turn> {
    const m = req.model;
    const fallbacks = FALLBACK_MODELS.has(m.id);
    const body: Record<string, unknown> = {
      model: m.id,
      max_tokens: Math.min(MAX_OUTPUT, m.maxOutput ?? 8192),
      system: req.system,
      messages: toMessages(req.messages),
      stream: true,
      // Caches the conversation so far for the next request: the history is resent every turn.
      cache_control: { type: 'ephemeral' },
    };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true }));
    }
    if (m.thinking) body.thinking = SUMMARIZED_BY_DEFAULT.test(m.id) ? { type: 'adaptive' } : { type: 'adaptive', display: 'summarized' };
    if (req.effort && m.efforts?.includes(req.effort)) body.output_config = { effort: req.effort };
    if (fallbacks) body.fallbacks = 'default';
    const res = await http(`${this.baseUrl}/v1/messages`, {
      headers: this.headers(fallbacks ? { 'anthropic-beta': FALLBACK_BETA } : {}),
      body,
      signal: req.signal,
      service: 'Anthropic',
    });
    return readTurn(res, req);
  }
}

/** A model from GET /v1/models: its limits and what it supports, from `capabilities` where the API sends them. */
export function modelInfo(m: Record<string, unknown>): ModelInfo {
  const caps = (m.capabilities ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const supported = (v: unknown) => !!(v && typeof v === 'object' && (v as { supported?: unknown }).supported === true);
  const thinkingTypes = (caps.thinking?.types ?? {}) as Record<string, unknown>;
  const effort = caps.effort as Record<string, unknown> | undefined;
  return {
    id: m.id as string,
    name: typeof m.display_name === 'string' ? m.display_name : (m.id as string),
    ...(typeof m.max_tokens === 'number' ? { maxOutput: m.max_tokens } : {}),
    ...(typeof m.max_input_tokens === 'number' ? { contextWindow: m.max_input_tokens } : {}),
    vision: caps.image_input ? supported(caps.image_input) : true,
    thinking: supported(thinkingTypes.adaptive),
    efforts: effort && supported(effort) ? (['low', 'medium', 'high'] as const).filter((e) => supported(effort[e])) : [],
  };
}

/** The conversation as Messages API turns. Tool ids are kept to the characters the API takes. */
export function toMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      const content: Block[] = (msg.images ?? []).map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } }));
      if (msg.context) content.push({ type: 'text', text: msg.context });
      content.push({ type: 'text', text: msg.text || '(no text)' });
      out.push({ role: 'user', content });
    } else if (msg.role === 'assistant') {
      let content: unknown = msg.raw?.provider === 'anthropic' ? msg.raw.content : null;
      if (!content) {
        const blocks: Block[] = [];
        if (msg.text) blocks.push({ type: 'text', text: msg.text });
        for (const c of msg.toolCalls) blocks.push({ type: 'tool_use', id: toolId(c.id), name: c.name, input: c.input });
        content = blocks;
      }
      if (Array.isArray(content) && content.length) out.push({ role: 'assistant', content });
    } else {
      out.push({
        role: 'user',
        content: msg.results.map((r) => ({
          type: 'tool_result',
          tool_use_id: toolId(r.callId),
          content: r.image
            ? [{ type: 'text', text: r.text }, { type: 'image', source: { type: 'base64', media_type: r.image.mediaType, data: r.image.data } }]
            : r.text,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
    }
  }
  return out;
}

const toolId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

/** Reads a streamed reply. */
async function readTurn(res: Response, req: ChatRequest): Promise<Turn> {
  const blocks: Block[] = [];
  const json: string[] = [];
  // Tool inputs that weren't JSON objects, kept apart from the blocks (which go back to the API).
  const invalid = new Map<Block, string>();
  let model = req.model.id;
  let stop = '';
  let stopDetail = '';
  const usage: Usage = { input: 0, output: 0, cacheRead: 0 };
  for await (const ev of readSSE(res, req.signal)) {
    if (ev.event === 'ping') continue;
    const d = parseEvent(ev.data, 'Anthropic');
    switch (d.type) {
      case 'message_start': {
        const msg = d.message as Record<string, unknown>;
        if (typeof msg.model === 'string') {
          model = msg.model;
          req.onEvent({ type: 'model', model });
        }
        const u = (msg.usage ?? {}) as Record<string, number>;
        usage.input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        usage.cacheRead = u.cache_read_input_tokens ?? 0;
        if (u.cache_creation_input_tokens) usage.cacheWrite = u.cache_creation_input_tokens;
        usage.output = u.output_tokens ?? 0;
        break;
      }
      case 'content_block_start': {
        const i = d.index as number;
        const block = structuredClone(d.content_block) as Block;
        blocks[i] = block;
        if (block.type === 'tool_use') {
          json[i] = '';
          req.onEvent({ type: 'tool', id: String(block.id), name: String(block.name) });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          req.onEvent({ type: 'text', text: block.text });
        }
        break;
      }
      case 'content_block_delta': {
        const i = d.index as number;
        const block = blocks[i];
        const delta = d.delta as Record<string, string>;
        if (!block) break;
        if (delta.type === 'text_delta') {
          block.text = `${(block.text as string) ?? ''}${delta.text}`;
          req.onEvent({ type: 'text', text: delta.text });
        } else if (delta.type === 'thinking_delta') {
          block.thinking = `${(block.thinking as string) ?? ''}${delta.thinking}`;
          req.onEvent({ type: 'thinking', text: delta.thinking });
        } else if (delta.type === 'signature_delta') {
          block.signature = `${(block.signature as string) ?? ''}${delta.signature}`;
        } else if (delta.type === 'input_json_delta') {
          json[i] = (json[i] ?? '') + delta.partial_json;
        }
        break;
      }
      case 'content_block_stop': {
        const i = d.index as number;
        const block = blocks[i];
        if (block?.type === 'tool_use') {
          const parsed = parseArguments(json[i] ?? '');
          block.input = 'input' in parsed ? parsed.input : {};
          if ('invalid' in parsed) invalid.set(block, parsed.invalid);
        }
        break;
      }
      case 'message_delta': {
        const delta = d.delta as Record<string, unknown>;
        if (typeof delta.stop_reason === 'string') stop = delta.stop_reason;
        const details = delta.stop_details as Record<string, unknown> | null | undefined;
        if (details) stopDetail = [details.category, details.explanation].filter((x) => typeof x === 'string' && x).join(': ');
        const u = (d.usage ?? {}) as Record<string, number>;
        if (typeof u.output_tokens === 'number') usage.output = u.output_tokens;
        break;
      }
      case 'error': {
        const e = (d.error ?? {}) as Record<string, string>;
        const overloaded = e.type === 'overloaded_error' || e.type === 'api_error';
        throw new LLMError(`Anthropic: ${e.message ?? e.type ?? 'error'}`, overloaded ? 'overloaded' : e.type === 'rate_limit_error' ? 'rate' : 'other');
      }
    }
  }
  if (!stop) throw new LLMError('The reply from Anthropic ended early', 'overloaded');
  const content = echoContent(blocks.filter(Boolean));
  const toolCalls: ToolCall[] = [];
  for (const b of content) {
    if (b.type !== 'tool_use') continue;
    const call: ToolCall = { id: String(b.id), name: String(b.name), input: (b.input ?? {}) as Record<string, unknown> };
    const bad = invalid.get(b);
    if (bad !== undefined) call.invalid = bad;
    toolCalls.push(call);
  }
  const map: Record<string, StopReason> = { end_turn: 'end', stop_sequence: 'end', tool_use: 'tool_use', max_tokens: 'max_tokens', refusal: 'refusal', pause_turn: 'pause' };
  return {
    text: content.filter((b) => b.type === 'text').map((b) => b.text as string).join(''),
    thinking: blocks.filter((b) => b?.type === 'thinking').map((b) => b.thinking as string).join('\n\n'),
    toolCalls,
    stop: map[stop] ?? 'other',
    ...(stopDetail || !(stop in map) ? { stopDetail: stopDetail || stop } : {}),
    raw: content,
    model,
    usage,
  };
}

/**
 * The reply as it's sent back next time. After a fallback part way through (a `fallback` block marks where another
 * model took over), only the text of what came before is kept, as the API asks; the marker itself is dropped.
 */
export function echoContent(blocks: Block[]): Block[] {
  let last = -1;
  blocks.forEach((b, i) => {
    if (b.type === 'fallback') last = i;
  });
  if (last < 0) return blocks;
  return [...blocks.slice(0, last).filter((b) => b.type === 'text'), ...blocks.slice(last + 1)];
}
