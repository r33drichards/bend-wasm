// Run with --import ./tools/dawn.mjs. Use a real adapter or explicitly select
// a software Vulkan ICD. The report identifies the adapter and transfer costs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { capabilities } from '../src/compiler.mjs';
import { compileBrowser } from '../src/browser.mjs';
import { createEngine } from '../src/engine.mjs';
import { interpret, bendOracle } from '../src/reference.mjs';

const { root, bend } = capabilities(process.env.BEND_ROOT, null);
const adapter = await navigator.gpu?.requestAdapter();
if (!adapter) throw new Error('No WebGPU adapter. See docs/browser.md for Dawn setup.');
const { vendor, architecture, device, description, isFallbackAdapter } = adapter.info;
const report = {
  bend, node: process.version, adapter: { vendor, architecture, device, description, isFallbackAdapter },
  timing: 'Single samples. Host elapsed time includes transfers and readback but excludes compilation, device setup and verification.',
  runs: []
};
const example = file => fileURLToPath(new URL('../examples/' + file, import.meta.url));

function inputs(plan, n) {
  const keys = Uint32Array.from({ length:n }, (_, i) => Math.imul(i + 1, 1664525));
  if (plan.inputs.includes('keys')) {
    return { keys, queries: keys.map((x,i) => i % 2 === 0 ? x : ~x), widths: new Uint32Array(n).fill(n) };
  }
  if (plan.binary) return Uint32Array.from({length:n}, (_, i) => i % 14);
  if (plan.inputs.length === 1) return keys;
  return { x: keys, y: keys.map(x => x ^ 0x55555555) };
}

async function verify(name, sizes) {
  const graph = fs.existsSync(example(name+'.json')) ? JSON.parse(fs.readFileSync(example(name+'.json'))) : undefined;
  const { plan, wasm, shaders, oracle } = await compileBrowser(root, example(name+'.bend'), {
    entry: name === 'fib' ? 'fib' : 'kernel', graph
  });
  const js = (await import('data:text/javascript;base64,' + Buffer.from(oracle).toString('base64'))).default;
  const assets = {wasm: () => wasm, shaders: () => shaders};
  const cpu = await createEngine(plan, assets, {device:'wasm'});
  const gpu = await createEngine(plan, assets, {device:'webgpu'});
  const hybrid = plan.steps.at(-1).op === 'reduce' ? await createEngine(plan, assets, {device:'hybrid'}) : null;
  try {
    for (const n of sizes) {
      const data = inputs(plan,n);
      const expected = await cpu.process(data);
      const actual = await gpu.process(data);
      assert.deepEqual(actual, expected);
      const run = { name, n, outputs: actual.length, comparisons: ['Wasm vs WebGPU'], wasm: cpu.stats(), webgpu: gpu.stats() };
      if (hybrid) {
        assert.deepEqual(await hybrid.process(data), expected);
        run.comparisons.push('Wasm vs WebGPU + Wasm');
        run.hybrid = hybrid.stats();
      }
      if (n <= 4096) {
        assert.deepEqual(expected, interpret(plan,data));
        assert.deepEqual(expected, bendOracle(plan,data,js));
        run.comparisons.push('Wasm vs unfused IR', 'Wasm vs Bend JS');
      }
      if (name === 'bloom') {
        const known = new Set(data.keys);
        const counts = {tp:0, tn:0, fp:0, fn:0};
        for (let i = 0; i < n; i++) {
          const correct = known.has(data.queries[i]) === Boolean(actual[i]);
          counts[(correct ? 't' : 'f') + (actual[i] ? 'p' : 'n')]++;
        }
        assert.equal(counts.fn, 0);
        run.membership = counts;
      }
      report.runs.push({...run, mismatches:0});
    }
  } finally {
    await cpu.destroy();
    await gpu.destroy();
    await hybrid?.destroy();
  }
}
try {
  for (const name of ['map-reduce','traversal','filter-sum','filter','pipeline','countdown']) {
    await verify(name, [1024, 65536]);
  }
  await verify('fork', [8, 64]);
  await verify('fib', [12, 129]);
  await verify('bloom', [1024, 1048576, 1048576]);
  console.log(JSON.stringify(report, null, 2));
} finally {
  delete navigator.gpu;
}
