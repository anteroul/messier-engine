// The page a build exports: one self-contained index.html with the game runtime (messier-player.js, or
// messier-player-lite.js for games without physics, see scripts/player-plugin.mjs) inlined and the project's built
// scenes, scripts and assets embedded as a .messier file, deflated (compressProject) and in base64. It opens straight
// from the file system. Shared by the editor's Build dialog and `messier build`; no DOM.
import type { Project } from './engine/project';

/** The game's title: the build title, or the project name. */
export function gameTitle(project: Project): string {
  return project.build.title.trim() || project.name;
}

/**
 * The project as the page embeds it: deflated (raw DEFLATE, which every browser with WebGPU inflates natively), or as
 * it is where the platform can't compress or it wouldn't help.
 */
export async function compressProject(bytes: Uint8Array<ArrayBuffer>): Promise<{ bytes: Uint8Array<ArrayBuffer>; encoding: 'deflate-raw' | null }> {
  if (typeof CompressionStream === 'undefined') return { bytes, encoding: null };
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const out = new Uint8Array(await new Response(stream).arrayBuffer());
    return out.byteLength < bytes.byteLength ? { bytes: out, encoding: 'deflate-raw' } : { bytes, encoding: null };
  } catch {
    return { bytes, encoding: null }; // 'deflate-raw' is missing in some older platforms
  }
}

/**
 * The exported page. `runtime` is a classic script; `project` an encoded .messier project, as compressProject() gives
 * it (its encoding goes on the data element, for the player to undo).
 */
export function gameHTML(title: string, runtime: string, project: { bytes: Uint8Array; encoding: 'deflate-raw' | null }): string {
  // Inline scripts end at the first `</script`, wherever it is. In JS source, `<\/` means the same as `</`.
  const script = runtime.replace(/<\/(script)/gi, '<\\/$1');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="generator" content="Messier Engine" />
<title>${escapeHTML(title)}</title>
<style>
html, body { margin: 0; height: 100%; overflow: hidden; background: #000; color: #dcdfe1; font: 15px/1.6 system-ui, sans-serif; }
canvas { display: block; width: 100vw; height: 100vh; outline: none; touch-action: none; }
#error { position: fixed; inset: 0; display: grid; place-content: center; padding: 24px; text-align: center; white-space: pre-line; }
#error[hidden] { display: none; }
#loading { position: fixed; left: 50%; top: 50%; width: min(320px, 60vw); height: 6px; transform: translate(-50%, -50%); border-radius: 3px; background: #ffffff26; overflow: hidden; }
#loading[hidden] { display: none; }
#loading > div { width: 0; height: 100%; background: #22d3ee; transition: width 0.15s; }
#notice { position: fixed; left: 50%; top: 12px; transform: translateX(-50%); width: max-content; max-width: calc(100vw - 32px); box-sizing: border-box; display: flex; gap: 12px; align-items: start; padding: 10px 14px; border-radius: 8px; background: #1c1f22e6; font-size: 14px; }
#notice[hidden] { display: none; }
#notice button { flex: none; border: 0; background: none; color: inherit; font: inherit; font-size: 18px; line-height: 1; cursor: pointer; }
</style>
</head>
<body>
<canvas id="game" tabindex="0"></canvas>
<div id="loading" role="progressbar" aria-label="Loading" hidden><div></div></div>
<div id="error" hidden></div>
<div id="notice" role="status" hidden><span></span><button type="button" aria-label="Close">×</button></div>
<script id="messier-project" type="application/octet-stream"${project.encoding ? ` data-encoding="${project.encoding}"` : ''}>${bytesToBase64(project.bytes)}</script>
<script>${script}</script>
</body>
</html>
`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

function escapeHTML(s: string): string {
  return s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** True if any object in the tree has a camera component. */
export function hasCamera(objects: unknown): boolean {
  if (!Array.isArray(objects)) return false;
  return objects.some((o) => o && typeof o === 'object' && ('camera' in o || hasCamera((o as { children?: unknown }).children)));
}
