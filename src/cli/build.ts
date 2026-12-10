// `messier build` and the MCP server's build_game: the same game File → Build makes (one index.html with the runtime
// and the built scenes embedded), from a loaded project. The Node side supplies the runtime (messier-player.js).
import type { Project } from '../engine/project';
import type { ScriptLibrary } from '../engine/scripting';
import { gameHTML, gameTitle, hasCamera } from '../gamePage';
import { createZip } from '../zip';

export interface BuiltGame {
  title: string;
  /** The scenes it includes, in build order (the first one starts). */
  scenes: string[];
  /** index.html. */
  html: string;
  /** What may be wrong with the game: scripts that don't compile, scenes without a camera. */
  warnings: string[];
}

export function buildGame(project: Project, scripts: ScriptLibrary, runtime: string): BuiltGame {
  const scenes = project.buildScenes();
  if (!scenes.length) throw new Error('The build includes no scenes (see the build settings in project.json)');
  const title = gameTitle(project);
  const html = gameHTML(title, runtime, project.subset(scenes).encode());
  const warnings: string[] = [];
  const broken = scripts.scripts.filter((s) => s.compileError);
  if (broken.length) warnings.push(`${broken.map((s) => `${s.name}.ts`).join(', ')} ${broken.length > 1 ? "don't" : "doesn't"} compile`);
  const noCamera = scenes.filter((s) => !hasCamera(s.data.objects)).map((s) => s.name);
  if (noCamera.length) warnings.push(`${noCamera.join(', ')} ${noCamera.length > 1 ? 'have' : 'has'} no camera`);
  return { title, scenes: scenes.map((s) => s.name), html, warnings };
}

/** The game as a .zip holding index.html, as the editor downloads it. */
export function zipGame(game: BuiltGame): Promise<Uint8Array<ArrayBuffer>> {
  return createZip([{ name: 'index.html', data: game.html }]);
}

/** A file name for the game's title. */
export function gameFileName(title: string, extension: string): string {
  return `${title.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'Game'}${extension}`;
}
