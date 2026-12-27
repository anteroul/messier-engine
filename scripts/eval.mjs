// Runs the agent evals (evals/, docs/design/agent-evals.md): a model works on small projects through the engine's tools,
// and graders play the result. Each trial is a process of its own, since playing a scene takes over the engine's
// singletons. API keys come from the environment and are never written out.
//   npm run eval -- --model claude-sonnet-5-6 --trials 3 --tag scripting
//   npm run eval -- compare evals/.out/<run> evals/.out/<run>
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { importTS, root } from './example-project.mjs';
import { locateSyntaxError, typeChecker } from './script-checks.mjs';

const USAGE = `Usage: npm run eval -- --model <id> [options]
       npm run eval -- compare <run folder> <run folder>
  --model <id>         The model, or "reference": the tasks' own solutions, without a provider (to try the runner)
  --provider <id>      anthropic, openai, gemini, xai, openrouter or compatible (default: by the model's name)
  --base-url <url>     The server, for --provider compatible
  --task <id>          Only this task (repeatable)      --tag <tag>   Only tasks with this tag (repeatable)
  --holdout            The held-out tasks too (left out by default: use them only to confirm a change)
  --trials <n>         Times each task is run (default 1)
  --concurrency <n>    Trials at once (default 2)
  --prompt <kind>      editor (the assistant's, default) or mcp (what coding agents are told)
  --effort <level>     low, medium or high
  --max-cost <$>       Starts no more trials past this (default 5); models without a known price aren't limited
  --timeout <s>        Longest a trial may take (default 600)
Keys: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, XAI_API_KEY, OPENROUTER_API_KEY, COMPATIBLE_API_KEY.`;

const KEYS = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', xai: 'XAI_API_KEY', openrouter: 'OPENROUTER_API_KEY', compatible: 'COMPATIBLE_API_KEY' };
const guessProvider = (model) =>
  model.includes('/') ? 'openrouter' : /^claude/.test(model) ? 'anthropic' : /^gemini/.test(model) ? 'gemini' : /^grok/.test(model) ? 'xai' : /^(gpt|o\d)/.test(model) ? 'openai' : null;

function usage(message) {
  console.error(`eval: ${message}\n\n${USAGE}`);
  process.exit(2);
}

const evals = await importTS(`export * from './evals/index.ts';`);
if (process.argv[2] === '--trial') {
  await trial(JSON.parse(process.argv[3]));
  process.exit(0);
} else if (process.argv[2] === 'compare') {
  if (process.argv.length !== 5) usage('compare takes two run folders');
  const [a, b] = process.argv.slice(3).map((dir) => JSON.parse(readFileSync(join(resolve(dir), 'results.json'), 'utf8')));
  process.stdout.write(evals.compare(a, b));
  process.exit(0);
}
process.exit(await main());

async function main() {
  let v;
  try {
    ({ values: v } = parseArgs({
      options: {
        model: { type: 'string' }, provider: { type: 'string' }, 'base-url': { type: 'string' }, task: { type: 'string', multiple: true }, tag: { type: 'string', multiple: true },
        holdout: { type: 'boolean' }, trials: { type: 'string', default: '1' }, concurrency: { type: 'string', default: '2' }, prompt: { type: 'string', default: 'editor' },
        effort: { type: 'string' }, 'max-cost': { type: 'string', default: '5' }, timeout: { type: 'string', default: '600' }, help: { type: 'boolean' },
      },
    }));
  } catch (err) {
    usage(err.message);
  }
  if (v.help) return console.log(USAGE), 0;
  if (!v.model) usage('which model? (--model)');
  const number = (name, min) => {
    const n = Number(v[name]);
    if (!Number.isFinite(n) || n < min) usage(`--${name} needs a number from ${min}`);
    return n;
  };
  const [trials, concurrency, maxCost, timeout] = [Math.round(number('trials', 1)), Math.round(number('concurrency', 1)), number('max-cost', 0), number('timeout', 1)];
  if (!['editor', 'mcp'].includes(v.prompt)) usage('--prompt is editor or mcp');
  if (v.effort && !['low', 'medium', 'high'].includes(v.effort)) usage('--effort is low, medium or high');
  const provider = v.model === 'reference' ? 'reference' : (v.provider ?? guessProvider(v.model));
  if (!provider || (provider !== 'reference' && !KEYS[provider])) usage(`which provider has ${v.model}? (--provider)`);
  if (provider === 'compatible' && !v['base-url']) usage('--provider compatible needs --base-url');
  if (KEYS[provider] && provider !== 'compatible' && !process.env[KEYS[provider]]) usage(`${KEYS[provider]} isn't set`);
  for (const id of v.task ?? []) if (!evals.TASKS.some((t) => t.id === id)) usage(`there's no task ${id}: ${evals.TASKS.map((t) => t.id).join(', ')}`);
  const tasks = evals.TASKS.filter((t) =>
    v.task ? v.task.includes(t.id) : (v.holdout || !t.tags.includes('holdout')) && (!v.tag || v.tag.some((x) => t.tags.includes(x))),
  );
  if (!tasks.length) usage('no task has that tag');

  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout.trim();
  const started = new Date().toISOString().slice(0, 19);
  const out = join(root, 'evals/.out', `${started.replace(/:/g, '-')}-${v.model.replace(/[^\w.-]+/g, '_')}`);
  mkdirSync(out, { recursive: true });
  const run = { model: v.model, provider, prompt: v.prompt, ...(v.effort ? { effort: v.effort } : {}), trials, commit: git('rev-parse', '--short', 'HEAD'), dirty: !!git('status', '--porcelain'), started, results: [] };
  const queue = Array.from({ length: trials }, (_, n) => tasks.map((t) => ({ task: t.id, n: n + 1 }))).flat();
  const total = queue.length;
  let spent = 0;
  const worker = async () => {
    while (queue.length && (!maxCost || spent < maxCost)) {
      const { task, n } = queue.shift();
      const dir = join(out, task, String(n));
      mkdirSync(dir, { recursive: true });
      const spec = { task, dir, model: v.model, provider, baseUrl: v['base-url'], prompt: v.prompt, effort: v.effort, maxCost: maxCost ? maxCost - spent : 0, timeout };
      const r = await runChild(spec, timeout);
      spent += r.cost ?? 0;
      run.results.push(r);
      // Written as it goes, so a run that's cut short keeps what it has.
      writeFileSync(join(out, 'results.json'), JSON.stringify(run, null, 1));
      const missed = r.checks.filter((c) => !c.ok).map((c) => c.name);
      console.log(`${r.pass ? 'pass' : 'FAIL'} ${task} #${n} (${r.requests} requests, ${Math.round(r.seconds)} s)${missed.length ? `: ${missed.join('; ')}` : ''}${r.error ? ` [${r.error.slice(0, 200)}]` : ''}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  const order = evals.TASKS.map((t) => t.id);
  run.results.sort((a, b) => order.indexOf(a.task) - order.indexOf(b.task));
  writeFileSync(join(out, 'results.json'), JSON.stringify(run, null, 1));
  const text = evals.report(run);
  writeFileSync(join(out, 'report.md'), text);
  console.log(`\n${text}`);
  if (queue.length) console.log(`Stopped at the cost limit ($${maxCost}): ${queue.length} of ${total} trials weren't run.`);
  console.log(`Written to ${relative(process.cwd(), out)}`);
  return 0;
}

/** Runs a trial in a process of its own; one that crashes or hangs is a failed trial. */
function runChild(spec, timeout) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--trial', JSON.stringify(spec)], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    // The trial ends itself in time; this is for one that can't (an endless loop in a script).
    const timer = setTimeout(() => child.kill('SIGKILL'), (timeout + 60) * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        if (code === 0) return done(JSON.parse(readFileSync(join(spec.dir, 'result.json'), 'utf8')));
      } catch {
        // Reported below.
      }
      const error = code === null ? 'the trial hung and was ended' : stderr.trim().split('\n').at(-1) || `the trial crashed (${code})`;
      done({ task: spec.task, outcome: 'error', error, pass: false, score: 0, checks: [], requests: 0, calls: [], usage: { input: 0, output: 0, cacheRead: 0 }, cost: 0, seconds: 0 });
    });
  });
}

async function trial(spec) {
  const task = evals.TASKS.find((t) => t.id === spec.task);
  let adapter = evals.referenceAdapter(task);
  let model = { id: spec.model, name: spec.model, vision: false };
  if (spec.provider !== 'reference') {
    adapter = evals.adapterFor(spec.provider, process.env[KEYS[spec.provider]] ?? '', spec.baseUrl);
    // What the model can do and costs, when the provider lists it.
    model = (await adapter.models().catch(() => [])).find((m) => m.id === spec.model) ?? model;
  }
  const t = await evals.runTrial(task, {
    adapter, model, effort: spec.effort, prompt: spec.prompt, maxCost: spec.maxCost, signal: AbortSignal.timeout(spec.timeout * 1000), typecheck: typeChecker(evals), locateSyntaxError,
  });
  writeFileSync(join(spec.dir, 'transcript.jsonl'), t.messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
  for (const [path, bytes] of t.files) {
    if (!bytes) continue;
    mkdirSync(dirname(join(spec.dir, 'files', path)), { recursive: true });
    writeFileSync(join(spec.dir, 'files', path), bytes);
  }
  writeFileSync(join(spec.dir, 'result.json'), JSON.stringify(t.result, null, 1));
}
