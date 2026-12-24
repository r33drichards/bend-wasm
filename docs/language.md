# Bend programs for the browser target

The [CrabCraft target](crabcraft.md) accepts the same Bend source subset with
a different wire interface and batch limit.

Use `--target browser` for the browser examples below. Both the CLI and the in-browser compiler
run the pinned Bend 2 checker and pass its checked terms to
[`lower.mjs`](../src/lower.mjs). The original `wasm` and `webgpu` targets have
different language and runtime limits.

## Start with a recursive traversal

[`examples/traversal.bend`](../examples/traversal.bend) defines a recursive
list map followed by a recursive sum. Build it without a separate graph file.

```sh
node bin/bend-wasm.mjs build examples/traversal.bend --target browser \
  --bend-root ../upstream-bend --out build/traversal
```

The traversal takes a list of unsigned 32-bit words. Its browser API accepts a
`Uint32Array` instead of requiring callers to construct linked nodes. Given
`[1, 2, 3]`, the example computes `3 × (2 + 3 + 4)` and returns a one-element
`Uint32Array` containing `27`.

Inspect `execution-plan.json`. The two maps and one reduction in `sourceSteps`
become a single reduction with a per-element function in `steps`. One graph
step may require several compute dispatches. Build again in a new directory
with `--no-fusion` to keep each step separate.

## Entry points

The default entry is `kernel`. Select another definition with `--entry NAME`.

| Bend entry | Browser input | Output |
| --- | --- | --- |
| No parameters, returning `U32` | Call `process()` for one lane, or pass a vector to broadcast | One word per lane |
| Two to four `U32` or restricted `Nat` parameters to `U32` | Equal-length vectors under keys `x`, `y`, `z`, `w` in argument order | One result per lane |
| One `U32` or restricted `Nat` to `U32` | Any length, including zero | One result per input |
| One `List<U32>` or `List<&2, U32>` | Any length, including zero | Same-length or filtered list, or a single reduction result |
| One `Array<U32>` | Nonzero power-of-two length | Same-length array or list, or a single reduction result |

Bend arrays represent balanced trees, so an arbitrary-length sequence should
use a list entry. All forms use `Uint32Array` for both input and output.
A separate `--graph` file can compose scalar functions with one to four inputs,
including zip-style maps, scans, gathers and atomic OR scatters. See
[`pipeline.json`](../examples/pipeline.json) and [`bloom.json`](../examples/bloom.json).
Scans, gathers and scatters require a graph file.

## Scalar expressions

- Helpers may have up to eight live arguments of type `U32`, `Bool` or
  restricted `Nat`, and return one such value. Direct calls, typed literals,
  local bindings, simultaneous bindings and pure `!` calls are supported.
  The scheduler can evaluate independent scalar calls sequentially.
- `U32` primitives include `inc`, `add`, `sub`, `mul`, `div`, `mod`, `not`, `and`,
  `or`, `xor`, `shl`, `shr`, `shln`, `shrn`, `is_zero`, `is_eq`, `is_ne`, `is_lt`,
  `is_le`, `is_gt`, `is_ge` and `is_even`. Arithmetic wraps to 32 bits. Right shifts are
  logical. A shift by 32 or more yields zero. `U32.div(x, 0)` returns zero
  and `U32.mod(x, 0)` returns `x`, following Bend.
- Both arms of a `Bool` match must be explicit. `Bool.not`, `Bool.and`,
  `Bool.or`, `Bool.xor`, `Bool.to_u32`
  and `Bool.pick(U32, condition, yes, no)` are supported. Booleans lower
  to zero or one.
- `Nat` is a 32-bit countdown or shift count here. Use literals in range,
  `U32.to_nat`, `U32.from_nat`, and explicit zero and successor matches.
  Incrementing a natural is accepted only when reversing a known match
  decrement. General `Nat` arithmetic is outside this subset.
- Direct tail self-calls lower to loops with up to 4,096 back edges per
  invocation. See [`countdown.bend`](../examples/countdown.bend).
- A unary `Nat` entry may fork into two recursive calls. With a literal
  result at 0, both children must receive the predecessor, as in
  [`fork.bend`](../examples/fork.bend). With literal results at 0 and 1,
  either child may receive `n - 1` or `n - 2`, as in
  [`fib.bend`](../examples/fib.bend). Join the results once each with
  `U32.add`, `sub`, `mul`, `div`, `mod`, `and`, `or`, `xor`, `shln` or `shrn`
  (convert a shift count with `U32.to_nat`). A join preserves operand
  order, including for subtraction. The plan limits these calls to 64 levels
  and 1,048,576 tasks across the input batch. Start with small inputs
  because the number of tasks can grow exponentially. This entry must be
  the only map in its graph.

## Collection transformations

The checker specializes Base templates using their closed compile-time
arguments. Supported operations include `Array.map`, `Array.to_list`,
`List.map`, `List.foldl`, `List.foldr` and `List.filter`.
Map functions can be direct references or closed scalar lambdas. See
[`map-reduce.bend`](../examples/map-reduce.bend) and
[`filter-sum.bend`](../examples/filter-sum.bend).

A fold combines the accumulator with the element or a scalar transformation
of it. The transformation must be independent of the accumulator. Start
with a literal seed equal to the identity. Supported operations are `U32.add`, `U32.or` and
`U32.xor` with seed zero, `U32.mul` with seed one, and `U32.and` with seed
4294967295. Each is associative and commutative over wrapping words, so
workgroups can legally combine partial results in a different order.
A filter immediately feeding a fold substitutes that identity for rejected
elements and avoids allocating a shorter list.

A terminal `List.filter` returns a variable-length result. The retained words
stay in their original order, including duplicates. For example,
[`filter.bend`](../examples/filter.bend) selects odd words, so
`[3, 8, 3, 6, 1]` returns `[3, 3, 1]`. Adjacent filters combine their predicates.
A filter can feed another filter or a reduction, or be the final result.

Hand-written recursion over `List<U32>` is recognized for these shapes.

- A map returns `Nil{}` on the empty list, and prepends a scalar expression
  over the head to the result of a direct recursive call on the tail.
- A right fold returns the identity on the empty list, and combines a scalar
  expression over the head with that recursive result.
- A tail fold takes the list first and accumulator second. It returns the
  accumulator on the empty list and calls itself on the tail with the
  updated accumulator. The initial value must be the literal identity.

The recognizer checks the two match arms, call arguments, and exact use of
the accumulator. A per-element expression cannot depend on the accumulator
or the tail. Equivalent programs written in other forms may be rejected.

## Scope and verification

The CLI supports Base and relative local imports. The browser editor takes
one file with optional `import Base`. Type errors, incomplete terms, foreign
implementations and unsupported reachable expressions fail compilation.
IO, first-class closures, floating point, arbitrary algebraic data types,
mutual recursion and general dynamic allocation are outside this target.
Lowering has a 10,000-node traversal budget. Device and memory limits can
further restrict a given run.

Run `BEND_ROOT=/absolute/path/to/upstream-bend node --test test/frontend.test.mjs`
to compare the unfused interpreter against the pinned Bend JavaScript backend
and check the rejection cases. The upstream oracle represents arrays as
JavaScript arrays, and lists as `{ $: 'Con', head, tail }` ending in
`{ $: 'Nil' }`. These representations are only needed for oracle tests.
