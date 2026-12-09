// Google's Gemini API (generateContent, streamed as server-sent events with ?alt=sse). Replies are kept part by part
// as they came, because newer models attach thought signatures to parts and must get them back in their original
// part: streamed text is joined only where neither piece carries a signature.
import { toGeminiSchema } from '../../agent/schema';
import { http, LLMError, newestFirst, parseEvent, readSSE, type Adapter, type ChatMessage, type ChatRequest, type ModelInfo, type StopReason, type ToolCall, type Turn } from './llm';

type Part = Record<string, unknown>;
type Content = { role: 'user' | 'model'; parts: Part[] };

/** Ids this client made up for calls that came without one: never sent back to the API. */
const LOCAL_ID = 'local-';
/** Stands in for a missing signature on calls that came from another provider (Google documents this value). */
const NO_SIGNATURE = 'skip_thought_signature_validator';

export class GeminiAdapter implements Adapter {
  readonly kind = 'gemini';

  constructor(
    private readonly key: string,
    private readonly baseUrl = 'https://generativelanguage.googleapis.com',
  ) {}

  private headers(): Record<string, string> {
    return { 'x-goog-api-key': this.key, 'content-type': 'application/json' };
  }

  async models(signal?: AbortSignal): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    let token = '';
    for (let page = 0; page < 20; page++) {
      const res = await http(`${this.baseUrl}/v1beta/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, {
        headers: this.headers(),
        signal,
        service: 'Gemini',
      });
      const json = (await res.json()) as { models?: Record<string, unknown>[]; nextPageToken?: string };
      for (const m of json.models ?? []) {
        const methods = Array.isArray(m.supportedGenerationMethods) ? (m.supportedGenerationMethods as string[]) : [];
        if (typeof m.name !== 'string' || !methods.includes('generateContent') || /embedding|aqa|imagen|veo|tts|image/i.test(m.name)) continue;
        const id = m.name.replace(/^models\//, '');
        out.push({
          id,
          name: typeof m.displayName === 'string' ? m.displayName : id,
          vision: true,
          thinking: m.thinking === true,
          ...(typeof m.outputTokenLimit === 'number' ? { maxOutput: m.outputTokenLimit } : {}),
          ...(typeof m.inputTokenLimit === 'number' ? { contextWindow: m.inputTokenLimit } : {}),
        });
      }
      if (!json.nextPageToken) break;
      token = json.nextPageToken;
    }
    // Newest versions first, so the default pick is a current model.
    const order = newestFirst(out.map((m) => m.id));
    return out.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  }

  async chat(req: ChatRequest): Promise<Turn> {
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: toContents(req.messages),
    };
    if (req.tools.length) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            ...(Object.keys(t.schema.properties).length ? { parameters: toGeminiSchema(t.schema) } : {}),
          })),
        },
      ];
    }
    if (req.model.thinking) body.generationConfig = { thinkingConfig: { includeThoughts: true } };
    const res = await http(`${this.baseUrl}/v1beta/models/${encodeURIComponent(req.model.id)}:streamGenerateContent?alt=sse`, {
      headers: this.headers(),
      body,
      signal: req.signal,
      service: 'Gemini',
    });
    return readTurn(res, req);
  }
}

/** The conversation as Gemini contents: tool results go back as functionResponse parts of a user turn. */
export function toContents(messages: ChatMessage[]): Content[] {
  const out: Content[] = [];
  const push = (role: Content['role'], parts: Part[]) => {
    if (!parts.length) return;
    const last = out[out.length - 1];
    // Turns alternate: a user message right after tool results joins their turn.
    if (last?.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const msg of messages) {
    if (msg.role === 'user') {
      const parts: Part[] = [];
      if (msg.context) parts.push({ text: msg.context });
      parts.push({ text: msg.text || '(no text)' });
      for (const img of msg.images ?? []) parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
      push('user', parts);
    } else if (msg.role === 'assistant') {
      if (msg.raw?.provider === 'gemini' && Array.isArray(msg.raw.content)) {
        push('model', structuredClone(msg.raw.content) as Part[]);
        continue;
      }
      const parts: Part[] = [];
      if (msg.text) parts.push({ text: msg.text });
      msg.toolCalls.forEach((c, i) => {
        parts.push({ functionCall: { name: c.name, args: c.input }, ...(i === 0 ? { thoughtSignature: NO_SIGNATURE } : {}) });
      });
      push('model', parts);
    } else {
      const parts: Part[] = msg.results.map((r) => ({
        functionResponse: {
          ...(r.callId.startsWith(LOCAL_ID) ? {} : { id: r.callId }),
          name: r.name,
          response: r.isError ? { error: r.text } : { result: r.text },
        },
      }));
      for (const r of msg.results) if (r.image) parts.push({ inlineData: { mimeType: r.image.mediaType, data: r.image.data } });
      push('user', parts);
    }
  }
  return out;
}

async function readTurn(res: Response, req: ChatRequest): Promise<Turn> {
  const parts: Part[] = [];
  let finish = '';
  let blocked = '';
  let model = req.model.id;
  const usage = { input: 0, output: 0, cacheRead: 0 };
  let local = 0;
  for await (const ev of readSSE(res, req.signal)) {
    const d = parseEvent(ev.data, 'Gemini');
    if (d.error) {
      const e = d.error as Record<string, unknown>;
      const code = Number(e.code) || 0;
      throw new LLMError(`Gemini: ${String(e.message ?? e.status ?? 'error')}`, code === 429 ? 'rate' : code >= 500 ? 'overloaded' : 'other', code);
    }
    if (typeof d.modelVersion === 'string' && d.modelVersion !== model) {
      model = d.modelVersion;
      req.onEvent({ type: 'model', model });
    }
    const feedback = d.promptFeedback as Record<string, unknown> | undefined;
    if (typeof feedback?.blockReason === 'string') blocked = feedback.blockReason;
    const u = d.usageMetadata as Record<string, unknown> | undefined;
    if (u) {
      usage.input = Number(u.promptTokenCount) || usage.input;
      usage.output = (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0) || usage.output;
      usage.cacheRead = Number(u.cachedContentTokenCount) || usage.cacheRead;
    }
    const candidate = (d.candidates as Record<string, unknown>[] | undefined)?.[0];
    if (!candidate) continue;
    if (typeof candidate.finishReason === 'string' && candidate.finishReason) finish = candidate.finishReason;
    for (const part of (((candidate.content ?? {}) as Record<string, unknown>).parts ?? []) as Part[]) {
      const p = { ...part };
      if (p.functionCall && typeof p.functionCall === 'object') {
        const fc = { ...(p.functionCall as Record<string, unknown>) };
        p.functionCall = fc;
        req.onEvent({ type: 'tool', id: typeof fc.id === 'string' ? fc.id : '', name: String(fc.name) });
        parts.push(p);
        continue;
      }
      if (typeof p.text === 'string') req.onEvent({ type: p.thought ? 'thinking' : 'text', text: p.text });
      const last = parts[parts.length - 1];
      const joinable =
        last && typeof last.text === 'string' && typeof p.text === 'string' && !!last.thought === !!p.thought && !last.thoughtSignature && !p.thoughtSignature &&
        Object.keys(p).every((k) => k === 'text' || k === 'thought') && Object.keys(last).every((k) => k === 'text' || k === 'thought');
      if (joinable) last.text = `${last.text as string}${p.text as string}`;
      else parts.push(p);
    }
  }
  const toolCalls: ToolCall[] = [];
  for (const p of parts) {
    const fc = p.functionCall as Record<string, unknown> | undefined;
    if (!fc) continue;
    const args = fc.args;
    const call: ToolCall = {
      id: typeof fc.id === 'string' && fc.id ? fc.id : `${LOCAL_ID}${local++}`,
      name: String(fc.name),
      input: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
    };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) call.invalid = JSON.stringify(args);
    toolCalls.push(call);
  }
  const refusals = ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'];
  const stop: StopReason = blocked
    ? 'refusal'
    : toolCalls.length
      ? 'tool_use'
      : finish === 'MAX_TOKENS'
        ? 'max_tokens'
        : refusals.includes(finish)
          ? 'refusal'
          : finish === 'STOP' || finish === ''
            ? 'end'
            : 'other';
  return {
    text: parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text as string).join(''),
    thinking: parts.filter((p) => typeof p.text === 'string' && p.thought).map((p) => p.text as string).join(''),
    toolCalls,
    stop,
    ...(blocked || (stop !== 'end' && stop !== 'tool_use') ? { stopDetail: blocked || finish } : {}),
    raw: parts,
    model,
    usage,
  };
}
