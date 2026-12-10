import { check, eq } from './harness';
import { LLMError, readSSE, setFetch, type ChatMessage, type ModelInfo, type StreamEvent, type Turn } from '@root/src/editor/assistant/llm.ts';
import { AnthropicAdapter, echoContent, modelInfo, toMessages as anthropicMessages } from '@root/src/editor/assistant/anthropic.ts';
import { OpenAIAdapter, toMessages as openaiMessages } from '@root/src/editor/assistant/openai.ts';
import { GeminiAdapter, toContents } from '@root/src/editor/assistant/gemini.ts';
import { Conversation, type Listener, type ToolRunner } from '@root/src/editor/assistant/agent.ts';
import { adapterFor, provider } from '@root/src/editor/assistant/providers.ts';
import { codeChallenge, maskKey } from '@root/src/editor/assistant/accounts.ts';
import { object, string } from '@root/src/agent/schema.ts';
import type { AgentTool } from '@root/src/agent/tools.ts';

// The assistant's provider clients (raw HTTP + server-sent events) against canned streams, and the conversation loop
// that runs tools between turns.

const enc = new TextEncoder();

/** A streamed response whose body arrives in the given pieces. */
function stream(pieces: string[], status = 200, headers: Record<string, string> = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(enc.encode(p));
      c.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream', ...headers } });
}

const sse = (events: [string | null, unknown][]) => events.map(([event, data]) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');

/** Splits text into pieces at awkward places (inside lines, between \r and \n). */
function chop(text: string, size = 7): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
const sent: Sent[] = [];
let replies: (() => Response)[] = [];
setFetch((async (url: string, init: RequestInit) => {
  sent.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : null });
  const next = replies.shift();
  if (!next) throw new TypeError('no reply queued');
  return next();
}) as typeof fetch);

const events: StreamEvent[] = [];
const controller = new AbortController();
const request = (model: ModelInfo, messages: ChatMessage[], extra: Record<string, unknown> = {}) => ({
  model,
  system: 'SYSTEM',
  tools: [{ name: 'set_light', description: 'd', schema: object({ object: string() }, ['object']) }],
  messages,
  signal: controller.signal,
  onEvent: (e: StreamEvent) => events.push(e),
  ...extra,
});

// ---- server-sent events
{
  const text = 'event: a\r\ndata: one\r\ndata: two\r\n\r\n: comment\ndata:three\n\nevent: b\ndata: {"x":1}\n\ndata: last';
  const got = [];
  for await (const m of readSSE(stream(chop(text, 3)))) got.push(m);
  eq('SSE: events, multi-line data, CRLF split across chunks, a last line without a newline', got, [
    { event: 'a', data: 'one\ntwo' },
    { event: 'message', data: 'three' },
    { event: 'b', data: '{"x":1}' },
    { event: 'message', data: 'last' },
  ]);
}

// ---- Anthropic: the request, a streamed reply with thinking, text and a tool call, and replaying it
{
  const opus: ModelInfo = modelInfo({
    id: 'claude-opus-5-5',
    display_name: 'Claude Opus 5.5',
    max_tokens: 128000,
    capabilities: {
      image_input: { supported: true },
      thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: false } } },
      effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, max: { supported: true } },
    },
  });
  eq('model info from capabilities', [opus.vision, opus.thinking, opus.efforts, opus.maxOutput], [true, true, ['low', 'medium', 'high'], 128000]);
  const old = modelInfo({ id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', max_tokens: 64000, capabilities: { thinking: { types: { adaptive: { supported: false } } } } });
  check('older models: no adaptive thinking, no effort', old.thinking === false && old.efforts?.length === 0);

  replies.push(() =>
    stream(
      chop(
        sse([
          ['message_start', { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'look.' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['ping', { type: 'ping' }],
          ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Turning it ' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'red.' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 1 }],
          ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'set_light', input: {} } }],
          ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"obj' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'ect": "Sun"}' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 2 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }],
          ['message_stop', { type: 'message_stop' }],
        ]),
        11,
      ),
    ),
  );
  sent.length = 0;
  events.length = 0;
  const a = new AnthropicAdapter('sk-ant-test');
  const turn: Turn = await a.chat(request(opus, [{ role: 'user', text: 'make the sun red', context: '[Editor: …]' }], { effort: 'high' }));
  const req = sent[0];
  // The key is compared, never printed: test output shouldn't carry anything shaped like a credential.
  check('Anthropic: sends the key', req.headers['x-api-key'] === 'sk-ant-test');
  eq('Anthropic: headers', [req.headers['anthropic-version'], req.headers['anthropic-dangerous-direct-browser-access'], req.headers['anthropic-beta']], ['2023-06-01', 'true', 'server-side-fallback-2026-07-01']);
  const body = req.body!;
  check('Anthropic: streamed, cached, adaptive thinking with summaries, effort, fallbacks', body.stream === true && (body.cache_control as { type: string }).type === 'ephemeral' &&
    JSON.stringify(body.thinking) === '{"type":"adaptive","display":"summarized"}' && JSON.stringify(body.output_config) === '{"effort":"high"}' && body.fallbacks === 'default' && body.max_tokens === 64000, JSON.stringify(body));
  check('Anthropic: tools stream their input eagerly', JSON.stringify((body.tools as unknown[])[0]) === JSON.stringify({ name: 'set_light', description: 'd', input_schema: object({ object: string() }, ['object']), eager_input_streaming: true }));
  eq('Anthropic: the context goes before the user text', (body.messages as { content: { text: string }[] }[])[0].content.map((c) => c.text), ['[Editor: …]', 'make the sun red']);
  eq('Anthropic: the turn', [turn.text, turn.thinking, turn.stop, turn.toolCalls, turn.usage], ['Turning it red.', 'Let me look.', 'tool_use', [{ id: 'toolu_1', name: 'set_light', input: { object: 'Sun' } }], { input: 100, output: 42, cacheRead: 90 }]);
  check('Anthropic: events stream as they arrive', events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('') === 'Turning it red.' && events.some((e) => e.type === 'tool' && e.name === 'set_light'));
  const raw = turn.raw as { type: string; signature?: string }[];
  check('Anthropic: the reply is kept with its thinking signature', raw[0].type === 'thinking' && raw[0].signature === 'SIG' && raw.length === 3);
  const history: ChatMessage[] = [
    { role: 'user', text: 'make the sun red' },
    { role: 'assistant', text: turn.text, toolCalls: turn.toolCalls, raw: { provider: 'anthropic', content: turn.raw } },
    { role: 'tool', results: [{ callId: 'toolu_1', name: 'set_light', text: 'ok' }, { callId: 'call/2', name: 'screenshot', text: 'pic', image: { mediaType: 'image/jpeg', data: 'AAAA' }, isError: true }] },
  ];
  const msgs = anthropicMessages(history) as { role: string; content: unknown }[];
  check('Anthropic: a kept reply goes back unchanged', JSON.stringify(msgs[1].content) === JSON.stringify(turn.raw));
  eq('Anthropic: tool results (with an image, an error, a cleaned-up id)', msgs[2].content, [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
    { type: 'tool_result', tool_use_id: 'call_2', content: [{ type: 'text', text: 'pic' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }], is_error: true },
  ]);
  const foreign = anthropicMessages([{ role: 'assistant', text: 'hi', toolCalls: [{ id: 'x', name: 'get_scene', input: {} }], raw: { provider: 'openai', content: null } }]) as { content: unknown }[];
  eq("Anthropic: another provider's reply becomes text and tool_use blocks", foreign[0].content, [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'x', name: 'get_scene', input: {} }]);
  eq('Anthropic: after a mid-reply fallback only the earlier text is echoed', echoContent([
    { type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'partial' }, { type: 'tool_use', id: 't', name: 'n', input: {} },
    { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } }, { type: 'text', text: 'rest' },
  ]), [{ type: 'text', text: 'partial' }, { type: 'text', text: 'rest' }]);

  // An older model gets no thinking or effort fields; a refusal and a streamed error.
  replies.push(() => stream([sse([
    ['message_start', { type: 'message_start', message: { model: 'claude-haiku-4-5', usage: { input_tokens: 5 } } }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'no' } }, usage: { output_tokens: 0 } }],
  ])]));
  const refused = await a.chat(request(old, [{ role: 'user', text: 'x' }], { effort: 'high' }));
  check('Anthropic: no thinking or effort for models without them, no fallbacks', !('thinking' in sent[1].body!) && !('output_config' in sent[1].body!) && !('fallbacks' in sent[1].body!) && !sent[1].headers['anthropic-beta']);
  eq('Anthropic: a refusal', [refused.stop, refused.stopDetail], ['refusal', 'cyber: no']);
  replies.push(() => stream([sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]])]));
  try {
    await a.chat(request(opus, [{ role: 'user', text: 'x' }]));
    check('Anthropic: a streamed error throws', false);
  } catch (err) {
    check('Anthropic: a streamed error throws, retryable when overloaded', err instanceof LLMError && err.retryable && /Overloaded/.test(err.message));
  }
  replies.push(() => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401 }));
  try {
    await a.models();
    check('Anthropic: a bad key fails', false);
  } catch (err) {
    check('Anthropic: a bad key is an auth error with the API message', err instanceof LLMError && err.kind === 'auth' && /invalid x-api-key/.test(err.message), (err as Error).message);
  }
  replies.push(() => new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'retry-after': '1' } }));
  replies.push(() => new Response(JSON.stringify({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }], has_more: false }), { status: 200 }));
  const listed = await a.models();
  check('Anthropic: a rate limit is retried', listed.length === 1 && listed[0].id === 'claude-opus-5-5' && sent.at(-1)!.url.includes('/v1/models?limit=1000'));
}

// ---- OpenAI-compatible: tool calls in pieces, usage, reasoning, and messages back
{
  const gpt: ModelInfo = { id: 'gpt-x', name: 'gpt-x', vision: true };
  replies.push(() =>
    stream(
      chop(
        sse([
          [null, { model: 'gpt-x-2026', choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'hmm' } }] }],
          [null, { choices: [{ index: 0, delta: { content: 'On it.' } }] }],
          [null, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'set_light', arguments: '{"ob' } }] } }] }],
          [null, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ject":"Sun"}' } }, { index: 1, id: 'call_b', function: { name: 'get_scene', arguments: '' } }] } }] }],
          [null, { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: 'oops' } }] } }] }],
          [null, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }],
          [null, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 20 } } }],
          [null, '[DONE]'],
        ]),
        13,
      ),
    ),
  );
  sent.length = 0;
  const o = new OpenAIAdapter('sk-test', 'https://api.example/v1', { service: 'OpenAI', streamUsage: true });
  const turn = await o.chat(request(gpt, [{ role: 'user', text: 'hi', images: [{ mediaType: 'image/png', data: 'QQ==' }] }]));
  check('OpenAI: bearer key, stream usage, function tools', sent[0].headers.authorization === 'Bearer sk-test' && JSON.stringify(sent[0].body!.stream_options) === '{"include_usage":true}' &&
    (sent[0].body!.tools as { type: string; function: { name: string } }[])[0].function.name === 'set_light' && sent[0].url === 'https://api.example/v1/chat/completions');
  eq('OpenAI: the turn', [turn.text, turn.thinking, turn.stop, turn.model, turn.usage], ['On it.', 'hmm', 'tool_use', 'gpt-x-2026', { input: 50, output: 7, cacheRead: 20 }]);
  eq('OpenAI: tool calls assembled by index; bad arguments marked', turn.toolCalls, [
    { id: 'call_a', name: 'set_light', input: { object: 'Sun' } },
    { id: 'call_b', name: 'get_scene', input: {}, invalid: 'oops' },
  ]);
  const history: ChatMessage[] = [
    { role: 'user', text: 'hi', context: '[ctx]' },
    { role: 'assistant', text: 'On it.', toolCalls: turn.toolCalls },
    { role: 'tool', results: [{ callId: 'call_a', name: 'set_light', text: 'ok' }, { callId: 'call_b', name: 'screenshot', text: 'pic', image: { mediaType: 'image/jpeg', data: 'BB' } }] },
  ];
  const msgs = openaiMessages('SYS', history, true);
  eq('OpenAI: system, user (context first), assistant tool calls, tool results, then the image as a user message', msgs.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
  check('OpenAI: unparseable arguments go back as they were', JSON.stringify(msgs[2]).includes('"arguments":"oops"') && msgs[1].content === '[ctx]\n\nhi');
  check('OpenAI: the screenshot follows the results', JSON.stringify(msgs[5]).includes('data:image/jpeg;base64,BB'));
  const blind = openaiMessages('SYS', history, false);
  check("OpenAI: a model that can't see gets a note instead", blind.length === 5 && String(blind[4].content).includes("can't see images"));

  // OpenRouter checks the key on its own (the model list is public) and keeps models that call tools.
  replies.push(() => new Response('{"data":{"label":"x"}}', { status: 200 }));
  replies.push(() => new Response(JSON.stringify({ data: [
    { id: 'anthropic/claude-opus-5.5', name: 'Opus', supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text', 'image'] }, context_length: 1000000 },
    { id: 'some/text-only', name: 'Tiny', supported_parameters: ['temperature'] },
  ] }), { status: 200 }));
  sent.length = 0;
  const or = adapterFor('openrouter', 'sk-or-v1-abc');
  const orModels = await or.models();
  eq('OpenRouter: key checked first, tool models only', [sent.map((s) => s.url), orModels.map((m) => [m.id, m.vision, m.thinking])], [
    ['https://openrouter.ai/api/v1/key', 'https://openrouter.ai/api/v1/models'],
    [['anthropic/claude-opus-5.5', true, true]],
  ]);
  check('OpenRouter: app attribution header', sent[0].headers['X-Title'] === 'Messier');
}

// ---- Gemini: parts kept with their signatures, joined text, function calls, contents back
{
  const gem: ModelInfo = { id: 'gemini-9-pro', name: 'Gemini 9 Pro', vision: true, thinking: true };
  replies.push(() =>
    stream(
      chop(
        sse([
          [null, { candidates: [{ content: { role: 'model', parts: [{ text: 'Plan', thought: true }] } }] }],
          [null, { candidates: [{ content: { role: 'model', parts: [{ text: ' it.', thought: true }] } }] }],
          [null, { candidates: [{ content: { role: 'model', parts: [{ text: 'Sure' }] } }] }],
          [null, { candidates: [{ content: { role: 'model', parts: [{ text: ', done' }] } }] }],
          [null, { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'set_light', args: { object: 'Sun' }, id: 'fc1' }, thoughtSignature: 'TS1' }, { functionCall: { name: 'get_scene', args: {} } }] } }] }],
          [null, { candidates: [{ content: { role: 'model', parts: [{ text: '', thoughtSignature: 'TS2' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 5, thoughtsTokenCount: 3 }, modelVersion: 'gemini-9-pro-001' }],
        ]),
        9,
      ),
    ),
  );
  sent.length = 0;
  const g = new GeminiAdapter('AIza-test');
  const turn = await g.chat(request(gem, [{ role: 'user', text: 'hi' }]));
  check('Gemini: key header, SSE endpoint, thoughts on, declarations without additionalProperties', sent[0].headers['x-goog-api-key'] === 'AIza-test' &&
    sent[0].url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-9-pro:streamGenerateContent?alt=sse' &&
    JSON.stringify(sent[0].body!.generationConfig) === '{"thinkingConfig":{"includeThoughts":true}}' && !JSON.stringify(sent[0].body!.tools).includes('additionalProperties'));
  eq('Gemini: the turn', [turn.text, turn.thinking, turn.stop, turn.model, turn.usage], ['Sure, done', 'Plan it.', 'tool_use', 'gemini-9-pro-001', { input: 30, output: 8, cacheRead: 0 }]);
  eq('Gemini: calls, a made-up id for one without', turn.toolCalls, [{ id: 'fc1', name: 'set_light', input: { object: 'Sun' } }, { id: 'local-0', name: 'get_scene', input: {} }]);
  eq('Gemini: parts kept, signatures in their own parts', turn.raw, [
    { text: 'Plan it.', thought: true },
    { text: 'Sure, done' },
    { functionCall: { name: 'set_light', args: { object: 'Sun' }, id: 'fc1' }, thoughtSignature: 'TS1' },
    { functionCall: { name: 'get_scene', args: {} } },
    { text: '', thoughtSignature: 'TS2' },
  ]);
  const contents = toContents([
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: turn.text, toolCalls: turn.toolCalls, raw: { provider: 'gemini', content: turn.raw } },
    { role: 'tool', results: [{ callId: 'fc1', name: 'set_light', text: 'ok' }, { callId: 'local-0', name: 'get_scene', text: 'bad', isError: true }] },
    { role: 'user', text: 'thanks' },
  ]);
  eq('Gemini: roles alternate (the next user text joins the tool results)', contents.map((c) => c.role), ['user', 'model', 'user']);
  eq('Gemini: function responses, ids only where the model gave one', contents[2].parts.slice(0, 2), [
    { functionResponse: { id: 'fc1', name: 'set_light', response: { result: 'ok' } } },
    { functionResponse: { name: 'get_scene', response: { error: 'bad' } } },
  ]);
  check('Gemini: a kept reply goes back as it came', JSON.stringify(contents[1].parts) === JSON.stringify(turn.raw));
  const foreign = toContents([{ role: 'assistant', text: '', toolCalls: [{ id: 'x', name: 'a', input: {} }, { id: 'y', name: 'b', input: {} }] }]);
  eq("Gemini: another provider's calls get the documented stand-in signature on the first", foreign[0].parts, [
    { functionCall: { name: 'a', args: {} }, thoughtSignature: 'skip_thought_signature_validator' },
    { functionCall: { name: 'b', args: {} } },
  ]);
}

// ---- the conversation loop
{
  type Script = (messages: ChatMessage[]) => Partial<Turn>;
  const scripted = (steps: Script[]) => ({
    kind: 'anthropic' as const,
    models: async () => [],
    chat: async (req: { messages: ChatMessage[]; signal: AbortSignal; onEvent(e: StreamEvent): void }) => {
      const step = steps.shift();
      if (!step) throw new Error('no more turns');
      const t = step(req.messages);
      if (t.text) req.onEvent({ type: 'text', text: t.text });
      return { text: '', thinking: '', toolCalls: [], stop: 'end', raw: null, model: 'm', usage: { input: 1, output: 1, cacheRead: 0 }, ...t } as Turn;
    },
  });
  const ran: string[] = [];
  const tool = (name: string, mutates: boolean, confirm = false): AgentTool => ({
    name,
    description: name,
    input: object({ object: string() }),
    mutates,
    scoped: true,
    ...(confirm ? { confirm: () => `Really ${name}?` } : {}),
    run: (input) => {
      ran.push(`${name}:${String(input.object ?? '')}`);
      return { text: `${name} ok` };
    },
  });
  let blockedNow = false;
  const runner: ToolRunner = {
    tools: [tool('look', false), tool('paint', true), tool('remove', true, true)],
    blocked: (t) => (t.mutates && blockedNow ? 'playing' : null),
    question: (t, input) => t.confirm?.(input, null as never) ?? null,
    run: async (t, input) => t.run(input, null as never),
  };
  const log: string[] = [];
  let answer = true;
  const listener: Listener = {
    requesting: (retry) => log.push(retry ? 'retry' : 'request'),
    text: () => {},
    thinking: () => {},
    toolRequested: () => {},
    toolStarted: (c) => log.push(`start ${c.name}`),
    toolFinished: (c, r) => log.push(`end ${c.name}${r.isError ? ' (error)' : ''}`),
    confirm: async () => answer,
    discarded: () => log.push('discarded'),
    notice: (t) => log.push(`notice: ${t}`),
    error: (e) => log.push(`error: ${e.message}`),
    usage: () => {},
  };
  const model: ModelInfo = { id: 'm', name: 'm', vision: false };
  const send = (c: Conversation, steps: Script[], signal = new AbortController().signal) =>
    c.send({ adapter: scripted(steps) as never, model, text: 'go', runner, listener, signal });

  const c = new Conversation('S');
  const outcome = await send(c, [
    () => ({ text: 'Looking.', toolCalls: [{ id: '1', name: 'look', input: { object: 'A' } }, { id: '2', name: 'paint', input: { object: 'A' } }], stop: 'tool_use' }),
    (msgs) => {
      const results = msgs.at(-1)!;
      return { text: results.role === 'tool' && results.results.length === 2 ? 'Done.' : 'wrong', stop: 'end' };
    },
  ]);
  eq('a tool round, then the answer', [outcome, ran, c.messages.map((m) => m.role)], ['done', ['look:A', 'paint:A'], ['user', 'assistant', 'tool', 'assistant']]);
  check('the final text is kept', c.messages[3].role === 'assistant' && c.messages[3].text === 'Done.');

  ran.length = 0;
  log.length = 0;
  blockedNow = true;
  const c2 = new Conversation('S');
  await send(c2, [
    () => ({
      toolCalls: [
        { id: 'a', name: 'remove', input: { object: 'B' } },
        { id: 'c', name: 'look', input: { object: 7 } },
        { id: 'd', name: 'fly', input: {} },
        { id: 'e', name: 'look', input: {}, invalid: '{oops' },
      ],
      stop: 'tool_use',
    }),
    () => ({ text: 'ok', stop: 'end' }),
  ]);
  const results = c2.messages[2].role === 'tool' ? c2.messages[2].results : [];
  check('blocked, invalid, unknown and unparseable calls get error results, and nothing ran', ran.length === 0 && results.length === 4 && results.every((r) => r.isError), JSON.stringify(results));
  check('the reasons are spelled out (a blocked call is never asked about)', results[0].text === 'playing' && /must be a string/.test(results[1].text) && /no tool "fly"/.test(results[2].text) && /INVALID_JSON/.test(results[3].text));
  blockedNow = false;
  answer = false;
  const c2b = new Conversation('S');
  await send(c2b, [() => ({ toolCalls: [{ id: 'a', name: 'remove', input: { object: 'B' } }], stop: 'tool_use' }), () => ({ text: 'ok', stop: 'end' })]);
  const declined = c2b.messages[2].role === 'tool' ? c2b.messages[2].results[0] : null;
  check('a call the user declines is not run and says so', ran.length === 0 && !!declined?.isError && /declined/.test(declined.text));
  answer = true;

  // A reply cut off by the output limit doesn't run its (maybe truncated) calls; a refusal isn't kept.
  ran.length = 0;
  const c3 = new Conversation('S');
  await send(c3, [
    () => ({ toolCalls: [{ id: 'x', name: 'paint', input: { object: 'C' } }], stop: 'max_tokens' }),
    () => ({ text: 'smaller', stop: 'end' }),
  ]);
  check('truncated calls are not run', ran.length === 0 && c3.messages[2].role === 'tool' && /cut off/.test(c3.messages[2].results[0].text));
  log.length = 0;
  const c4 = new Conversation('S');
  const refused = await send(c4, [() => ({ text: 'part', stop: 'refusal', stopDetail: 'bio' })]);
  check('a refusal is dropped, not kept', refused === 'refused' && c4.messages.length === 1 && log.includes('discarded') && log.some((l) => l.includes('declined') && l.includes('bio')));

  // Errors: a retryable one is retried; others end the send.
  log.length = 0;
  const c5 = new Conversation('S');
  const retried = await send(c5, [
    () => {
      throw new LLMError('busy', 'overloaded', 529, 0.01);
    },
    () => ({ text: 'back', stop: 'end' }),
  ]);
  check('an overloaded provider is retried', retried === 'done' && log.includes('retry') && c5.messages.length === 2, log.join(' | '));
  const c6 = new Conversation('S');
  log.length = 0;
  const failed = await send(c6, [
    () => {
      throw new LLMError('bad key', 'auth', 401);
    },
  ]);
  check('an auth error ends it', failed === 'error' && log.includes('error: bad key'));

  // Stopping mid-round: the remaining calls get results, so the history stays one providers accept.
  ran.length = 0;
  const stop = new AbortController();
  const c7 = new Conversation('S');
  const runner2: ToolRunner = { ...runner, run: async (t, input) => {
    stop.abort();
    return t.run(input, null as never);
  } };
  const stopped = await c7.send({
    adapter: scripted([() => ({ toolCalls: [{ id: '1', name: 'paint', input: { object: 'D' } }, { id: '2', name: 'paint', input: { object: 'E' } }], stop: 'tool_use' })]) as never,
    model, text: 'go', runner: runner2, listener, signal: stop.signal,
  });
  const after = c7.messages.at(-1)!;
  check('stopping answers every call of the round', stopped === 'stopped' && ran.join() === 'paint:D' && after.role === 'tool' && after.results.length === 2 && /Stopped/.test(after.results[1].text));
}

// ---- sign-in helpers and model picks
{
  eq('PKCE S256 (RFC 7636 appendix B)', await codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  eq('keys are masked', [maskKey('sk-ant-api03-abcdefghijkl1234'), maskKey('AIzaSyA0123456789abcd'), maskKey('short')], ['sk-ant-…1234', 'AIzaSy…abcd', '…']);
  const m = (...ids: string[]): ModelInfo[] => ids.map((id) => ({ id, name: id, vision: true }));
  eq('Anthropic starts with Claude Opus 5.5', provider('anthropic').pickModel(m('claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'))?.id, 'claude-opus-5-5');
  eq('else the newest Opus', provider('anthropic').pickModel(m('claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5-5'))?.id, 'claude-opus-5');
  eq('OpenAI starts with the newest plain GPT', provider('openai').pickModel(m('gpt-4.1', 'gpt-5.2-mini', 'gpt-5.2', 'o3', 'gpt-5'))?.id, 'gpt-5.2');
  eq('Gemini starts with the newest Pro', provider('gemini').pickModel(m('gemini-2.5-flash', 'gemini-3.1-pro', 'gemini-2.5-pro'))?.id, 'gemini-3.1-pro');
}
