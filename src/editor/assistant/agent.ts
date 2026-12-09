// One conversation with the assistant: the user's message goes to the model, the model calls tools, their results go
// back, until it answers without calling any. The history is only ever appended to (providers keep their reasoning
// valid only then); a stopped or refused reply is dropped before it's recorded, and every tool call in a recorded
// reply gets a result, so the conversation stays one the providers accept. No DOM: the panel listens.
import { validate } from '../../agent/schema';
import type { AgentTool, Json, ToolOutput } from '../../agent/tools';
import { LLMError, sleep, type Adapter, type ChatMessage, type Effort, type ImagePart, type ModelInfo, type ToolCall, type ToolResult, type Usage } from './llm';

export interface ToolRunner {
  readonly tools: readonly AgentTool[];
  /** Why a tool can't run now (the editor is playing), or null. */
  blocked(tool: AgentTool): string | null;
  /** What to ask the user before running it, or null. */
  question(tool: AgentTool, input: Json): string | null;
  run(tool: AgentTool, input: Json): Promise<ToolOutput>;
}

export interface Listener {
  /** A request is going out (`retry`: again, after an error). */
  requesting(retry: boolean): void;
  text(delta: string): void;
  thinking(delta: string): void;
  /** The model asked for a tool (its input arrives later). */
  toolRequested(id: string, name: string): void;
  toolStarted(call: ToolCall): void;
  toolFinished(call: ToolCall, result: ToolResult): void;
  /** Asks the user before a tool runs; resolves to whether to go ahead. */
  confirm(call: ToolCall, question: string, signal: AbortSignal): Promise<boolean>;
  /** The reply that was streaming won't be kept (stopped, refused, failed). */
  discarded(): void;
  notice(text: string): void;
  error(error: Error): void;
  usage(usage: Usage, model: string): void;
}

export type Outcome = 'done' | 'stopped' | 'refused' | 'error' | 'limit';

export interface SendOptions {
  adapter: Adapter;
  model: ModelInfo;
  effort?: Effort;
  text: string;
  images?: ImagePart[];
  /** What the editor shows right now (scene, selection), sent before the user's text. */
  context?: string;
  runner: ToolRunner;
  listener: Listener;
  signal: AbortSignal;
  /** Most rounds of tool calls for one message. */
  maxRounds?: number;
}

const RETRIES = 2;

export class Conversation {
  readonly messages: ChatMessage[] = [];

  constructor(readonly system: string) {}

  get empty(): boolean {
    return this.messages.length === 0;
  }

  async send(o: SendOptions): Promise<Outcome> {
    const { adapter, listener, signal } = o;
    this.messages.push({ role: 'user', text: o.text, ...(o.images?.length ? { images: o.images } : {}), ...(o.context ? { context: o.context } : {}) });
    const tools = o.runner.tools.map((t) => ({ name: t.name, description: t.description, schema: t.input }));
    const maxRounds = o.maxRounds ?? 40;
    for (let round = 0; round < maxRounds; round++) {
      let turn;
      for (let attempt = 0; ; attempt++) {
        listener.requesting(attempt > 0);
        try {
          turn = await adapter.chat({
            model: o.model,
            system: this.system,
            tools,
            messages: this.messages,
            effort: o.effort,
            signal,
            onEvent: (e) => {
              if (e.type === 'text') listener.text(e.text);
              else if (e.type === 'thinking') listener.thinking(e.text);
              else if (e.type === 'tool') listener.toolRequested(e.id, e.name);
            },
          });
          break;
        } catch (err) {
          listener.discarded();
          if (signal.aborted || (err instanceof LLMError && err.kind === 'aborted')) return 'stopped';
          if (err instanceof LLMError && err.retryable && attempt < RETRIES) {
            listener.notice(`${err.message}. Trying again…`);
            try {
              await sleep(Math.min(30, err.retryAfter ?? 3 * (attempt + 1)) * 1000, signal);
            } catch {
              return 'stopped';
            }
            continue;
          }
          listener.error(err as Error);
          return 'error';
        }
      }
      listener.usage(turn.usage, turn.model);
      if (signal.aborted) {
        listener.discarded();
        return 'stopped';
      }
      if (turn.stop === 'refusal') {
        listener.discarded();
        listener.notice(`The model declined this request${turn.stopDetail ? ` (${turn.stopDetail})` : ''}. Try rephrasing it, or another model.`);
        return 'refused';
      }
      this.messages.push({
        role: 'assistant',
        text: turn.text,
        toolCalls: turn.toolCalls,
        ...(turn.raw !== null && turn.raw !== undefined ? { raw: { provider: adapter.kind, content: turn.raw } } : {}),
      });
      if (turn.stop === 'pause') continue;
      if (!turn.toolCalls.length) {
        if (turn.stop === 'max_tokens') listener.notice('The reply was cut off by the output limit.');
        else if (turn.stop === 'other') listener.notice(`The model stopped early${turn.stopDetail ? ` (${turn.stopDetail})` : ''}.`);
        return 'done';
      }
      const results: ToolResult[] = [];
      for (const call of turn.toolCalls) results.push(await this.runCall(call, turn.stop === 'max_tokens', o, signal));
      this.messages.push({ role: 'tool', results });
      if (signal.aborted) return 'stopped';
    }
    listener.notice(`Stopped after ${maxRounds} rounds of tool calls. Send a message to let it go on.`);
    return 'limit';
  }

  private async runCall(call: ToolCall, truncated: boolean, o: SendOptions, signal: AbortSignal): Promise<ToolResult> {
    const { listener, runner } = o;
    const finish = (text: string, isError: boolean, image?: ToolResult['image']): ToolResult => {
      const r: ToolResult = { callId: call.id, name: call.name, text, ...(image ? { image } : {}), ...(isError ? { isError: true } : {}) };
      listener.toolFinished(call, r);
      return r;
    };
    listener.toolStarted(call);
    if (signal.aborted) return finish('Stopped by the user before this ran.', true);
    if (truncated) return finish('This call was cut off by the output limit, so it was not run. Make smaller changes per call.', true);
    if (call.invalid !== undefined) return finish(`${JSON.stringify({ INVALID_JSON: call.invalid })} The arguments were not a JSON object, so nothing was run.`, true);
    const tool = runner.tools.find((t) => t.name === call.name);
    if (!tool) return finish(`There's no tool "${call.name}".`, true);
    const problems = validate(tool.input, call.input);
    if (problems.length) return finish(`Invalid input for ${tool.name}: ${problems.join('; ')}. Nothing was changed.`, true);
    const blocked = runner.blocked(tool);
    if (blocked) return finish(blocked, true);
    const question = runner.question(tool, call.input);
    if (question) {
      const ok = await listener.confirm(call, question, signal);
      if (signal.aborted) return finish('Stopped by the user before this ran.', true);
      if (!ok) return finish("The user declined, so nothing was changed. Don't do it another way unless they ask.", true);
    }
    try {
      const out = await runner.run(tool, call.input);
      return finish(out.text, !!out.isError, out.image);
    } catch (err) {
      return finish(`Internal error: ${(err as Error)?.message ?? err}`, true);
    }
  }
}
