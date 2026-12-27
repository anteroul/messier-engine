// What the editor and its playtest worker (worker.ts) send each other: one request per worker, one answer back.
import type { CheckReport } from '../../cli/check';
import type { RunOptions, RunReport } from '../../cli/run';

export type PlaytestJob = { kind: 'run'; sceneId: string; options: RunOptions } | { kind: 'check' };

export interface PlaytestRequest {
  /** The project, packed (Project.encode()). */
  project: Uint8Array<ArrayBuffer>;
  /** The editor's own URL, for files served beside it. */
  base: string;
  job: PlaytestJob;
}

export type PlaytestReply = { ok: true; report: RunReport | CheckReport } | { ok: false; error: string };
