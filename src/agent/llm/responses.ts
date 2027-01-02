// OpenAI's Responses API, for OpenAI itself: its reasoning models refuse function tools in Chat Completions (openai.ts,
// which the services that only copied that API still use). Nothing is stored at OpenAI (`store: false`): the whole
// conversation goes out with each request, and the model's reasoning comes back encrypted, to be sent along unchanged.
import {
  http, LLMError, parseArguments, parseEvent, readSSE, type ChatMessage, type ChatRequest, type ImagePart, type StopReason, type ToolCall, type Turn,
} from './llm';
import { OpenAIAdapter } from './openai';

type Item = Record<string, unknown>;

export class OpenAIResponsesAdapter extends OpenAIAdapter {
  override async chat(req: ChatRequest): Promise<Turn> {
    const send = async (replay: boolean) => {
      const body: Record<string, unknown> = {
        model: req.model.id,
        instructions: req.system,
        input: toInput(req.messages, req.model.vision, replay),
        store: false,
        stream: true,
      };
      // Left out, `strict` would rewrite the schemas so that every optional property is required.
      if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema, strict: false }));
      return http(`${this.baseUrl}/responses`, { headers: this.headers(), body, signal: req.signal, service: this.options.service });
    };
    let res: Response;
    try {
      res = await send(true);
    } catch (err) {
      // Reasoning can only be read back by the organization it was made for: a chat kept from another key goes on without.
      const unreadable = err instanceof LLMError && err.kind === 'request' && /encrypted/i.test(err.message);
      if (!unreadable || !req.messages.some((m) => m.role === 'assistant' && m.raw)) throw err;
      res = await send(false);
    }
    return readTurn(res, req, this.options.service);
  }
}

const inputImage = (i: ImagePart): Item => ({ type: 'input_image', image_url: `data:${i.mediaType};base64,${i.data}`, detail: 'auto' });

/** The conversation as Responses input items; `replay` sends the model's own items back where they were kept. */
export function toInput(messages: ChatMessage[], vision: boolean, replay = true): Item[] {
  const out: Item[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = msg.context ? `${msg.context}\n\n${msg.text}` : msg.text;
      const images = vision ? (msg.images ?? []) : [];
      out.push({ role: 'user', content: images.length ? [{ type: 'input_text', text }, ...images.map(inputImage)] : text });
    } else if (msg.role === 'assistant') {
      if (replay && msg.raw?.provider === 'openai' && Array.isArray(msg.raw.content)) {
        out.push(...(msg.raw.content as Item[]));
        continue;
      }
      if (msg.text) out.push({ role: 'assistant', content: msg.text });
      for (const c of msg.toolCalls) out.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: c.invalid ?? JSON.stringify(c.input) });
    } else {
      for (const r of msg.results) {
        const output = !r.image
          ? r.text
          : vision
            ? [{ type: 'input_text', text: r.text }, inputImage(r.image)]
            : `${r.text}\n(An image came with this result, but this model can't see images.)`;
        out.push({ type: 'function_call_output', call_id: r.callId, output });
      }
    }
  }
  return out;
}

function failure(service: string, e: Item): LLMError {
  const code = String(e.code ?? '');
  const kind = /rate_limit/.test(code) ? 'rate' : /server_error|overloaded/.test(code) ? 'overloaded' : 'other';
  return new LLMError(`${service}: ${String(e.message ?? (code || 'error'))}`, kind);
}

async function readTurn(res: Response, req: ChatRequest, service: string): Promise<Turn> {
  let text = '';
  let model = req.model.id;
  let refused = '';
  let end: Item | null = null;
  /** The finished output items, in order. */
  const items: Item[] = [];
  for await (const ev of readSSE(res, req.signal)) {
    if (ev.data === '[DONE]') break;
    const d = parseEvent(ev.data, service);
    const item = (d.item ?? {}) as Item;
    switch (d.type) {
      case 'response.created': {
        const id = (d.response as Item | undefined)?.model;
        if (typeof id === 'string') {
          model = id;
          req.onEvent({ type: 'model', model });
        }
        break;
      }
      case 'response.output_text.delta':
        text += String(d.delta ?? '');
        req.onEvent({ type: 'text', text: String(d.delta ?? '') });
        break;
      case 'response.refusal.delta':
        refused += String(d.delta ?? '');
        break;
      case 'response.output_item.added':
        if (item.type === 'function_call') req.onEvent({ type: 'tool', id: String(item.call_id), name: String(item.name) });
        break;
      case 'response.output_item.done':
        items.push(item);
        break;
      case 'response.completed':
      case 'response.incomplete':
        end = (d.response ?? {}) as Item;
        break;
      case 'response.failed':
        throw failure(service, ((d.response as Item | undefined)?.error ?? {}) as Item);
      case 'error':
        throw failure(service, (d.error ?? d) as Item);
    }
  }
  // Without its last event the reply may lack calls or text: acting on a part of it would be worse than asking again.
  if (!end) throw new LLMError(`${service}: the reply broke off before it was complete`, 'network');

  const toolCalls: ToolCall[] = items
    .filter((i) => i.type === 'function_call')
    .map((i) => {
      const parsed = parseArguments(String(i.arguments ?? ''));
      return { id: String(i.call_id), name: String(i.name), input: 'input' in parsed ? parsed.input : {}, ...('invalid' in parsed ? { invalid: parsed.invalid } : {}) };
    });
  const u = (end.usage ?? {}) as Item;
  const cached = (u.input_tokens_details ?? {}) as Item;
  const cacheWrite = Number(cached.cache_write_tokens) || 0;
  const why = String((end.incomplete_details as Item | null | undefined)?.reason ?? '');
  const stop: StopReason =
    why === 'max_output_tokens' ? 'max_tokens' : why === 'content_filter' || refused ? 'refusal' : toolCalls.length ? 'tool_use' : why ? 'other' : 'end';
  // Reasoning is refused without what followed it, or without its encrypted content: such a reply goes back as plain text and calls.
  const whole = !why && items.every((i) => i.type !== 'reasoning' || typeof i.encrypted_content === 'string');
  return {
    text,
    thinking: '',
    toolCalls,
    stop,
    ...(stop === 'refusal' ? { stopDetail: refused || 'content filter' } : stop === 'other' ? { stopDetail: why } : {}),
    raw: whole && items.length ? items : null,
    model,
    usage: { input: Number(u.input_tokens) || 0, output: Number(u.output_tokens) || 0, cacheRead: Number(cached.cached_tokens) || 0, ...(cacheWrite ? { cacheWrite } : {}) },
  };
}
