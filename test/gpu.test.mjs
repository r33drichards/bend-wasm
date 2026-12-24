import test from 'node:test';
import assert from 'node:assert/strict';
import { createGPU } from '../src/gpu.mjs';
import { compileWGSL } from '../src/wgsl.mjs';
import { makePlan, bindInputs, identities } from '../src/plan.mjs';
import { interpret } from '../src/reference.mjs';

const variable = name => ({ op: 'var', name });
const num = value => ({ op: 'const', value });
const op = (op, ...args) => ({ op, args });
const call = (name, ...args) => ({ op: 'call', name, args });
const x = variable('x'), y = variable('y');
const functions = {
  keep: { params: ['x'], recursion: 'none', body: op('and', x, num(0x80000000)) },
  zip: { params: ['x', 'y'], recursion: 'none', body: op('xor', x, op('mul', y, num(0x71234567))) },
  mix: {
    params: ['x'], recursion: 'none',
    body: { op: 'let', name: 'z', value: op('add', x, op('add', num(0xffffffff), num(1))),
      body: call('zip', x, op('shr', variable('z'), num(3))) }
  },
  loop: {
    params: ['x', 'y'], recursion: 'tail',
    body: { op: 'if', cond: op('eq', x, num(0)), then: y,
      else: call('loop', op('sub', x, num(1)), op('add', y, x)) }
  }
};
const planFor = (inputs, steps) => makePlan({ functions }, { graph: { inputs, steps, output: steps.at(-1).id } });
const collective = (op, combine) => planFor(['x', 'y'], [
  { op: 'map', id: 'a', inputs: ['x', 'y'], fn: 'zip' },
  { op: 'map', id: 'b', inputs: ['a'], fn: 'mix' },
  { op, id: 'c', inputs: ['b'], combine }
]);
const random = (n, seed) => Uint32Array.from({ length: n }, () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0));

test('WGSL applies fused map only at the first level and omits unrelated functions', () => {
  const shaders = compileWGSL(collective('scan', 'add'));
  assert.deepEqual(Object.keys(shaders), ['k0', 'k0_fold', 'k0_carry']);
  assert.match(shaders.k0, /bend_f\d+\(src0\[idx\], src1\[idx\]\)/);
  assert.doesNotMatch(shaders.k0, /bend_error/);
  assert.doesNotMatch(shaders.k0_fold, /bend_f/);
  assert.match(shaders.k0_carry, /src0\[group - 1u\]/);
});

test('WGSL handles bounded recursive calls with parallel assignment', () => {
  const graph = planFor(['x', 'y'], [{ op: 'map', id: 'out', inputs: ['x', 'y'], fn: 'loop' }]);
  const shader = compileWGSL(graph).k0;
  assert.match(shader, /atomicStore\(&bend_error, 1u\)/);
  assert.match(shader, /let v\d+ = \(arg1 \+ arg0\);[\s\S]+arg0 = v\d+;/);
});

test('WGSL filters normalize nonzero predicates before the inclusive scan', () => {
  const graph = planFor(['x'], [{ op: 'filter', id: 'out', inputs: ['x'], fn: 'keep' }]);
  const shaders = compileWGSL(graph);
  assert.match(shaders.k0, /select\(0u, 1u, bend_f\d+\(src0\[idx\]\) != 0u\)/);
  assert.doesNotMatch(shaders.k0_fold, /select/);
  assert.match(shaders.k0_compact, /dst\[previous\] = src0\[idx\]/);
});

// Optional integration with any injected Node WebGPU implementation.
test('WebGPU graph conformance', { skip: !globalThis.navigator?.gpu }, async t => {
  const adapter = await navigator.gpu.requestAdapter();
  assert.ok(adapter);
  const device = await adapter.requestDevice();
  t.after(() => device.destroy());
  async function withGPU(plan, f) {
    const gpu = await createGPU(plan, compileWGSL(plan), device);
    try { await f(gpu); }
    finally { gpu.destroy(); }
    await assert.rejects(gpu.run({}), /destroyed/);
  }

  for (const kind of ['reduce', 'scan']) for (const combine of Object.keys(identities)) {
    await t.test(kind + ' ' + combine + ' over a fused zip and map', async () => {
      const plan = collective(kind, combine);
      await withGPU(plan, async gpu => {
        for (const n of [0, 1, 127, 128, 129, 16385]) {
          const data = { x: random(n, 90), y: random(n, 101) };
          assert.deepEqual(await gpu.run(data), interpret(plan, data));
          const stats = gpu.stats();
          assert.equal(stats.uploadedBytes, n * 8);
          assert.equal(stats.downloadedBytes, !n ? 0 : kind === 'reduce' ? 4 : n * 4);
          if (n === 16385) assert.equal(stats.dispatches, kind === 'reduce' ? 3 : 5);
        }
      });
    });
  }

  await t.test('read-after-write, repeated input, scatter collisions, bounds, buffer reuse', async () => {
    const plan = planFor(['x', 'y'], [
      { op: 'scatter', id: 'a', inputs: ['x', 'y'] },
      { op: 'map', id: 'b', inputs: ['a', 'a'], fn: 'zip' },
      { op: 'gather', id: 'out', inputs: ['b', 'y'] }
    ]);
    await withGPU(plan, async gpu => {
      for (const data of [
        { x: Uint32Array.of(1,2,8,4), y: Uint32Array.of(0,0,3,4) },
        { x: Uint32Array.of(4,0,0,0), y: Uint32Array.of(0,1,2,3) }
      ]) assert.deepEqual(await gpu.run(data), interpret(plan, data));
      assert.equal(gpu.stats().allocations, 0);
      assert.equal(gpu.stats().dispatches, 3);
    });
  });

  await t.test('bounded loops report overflow and recover', async () => {
    const plan = planFor(['x', 'y'], [{ op: 'map', id: 'out', inputs: ['x', 'y'], fn: 'loop' }]);
    plan.maxIterations = 4;
    await withGPU(plan, async gpu => {
      const data = bindInputs(plan, { x: Uint32Array.of(0,4,5), y: Uint32Array.of(0,0,0) });
      await assert.rejects(gpu.run(data), /maxIterations/);
      data.x[2] = 1;
      assert.deepEqual(await gpu.run(data), interpret(plan, data));
    });
  });

  await t.test('stable filter preserves order and downloads only retained items plus the count', async () => {
    const plan = planFor(['x'], [{ op: 'filter', id: 'out', inputs: ['x'], fn: 'keep' }]);
    await withGPU(plan, async gpu => {
      for (const n of [0, 1, 127, 128, 129, 16385]) {
        const batch = random(n, 123);
        for (const x of [batch, batch.map(v => v | 0x80000000), batch.map(v => v >>> 1)]) {
          const expected = x.filter(v => v >= 0x80000000);
          assert.deepEqual(await gpu.run({ x }), expected);
          const stats = gpu.stats();
          assert.equal(stats.downloadedBytes, n ? 4 + expected.byteLength : 0);
          if (x !== batch) assert.equal(stats.allocations, 0);
          if (n === 16385) assert.equal(stats.dispatches, 6);
        }
      }
    });
  });
});
