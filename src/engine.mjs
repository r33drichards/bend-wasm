import { bindInputs } from './plan.mjs';
import { createCPU } from './cpu.mjs';
import { createGPU } from './gpu.mjs';
import { createFrontier } from './frontier.mjs';

// One instance owns its scratch buffers. Serialize callers, including teardown,
// so a second run cannot recycle a buffer still mapped by the previous call.
export async function createEngine(plan, assets, options = {}) {
  const { device = 'auto', threshold = 16384, gpu = globalThis.navigator?.gpu } = options;
  const hybrid = device === 'hybrid';
  if (!['auto', 'wasm', 'webgpu', 'hybrid'].includes(device)) throw new Error('Expected auto, wasm, webgpu or hybrid');
  if (hybrid && plan.steps.at(-1).op !== 'reduce') throw new Error('Hybrid requires a terminal reduction');
  if (!Number.isSafeInteger(threshold) || threshold < 0) throw new RangeError('Invalid threshold');
  let cpu, accelerator, owned, unavailable, closed = false, last = {};
  let queue = Promise.resolve();
  async function initGPU() {
    if (accelerator || unavailable) return;
    let adapter;
    try {
      adapter = await gpu?.requestAdapter();
      if (!adapter) throw new Error('No WebGPU adapter');
      owned = await adapter.requestDevice();
    } catch (e) {
      if (device !== 'auto') throw e;
      unavailable = e.message;
      return;
    }
    try {
      const prepare = plan.binary ? createFrontier : createGPU;
      // Hybrid leaves at most one workgroup's worth of partials for Wasm.
      accelerator = await prepare(plan, await assets.shaders(), owned, hybrid ? 128 : 1);
    } catch (e) {
      owned.destroy();
      throw e;
    }
  }
  if (device === 'wasm' || hybrid) cpu = await createCPU(plan, await assets.wasm());
  if (device === 'webgpu' || hybrid) await initGPU();
  async function execute(data) {
    const inputs = bindInputs(plan, data);
    const length = inputs[plan.inputs[0]].length;
    const preferGPU = hybrid || device === 'webgpu' || (device === 'auto' && length >= threshold);
    if (preferGPU) await initGPU();
    const useGPU = preferGPU && accelerator;
    const executor = useGPU || (cpu ??= await createCPU(plan, await assets.wasm()));
    const start = performance.now();
    const output = await executor.run(inputs);
    const result = hybrid ? cpu.finish(output) : output;
    last = {
      device: hybrid ? 'hybrid' : useGPU ? 'webgpu' : 'wasm', length, steps: plan.steps.length,
      fused: plan.sourceSteps.length - plan.steps.length,
      ...(unavailable && preferGPU ? { fallback: unavailable } : {}),
      ...executor.stats(),
      ...(hybrid ? { partials: output.length, wasmBytes: cpu.stats().peakBytes } : {}),
      elapsedMs: performance.now() - start
    };
    return result;
  }
  return {
    process(data) {
      if (closed) return Promise.reject(new Error('Bend instance destroyed'));
      const result = queue.then(() => execute(data));
      queue = result.catch(() => {});
      return result;
    },
    stats: () => ({ ...last }),
    async destroy() {
      if (closed) return queue;
      closed = true;
      await queue;
      cpu?.destroy();
      accelerator?.destroy();
      owned?.destroy();
    }
  };
}
