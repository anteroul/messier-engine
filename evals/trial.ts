// One trial of an eval task: the assistant's own conversation loop (src/agent/llm/) on a copy of the fixture, then the
// grader. The Node side (scripts/eval.mjs) supplies the provider and writes down what comes back.
import { Conversation, type Listener, type Outcome } from '../src/agent/llm/conversation';
import type { Adapter, ChatMessage, Effort, ModelInfo, ToolCall, Usage } from '../src/agent/llm/llm';
import { costOf } from '../src/agent/llm/prices';
import { SYSTEM_PROMPT } from '../src/agent/llm/prompt';
import type { SessionOptions } from '../src/cli/session';
import { INSTRUCTIONS } from '../src/cli/mcp';
import { agentsGuide } from '../src/cli/newProject';
import type { MemoryFolder } from '../src/engine';
import { Grader, copyFolder, makeFixture, objects, openWorkspace, type Grade, type Task } from './lib';

export type PromptKind = 'editor' | 'mcp';

export interface TrialOptions extends SessionOptions {
  adapter: Adapter;
  model: ModelInfo;
  effort?: Effort;
  prompt: PromptKind;
  /** Dollars this trial may cost, when the model's price is known (0: no limit). */
  maxCost: number;
  signal: AbortSignal;
}

export interface TrialResult extends Grade {
  task: string;
  outcome: Outcome;
  error?: string;
  requests: number;
  calls: { tool: string; isError: boolean; error?: string }[];
  usage: { input: number; output: number; cacheRead: number };
  /** Null when the model's price isn't known. */
  cost: number | null;
  seconds: number;
}

export interface Trial {
  result: TrialResult;
  messages: readonly ChatMessage[];
  /** Files the trial wrote or changed, by path; null for those it removed. */
  files: Map<string, Uint8Array | null>;
}

export async function runTrial(task: Task, o: TrialOptions): Promise<Trial> {
  const fixture = await makeFixture(task);
  const io = await copyFolder(fixture);
  const work = await openWorkspace(io, o);
  const scene = (await work.session.scene(work.session.entry())).scene;
  const calls: { tool: string; input: Record<string, unknown>; isError: boolean; error?: string }[] = [];
  const usage = { input: 0, output: 0, cacheRead: 0 };
  let cost: number | null = 0;
  let requests = 0;
  let error: string | undefined;
  const listener: Listener = {
    requesting: () => void requests++,
    text: () => undefined,
    thinking: () => undefined,
    toolRequested: () => undefined,
    toolStarted: () => undefined,
    toolFinished: (call, result) => void calls.push({ tool: call.name, input: call.input, isError: !!result.isError, ...(result.isError ? { error: result.text } : {}) }),
    confirm: async () => !task.declineDeletes,
    discarded: () => undefined,
    notice: () => undefined,
    error: (err) => void (error = err.message),
    usage: (u: Usage) => {
      usage.input += u.input;
      usage.output += u.output;
      usage.cacheRead += u.cacheRead;
      const c = costOf(u, o.model);
      cost = c === null || cost === null ? null : cost + c;
    },
  };
  const system = o.prompt === 'editor' ? SYSTEM_PROMPT : `${INSTRUCTIONS}\n\n${agentsGuide('Game')}`;
  const conversation = new Conversation(system);
  const start = performance.now();
  const outcome = await conversation.send({
    adapter: o.adapter,
    model: o.model,
    effort: o.effort,
    text: task.prompt,
    ...(o.prompt === 'editor' ? { context: `[Editor: scene "Main" with ${objects(scene).length} objects. Selected: nothing.]` } : {}),
    runner: {
      tools: work.tools,
      blocked: () => null,
      question: (tool, input) => tool.confirm?.(input, work.session.host(work.session.entry(), scene)) ?? null,
      run: (tool, input) => work.session.call(tool, input),
    },
    listener,
    signal: o.signal,
    allow: () => (o.maxCost && cost !== null && cost >= o.maxCost ? 'over the cost limit' : null),
    maxRounds: task.rounds ?? 30,
  });
  const seconds = (performance.now() - start) / 1000;
  const answer = conversation.messages.flatMap((m) => (m.role === 'assistant' && m.text ? [m.text] : [])).join('\n');
  const grader = new Grader(work, await openWorkspace(fixture, o), answer, calls, o);
  try {
    await task.grade(grader);
  } catch (err) {
    grader.check('the grader could look at it', false, (err as Error).message);
  }
  const grade = await grader.finish();
  return {
    result: {
      task: task.id, outcome, ...(error ? { error } : {}), ...grade, requests, usage, cost, seconds,
      calls: calls.map(({ tool, isError, error: why }) => ({ tool, isError, ...(why ? { error: why.slice(0, 300) } : {}) })),
    },
    messages: conversation.messages,
    files: await changedFiles(fixture, io),
  };
}

async function changedFiles(before: MemoryFolder, after: MemoryFolder): Promise<Map<string, Uint8Array | null>> {
  const list = async (io: MemoryFolder, dir = ''): Promise<string[]> =>
    (await Promise.all((await io.list(dir)).map((e) => (e.kind === 'directory' ? list(io, dir ? `${dir}/${e.name}` : e.name) : [dir ? `${dir}/${e.name}` : e.name])))).flat();
  const [old, now] = [new Set(await list(before)), new Set(await list(after))];
  const out = new Map<string, Uint8Array | null>();
  for (const path of now) {
    const bytes = await after.read(path);
    if (!old.has(path) || new TextDecoder().decode(bytes) !== new TextDecoder().decode(await before.read(path))) out.set(path, bytes);
  }
  for (const path of old) if (!now.has(path)) out.set(path, null);
  return out;
}

/** A stand-in provider that plays a task's reference solution, to try the runner without a key: one call a round. */
export function referenceAdapter(task: Task): Adapter {
  let next = 0;
  return {
    kind: 'openai',
    models: async () => [],
    chat: async () => {
      const step = task.reference[next++];
      const toolCalls: ToolCall[] = step ? [{ id: `c${next}`, name: step[0], input: step[1] }] : [];
      return { text: step ? '' : (task.referenceAnswer ?? 'Done.'), thinking: '', toolCalls, stop: step ? 'tool_use' : 'end', raw: null, model: 'reference', usage: { input: 0, output: 0, cacheRead: 0 } };
    },
  };
}
