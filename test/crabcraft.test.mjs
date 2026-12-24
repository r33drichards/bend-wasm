import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileReactor, MAX_ITEMS } from '../src/crab-reactor.mjs';
import { crabSchema } from '../src/crab-schema.mjs';
import { makePlan } from '../src/plan.mjs';

// Compare complete wire payloads, including exact byte lengths and status.
const word = n => n < 128 ? [n] : [128 + n % 128, ...word(Math.floor(n / 128))];
const list = xs => [...word(xs.length), ...xs.flatMap(word)];
const failure = message => [1, ...list([...Buffer.from(message)])];

function guest(wasm, schema) {
  const module = new WebAssembly.Module(wasm);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const api = new WebAssembly.Instance(module).exports;
  assert.deepEqual(Object.keys(api).sort(), ['crab_alloc', 'crab_invoke', 'crab_schema', 'memory']);
  const memory = Buffer.from(api.memory.buffer);
  function read(ptr) {
    const size = memory.readUInt32LE(ptr);
    assert.ok(ptr + 4 + size <= memory.length);
    return memory.subarray(ptr + 4, ptr + 4 + size);
  }
  assert.equal(read(api.crab_schema()).toString(), schema);
  function put(bytes) {
    if (!bytes.length) return [0, 0];
    const ptr = api.crab_alloc(bytes.length);
    memory.set(bytes, ptr);
    return [ptr, bytes.length];
  }
  function invoke(addr, bytes = []) {
    return read(api.crab_invoke(...put(Buffer.from(addr)), ...put(bytes)));
  }
  return { ...api, put, read, invoke };
}

const run = 'crab:test/compute@0.1.0#run';
const processList = 'crab:test/compute@0.1.0#process';
const x = {op: 'var', name: 'x'};
const literal = value => ({ op: 'const', value });
function fixture({params = ['x'], body = x, recursion = 'none', ...limits} = {}) {
  const plan = makePlan({ functions: {kernel: {params, body, recursion}} });
  const api = crabSchema({name: 'test', mode: params.length ? 'scalar' : 'nullary',
    inputs: params.length ? plan.inputs : []});
  return guest(compileReactor({...plan, ...limits}, api), api.schema);
}

test('CrabCraft scalar and list calls preserve every bit and reuse bounded memory', () => {
  const g = fixture();
  const words = [0, 1, 127, 128, 65535, 0x80000000, 0xffffffff];
  for (const n of words) assert.deepEqual([...g.invoke(run, word(n))], [0, ...word(n)]);
  for (const xs of [[], words, Array(MAX_ITEMS).fill(0xffffffff), [1]]) {
    const data = list(xs);
    const result = g.invoke(processList, data);
    assert.deepEqual([...result], [0, ...data]);
    // The host may allocate the next frame before copying this result.
    g.put(Array(30000).fill(42));
    assert.deepEqual([...result], [0, ...data]);
  }
  const many = fixture({params: ['x', 'y', 'z', 'w'], body: {op: 'var', name: 'w'}});
  const column = list(Array(MAX_ITEMS).fill(0xffffffff));
  const batch = [...column, ...column, ...column, ...column];
  for (let i = 0; i < 4; ++i) assert.deepEqual([...many.invoke(processList, batch)], [0, ...column]);
  assert.deepEqual([...many.invoke(run, [1,2,3,4])], [0,4]);
  assert.deepEqual([...many.invoke(processList, [0,1,1,0,0])], failure('input lengths differ'));
});

test('CrabCraft rejects invalid frames and remains callable after allocator exhaustion', () => {
  const g = fixture();
  for (const frame of [[], [128], [255,255,255,255,16], [128,128,128,128,128,0]]) {
    assert.deepEqual([...g.invoke(run, frame)], failure('invalid or truncated u32 encoding'));
  }
  assert.deepEqual([...g.invoke(processList, [2,1])], failure('invalid or truncated u32 encoding'));
  assert.deepEqual([...g.invoke(run, [0,0])], failure('unexpected trailing bytes'));
  assert.deepEqual([...g.invoke(processList, word(MAX_ITEMS + 1))], failure('batch exceeds 4096 items'));
  for (const name of ['other', 'a'.repeat(65536)]) {
    assert.deepEqual([...g.invoke(name)], failure('unknown function: ' + name));
  }
  for (const [ptr, len] of [[0,1], [-1,3], [g.crab_schema(), 1]]) {
    assert.deepEqual([...g.read(g.crab_invoke(...g.put(Buffer.from(run)), ptr, len))],
      failure('invalid request buffer'));
  }
  assert.throws(() => g.crab_alloc(-1), WebAssembly.RuntimeError);
  assert.deepEqual([...g.invoke(run, [42])], [0,42]);
  const closed = fixture({params: [], body: literal(42)});
  assert.deepEqual([...closed.invoke(run, [0])], failure('unexpected trailing bytes'));
  assert.deepEqual([...closed.invoke(run)], [0,42]);
});

test('CrabCraft reports recursion limits as errors and resets fuel on the next invocation', () => {
  const child = {op: 'call', name: 'kernel', args: [{op: 'sub', args: [x, literal(1)]}]};
  for (const [recursion, limit] of [['tail', 'maxIterations'], ['binary', 'maxDepth'], ['binary', 'maxTasks']]) {
    const then = recursion === 'tail' ? child : {op: 'add', args: [child, child]};
    const body = {op: 'if', cond: x, then, else: literal(1)};
    const g = fixture({body, recursion, [limit]: 4});
    assert.deepEqual([...g.invoke(processList, [2,8,1])], failure('Bend recursion exceeded ' + limit));
    assert.deepEqual([...g.invoke(run, [1])], [0, recursion === 'tail' ? 1 : 2]);
  }
});

const root = process.env.BEND_ROOT;
const repo = fileURLToPath(new URL('..', import.meta.url));
test('CLI publishes a self-contained reactor with consistent schema and deployment URLs', {skip: !root}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bend-crab-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const out = path.join(dir, 'dist');
  const build = (...flags) => spawnSync(process.execPath, ['bin/bend-wasm.mjs', 'build',
    'examples/traversal.bend', '--target', 'crabcraft', '--bend-root', path.resolve(root),
    '--out', out, ...flags], {cwd: repo, encoding: 'utf8'});
  assert.match(build('--name', '../x').stderr, /kebab/);
  assert.match(build('--entry', 'kernel', '--graph', 'unused').stderr, /either/);
  assert.equal(fs.existsSync(out), false);
  const result = build('--name', 'build', '--base-url', 'https://example.org/test', '--no-fusion');
  assert.equal(result.status, 0, result.stderr);
  const read = name => fs.readFileSync(path.join(out, name));
  assert.equal(JSON.parse(read('build-info.json')).emcc, null);
  assert.match(read('build.yml').toString(), /schema: https:\/\/example.org\/test\/build.json/);
  assert.match(read('build.wit').toString(), /process: func\(x: list<u32>\) -> u32/);
  const g = guest(read('build.wasm'), read('build.json').toString());
  const addr = 'crab:build/compute@0.1.0#process';
  assert.deepEqual([...g.invoke(addr, list([1,2,3,4]))], [0,42]);
  assert.deepEqual([...g.invoke(addr, list([]))], [0,0]);
  assert.match(build().stderr, /already exists/);
});
