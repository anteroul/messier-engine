// Plays a copy of the project headlessly, or checks it, for the editor's assistant: the same code as `messier run` and
// `messier check`. It runs in a worker, because a run takes over the engine's singletons (input, time, save data,
// the scene manager), which belong to the editor on its page; because a script that never returns would hang the
// editor (the client ends the worker instead); and because scripts here can't reach the page or its localStorage, where
// the AI providers' keys are.
import { MemoryFolder, Project, ProjectResources, ScriptAsset, ScriptLibrary, writeProjectFolder } from '../../engine';
import { checkProject } from '../../cli/check';
import { runScene } from '../../cli/run';
import { useServedTranscoder } from '../../textureTranscoderHost';
import type { PlaytestReply, PlaytestRequest } from './protocol';

// Typed by hand: the project's `lib` is the page's, not a worker's.
const scope = self as unknown as { onmessage: ((e: MessageEvent<PlaytestRequest>) => void) | null; postMessage(reply: PlaytestReply): void };

async function work({ project: bytes, job, base }: PlaytestRequest): Promise<PlaytestReply> {
  useServedTranscoder(base);
  const project = Project.decode(bytes);
  if (job.kind === 'check') {
    const folder = new MemoryFolder();
    await writeProjectFolder(folder, project);
    return { ok: true, report: await checkProject(folder) };
  }
  const entry = project.getScene(job.sceneId);
  if (!entry) return { ok: false, error: 'The scene is not in the project' };
  const scripts = new ScriptLibrary();
  for (const { name, source } of project.scripts) scripts.add(new ScriptAsset(name, source));
  scripts.compileAll();
  const { report } = await runScene({ resources: new ProjectResources(project), scripts, buildScenes: () => project.buildScenes() }, entry, job.options);
  return { ok: true, report };
}

scope.onmessage = (e) => {
  work(e.data)
    .catch((err): PlaytestReply => ({ ok: false, error: (err as Error)?.message ?? String(err) }))
    .then((reply) => scope.postMessage(reply));
};
