// Browser/Node runtime for a compiled graph. The Wasm owns the scratch arena.
// Results are copied out because subsequent calls may grow memory or reuse it.
export async function createCPU(plan, bytes) {
  let wasm = (await WebAssembly.instantiate(bytes)).instance.exports;
  const failures = [
    null,
    'Bend tail recursion exceeded maxIterations (' + plan.maxIterations + ')',
    'Bend recursion exceeded maxDepth (' + plan.maxDepth + ')',
    'Bend recursion exceeded maxTasks (' + plan.maxTasks + ')'
  ];
  let last = {};
  return {
    async run(inputs) {
      if (!wasm) throw new Error('Wasm executor destroyed');
      const n = inputs[plan.inputs[0]].length;
      const size = n * wasm.slots.value * 4;
      if (size > 2 ** 31) throw new RangeError('Wasm graph requires more than 2 GiB');
      const { memory } = wasm;
      const pages = Math.ceil((size - memory.buffer.byteLength) / 65536);
      if (pages > 0) memory.grow(pages);
      const heap = new Uint32Array(memory.buffer);
      for (const [i, name] of plan.inputs.entries()) heap.set(inputs[name], n * i);
      let ptr;
      try {
        ptr = wasm.run(n);
      } catch (error) {
        const reason = failures[wasm.exhausted.value];
        if (reason) throw new RangeError(reason, { cause: error });
        throw error;
      }
      const output = new Uint32Array(memory.buffer, ptr, wasm.outputLength.value).slice();
      last = { dispatches: 0, uploadedBytes: 0, downloadedBytes: 0, peakBytes: memory.buffer.byteLength };
      return output;
    },
    finish(partials) {
      if (!wasm?.finish) throw new Error('Expected a reduction module');
      // The final partials always fit in the initial page of linear memory.
      new Uint32Array(wasm.memory.buffer).set(partials);
      const ptr = wasm.finish(partials.length);
      last = { peakBytes: wasm.memory.buffer.byteLength };
      return new Uint32Array(wasm.memory.buffer, ptr, 1).slice();
    },
    stats: () => ({ ...last }),
    destroy() { wasm = null; }
  };
}
