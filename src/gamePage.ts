// The page a build exports: one self-contained index.html with the game runtime (messier-player.js, or
// messier-player-lite.js for games without physics, see scripts/player-plugin.mjs) inlined and the project's built
// scenes, scripts and assets embedded as a .messier file, deflated (compressProject) and in base64. It opens straight
// from the file system. Shared by the editor's Build dialog and `messier build`; no DOM.
import { BROWSER_HINT } from './engine/graphics';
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

/** Basis Universal's transcoder, for games with KTX2 textures: basis_transcoder.js and .wasm, and its license. */
export interface BasisFiles {
  script: string;
  wasm: Uint8Array;
  license: string;
}

/**
 * The exported page. `runtime` is a classic script; `project` an encoded .messier project, as compressProject() gives
 * it (its encoding goes on the data element, for the player to undo). With `basis` (a project with KTX2 textures), the
 * transcoder is inlined too: its script defines `BASIS`, its WebAssembly is in base64. `reportUrl` is where the page
 * reports its graphics path (startupScript()).
 */
export function gameHTML(title: string, runtime: string, project: { bytes: Uint8Array; encoding: 'deflate-raw' | null }, basis?: BasisFiles, reportUrl?: string): string {
  // Inline scripts end at the first `</script`, wherever it is. In JS source, `<\/` means the same as `</`.
  const inline = (code: string) => code.replace(/<\/(script)/gi, '<\\/$1');
  const script = inline(runtime);
  const transcoder = basis
    ? `<script id="messier-basis" type="application/octet-stream">${bytesToBase64(basis.wasm)}</script>
<script>/*!\nMessier includes the Basis Universal transcoder (https://github.com/BinomialLLC/basis_universal) by Binomial LLC,\nused under the Apache License 2.0:\n\n${basis.license.trim().replaceAll('*/', '* /')}\n*/\n${inline(basis.script)}</script>
`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="generator" content="Messier Engine" />
<title>${escapeHTML(title)}</title>
<style>
html, body { margin: 0; height: 100%; overflow: hidden; background: #000; color: #dcdfe1; font: 15px/1.6 system-ui, sans-serif; }
/* 100dvh: the visible height. On phones 100vh reaches under the browser's toolbars, hiding the bottom of the screen. */
canvas { display: block; width: 100vw; height: 100vh; height: 100dvh; outline: none; touch-action: none; }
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
<script>${startupScript(reportUrl)}</script>
<script id="messier-project" type="application/octet-stream"${project.encoding ? ` data-encoding="${project.encoding}"` : ''}>${bytesToBase64(project.bytes)}</script>
${transcoder}<script>${script}</script>
</body>
</html>
`;
}

/**
 * Runs before the runtime, in plain old JavaScript: browsers without WebGPU are often too old to parse the runtime or to
 * inflate the project, and these are the ones to tell the player about, and to count. It shows the message and leaves
 * `messierReport(graphics, reason, gpu)` for the runtime (src/player.ts) to report the other outcomes with. A report is
 * a POST of JSON as text/plain, which needs no CORS set up on the server; without a `reportUrl` nothing is sent.
 */
function startupScript(reportUrl?: string): string {
  return `(function () {
  var url = ${JSON.stringify(reportUrl ?? '').replace(/</g, '\\u003c')};
  window.messierReport = function (graphics, reason, gpu) {
    if (!url || !window.fetch) return;
    var report = { game: document.title, graphics: graphics };
    if (reason) report.reason = reason;
    if (gpu) report.gpu = gpu;
    fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'omit', keepalive: true, body: JSON.stringify(report) }).catch(function () {});
  };
  if (navigator.gpu) return;
  var insecure = window.isSecureContext === false;
  var box = document.getElementById('error');
  var h = document.createElement('h2');
  var p = document.createElement('p');
  h.textContent = 'WebGPU unavailable';
  p.textContent = insecure
    ? 'Browsers only allow WebGPU on pages served over HTTPS (or from localhost).'
    : 'WebGPU is not available in this browser.\\n${BROWSER_HINT}';
  box.appendChild(h);
  box.appendChild(p);
  box.hidden = false;
  console.error(h.textContent + ': ' + p.textContent);
  window.messierReport('none', insecure ? 'insecure' : 'no-webgpu');
})();`;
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
