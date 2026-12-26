// Which graphics path the game got, for scripts and for a built game's graphics report (src/gamePage.ts). No GPU.

/** `webgpu`: a GPU through WebGPU; `software`: WebGPU drawing on the CPU, many times slower. */
export type GraphicsBackend = 'webgpu' | 'software';

/**
 * Why there are no graphics: the browser has no WebGPU; the page isn't served over HTTPS, where browsers hide it; WebGPU
 * found no adapter; or the adapter gave no working device.
 */
export type GraphicsFailure = 'no-webgpu' | 'insecure' | 'no-adapter' | 'no-device';

/** Browsers with WebGPU, for the message a player without it gets. */
export const BROWSER_HINT = 'Use a recent Chromium-based browser (Chrome / Edge 113+), Safari 26+ or Firefox 141+.';

/** Thrown by `Renderer.create()` (and `Engine.create()`) when the browser can't draw the game. */
export class GraphicsError extends Error {
  constructor(
    readonly reason: GraphicsFailure,
    message: string,
  ) {
    super(message);
    this.name = 'GraphicsError';
  }
}

/** What the game draws with, readable from scripts. Set by the renderer. */
export class Graphics {
  private _backend: GraphicsBackend | 'none' = 'none';
  private _gpu = '';

  /** The path in use; `none` without a renderer (`messier run`). */
  get backend(): GraphicsBackend | 'none' {
    return this._backend;
  }

  /** What the GPU calls itself, as much as the browser tells ('' when it doesn't). */
  get gpu(): string {
    return this._gpu;
  }

  /** Called by the renderer. */
  _use(backend: GraphicsBackend, gpu: string): void {
    this._backend = backend;
    this._gpu = gpu;
  }
}

export const graphics = new Graphics();
