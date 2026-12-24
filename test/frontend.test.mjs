import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFrontend } from '../src/frontend.mjs';
import { makePlan } from '../src/plan.mjs';
import { interpret } from '../src/reference.mjs';

const root = process.env.BEND_ROOT;
const integration = { skip: !root };
const values = Uint32Array.of(0, 1, 2, 31, 32, 42, 0x80000000, 0xffffffff);
const example = name => fileURLToPath(new URL('../examples/' + name + '.bend', import.meta.url));
const oracle = async compiled => (await import('data:text/javascript;base64,' +
  Buffer.from(compiled.oracle).toString('base64'))).default;

function fixture(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bend-frontend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.bend');
  fs.writeFileSync(file, 'import Base\n' + source);
  return file;
}

test('simultaneous calls, unsigned comparisons, shift width, zero divisors and Bool matches', integration, async t => {
  const file = fixture(t, `
def branch(x: U32, b: Bool) -> U32:
  match b:
    case True{}:
      U32.not(x)
    case False{}:
      U32.inc(x)

def classify(+x: U32) -> U32:
  cv = Bool.to_u32(U32.is_eq(x, 0))
  branch(U32.xor(x, cv), U32.is_ge(x, 2147483648))

def shift(+x: U32) -> U32:
  U32.xor(U32.shln(1, U32.to_nat(x)), U32.shrn(2147483648, U32.to_nat(x)))

def kernel(+x: U32) -> U32:
  y z = classify!(x) shift(x)
  a = Bool.pick(U32, U32.is_ne(x, 42), y, z)
  U32.add(a, U32.add(U32.div(100, x), U32.mod(17, x)))
`);
  const compiled = await compileFrontend(root, file, ['kernel', 'classify', 'shift']);
  const js = await oracle(compiled);
  for (const entry of ['kernel', 'classify', 'shift']) {
    assert.deepEqual(interpret(makePlan(compiled, { entry }), values), values.map(x => js[entry](x)));
  }
});

test('classifies tail calls and binary forks and preserves checked Bend results', integration, async () => {
  for (const [file, entry, helper, kind, xs] of [
    ['countdown', 'kernel', 'spin', 'tail', values],
    ['fib', 'fib', 'fib', 'binary', Uint32Array.of(0, 1, 2, 3, 5, 8, 12)]
  ]) {
    const compiled = await compileFrontend(root, example(file), [entry]);
    const js = await oracle(compiled);
    assert.equal(compiled.functions[helper].recursion, kind);
    assert.deepEqual(compiled.functions[helper].natParams, [0]);
    assert.deepEqual(interpret(makePlan(compiled, { entry }), xs), xs.map(x => js[entry](x)));
  }
});

test('real Base Array.map, Array.to_list and List.foldl lower to a fusable graph', integration, async () => {
  const compiled = await compileFrontend(root, example('map-reduce'));
  const plan = makePlan(compiled);
  assert.deepEqual(plan.sourceSteps.map(step => step.op), ['map', 'map', 'reduce']);
  assert.equal(plan.steps.length, 1);
  const js = await oracle(compiled);
  for (const input of [values.slice(0, 1), values]) {
    assert.deepEqual(interpret(plan, input), Uint32Array.of(js.kernel(Array.from(input))));
  }
  assert.throws(() => interpret(plan, values.subarray(1)), /power of two/);
  assert.throws(() => interpret(plan, new Uint32Array()), /power of two/);
});

test('a filtered fold substitutes the reduction identity, even for empty results', integration, async () => {
  const compiled = await compileFrontend(root, example('filter-sum'));
  const js = await oracle(compiled);
  for (const xs of [values, Uint32Array.of(2, 4), new Uint32Array()]) {
    const list = xs.reduceRight((tail, head) => ({ $: 'Con', head, tail }), { $: 'Nil' });
    assert.deepEqual(interpret(makePlan(compiled), xs), Uint32Array.of(js.kernel(list)));
  }
});

test('unsupported shapes and unsafe Nat arithmetic fail at lowering', integration, async t => {
  for (const [source, error] of [
    ['def kernel(xs: List<U32>) -> U32:\n  List.foldl(~&1, ~U32, ~U32, ~U32.sub, xs, 0)', /fold must combine/],
    ['def kernel(xs: List<U32>) -> U32:\n  List.foldr(~&1, ~U32, ~U32, ~U32.mul, xs, 0)', /identity 1/],
    ['def kernel(n: Nat) -> U32:\n  U32.from_nat(1n+n)', /proven predecessor/],
    ['def kernel(x: F32) -> F32:\n  x', /type F32/],
    ['def kernel(n: Nat) -> U32:\n  match n:\n    case 0n:\n      1\n    case 1n+p:\n      U32.inc(kernel(p))', /non-tail recursion/]
  ]) {
    await assert.rejects(compileFrontend(root, fixture(t, source + '\n')), error);
  }
});

test('lowers independent hand-written List traversals including a tail accumulator', integration, async t => {
  const right = fixture(t, `
def kernel(xs: List<U32>) -> U32:
  match xs:
    case Nil{}:
      0
    case x <> rest:
      U32.xor(kernel(rest), U32.inc(x))
`);
  for (const file of [example('traversal'), right]) {
    const result = await compileFrontend(root, file);
    const js = await oracle(result);
    const plan = makePlan(result);
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0].op, 'reduce');
    assert.ok(plan.sourceSteps.length >= 2);
    for (const xs of [new Uint32Array(), values]) {
      const list = xs.reduceRight((tail, head) => ({ $: 'Con', head, tail }), { $: 'Nil' });
      assert.deepEqual(interpret(plan, xs), Uint32Array.of(js.kernel(list)));
    }
  }
});

test('List traversal recognition requires a true monoid and an independent mapped element', integration, async t => {
  const traversal = combine => fixture(t, `
def sum(xs: List<U32>, +a: U32) -> U32:
  match xs:
    case Nil{}:
      a
    case x <> rest:
      sum(rest, ${combine})

def kernel(xs: List<U32>) -> U32:
  sum(xs, 0)
`);
  await assert.rejects(compileFrontend(root, traversal('U32.sub(a, x)')), /unsupported structural fold/);
  await assert.rejects(compileFrontend(root, traversal('U32.add(a, U32.xor(x, a))')), /term a/);
});

test('a closed fold lambda maps each element independently before reduction', integration, async t => {
  const file = fixture(t, `
def kernel(xs: List<U32>) -> U32:
  ys = List.map(~U32, ~U32, ~U32.inc, xs)
  List.foldr(~&1, ~U32, ~U32, ~(x => s => U32.add(U32.mul(x, 7), s)), ys, 0)
`);
  const compiled = await compileFrontend(root, file);
  const plan = makePlan(compiled);
  const js = await oracle(compiled);
  const list = values.reduceRight((tail, head) => ({ $: 'Con', head, tail }), { $: 'Nil' });
  assert.deepEqual(interpret(plan, values), Uint32Array.of(js.kernel(list)));
  assert.deepEqual(plan.sourceSteps.map(s => s.op), ['map', 'map', 'reduce']);
  assert.equal(plan.steps.length, 1);
});

test('terminal and adjacent List.filter calls emit one stable compaction', integration, async t => {
  const chain = fixture(t, `
def kernel(xs: List<&2, U32>) -> List<&2, U32>:
  ys = List.filter(~U32, ~(x => U32.is_lt(x, 7)), xs)
  List.filter(~U32, ~(x => U32.is_ne(x, 3)), ys)
`);
  for (const file of [example('filter'), chain]) {
    const compiled = await compileFrontend(root, file);
    const plan = makePlan(compiled);
    const js = await oracle(compiled);
    assert.deepEqual(plan.sourceSteps.map(step => step.op), ['filter']);
    const fn = plan.functions[plan.steps[0].fn];
    assert.equal(fn.params.length, 1);
    if (file === chain) assert.equal(fn.body.op, 'if');
    for (const xs of [values, Uint32Array.of(3, 8, 3, 5, 5, 1), Uint32Array.of(8, 10), new Uint32Array()]) {
      const list = xs.reduceRight((tail, head) => ({ $: 'Con', head, tail }), { $: 'Nil' });
      const expected = [];
      for (let p = js.kernel(list); p.$ !== 'Nil'; p = p.tail) expected.push(p.head);
      assert.deepEqual(interpret(plan, xs), Uint32Array.from(expected));
    }
  }
});

test('binary countdowns allow repeated predecessors and preserve ordered joins', integration, async t => {
  const reversed = fixture(t, `
def kernel(+n: Nat) -> U32:
  match n:
    case 0n:
      5
    case 1n+0n:
      12
    case 2n+p:
      a b = kernel(1n+p) kernel(p)
      U32.sub(b, a)
`);
  const doubleStep = fixture(t, `
def kernel(+n: Nat) -> U32:
  match n:
    case 0n:
      5
    case 1n+0n:
      12
    case 2n+p:
      U32.add(kernel(p), kernel(p))
`);
  for (const [file, limit, left, right] of [[example('fork'), 1, 1, 1], [reversed, 2, 2, 1], [doubleStep, 2, 2, 2]]) {
    const compiled = await compileFrontend(root, file);
    const fn = compiled.functions.kernel;
    assert.equal(fn.recursion, 'binary');
    assert.equal(fn.body.cond.args[1].value, limit);
    assert.deepEqual(fn.body.else.args.map(call => call.args[0].args[1].value), [left, right]);
    const input = Uint32Array.of(0, 1, 2, 3, 4, 5, 6, 7);
    const js = await oracle(compiled);
    assert.deepEqual(interpret(makePlan(compiled), input), input.map(n => js.kernel(n)));
  }
});
