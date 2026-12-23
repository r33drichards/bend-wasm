import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makePlan, bindInputs } from '../src/plan.mjs';
import { createEngine } from '../src/engine.mjs';
import { generate } from '../src/codegen.mjs';
import { interpret, bendOracle } from '../src/reference.mjs';

const root = process.env.BEND_ROOT;
const repo = fileURLToPath(new URL('..', import.meta.url));
const arg = name => ({ op: 'var', name });
const functions = {
  f: { params: ['x'], recursion: 'none', body: { op: 'add', args: [arg('x'), {op: 'const', value: 7}] } },
  g: { params: ['x','y'], recursion: 'none', body: { op: 'mul', args: [arg('x'), arg('y')] } }
};
const graph = {
  inputs: ['x','y'],
  steps: [
    {id:'a', op:'map', inputs:['x'], fn:'f'},
    {id:'b', op:'map', inputs:['y'], fn:'f'},
    {id:'c', op:'map', inputs:['a','b'], fn:'g'},
    {id:'r', op:'reduce', inputs:['c'], combine:'xor'}
  ],
  output:'r'
};
const fixture = () => {
  const { plan, wasm, shaders } = generate({ functions }, { graph });
  return { plan, assets: { wasm: () => wasm, shaders: () => shaders } };
};

test('fuses a diamond and preserves shared producers', () => {
  const { plan } = fixture();
  assert.equal(plan.steps.length, 1);
  const mutable = structuredClone(graph);
  const snapshot = makePlan({ functions }, { graph: mutable });
  mutable.inputs.reverse();
  mutable.steps[0].inputs[0] = 'y';
  assert.deepEqual(snapshot.inputs, ['x','y']);
  assert.deepEqual(snapshot.sourceSteps[0].inputs, ['x']);
  const shared = structuredClone(graph);
  shared.steps[1].inputs = ['a'];
  shared.inputs = ['x'];
  const result = makePlan({ functions }, { graph: shared });
  assert.deepEqual(result.steps.map(s => s.id), ['a', 'r']);
  assert.equal(makePlan({functions}, {graph, optimize:false}).steps.length, 4);
});

test('rejects ill-formed graphs and malformed inputs before execution', () => {
  const { plan } = fixture();
  for (const [i, changes, error] of [
    [1, {id:'a'}, /duplicate/], [0, {inputs:['c']}, /forward/],
    [0, {id:'__proto__'}, /bad id/], [0, {fn:'g'}, /arity/],
    [0, {fn:'unknown'}, /missing/], [3, {combine:'sub'}, /combine/], [3, {combine:['add']}, /combine/],
    [3, {op:'zip'}, /unknown operation/], [0, {op:'filter'}, /terminal/], [2, {inputs:['a','a']}, /unused step/]
  ]) {
    const bad = structuredClone(graph);
    Object.assign(bad.steps[i], changes);
    assert.throws(() => makePlan({ functions }, {graph:bad}), error);
  }
  assert.throws(() => bindInputs(plan, {x: [], y: []}), /Uint32Array/);
  assert.throws(() => bindInputs(plan, {x: Uint32Array.of(1), y: new Uint32Array()}), /lengths/);
});

test('auto defers adapter creation, falls back, serializes and cleans up', async () => {
  const {plan, assets} = fixture();
  let requests = 0;
  const gpu = { async requestAdapter() { requests++; return null; } };
  const runtime = await createEngine(plan, assets, {gpu, threshold:2});
  const data = n => ({x: new Uint32Array(n).fill(n), y: new Uint32Array(n).fill(n+2)});
  assert.deepEqual(await runtime.process(data(1)), Uint32Array.of(80));
  assert.equal(requests, 0);
  const results = await Promise.all([2,3,0,9].map(n => runtime.process(data(n))));
  assert.deepEqual(results, [2,3,0,9].map(n => interpret(plan,data(n))));
  assert.equal(requests, 1);
  assert.match(runtime.stats().fallback, /adapter/);
  await assert.rejects(runtime.process({}), /Uint32Array/);
  const pending = runtime.process(data(99));
  await runtime.destroy();
  assert.deepEqual(await pending, interpret(plan,data(99)));
  await assert.rejects(runtime.process(data(1)), /destroyed/);
  await assert.rejects(createEngine(plan, assets, {gpu,device:'webgpu'}), /adapter/);
  await assert.rejects(createEngine(plan, assets, {device:'cuda'}), /Expected/);
});

function cli(dir, name, extra) {
  return spawnSync(process.execPath, [
    'bin/bend-wasm.mjs', 'build', 'examples/' + name + '.bend', '--target', 'browser',
    '--bend-root', path.resolve(root), '--emcc', 'unused', '--out', dir, ...extra
  ], { cwd:repo, encoding:'utf8' });
}

test('CLI outputs are independently loadable and editable without Node compiler imports', {skip:!root}, async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'bend-graph-'));
  t.after(() => fs.rmSync(parent, {recursive:true, force:true}));
  // Emulate the static server for the emitted ES modules in this test process.
  t.mock.method(globalThis, 'fetch', async url => {
    const file = fileURLToPath(url);
    assert.ok(file.startsWith(parent + path.sep));
    return new Response(fs.readFileSync(file));
  });
  for (const name of ['answer','map-reduce','filter-sum','filter','traversal','pipeline','bloom','countdown','fork','fib']) {
    await t.test(name, async () => {
      const dir = path.join(parent, name);
      const extra = name === 'answer' ? ['--entry','main'] : name === 'fib' ? ['--entry','fib'] :
        ['pipeline','bloom'].includes(name) ? ['--graph','examples/' + name + '.json'] : [];
      const result = cli(dir,name,extra);
      assert.equal(result.status, 0, result.stderr);
      const load = file => import(pathToFileURL(path.join(dir, file + '.mjs')));
      const read = file => fs.readFileSync(path.join(dir, file));
      const {createBend} = await load('app');
      const {compileBend} = await load('compile');
      const {default: oracle} = await load('cpu-oracle');
      const spec = JSON.parse(read('source.json'));
      const plan = JSON.parse(read('execution-plan.json'));
      const fresh = await compileBend(spec.source, spec);
      assert.deepEqual(JSON.parse(JSON.stringify(fresh.plan)), plan);
      assert.deepEqual(fresh.wasm, new Uint8Array(read('app.wasm')));
      for (const id of plan.shaders) assert.equal(fresh.shaders[id], read('kernels/' + id + '.wgsl').toString());
      const n = plan.binary ? 12 : plan.arrayInputs.length ? 256 : 257;
      const data = Object.fromEntries(plan.inputs.map((key,j) => [key,
        Uint32Array.from({length:n}, (_,i) => plan.binary ? i : key === 'widths' ? n : Math.imul(i+1+j, 0x8000ffff))
      ]));
      const expected = bendOracle(plan, data, oracle);
      assert.deepEqual(interpret(plan,data), expected);
      const devices = ['wasm'];
      if (navigator.gpu) {
        devices.push('webgpu');
        if (plan.steps.at(-1).op === 'reduce') devices.push('hybrid');
      }
      for (const device of devices) {
        const runtime = await createBend({ device });
        try {
          assert.deepEqual(await runtime.process(data), expected);
          assert.equal(runtime.stats().device, device);
          if (device === 'webgpu') assert.ok(runtime.stats().dispatches > 0);
          if (device === 'hybrid') {
            assert.equal(runtime.stats().partials, Math.ceil(n / 128));
            assert.equal(runtime.stats().downloadedBytes, Math.ceil(n / 128) * 4);
          }
          if (plan.broadcast) assert.deepEqual(await runtime.process(), Uint32Array.of(42));
          if (plan.binary) {
            await assert.rejects(runtime.process(Uint32Array.of(50)), /maxTasks/);
            assert.deepEqual(await runtime.process(data), expected);
          }
        } finally { await runtime.destroy(); }
      }
      if (name === 'map-reduce') {
        const zip = await compileBend('import Base\ndef kernel(a: U32, b: U32) -> U32:\n  U32.sub(a, b)\n');
        const zipApp = await zip.createBend({device:'wasm'});
        assert.deepEqual(await zipApp.process({x:Uint32Array.of(8), y:Uint32Array.of(3)}), Uint32Array.of(5));
        await zipApp.destroy();
        const edited = await compileBend('import Base\ndef kernel(x: U32) -> U32:\n  U32.add(x, 11)\n');
        edited.plan.inputs[0] = 'unrelated';
        edited.wasm.fill(0);
        const app = await edited.createBend({device:'wasm'});
        assert.deepEqual(await app.process(Uint32Array.of(0,0xffffffff)), Uint32Array.of(11,10));
        await app.destroy();
        await assert.rejects(compileBend('import a.bend as A'), /only supports/);
        await assert.rejects(compileBend('import Base\ndef kernel(x: U32) -> U32:\n  "string"'), /expected/);
        assert.match(cli(dir, name, extra).stderr, /already exists/);
      }
    });
  }
});

test('Wasm finishes GPU partials without reapplying the fused scalar map', async () => {
  const {plan, assets} = fixture();
  const {instance} = await WebAssembly.instantiate(assets.wasm());
  const { memory, finish } = instance.exports;
  assert.equal(plan.steps.length, 1);
  const data = new Uint32Array(memory.buffer);
  data.set([1, 4, 8, 16]);
  assert.equal(data[finish(4) / 4], 29);
  assert.equal(data[finish(0) / 4], 0);
  const nonReduction = makePlan({functions}, {entry:'f'});
  await assert.rejects(createEngine(nonReduction, assets, {device:'hybrid'}), /terminal reduction/);
});
