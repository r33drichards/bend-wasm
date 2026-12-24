import assert from 'node:assert/strict';
import test from 'node:test';
import { compileWasm } from '../src/wasm.mjs';
import { createCPU } from '../src/cpu.mjs';

const v = name => ({ op: 'var', name });
const c = value => ({ op: 'const', value });
const expr = (op, ...args) => ({ op, args });
const call = (name, ...args) => ({ op: 'call', name, args });
const x = v('x'), y = v('y');
const input = { x: Uint32Array.of(0, 1, 2, 0xffffffff, 0x80000000, 0xdeadbeef),
  y: Uint32Array.of(0, 31, 32, 0x80000000, 1, 0) };

async function cpu(steps, functions = {}, inputs = ['x', 'y'], limits = {}) {
  const plan = { version: 1, inputs, functions, steps, output: steps.at(-1).id,
    maxIterations: 4096, maxDepth: 64, maxTasks: 1048576, ...limits };
  const bytes = compileWasm(plan);
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), []);
  return createCPU(plan, bytes);
}

const zip = { op: 'map', fn: 'f', inputs: ['x', 'y'], id: 'z' };

test('Wasm U32 operations preserve unsigned semantics and edge cases', async () => {
  for (const [op, fn] of Object.entries({
    add: (a, b) => a + b, sub: (a, b) => a - b, mul: Math.imul,
    div: (a, b) => b === 0 ? 0 : Math.floor(a / b), mod: (a, b) => b === 0 ? a : a % b,
    and: (a, b) => a & b, or: (a, b) => a | b, xor: (a, b) => a ^ b,
    shl: (a, b) => b >= 32 ? 0 : a << b, shr: (a, b) => b >= 32 ? 0 : a >>> b,
    eq: (a, b) => a === b, ne: (a, b) => a !== b, lt: (a, b) => a < b,
    gt: (a, b) => a > b, le: (a, b) => a <= b, ge: (a, b) => a >= b
  })) {
    const executor = await cpu([zip], { f: { params: ['x', 'y'], body: expr(op, x, y) } });
    assert.deepEqual(await executor.run(input), input.x.map((a, i) => fn(a, input.y[i])), op);
  }
});

test('Wasm gather and scatter honor bounds, duplicate indices, and buffer reuse', async () => {
  const executor = await cpu([
    { id: 's', op: 'scatter', inputs: ['x', 'y'] },
    { id: 'g', op: 'gather', inputs: ['s', 'y'] }
  ]);
  const actual = await executor.run({ x: Uint32Array.of(3, 4, 8, 16), y: Uint32Array.of(1, 1, 4, -1) });
  assert.deepEqual(actual, Uint32Array.of(7, 7, 0, 0));
  const next = await executor.run({ x: Uint32Array.of(8, 1, 2, 4), y: Uint32Array.of(1, 2, 3, 0) });
  assert.deepEqual(next, Uint32Array.of(8, 1, 2, 4));
  assert.deepEqual(actual, Uint32Array.of(7, 7, 0, 0));
  assert.deepEqual(await executor.run({ x: new Uint32Array(), y: new Uint32Array() }), new Uint32Array());
});

test('Wasm fused scan and reduce honor identities and vector liveness', async () => {
  const f = { params: ['x', 'y'], body: expr('add', x, y) };
  for (const [combine, identity] of Object.entries({ add: 0, mul: 1, and: 0xffffffff, xor: 0, or: 0 })) {
    const executor = await cpu([{ ...zip, op: 'reduce', combine }], { f });
    assert.deepEqual(await executor.run({ x: new Uint32Array(), y: new Uint32Array() }),
      Uint32Array.of(identity));
  }
  const executor = await cpu([
    { ...zip, op: 'scan', combine: 'add' },
    { ...zip, inputs: ['z', 'z'], id: 'a' },
    { ...zip, inputs: ['z', 'a'], id: 'b' },
    { op: 'reduce', combine: 'xor', inputs: ['b'], id: 'r' }
  ], { f });
  const big = new Uint32Array(70000).fill(1);
  const expected = big.reduce((s, _, i) => s ^ (6 * (i + 1)), 0);
  assert.deepEqual(await executor.run({ x: big, y: big }), Uint32Array.of(expected));
  // Two slots suffice despite six distinct input and step identifiers.
  assert.equal(executor.stats().peakBytes, Math.ceil(2 * big.byteLength / 65536) * 65536);
  executor.destroy();
  await assert.rejects(executor.run(input), /destroyed/);
});

test('Wasm filter compacts stably and resets the output length on every call', async () => {
  const executor = await cpu([
    { op: 'scan', inputs: ['x'], id: 'scanned', combine: 'xor' },
    { op: 'filter', inputs: ['scanned'], id: 'kept', fn: 'keep' }
  ], { keep: { params: ['x'], body: expr('and', x, c(0x80000000)) } }, ['x']);
  const run = (...items) => executor.run({ x: Uint32Array.from(items) });
  const first = await run(1, 0x80000000, 2, 0, 0x80000000, 0xffffffff);
  assert.deepEqual(first, Uint32Array.of(0x80000001, 0x80000003, 0x80000003, 0xfffffffc));
  assert.deepEqual(await run(0xffffffff, 2), Uint32Array.of(0xffffffff, 0xfffffffd));
  assert.deepEqual(await run(0, 1, 2, 3), new Uint32Array());
  assert.deepEqual(await run(), new Uint32Array());
  assert.equal(first[0], 0x80000001);
});

test('Wasm recursion loops assign arguments simultaneously, reset fuel and trap on excess', async () => {
  const body = {
    op: 'if', cond: expr('eq', v('n'), c(0)), then: x,
    else: { op: 'let', name: 'n', value: expr('sub', v('n'), c(1)),
      body: call('swap', y, x, v('n')) }
  };
  const executor = await cpu([zip], {
    f: { params: ['x', 'y'], body: call('swap', x, c(0x80000000), y) },
    swap: { params: ['x', 'y', 'n'], recursion: 'tail', body }
  });
  const run = (...counts) => executor.run({ x: new Uint32Array(counts.length).fill(0xffffffff),
    y: Uint32Array.from(counts) });
  assert.deepEqual(await run(0, 4095, 4096), Uint32Array.of(-1, 0x80000000, -1));
  await assert.rejects(run(4097), /maxIterations/);
  assert.deepEqual(await run(1), Uint32Array.of(0x80000000));
});

test('Wasm binary recursion bounds count all lanes and reset between runs', async () => {
  const fib = { params: ['x'], recursion: 'binary', body: {
    op: 'if', cond: expr('lt', x, c(2)), then: x, else: expr('add',
      call('fib', expr('sub', x, c(1))), call('fib', expr('sub', x, c(2))))
  } };
  const executor = await cpu([{ ...zip, inputs: ['x'], fn: 'fib' }], { fib }, ['x'],
    { maxDepth: 5, maxTasks: 15 });
  assert.deepEqual(await executor.run({ x: Uint32Array.of(5) }), Uint32Array.of(5));
  await assert.rejects(executor.run({ x: Uint32Array.of(5, 0) }), /maxTasks/);
  await assert.rejects(executor.run({ x: Uint32Array.of(6) }), /maxDepth/);
  assert.deepEqual(await executor.run({ x: Uint32Array.of(5) }), Uint32Array.of(5));
});

test('standalone Wasm hosts can share functions across entries and recover after a limit', async () => {
  const { graphModule, assemble, i32 } = await import('bend-wasm/wasm');
  const plan = {
    inputs: ['x'], output: 'out', maxIterations: 2,
    steps: [{op: 'map', fn: 'count', inputs: ['x'], id: 'out'}],
    functions: {count: {params: ['x'], recursion: 'tail', body: {
      op: 'if', cond: x, then: call('count', expr('sub', x, c(1))), else: c(7)
    }}}
  };
  const stage = {name: 'sum', inputs: ['x'], output: 'total',
    steps: [{id: 'total', op: 'reduce', inputs: ['x'], combine: 'add'}]};
  const mod = graphModule(plan, {recover: true, stages: [stage]});
  const bytes = assemble({...mod, minPages: 1, maxPages: 1, exports: [
    ['run', 0, mod.runIndex], ['sum', 0, mod.stageIndices.get('sum')],
    ['memory', 2, 0], ['status', 3, i32.EXHAUSTED]
  ]});
  const { instance: { exports: api } } = await WebAssembly.instantiate(bytes);
  const words = new Uint32Array(api.memory.buffer);
  words[0] = 10;
  api.run(1);
  assert.equal(api.status.value, 1);
  words.set([1, 2]);
  assert.equal(words[api.run(2) / 4], 7);
  assert.equal(api.status.value, 0);
  assert.equal(words[api.sum(2) / 4], 14);
});
