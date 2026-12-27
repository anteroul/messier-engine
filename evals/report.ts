// What a run of the evals adds up to, and how two runs compare.
import { money } from '../src/agent/llm/prices';
import type { TrialResult } from './trial';

export interface RunInfo {
  model: string;
  provider: string;
  prompt: string;
  effort?: string;
  trials: number;
  commit: string;
  dirty: boolean;
  started: string;
}

export interface Run extends RunInfo {
  results: TrialResult[];
}

const percent = (v: number) => `${Math.round(v * 100)}%`;
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);

export function byTask(results: readonly TrialResult[]): Map<string, TrialResult[]> {
  const out = new Map<string, TrialResult[]>();
  for (const r of results) out.set(r.task, [...(out.get(r.task) ?? []), r]);
  return out;
}

export const passRate = (results: readonly TrialResult[]): number => mean(results.map((r) => (r.pass ? 1 : 0)));

export function report(run: Run): string {
  const costs = run.results.map((r) => r.cost);
  const cost = costs.includes(null) ? null : costs.reduce<number>((a, b) => a + (b ?? 0), 0);
  const lines = [
    `# ${run.model} (${run.prompt} prompt${run.effort ? `, ${run.effort} effort` : ''})`,
    '',
    `${run.started}, commit ${run.commit}${run.dirty ? ' with uncommitted changes' : ''}. **${percent(passRate(run.results))}** of ${run.results.length} trials passed, average score ${percent(mean(run.results.map((r) => r.score)))}${cost === null ? '' : `, ${money(cost)}`}.`,
    '',
    '| Task | Passed | Score | Rounds | Failed calls | Seconds | Missed |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const [task, rs] of byTask(run.results)) {
    const missed = count(rs.flatMap((r) => [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...(r.outcome === 'done' ? [] : [`(${r.outcome}${r.error ? `: ${r.error.slice(0, 80)}` : ''})`])]));
    lines.push(
      `| ${task} | ${rs.filter((r) => r.pass).length}/${rs.length} | ${percent(mean(rs.map((r) => r.score)))} | ${mean(rs.map((r) => r.requests)).toFixed(1)} | ${mean(rs.map((r) => r.calls.filter((c) => c.isError).length)).toFixed(1)} | ${Math.round(mean(rs.map((r) => r.seconds)))} | ${cell(missed.map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join('; '))} |`,
    );
  }
  // What models get wrong about the tools: a tool that keeps showing up here needs a better description or message.
  const errors = count(run.results.flatMap((r) => r.calls.filter((c) => c.isError).map((c) => `${c.tool}: ${(c.error ?? '').replace(/\s+/g, ' ').slice(0, 140)}`)));
  lines.push('', '## Tool errors', '');
  if (errors.length) lines.push('| Times | Tool and message |', '| --- | --- |', ...errors.slice(0, 30).map(([text, n]) => `| ${n} | ${cell(text)} |`));
  else lines.push('None.');
  return `${lines.join('\n')}\n`;
}

/** Two runs side by side, on the tasks both have. */
export function compare(a: Run, b: Run): string {
  const [ta, tb] = [byTask(a.results), byTask(b.results)];
  const both = [...ta.keys()].filter((t) => tb.has(t));
  if (!both.length) return 'The runs have no task in common.\n';
  const lines = [`${a.model} (${a.started}) → ${b.model} (${b.started})`, ''];
  const diffs: number[] = [];
  for (const task of both) {
    const [x, y] = [passRate(ta.get(task)!), passRate(tb.get(task)!)];
    diffs.push(y - x);
    if (x !== y) lines.push(`${y > x ? '+' : '-'} ${task}: ${percent(x)} → ${percent(y)}`);
  }
  if (lines.length === 2) lines.push('No task changed.');
  const d = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((n, v) => n + (v - d) ** 2, 0) / Math.max(1, diffs.length - 1));
  const half = (1.96 * sd) / Math.sqrt(diffs.length);
  const pts = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}`;
  lines.push('', `Pass rate over ${both.length} tasks: ${pts(d)} points, 95% interval ${pts(d - half)} to ${pts(d + half)}${both.length > 1 && Math.abs(d) > half && d !== 0 ? '' : ' (not a clear change)'}.`);
  const only = [...ta.keys(), ...tb.keys()].filter((t) => !both.includes(t));
  if (only.length) lines.push(`Left out, in one run only: ${only.join(', ')}.`);
  return `${lines.join('\n')}\n`;
}

function count(items: string[]): [string, number][] {
  const n = new Map<string, number>();
  for (const i of items) n.set(i, (n.get(i) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]);
}

const cell = (s: string) => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
