import { check, eq } from './harness';
import { Grader, copyFolder, makeFixture, openWorkspace, replay } from '@root/evals/lib.ts';
import { TASKS } from '@root/evals/tasks.ts';
import { compare, report, type Run } from '@root/evals/report.ts';
import type { TrialResult } from '@root/evals/trial.ts';

// The eval tasks' graders, with no model involved: each must fail on the untouched fixture and pass once its reference
// solution was replayed. A grader that does neither would waste every paid run that uses it.

eq('task ids are unique', new Set(TASKS.map((t) => t.id)).size, TASKS.length);
const held = TASKS.filter((t) => t.tags.includes('holdout')).length;
check('about a quarter are held out', held / TASKS.length > 0.15 && held / TASKS.length < 0.35, `${held} of ${TASKS.length}`);

for (const task of TASKS) {
  const fixture = await makeFixture(task);
  const baseline = await openWorkspace(await copyFolder(fixture));
  const idle = new Grader(await openWorkspace(await copyFolder(fixture)), baseline, 'Done.', []);
  await task.grade(idle);
  const nothing = await idle.finish();
  check(`${task.id}: doing nothing fails`, !nothing.pass);

  const work = await openWorkspace(await copyFolder(fixture));
  await replay(work, task.reference);
  const solved = new Grader(work, baseline, task.referenceAnswer ?? 'Done.', task.reference.map(([tool, input]) => ({ tool, input, isError: false })));
  await task.grade(solved);
  const grade = await solved.finish();
  const missed = grade.checks.filter((c) => !c.ok);
  check(`${task.id}: the reference passes`, grade.pass && grade.score === 1, missed.map((c) => `${c.name}: ${c.info ?? ''}`).join(' | '));
}

// ---- reports: what a run adds up to, and whether two really differ
{
  const result = (task: string, pass: boolean, over = {}): TrialResult => ({
    task, pass, score: pass ? 1 : 0.5, outcome: 'done', requests: 3, usage: { input: 1, output: 1, cacheRead: 0 }, cost: 0.01, seconds: 4,
    checks: [{ name: 'it works', ok: pass, required: true, weight: 1 }], calls: [], ...over,
  });
  const run = (results: TrialResult[]): Run => ({ model: 'm', provider: 'p', prompt: 'editor', trials: 2, commit: 'abc', dirty: false, started: 's', results });
  const text = report(run([result('a', true), result('a', false, { calls: [{ tool: 'set_light', isError: true, error: 'no | light' }] }), result('b', true)]));
  check('a report counts passes, costs and tool errors', text.includes('**67%** of 3 trials') && text.includes('| a | 1/2 |') && text.includes('$0.03') && text.includes('| 1 | set_light: no \\| light |'), text);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const worse = run(ids.map((t) => result(t, false)));
  const one = compare(worse, run(ids.map((t) => result(t, t === 'a'))));
  check('one task that flipped is not a clear change', one.includes('+ a: 0% → 100%') && one.includes('not a clear change'), one);
  const most = compare(worse, run(ids.map((t) => result(t, t !== 'a'))));
  check('most of them is', most.includes('+83 points') && !most.includes('not a clear change'), most);
}
