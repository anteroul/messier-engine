// Runs one job in a playtest worker (worker.ts) and ends the worker: after its answer, when it takes too long (a script
// that never returns), or when the user stops the assistant.
import type { Project } from '../../engine';
import type { PlaytestJob, PlaytestReply, PlaytestRequest } from './protocol';

/** Longest a job may take: headless runs are faster than real time, but loading models and heavy scenes add up. */
const TIMEOUT_MS = 90_000;

export function playtest<T>(project: Project, job: PlaytestJob, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Stopped'));
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      settle();
    };
    const onAbort = () => finish(() => reject(new Error('Stopped')));
    const timer = setTimeout(
      () => finish(() => reject(new Error(`It didn't finish in ${TIMEOUT_MS / 1000} seconds, so it was ended. A script may be in an endless loop; else play for less time.`))),
      TIMEOUT_MS,
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (e: MessageEvent<PlaytestReply>) => {
      const reply = e.data;
      finish(() => (reply.ok ? resolve(reply.report as T) : reject(new Error(reply.error))));
    };
    worker.onerror = (e) => {
      e.preventDefault();
      finish(() => reject(new Error(e.message || "The playtest couldn't start")));
    };
    const bytes = project.encode();
    const request: PlaytestRequest = { project: bytes, base: new URL(import.meta.env.BASE_URL, location.href).href, job };
    worker.postMessage(request, [bytes.buffer]);
  });
}
