import { check, eq } from './harness';
import { Graphics, GraphicsError } from '@root/src/engine/graphics.ts';
import { Renderer } from '@root/src/engine/renderer.ts';
import { adapterName, isSoftwareAdapter } from '@root/src/engine/gpuAdapter.ts';

// What browsers report: Chrome's SwiftShader fallback, Mesa's software Vulkan, and real GPUs.
check('a fallback adapter is software', isSoftwareAdapter({ isFallbackAdapter: true }));
check('SwiftShader is software', isSoftwareAdapter({ vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: false }));
check('llvmpipe is software', isSoftwareAdapter({ vendor: 'mesa', device: 'llvmpipe (LLVM 19.1.7, 256 bits)' }));
check('lavapipe is software', isSoftwareAdapter({ description: 'lavapipe' }));
check('WARP is software', isSoftwareAdapter({ description: 'Microsoft Basic Render Driver' }));
check('an AMD GPU is not', !isSoftwareAdapter({ vendor: 'amd', architecture: 'rdna-2', isFallbackAdapter: false }));
check('an adapter that says nothing is not', !isSoftwareAdapter({}));
check('"warp" only as a word', !isSoftwareAdapter({ device: 'Warpspeed 9000' }));
eq('the name prefers the description', adapterName({ vendor: 'mesa', description: 'llvmpipe' }), 'llvmpipe');
eq('then the architecture', adapterName({ vendor: 'google', architecture: 'swiftshader' }), 'swiftshader');
eq('empty when nothing is said', adapterName({}), '');

// ---- the graphics path: what scripts read, and why there's none
{
  const g = new Graphics();
  eq('no renderer: no backend', [g.backend, g.gpu], ['none', '']);
  g._use('software', 'swiftshader');
  eq('the renderer sets it', [g.backend, g.gpu], ['software', 'swiftshader']);

  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const reason = async (gpu: unknown, secure?: boolean) => {
    Object.defineProperty(globalThis, 'navigator', { value: gpu ? { gpu } : {}, configurable: true });
    if (secure !== undefined) Object.defineProperty(globalThis, 'isSecureContext', { value: secure, configurable: true });
    try {
      await Renderer.create({} as HTMLCanvasElement);
      return 'created';
    } catch (err) {
      return err instanceof GraphicsError ? err.reason : `other: ${String(err)}`;
    } finally {
      Reflect.deleteProperty(globalThis, 'isSecureContext');
    }
  };
  eq('a browser without WebGPU', await reason(null), 'no-webgpu');
  eq('a page not served over HTTPS', await reason(null, false), 'insecure');
  eq('no adapter', await reason({ requestAdapter: async () => null }), 'no-adapter');
  eq('an adapter request that fails', await reason({ requestAdapter: async () => Promise.reject(new Error('x')) }), 'no-adapter');
  eq('no device', await reason({ requestAdapter: async () => ({ features: new Set(), requestDevice: async () => Promise.reject(new Error('lost')) }) }), 'no-device');
  if (real) Object.defineProperty(globalThis, 'navigator', real);
  else Reflect.deleteProperty(globalThis, 'navigator');
}
