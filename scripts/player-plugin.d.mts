import type { Plugin } from 'vite';

export const PLAYER_FILE: string;
export function playerPlugin(): Plugin;
export function bundlePlayer(root?: string, src?: string): Promise<string>;
