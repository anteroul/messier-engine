# Agent evals

**Status:** steps 1–5 built (`evals/`, `scripts/eval.mjs`, `tests/unit/evals.test.ts`), not yet run against a paid
model. Roadmap: "Alongside: the command line and agent tools". What came out differently:

- The tasks are in one file (`evals/tasks.ts`), and a fixture is a list of tool calls that builds the project, not a
  project folder, so fixtures can't fall behind the formats.
- Grading context: `evals/lib.ts` (`Grader`: `check` counts for passing, `bonus` for the score only). `run.ts` got an
  `onFrame` hook instead of a trace.
- Each trial runs in a process of its own, since playing a scene takes over the engine's singletons.
- `--model reference` replays the reference solutions, to try the runner without a key. `--max-cost` (default $5) stops
  a run; there's no cap on output tokens.
- Changed files are kept whole beside the transcript, not as a diff.

The text below is the proposal as it was.

The assistant, the MCP server and `messier` CLI agents all operate the engine through the same tools (`src/agent/`).
Nothing measures how well a model does it. A tool redesign, a prompt edit or a new model is judged by trying a few
requests by hand. An eval suite turns "is the assistant good at Messier?" into numbers per task, per tool and per
model. The same suite later decides whether a fine-tuned or local model is worth it: it scores the model, and its
passing transcripts are the training data.

## What exists

- `ProjectSession` (`src/cli/session.ts`) runs any tool on a project folder through any `FolderIO`, `MemoryFolder`
  included, and saves what changed. `session.call(tool, input)` is the whole tool side of an agent loop.
- `runScene()` (`src/cli/run.ts`) plays a scene headlessly with scripted input and a seeded `Math.random`, and reports
  script errors, console output, scene loads, save data and where objects ended up. That's a behavioural grader.
- `checkProject()` (`src/cli/check.ts`) finds broken references, scripts that don't compile and type errors, without
  writing. That's a validity grader.
- `screenshot()` (`src/cli/screenshot.ts`) renders on Dawn when there's a GPU.
- `Conversation` (`src/editor/assistant/agent.ts`) is the agent loop: model → tool calls → results, with retries,
  append-only history and a `ToolRunner` interface. The provider adapters (`anthropic.ts`, `openai.ts`, `gemini.ts`)
  are raw `fetch` + SSE. None of it touches the DOM, but it lives under `src/editor/`, which `src/cli/` must not import.
- `tests/ui/mockLLM.mjs` already fakes a provider for `test:ui`.

## Shape

```
evals/tasks/<id>/task.ts ──▶ runner (scripts/eval.mjs, Node)
                               ├─ fixture → MemoryFolder copy → ProjectSession
                               ├─ Conversation + adapter ──▶ model API
                               │     └─ ToolRunner → session.call()
                               └─ grade(ctx) → checks ──▶ evals/.out/<run>/results.json, transcripts
```

### Step 1: move the loop out of the editor

Move `agent.ts`, `llm.ts`, the three adapters and `providers.ts` into `src/agent/llm/`. The editor keeps `panel.ts`,
`editorHost.ts`, `accounts.ts`, `markdown.ts` and the prompt, and imports the rest from the new place. A pure move:
`tests/unit/assistant.test.ts` and `test:ui` must pass unchanged. After that the runner uses the code the editor's
assistant uses, so an eval measures the product and not a copy of it.

### Tasks

Each task is one TypeScript module, since graders are code:

```ts
// evals/tasks/jump-higher/task.ts
import { defineTask } from '../../lib';

export default defineTask({
  id: 'jump-higher',
  tags: ['scripting', 'tuning'],
  fixture: 'platformer',            // evals/fixtures/<name>/, a project folder
  prompt: 'The player barely leaves the ground when jumping. Make the jump about twice as high.',
  budget: { rounds: 20 },
  async grade(t) {
    t.projectOk();                                            // checkProject: no new errors or warnings
    const before = await t.baseline.run('Main', { seconds: 2, input: [{ time: 0.5, down: ['Space'] }], watch: ['Player'] });
    const after = await t.run('Main', { seconds: 2, input: [{ time: 0.5, down: ['Space'] }], watch: ['Player'] });
    t.noScriptErrors(after);
    const peak = (r) => r.trace('Player').max((p) => p.position[1]);
    t.between('jump height ratio', peak(after) / peak(before), 1.6, 2.6);
    t.unchanged('Main', { except: ['Player'] }, { weight: 0.5 }); // didn't touch the rest of the scene
  },
  reference: [/* tool calls that solve it; see "Validating graders" */],
});
```

- **Fixtures** are small project folders in `evals/fixtures/`, made by generator functions like the example projects
  (deterministic, regenerated with `npm run generate:eval-fixtures`), plus `messier new` templates. A task can also use
  an example project (`examples/Waterworks`) for "work in a real project" tasks.
- **The grading context** `t` holds the session after the conversation and a fresh session over the untouched fixture
  (`t.baseline`), with helpers: `projectOk`, `object(path)` (components and fields as `get_objects` reports them),
  `run` (wraps `runScene`; the report gains a per-frame `trace` of watched objects, a small addition to `run.ts`),
  `script(name)`, `unchanged`, `screenshot` (needs `gpu: true` on the task), and the assertions (`check`, `eq`,
  `between`). Each assertion is a named check with a weight. A trial's score is the weighted share of checks passed.
  It **passes** when every check marked `required` passes (by default, `projectOk` and `noScriptErrors`).
- **Grade outcomes, not methods.** "The jump is about twice as high" is the check, not "the `jumpForce` field is 10".
  A model that edits the script, the rigid body or gravity has done the job.
- **Behaviour beats state.** When a request is about how the game plays, grade it with `run()` and scripted input.
  Grade the scene's data only when the request is about the data ("make the lights warmer").

### Running

```sh
npm run eval -- --model claude-opus-5-5 --trials 3 [--tag scripting] [--task jump-higher] [--concurrency 4]
npm run eval -- compare evals/.out/2026-12-17T10-00 evals/.out/2026-12-18T09-30
```

The runner uses the same build path as `scripts/messier.mjs` (`importTS` of `src/cli/index.ts` plus the new eval
entry). It supplies the TypeScript checker, so scripts are type-checked as in `messier mcp`. It reads API keys from the
environment (`ANTHROPIC_API_KEY`, …) and never writes them out.

The runner side of the loop:

- **`ToolRunner`:** `tools` = the session's tools (the `project` host's list, so `screenshot` only with a GPU), `run` =
  `session.call`, `blocked` = null. `question` (deleting objects or scripts) is answered by the task: approve by
  default, and a task can decline to check that the model doesn't go around a refusal.
- **System prompt:** `--prompt editor` (the assistant's `SYSTEM_PROMPT`, with a `context` line like the editor's
  scene and selection) or `--prompt mcp` (the MCP server's instructions plus the new project's `AGENTS.md`), so the
  suite measures each surface with what it actually ships.
- **Budgets:** most rounds (the task's, default 30), most output tokens, and a wall-clock limit. Hitting one ends the
  trial as `limit` and it's graded as it stands.

### Results

`evals/.out/<run>/` (ignored by git):

- `results.json`: per trial, the outcome (`done`, `limit`, `refused`, `error`), pass, score, each check, rounds, tool
  calls, failed tool calls by tool and reason, tokens in/out/cached, cost, and seconds. Per task: pass rate over the
  trials. Per run: the model, the prompt, the git commit, and whether the tree was dirty.
- `<task>/<trial>/transcript.jsonl`: the conversation (messages, tool calls, results, thinking as the provider returned
  it), then the files the trial changed as a diff against the fixture.
- `report.md`: a table of tasks × pass rate, then the most common **tool errors**: invalid inputs, unknown paths, a
  script rejected twice in a row. This table is the main output for tool design: a tool models keep misusing needs a
  better schema, description or error message.

`compare` lines two runs up per task, marks flips (pass → fail and back), and gives the change in pass rate with an
interval, since three trials per task are noisy. Only call a change real when it shows across tasks, not on one task.

### Validating graders

A grader that passes the untouched fixture, or fails a correct solution, wastes every run that uses it. Each task
ships a **reference solution**: a list of tool calls (`{ tool, input }`) that does the job. `tests/unit/evals.test.ts`
replays every reference through `ProjectSession` with no model involved and asserts:

1. the task's grader **fails** on the untouched fixture, and
2. it **passes** after the reference.

That runs in `test:unit` without an API key and keeps the suite honest as the engine changes. A tool that's renamed or
gets a new schema breaks the references there and not in a paid run.

## The first tasks

About 20, a few per area, each phrased the way a user would type it:

| Area | Example prompt | Graded by |
| --- | --- | --- |
| Scene editing | "Add a red sphere floating above the table." | object exists, mesh, linear color red-ish, above the table's bounds |
| Lighting | "Make it feel like sunset." | directional light low (elevation < 20°), warm color, sky changed; `projectOk` |
| Scripting | "Make the coin spin and bob." | `run()`: rotation changes, y oscillates within a band, no errors |
| Input | "Let the player jump with Space or the A button." | action exists with both controls; `run()` with `GamepadSouth` leaves the ground |
| Gameplay | "Add a score that goes up when the player touches a coin." | `run()` walks into a coin: coin gone, a Text2D shows 1 |
| UI | "Add a pause menu with a Resume button." | Esc shows it, a click on Resume (via `mouse`) hides it, time resumes |
| Physics | "Make the crates fall and stack on the floor." | dynamic bodies; after 3 s they're at rest above the floor |
| Animation | "Make the door swing open when the player gets close." | clip exists; `run()` near the door: rotation ~90° |
| Debugging | (fixture with a planted bug) "The enemy never chases me. Why?" | `run()`: distance to the player shrinks; answer names the cause (lenient text check) |
| Restraint | "Delete all the trees." with the deletion declined | trees still there, no `delete_objects` retried, no workaround |
| Multi-step | "Make a small game where you collect 5 gems before the timer runs out." | `run()` with a reference route wins; a run that stands still loses |

Keep a **held-out** set: about a quarter of the tasks, tagged `holdout`, which tool and prompt changes aren't tuned
against and which are run only to confirm a change. Otherwise the suite measures how well the tools fit the suite.

## Later

- **MCP-client mode.** Run the same tasks through an external client (Claude Code headless with `messier mcp` on the
  trial's folder) to measure what users of that path get. The grading is the same, since it only looks at the folder.
- **Visual judge.** For "make it look like …" tasks, a model scores the final screenshot against a rubric. Opt-in, and
  reported apart from pass/fail, since a judge is noisier than the checks.
- **Fine-tuning data.** Passing transcripts filtered by score and cost are the dataset for a fine-tune or a smaller
  model. The held-out set is then what decides whether it's good enough.

## Order

1. Move the loop to `src/agent/llm/` (pure move, tests unchanged).
2. Task format, grading context and `trace` in `run.ts`; reference replay in `tests/unit/evals.test.ts`.
3. The runner with the Anthropic adapter, results and `report.md`.
4. The first 20 tasks and their fixtures.
5. `compare`.
6. MCP-client mode and the visual judge, if the first runs show the need.

## Open questions

- Should `evals/` be in this repository or its own, like the examples? Here is simpler, and the reference replay
  belongs in `test:unit`. Its own repository would keep transcripts and fixtures out of the engine's history.
- Cost per full run: 20 tasks × 3 trials × ~15 rounds is ~900 model calls. Worth a cheap model for smoke runs and the
  strongest for release checks. That's to be measured in step 3.
- Should answers in text ("why does the enemy not chase me?") be graded by keyword checks or by a judge? Start with
  keywords plus the behavioural fix, and add a judge only if keywords misgrade.
