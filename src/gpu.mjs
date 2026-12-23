// Standalone browser module. Workgroup size and buffer order match wgsl.mjs.
const WIDTH = 128;
const units = { add: 0, mul: 1, and: 0xffffffff, or: 0, xor: 0 };

function check(condition, reason) {
  if (!condition) throw new Error('WebGPU: ' + reason);
}

// Pop scopes synchronously, before yielding control of a shared GPUDevice.
// Always observe asynchronous failures as well as synchronous validation.
export async function checked(device, fn) {
  const filters = ['validation', 'out-of-memory', 'internal'];
  for (const filter of filters) device.pushErrorScope(filter);
  let result;
  try { result = fn(); }
  catch (error) { result = Promise.reject(error); }
  const [outcome, ...scopes] = await Promise.allSettled([result, ...filters.map(() => device.popErrorScope())]);
  if (outcome.status === 'rejected') throw outcome.reason;
  for (const scope of scopes) {
    if (scope.status === 'rejected') throw scope.reason;
    if (scope.value) throw new Error('WebGPU: ' + scope.value.message);
  }
  return outcome.value;
}

export async function createGPU(plan, shaders, device, partialLimit = 1) {
  check(Number.isInteger(partialLimit) && partialLimit >= 1 && partialLimit <= WIDTH, 'invalid reduction cutoff');
  const limits = device.limits;
  check(limits.maxComputeWorkgroupSizeX >= WIDTH && limits.maxComputeInvocationsPerWorkgroup >= WIDTH,
    'requires 128 invocations per workgroup');
  const kernels = new Map(), cache = new Map();
  let needsStatus = false;
  await checked(device, () => Promise.all(Object.entries(shaders).map(async ([id, code]) => {
    // Generated WGSL declares this final binding only for stages that
    // transitively call a bounded loop. All other stages avoid its overhead.
    const status = code.includes('bend_error');
    needsStatus ||= status;
    if (!cache.has(code)) {
      const module = device.createShaderModule({ code, label: id });
      cache.set(code, device.createComputePipelineAsync({
        label: id, layout: 'auto', compute: { module, entryPoint: 'main' }
      }));
    }
    kernels.set(id, { pipeline: await cache.get(code), status });
  })));

  const lastUse = new Map();
  plan.steps.forEach((step, i) => step.inputs.forEach(name => lastUse.set(name, i)));
  const stats = () => ({
    kernels: cache.size, dispatches: 0, uploadedBytes: 0, downloadedBytes: 0, peakBytes: 0, allocations: 0
  });
  let metrics = stats(), closed = false, busy = false;
  const pool = new Set();
  let previousLength = -1;
  function clear() {
    for (const b of pool) b.destroy();
    pool.clear();
  }
  function execute(inputs, n) {
    const U = GPUBufferUsage;
    const free = new Map();
    // Buffers have exact sizes: WGSL arrayLength is the logical length.
    // Release after the final recorded read. Later dispatches on this queue
    // can safely reuse a slot, even within the same command buffer.
    function release(buffer) {
      const key = buffer.size + '/' + buffer.usage;
      if (!free.has(key)) free.set(key, []);
      free.get(key).push(buffer);
    }
    for (const b of pool) {
      metrics.peakBytes += b.size;
      release(b);
    }
    function acquire(count, usage = U.STORAGE | U.COPY_SRC | U.COPY_DST) {
      const size = count * 4;
      const reused = free.get(size + '/' + usage)?.pop();
      if (reused) return reused;
      check(size <= limits.maxBufferSize, 'buffer exceeds maxBufferSize');
      const b = device.createBuffer({ size, usage });
      metrics.peakBytes += size;
      metrics.allocations++;
      pool.add(b);
      return b;
    }
    const encoder = device.createCommandEncoder();
    const values = new Map();
    // Upload first. queue.writeBuffer would otherwise race a reused slot
    // whose earlier use is still pending submission.
    for (const name of plan.inputs) {
      if (!lastUse.has(name)) continue;
      const buffer = acquire(n);
      values.set(name, buffer);
      device.queue.writeBuffer(buffer, 0, inputs[name]);
      metrics.uploadedBytes += n * 4;
    }
    const status = needsStatus ? acquire(1) : null;
    if (status) encoder.clearBuffer(status);
    function dispatch(id, buffers, count) {
      const { pipeline, status: usesStatus } = kernels.get(id);
      if (usesStatus) buffers.push(status);
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } }))
      });
      const groups = Math.ceil(count / WIDTH);
      const x = Math.min(groups, limits.maxComputeWorkgroupsPerDimension);
      const y = Math.ceil(groups / x);
      check(y <= limits.maxComputeWorkgroupsPerDimension, 'dispatch exceeds two-dimensional grid limit');
      const pass = encoder.beginComputePass({ label: id });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(x, y);
      pass.end();
      metrics.dispatches++;
    }
    function reduce(id, fold, sources, count) {
      const blocks = Math.ceil(count / WIDTH);
      const partial = acquire(blocks);
      dispatch(id, [...sources, partial], count);
      if (blocks <= partialLimit) return partial;
      const result = reduce(fold, fold, [partial], blocks);
      release(partial);
      return result;
    }
    function scan(id, fold, carry, sources, count) {
      const blocks = Math.ceil(count / WIDTH);
      const result = acquire(count), totals = acquire(blocks);
      dispatch(id, [...sources, result, totals], count);
      if (blocks > 1) {
        const prefixes = scan(fold, fold, carry, [totals], blocks);
        dispatch(carry, [prefixes, result], count);
        release(prefixes);
      }
      release(totals);
      return result;
    }
    let ranks = null;
    plan.steps.forEach((step, i) => {
      const id = 'k' + i, fold = step.fn ? id + '_fold' : id;
      const sources = step.inputs.map(name => values.get(name));
      let result;
      if (step.op === 'reduce') result = reduce(id, fold, sources, n);
      else if (step.op === 'scan') result = scan(id, fold, id + '_carry', sources, n);
      else if (step.op === 'filter') {
        ranks = scan(id, fold, id + '_carry', sources, n);
        result = acquire(n);
        dispatch(id + '_compact', [...sources, ranks, result], n);
      } else {
        result = acquire(n);
        if (step.op === 'scatter') encoder.clearBuffer(result);
        dispatch(id, [...sources, result], n);
      }
      for (const name of new Set(step.inputs)) {
        if (lastUse.get(name) === i) {
          release(values.get(name));
          values.delete(name);
        }
      }
      values.set(step.id, result);
    });

    const output = values.get(plan.output);
    const count = output.size / 4;
    const readback = acquire(count + Number(needsStatus), U.MAP_READ | U.COPY_DST);
    async function read(commands, source, offset, length, flag) {
      const bytes = length * 4;
      const size = bytes + (flag ? 4 : 0);
      commands.copyBufferToBuffer(source, offset, readback, 0, bytes);
      if (flag) commands.copyBufferToBuffer(flag, 0, readback, bytes, 4);
      device.queue.submit([commands.finish()]);
      metrics.downloadedBytes += size;
      await readback.mapAsync(GPUMapMode.READ, 0, size);
      try {
        const data = new Uint32Array(readback.getMappedRange(0, size));
        if (flag && data[length]) throw new Error('Bend tail recursion exceeded maxIterations');
        return data.slice(0, length);
      } finally {
        readback.unmap();
      }
    }
    if (!ranks) return read(encoder, output, 0, count, status);
    // Filters are terminal. Read the last inclusive rank, then copy only
    // valid items. The staging buffer is reusable at every selectivity.
    return read(encoder, ranks, (n - 1) * 4, 1, status).then(([length]) => {
      check(length <= n, 'invalid filter length');
      if (!length) return new Uint32Array();
      return checked(device, () => read(device.createCommandEncoder(), output, 0, length, null));
    });
  }

  return {
    async run(inputs) {
      check(!closed, 'executor destroyed');
      check(!busy, 'overlapping calls');
      metrics = stats();
      const first = inputs[plan.inputs[0]];
      const n = first.length;
      check(n <= 0x3fffffff && n * 4 <= limits.maxStorageBufferBindingSize,
        'input exceeds storage buffer binding limit');
      if (n !== previousLength) {
        clear();
        previousLength = n;
      }
      if (plan.inputs.includes(plan.output)) return inputs[plan.output].slice();
      if (!n) {
        const result = plan.steps.find(step => step.id === plan.output);
        return new Uint32Array(result.op === 'reduce' ? [units[result.combine]] : 0);
      }
      busy = true;
      try {
        return await checked(device, () => execute(inputs, n));
      } catch (e) {
        clear();
        throw e;
      } finally {
        busy = false;
      }
    },
    stats: () => ({ ...metrics }),
    destroy() {
      closed = true;
      clear();
      cache.clear();
      kernels.clear();
    }
  };
}
