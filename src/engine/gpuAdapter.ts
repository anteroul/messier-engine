// Telling a software WebGPU adapter from a GPU. Browsers fall back to one when they can't use the GPU (Chrome on Linux
// without Vulkan gets SwiftShader), and everything then runs many times slower with nothing saying why.

/** What an adapter says about itself (`GPUAdapter.info`; `isFallbackAdapter` was on the adapter before it moved there). */
export interface AdapterDescription {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
  isFallbackAdapter?: boolean;
}

/** Software rasterizers that show up as adapters: Chrome's SwiftShader, Mesa's llvmpipe and lavapipe, Windows' WARP. */
const SOFTWARE = /swiftshader|llvmpipe|lavapipe|softpipe|microsoft basic render|\bwarp\b/i;

/** Whether an adapter draws on the CPU. */
export function isSoftwareAdapter(info: AdapterDescription): boolean {
  if (info.isFallbackAdapter) return true;
  return [info.vendor, info.architecture, info.device, info.description].some((s) => !!s && SOFTWARE.test(s));
}

/** What an adapter describes itself as, for messages ('' when it says nothing). */
export function adapterName(info: AdapterDescription): string {
  return [info.description || info.device, info.architecture, info.vendor].find((s) => !!s) ?? '';
}

/** Reads an adapter's description, wherever the browser keeps it. */
export function describeAdapter(adapter: GPUAdapter): AdapterDescription {
  const info: Partial<GPUAdapterInfo> = adapter.info ?? {};
  const legacy = (adapter as { isFallbackAdapter?: boolean }).isFallbackAdapter;
  return {
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
    isFallbackAdapter: info.isFallbackAdapter ?? legacy,
  };
}
