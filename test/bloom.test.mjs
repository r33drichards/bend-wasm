import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFrontend } from '../src/frontend.mjs';
import { entriesFor, makePlan } from '../src/plan.mjs';
import { interpret } from '../src/reference.mjs';
import { compileWasm } from '../src/wasm.mjs';
import { createCPU } from '../src/cpu.mjs';
import { compileWGSL } from '../src/wgsl.mjs';

// Independent representation. One Set of bit positions replaces the graph's
// two packed word arrays, collisions, gather and mask operations.
function probes(x) {
  const a = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  const y = x ^ 0x9e3779b9;
  const b = Math.imul(y ^ (y >>> 14), 0x846ca68b);
  return [(a ^ (a >>> 15)) >>> 0, (b ^ (b >>> 16)) >>> 0];
}
function expected(keys, queries, width) {
  const bits = new Set();
  for (const key of keys) for (const hash of probes(key)) bits.add(hash % (32 * width));
  return queries.map(key => Number(probes(key).every(hash => bits.has(hash % (32 * width)))));
}

const root = process.env.BEND_ROOT;
test('two-probe Bloom filter handles atomic OR collisions and duplicate keys', { skip: !root }, async () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../examples/bloom.json', import.meta.url)));
  const file = fileURLToPath(new URL('../examples/bloom.bend', import.meta.url));
  const ir = await compileFrontend(root, file, entriesFor(null, graph));
  const plan = makePlan(ir, { graph });
  assert.equal(Object.values(compileWGSL(plan)).filter(code => code.includes('atomicOr(')).length, 2);
  const cpu = await createCPU(plan, compileWasm(plan));
  try {
    async function check(keys, queries, width) {
      const inputs = { keys, queries, widths: new Uint32Array(keys.length).fill(width) };
      const reference = expected(keys, queries, width);
      assert.deepEqual(interpret(plan, inputs), reference);
      assert.deepEqual(await cpu.run(inputs), reference);
      return reference;
    }
    const keys = Uint32Array.of(0, -1, 0x80000000, 1, 1, 2, 3, 4);
    const reversed = keys.slice().reverse();
    // All inserts target exactly one word, with many distinct bits.
    assert.deepEqual(await check(keys, reversed, 1), new Uint32Array(keys.length).fill(1));
    // Reuse the arena with a different filter and check for stale bits.
    const misses = await check(new Uint32Array(keys.length), reversed, 1);
    assert.ok(misses.includes(0));
    for (const n of [0, 1, 129, 4096]) {
      const batch = Uint32Array.from({ length: n }, (_, i) => Math.imul(i + 1, 1664525));
      const queries = batch.map((x, i) => i % 2 === 0 ? x : ~x);
      const hits = await check(batch, queries, n);
      assert.ok(hits.every((hit, i) => i % 2 === 1 || hit === 1));
      if (n > 1) assert.ok(hits.includes(0));
    }
  } finally {
    cpu.destroy();
  }
});
