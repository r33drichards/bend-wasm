import { checked } from './gpu.mjs';

// Breadth-first expansion for a binary recursive map. A task occupies one
// slot in each of two buffers. Its continuation is the index of two adjacent
// child slots (zero for a leaf). The reverse sweep overwrites arguments with
// results, after their final use. Each dispatch is a global phase boundary.
export async function createFrontier(plan, shaders, device) {
  const pipeline = await checked(device, () => {
    const module = device.createShaderModule({ code: shaders.frontier });
    return device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  });
  const { maxTasks, maxDepth } = plan;
  const bytes = maxTasks * 4;
  if (bytes > Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) ||
      Math.ceil(maxTasks / 128) > device.limits.maxComputeWorkgroupsPerDimension) {
    throw new RangeError('Task queue exceeds WebGPU limits');
  }
  const U = GPUBufferUsage;
  const buffers = [];
  function allocate(size, usage) {
    const buffer = device.createBuffer({ size, usage });
    buffers.push(buffer);
    return buffer;
  }
  const { values, params, count, staging, group } = await checked(device, () => {
    const values = allocate(bytes, U.STORAGE | U.COPY_DST | U.COPY_SRC);
    const children = allocate(bytes, U.STORAGE);
    const params = allocate(16, U.UNIFORM | U.COPY_DST);
    const count = allocate(4, U.STORAGE | U.COPY_SRC | U.COPY_DST);
    const staging = allocate(bytes, U.COPY_DST | U.MAP_READ);
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [values, children, params, count].map((buffer, binding) => ({ binding, resource: { buffer } }))
    });
    return { values, params, count, staging, group };
  });
  let stats = {};
  async function read(encoder, source, size) {
    encoder.copyBufferToBuffer(source, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ, 0, size);
    stats.downloadedBytes += size;
    try { return new Uint32Array(staging.getMappedRange(0, size)).slice(); }
    finally { staging.unmap(); }
  }
  function dispatch(start, length, reverse) {
    device.queue.writeBuffer(params, 0, new Uint32Array([start, length, Number(reverse), maxTasks]));
    stats.uploadedBytes += 16;
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(length / 128));
    pass.end();
    stats.dispatches++;
    return encoder;
  }
  async function run(inputs) {
    const x = inputs[plan.inputs[0]];
    stats = { dispatches: 0, uploadedBytes: 0, downloadedBytes: 0, peakBytes: 3 * bytes + 20, tasks: x.length };
    if (!x.length) return new Uint32Array();
    if (x.length > maxTasks) throw new RangeError('Exceeded maxTasks');
    device.queue.writeBuffer(values, 0, x);
    device.queue.writeBuffer(count, 0, new Uint32Array([x.length]));
    stats.uploadedBytes += x.byteLength + 4;
    const levels = [];
    let start = 0;
    while (start < stats.tasks) {
      if (levels.length >= maxDepth) throw new RangeError('Exceeded maxDepth');
      const end = stats.tasks;
      levels.push([start, end - start]);
      // Only the queue length leaves the device during expansion.
      const [next] = await read(dispatch(start, end - start, false), count, 4);
      if (next < end) throw new Error('Invalid task counter');
      if (next > maxTasks) throw new RangeError('Exceeded maxTasks');
      stats.tasks = next;
      start = end;
    }
    levels.pop(); // The last frontier consists entirely of leaves.
    for (const [at, length] of levels.reverse()) {
      device.queue.submit([dispatch(at, length, true).finish()]);
    }
    return read(device.createCommandEncoder(), values, x.byteLength);
  }
  return {
    async run(inputs) {
      device.pushErrorScope('validation');
      try { return await run(inputs); }
      finally {
        const error = await device.popErrorScope();
        if (error) throw new Error(error.message);
      }
    },
    stats: () => ({ ...stats }),
    destroy: () => buffers.forEach(b => b.destroy())
  };
}
