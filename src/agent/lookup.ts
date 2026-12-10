// Shared by the tool modules: the error a model can fix, and finding an asset. Kept out of tools.ts, which lists every
// tool module's tools, so a module that needs these at run time doesn't import tools.ts (an import cycle).
import type { AgentHost, AssetInfo } from './tools';
import type { AssetKind } from '../engine/projectFolder';

/** A mistake the model can fix: reported to it as the tool's error. */
export class ToolError extends Error {}

export const fail = (message: string): never => {
  throw new ToolError(message);
};

/** An asset by id, path under assets/ (with or without its extension) or name. */
export function findAsset(host: AgentHost, key: string, kinds?: readonly AssetKind[]): AssetInfo {
  const k = key.trim().replace(/^assets\//, '');
  const all = host.assets().filter((a) => !kinds || kinds.includes(a.kind));
  const strip = (p: string) => p.replace(/\.[^./]+$/, '');
  const found =
    all.find((a) => a.id === k) ??
    all.find((a) => a.path === k) ??
    all.find((a) => a.path !== null && strip(a.path) === k) ??
    all.filter((a) => a.name === k).at(0);
  if (found) return found;
  const what = kinds ? kinds.join(' or ') : 'asset';
  const names = all.slice(0, 30).map((a) => a.path ?? a.name);
  return fail(`There's no ${what} "${key}". ${names.length ? `Available: ${names.join(', ')}${all.length > 30 ? ', …' : ''}` : `The project has no ${what} assets`}.`);
}
