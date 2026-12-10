import { check, eq } from './harness';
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
