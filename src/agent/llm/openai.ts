// OpenAI's Chat Completions API, as the many services that copied it speak it: xAI, OpenRouter (any model, one key or
// a sign-in), and local servers such as Ollama, LM Studio or vLLM. OpenAI itself has moved on to the Responses API
// (responses.ts, which shares the model list and headers here). Tool calls stream in pieces by index; tool results
// go back as `tool` messages (text only, so a screenshot follows them as a user message).
import {
  http, LLMError, parseArguments, parseEvent, readSSE, type Adapter, type ChatMessage, type ChatRequest, type ModelInfo, type StopReason, type ToolCall, type Turn,
} from './llm';

export interface OpenAIOptions {
  /** Shown in errors: OpenAI, OpenRouter, the server's name. */
  service: string;
  /** Extra headers (OpenRouter's app attribution). */
  headers?: Record<string, string>;
  /** Ask for token usage at the end of the stream (servers that don't know the option may refuse it). */
  streamUsage?: boolean;
  /** Lists models from OpenRouter's catalog (with capabilities) and checks the key separately. */
  openRouter?: boolean;
  /** Lists models from xAI's catalog, which says what each one sees and costs. */
  xai?: boolean;
}

/** Model ids that aren't chat models (embeddings, speech, images, moderation…), left out of the list. */
const NOT_CHAT = /embed|tts|whisper|dall-e|davinci|babbage|moderation|image|audio|realtime|transcribe|search|computer-use|sora/i;

export class OpenAIAdapter implements Adapter {
  readonly kind = 'openai';

  constructor(
    private readonly key: string,
    protected readonly baseUrl: string,
    protected readonly options: OpenAIOptions,
  ) {}

  protected headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...(this.key ? { authorization: `Bearer ${this.key}` } : {}), ...this.options.headers };
  }

  async models(signal?: AbortSignal): Promise<ModelInfo[]> {
    const service = this.options.service;
    if (this.options.openRouter) {
      // The catalog is public, so the key is checked on its own.
      await http(`${this.baseUrl}/key`, { headers: this.headers(), signal, service });
    }
    if (this.options.xai) return this.xaiModels(signal);
    const res = await http(`${this.baseUrl}/models`, { headers: this.headers(), signal, service });
    const json = (await res.json()) as { data?: Record<string, unknown>[] };
    const out: ModelInfo[] = [];
    for (const m of json.data ?? []) {
      if (typeof m.id !== 'string') continue;
      if (this.options.openRouter) {
        const params = Array.isArray(m.supported_parameters) ? (m.supported_parameters as string[]) : [];
        if (!params.includes('tools')) continue;
        const modalities = ((m.architecture as Record<string, unknown> | undefined)?.input_modalities ?? []) as string[];
        const top = (m.top_provider ?? {}) as Record<string, unknown>;
        out.push({
          id: m.id,
          name: typeof m.name === 'string' ? m.name : m.id,
          vision: modalities.includes('image'),
          thinking: params.includes('reasoning'),
          ...(typeof m.context_length === 'number' ? { contextWindow: m.context_length } : {}),
          ...(typeof top.max_completion_tokens === 'number' ? { maxOutput: top.max_completion_tokens } : {}),
          ...openRouterPrice(m.pricing),
        });
      } else if (!NOT_CHAT.test(m.id)) {
        out.push({ id: m.id, name: m.id, vision: !this.isLocal() });
      }
    }
    return out;
  }

  private async xaiModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const res = await http(`${this.baseUrl}/language-models`, { headers: this.headers(), signal, service: this.options.service });
    const json = (await res.json()) as { models?: Record<string, unknown>[] };
    const out: ModelInfo[] = [];
    for (const m of json.models ?? []) {
      if (typeof m.id !== 'string') continue;
      const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
      if (m.output_modalities !== undefined && !list(m.output_modalities).includes('text')) continue;
      out.push({
        id: m.id,
        name: m.id,
        vision: list(m.input_modalities).includes('image'),
        ...(typeof m.context_length === 'number' ? { contextWindow: m.context_length } : {}),
        ...xaiPrice(m),
      });
    }
    return out;
  }

  /** A server on this machine: vision can't be assumed for its models. */
  private isLocal(): boolean {
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(this.baseUrl);
  }

  async chat(req: ChatRequest): Promise<Turn> {
    const body: Record<string, unknown> = {
      model: req.model.id,
      messages: toMessages(req.system, req.messages, req.model.vision),
      stream: true,
    };
    if (this.options.streamUsage) body.stream_options = { include_usage: true };
    if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    const res = await http(`${this.baseUrl}/chat/completions`, { headers: this.headers(), body, signal: req.signal, service: this.options.service });
    return readTurn(res, req, this.options.service);
  }
}

/** OpenRouter's prices: strings, in dollars per token. */
function openRouterPrice(v: unknown): Pick<ModelInfo, 'price'> {
  const p = (v ?? {}) as Record<string, unknown>;
  const rate = (x: unknown) => (x === undefined || x === null || x === '' ? NaN : Number(x) * 1e6);
  const input = rate(p.prompt);
  const output = rate(p.completion);
  // A negative price stands for "it depends" (OpenRouter's auto router).
  if (!(input >= 0 && output >= 0)) return {};
  const read = rate(p.input_cache_read);
  const write = rate(p.input_cache_write);
  return { price: { input, output, cacheRead: read >= 0 ? read : input, ...(write >= 0 ? { cacheWrite: write } : {}) } };
}

/** xAI's prices: whole US cents per 100 million tokens; the long-context ones are 0 when they're the same. */
function xaiPrice(m: Record<string, unknown>): Pick<ModelInfo, 'price'> {
  const rate = (key: string) => (typeof m[key] === 'number' ? (m[key] as number) / 10_000 : NaN);
  const input = rate('prompt_text_token_price');
  const output = rate('completion_text_token_price');
  if (!(input >= 0 && output >= 0)) return {};
  const cacheRead = rate('cached_prompt_text_token_price') || input;
  const over = Number(m.long_context_threshold) || 0;
  return {
    price: {
      input,
      output,
      cacheRead,
      ...(over
        ? {
            long: {
              over: over - 1, // "at or above"
              input: rate('prompt_text_token_price_long_context') || input,
              output: rate('completion_text_token_price_long_context') || output,
              cacheRead: rate('cached_prompt_text_token_price_long_context') || cacheRead,
            },
          }
        : {}),
    },
  };
}

/** The conversation as Chat Completions messages. */
export function toMessages(system: string, messages: ChatMessage[], vision: boolean): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [{ role: 'system', content: system }];
  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = msg.context ? `${msg.context}\n\n${msg.text}` : msg.text;
      const images = vision ? (msg.images ?? []) : [];
      out.push({
        role: 'user',
        content: images.length
          ? [{ type: 'text', text }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))]
          : text,
      });
    } else if (msg.role === 'assistant') {
      if (!msg.text && !msg.toolCalls.length) continue;
      out.push({
        role: 'assistant',
        content: msg.text || null,
        ...(msg.toolCalls.length
          ? { tool_calls: msg.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.invalid ?? JSON.stringify(c.input) } })) }
          : {}),
      });
    } else {
      for (const r of msg.results) {
        out.push({ role: 'tool', tool_call_id: r.callId, content: r.image && !vision ? `${r.text}\n(An image came with this result, but this model can't see images.)` : r.text });
      }
      const images = vision ? msg.results.filter((r) => r.image) : [];
      if (images.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: `The image${images.length > 1 ? 's' : ''} returned by ${images.map((r) => r.name).join(', ')}:` },
            ...images.map((r) => ({ type: 'image_url', image_url: { url: `data:${r.image!.mediaType};base64,${r.image!.data}` } })),
          ],
        });
      }
    }
  }
  return out;
}

interface Pending {
  id: string;
  name: string;
  args: string;
}

async function readTurn(res: Response, req: ChatRequest, service: string): Promise<Turn> {
  let text = '';
  let thinking = '';
  let finish = '';
  let model = req.model.id;
  const usage = { input: 0, output: 0, cacheRead: 0 };
  const calls: Pending[] = [];
  let announcedModel = false;
  for await (const ev of readSSE(res, req.signal)) {
    if (ev.data === '[DONE]') break;
    const d = parseEvent(ev.data, service);
    if (d.error) {
      const e = d.error as Record<string, unknown>;
      const code = Number(e.code) || 0;
      throw new LLMError(`${service}: ${String(e.message ?? 'error')}`, code === 429 ? 'rate' : code >= 500 ? 'overloaded' : 'other', code);
    }
    if (typeof d.model === 'string' && !announcedModel) {
      model = d.model;
      announcedModel = true;
      req.onEvent({ type: 'model', model });
    }
    const u = d.usage as Record<string, unknown> | null | undefined;
    if (u) {
      usage.input = Number(u.prompt_tokens) || usage.input;
      usage.output = Number(u.completion_tokens) || usage.output;
      usage.cacheRead = Number((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens) || usage.cacheRead;
    }
    const choice = (d.choices as Record<string, unknown>[] | undefined)?.[0];
    if (!choice) continue;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      req.onEvent({ type: 'text', text: delta.content });
    }
    const reasoning = typeof delta.reasoning === 'string' ? delta.reasoning : typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
    if (reasoning) {
      thinking += reasoning;
      req.onEvent({ type: 'thinking', text: reasoning });
    }
    for (const tc of (delta.tool_calls as Record<string, unknown>[] | undefined) ?? []) {
      const index = typeof tc.index === 'number' ? tc.index : calls.length;
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      let call = calls[index];
      if (!call) {
        call = calls[index] = { id: '', name: '', args: '' };
      }
      if (typeof tc.id === 'string' && tc.id && !call.id) call.id = tc.id;
      if (typeof fn.name === 'string' && fn.name && !call.name) {
        call.name = fn.name;
        req.onEvent({ type: 'tool', id: call.id, name: call.name });
      }
      if (typeof fn.arguments === 'string') call.args += fn.arguments;
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason;
  }
  const toolCalls: ToolCall[] = calls.filter(Boolean).map((c, i) => {
    const parsed = parseArguments(c.args);
    return { id: c.id || `call_${i}`, name: c.name, input: 'input' in parsed ? parsed.input : {}, ...('invalid' in parsed ? { invalid: parsed.invalid } : {}) };
  });
  const stop: StopReason =
    finish === 'length' ? 'max_tokens' : toolCalls.length ? 'tool_use' : finish === 'content_filter' ? 'refusal' : finish === 'stop' || finish === '' ? 'end' : 'other';
  return {
    text,
    thinking,
    toolCalls,
    stop,
    ...(stop === 'refusal' ? { stopDetail: 'content filter' } : stop === 'other' ? { stopDetail: finish } : {}),
    raw: null,
    model,
    usage,
  };
}
