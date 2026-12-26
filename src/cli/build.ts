// `messier build` and the MCP server's build_game: the same game File → Build makes (one index.html with the runtime
// and the built scenes embedded), from a loaded project. The Node side supplies the runtime (messier-player.js, or
// messier-player-lite.js for a game without physics).
import type { Project } from '../engine/project';
import type { ScriptLibrary } from '../engine/scripting';
import { assetsUseKTX2, projectUsesPhysics, streamsSeparately } from '../engine/buildInfo';
import { compressProject, gameHTML, gameTitle, hasCamera, type BasisFiles } from '../gamePage';
import { compressTextures, type CompressionReport, type TextureEncoder } from '../textureCompression';
import { createZip } from '../zip';

export interface BuiltGame {
  title: string;
  /** The scenes it includes, in build order (the first one starts). */
  scenes: string[];
  /** index.html. */
  html: string;
  /** Whether the game includes physics (Rapier); without it the page is about 4.4 MB smaller. */
  physics: boolean;
  /** What Compress textures did, when it's on. */
  compression?: CompressionReport;
  /** A split build's files next to index.html (`data/…`); empty otherwise. */
  files: { name: string; data: Uint8Array<ArrayBuffer> }[];
  /** What may be wrong with the game: scripts that don't compile, scenes without a camera. */
  warnings: string[];
}

export async function buildGame(
  project: Project,
  scripts: ScriptLibrary,
  runtime: (physics: boolean) => Promise<string>,
  basis: () => Promise<BasisFiles>,
  encoder: () => Promise<TextureEncoder>,
): Promise<BuiltGame> {
  const scenes = project.buildScenes();
  if (!scenes.length) throw new Error('The build includes no scenes (see the build settings in project.json)');
  const title = gameTitle(project);
  const physics = projectUsesPhysics(project, scenes);
  const subset = project.subset(scenes);
  const mode = project.build.compressTextures === 'always' ? 'always' : 'smaller';
  const compression = project.build.compressTextures ? await compressTextures(subset, subset.scenes, await encoder(), undefined, mode) : undefined;
  const packed = subset.encodeSplit(project.build.split ? streamsSeparately : () => false);
  const html = gameHTML(title, await runtime(physics), await compressProject(packed.project), assetsUseKTX2(subset.assets) ? await basis() : undefined, project.build.reportUrl);
  const files = packed.files.map((f) => ({ name: f.path, data: f.bytes }));
  const warnings: string[] = [];
  const broken = scripts.scripts.filter((s) => s.compileError);
  if (broken.length) warnings.push(`${broken.map((s) => `${s.name}.ts`).join(', ')} ${broken.length > 1 ? "don't" : "doesn't"} compile`);
  const noCamera = scenes.filter((s) => !hasCamera(s.data.objects)).map((s) => s.name);
  if (noCamera.length) warnings.push(`${noCamera.join(', ')} ${noCamera.length > 1 ? 'have' : 'has'} no camera`);
  const failed = compression?.skipped.filter((s) => s.warn) ?? [];
  if (failed.length) warnings.push(`textures left uncompressed: ${failed.map((s) => `${s.name} (${s.reason})`).join(', ')}`);
  return { title, scenes: scenes.map((s) => s.name), html, physics, files, ...(compression ? { compression } : {}), warnings };
}

/** The game as a .zip holding index.html, as the editor downloads it. */
export function zipGame(game: BuiltGame): Promise<Uint8Array<ArrayBuffer>> {
  return createZip([{ name: 'index.html', data: game.html }, ...game.files]);
}

/** A file name for the game's title. */
export function gameFileName(title: string, extension: string): string {
  return `${title.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'Game'}${extension}`;
}
