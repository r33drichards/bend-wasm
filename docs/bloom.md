# Two-probe Bloom filter

The [Bend functions](../examples/bloom.bend) generate two bit positions per
key. The [graph](../examples/bloom.json) inserts those bits into a packed
filter, then checks a batch of query keys. Each output lane is either 0
(definitely absent) or 1 (possibly present). Different keys can hit the same
two bits. The probes are intended for a reproducible example with integer
keys.

## Run in a browser

From the repository, with the pinned Bend checkout in `../upstream-bend`,
build the example and serve the new directory.

```sh
node bin/bend-wasm.mjs build examples/bloom.bend --target browser \
  --graph examples/bloom.json --bend-root ../upstream-bend --out build/bloom
python3 -m http.server 8766 --bind 127.0.0.1 --directory build/bloom
```

Open <http://127.0.0.1:8766/>. Run this in the browser console to require
WebGPU. Use `device: 'wasm'` to run the same plan without a GPU.

```js
const { createBend } = await import('./app.mjs');
const bend = await createBend({ device: 'webgpu' });
const keys = Uint32Array.of(17, 23, 41, 59);
const queries = Uint32Array.of(17, 58, 41, 7);
const widths = new Uint32Array(keys.length).fill(keys.length);
console.log(await bend.process({ keys, queries, widths })); // [1, 0, 1, 0]
console.log(bend.stats());
await bend.destroy();
```

All three vectors must be `Uint32Array` instances of the same length N.
**Fill every lane of widths with the same number of words W, 1 ≤ W ≤ N.**
The graph uses vector inputs even for this shared parameter. Varying W by
lane or choosing W larger than N can produce false negatives. The generic
executor validates input lengths alone. For an empty batch, supply three
empty arrays.

## Execution

The upper 27 bits of each probe select a word modulo W. The low five bits
select a bit within that word. Two zero-initialized scatter operations use
`atomicOr` on WebGPU to preserve simultaneous writes. An elementwise OR
combines the tables before two gathers read the words for each query.
The final map checks both bits. The logical filter contains 32 × W bits.
Scratch buffers have N lanes even for narrower filters. Each call rebuilds
the filter from its own keys and returns only the hit vector.

## Validation

`BEND_ROOT=../upstream-bend node --test test/bloom.test.mjs` compares the
interpreter and generated Wasm with an independent JavaScript set of bit
positions. Cases include duplicate keys, an entire batch forced into a
single word, an empty batch and a partial workgroup. The test checks the
emitted scatter shaders for atomic OR. Running those shaders requires a
WebGPU adapter.

For a larger check, the following deterministic batch had 500,000 true
positives, 498,135 true negatives, 1,865 false positives and zero false
negatives when run with the generated Wasm in Node 24.22.3. The following
browser code checks the same batch against exact membership.

```js
const { createBend } = await import('./app.mjs');
const batch = await createBend({ device: 'wasm' });
const n = 1_000_000;
const keys = Uint32Array.from({ length: n }, (_, i) => Math.imul(i + 1, 1664525));
const queries = keys.map((x, i) => i % 2 === 0 ? x : ~x);
const widths = new Uint32Array(n).fill(n);
const hits = await batch.process({ keys, queries, widths });
const known = new Set(keys);
const counts = { tp: 0, tn: 0, fp: 0, fn: 0 };
for (let i = 0; i < n; i++) {
  const correct = known.has(queries[i]) === Boolean(hits[i]);
  counts[(correct ? 't' : 'f') + (hits[i] ? 'p' : 'n')]++;
}
console.log(counts, batch.stats());
await batch.destroy();
```
