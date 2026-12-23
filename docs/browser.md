# Browser backend

The [quick start](../README.md) compiles a recursive Bend list traversal
into an elementwise transform and reduction. It accepts a flat vector, so
the browser never has to build the linked list. Try [the other language
examples](language.md) or the [Bloom filter graph](bloom.md).

## Execution modes

Pass `device` to the generated `createBend` function.

| Mode | Behavior |
| --- | --- |
| `auto` | Uses Wasm below `threshold` (default 16,384 elements), tries WebGPU above or at it, and falls back to Wasm when adapter or device acquisition fails. |
| `wasm` | Instantiates a self-contained Wasm module. Never requests a GPU. |
| `webgpu` | Requires an adapter and executes all steps on it. |
| `hybrid` | Requires WebGPU and a terminal reduction. Stops the reduction at 128 or fewer partial results and combines these in Wasm. |

The threshold is a configurable heuristic. For example, set `threshold: 0`
to try the GPU for all sizes. Shader compilation, validation, resource and
execution errors surface to the caller. Auto does not hide these errors.
Recreate an instance after device loss. Use localhost or HTTPS for WebGPU.

`await bend.process(data)` accepts one `Uint32Array` or an object mapping
input IDs to equal-length `Uint32Array` vectors. The returned `Uint32Array`
is a copy. Reductions return one element, including their identity for an
empty input. Stable filters return zero to N elements. Other graph operations
preserve length. Calls on one instance queue in order. Leave the input data
unchanged until each promise settles. Reuse the instance for subsequent calls
and `await bend.destroy()` when finished.

`bend.stats()` reports the last successful call. GPU counters include actual
dispatches, uploaded and downloaded bytes, and peak bytes of managed buffers.
Wasm reports its linear memory size. Hybrid reports GPU buffers and Wasm
memory separately. These counts exclude driver overhead, JS objects, and
pipeline memory. Timing includes input copies, execution and output readback
but excludes initialization, compilation and independent verification.

## Compilation and execution

1. [The CLI frontend](../src/frontend.mjs) loads the pinned Bend checker.
   [Lowering](../src/lower.mjs) walks checked terms, recognizes supported
   recursive and Base library patterns, and produces word expressions and
   a dataflow graph. The interpreter evaluates the unfused graph separately.
2. [The planner](../src/plan.mjs) validates shapes, arities, references,
   fan-out and the final result. Single-use maps can fuse into maps,
   inclusive scans and reductions. Shared producers stay materialized.
   Compare `sourceSteps` with `steps` in `execution-plan.json`. Pass
   `--no-fusion` for a baseline.
3. [The Wasm emitter](../src/wasm.mjs) writes binary instructions directly.
   Slots can be reused after their last read. Each run takes one host call.
   The CPU arena grows in pages up to 2 GiB and retains its high-water mark.
4. [The WGSL emitter](../src/wgsl.mjs) generates compute shaders with 128
   lanes per workgroup. [The executor](../src/gpu.mjs) caches pipelines,
   recycles scratch buffers by lifetime, and uploads the inputs once per
   call. Same-length runs can reuse allocations. A size change releases
   the pool. Intermediate data stays on the GPU, but results are copied
   back to JS at each API boundary. Wasm and GPU buffers have separate memory.
5. Reduction passes shrink to one word, or to a small vector in hybrid mode.
   Scans compute block totals, recursively scan them, and propagate offsets.
   Filtering scans zero-or-one flags, compacts to unique positions in order,
   reads a four-byte count, then downloads only the retained words.
6. Recognized binary recurrences use a separate [frontier executor](../src/frontier.mjs).
   Each expanding task atomically reserves two adjacent child slots. The host
   reads one counter per level. A reverse sweep combines children in order.
   Dispatch boundaries synchronize levels. Exceeding the task or depth limit
   rejects the call. See [language limits](language.md) for the exact shapes.

JavaScript coordinates the WebGPU API and the Wasm module. The compiler runs
as JavaScript in both Node and the browser. A generated bundle includes the
type-stripped upstream checker with its filesystem and package loader removed,
the Base library, and Bend's Apache license. The checker runs on the calling
thread. Use a worker for long-running jobs and treat source and builds as
trusted code. Bundles include the input source and build metadata.

## Recompile in a browser

The browser editor and library can check a single file using `import Base`.
Relative imports work in CLI builds only. For example, from a module next to
`compile.mjs`, run

```js
import { compileBend } from './compile.mjs';
const program = await compileBend(`import Base
def kernel(x: U32) -> U32:
  U32.mul(x, 5)
`);
const engine = await program.createBend({ device: 'wasm' });
try {
  console.log(await engine.process(Uint32Array.of(3, 4))); // [15, 20]
} finally {
  await engine.destroy();
}
```

`compileBend` also returns `plan`, `wasm` and `shaders` for inspection.
Its second argument accepts `entry`, `graph` and `optimize`. The generated
demo compares small unedited examples with the independent Bend JS backend.
For edits and larger inputs, it compares against the unfused interpreter,
which shares the frontend with the compiled targets.

## Explicit graphs

For operations outside the automatic traversal recognizer, name checked
Bend functions in a JSON graph. For example, build [pipeline.bend](../examples/pipeline.bend)
with [pipeline.json](../examples/pipeline.json).

```sh
node bin/bend-wasm.mjs build examples/pipeline.bend --target browser \
  --bend-root ../upstream-bend --graph examples/pipeline.json --out build/pipeline
```

Specify `inputs` (1–32 distinct identifiers), `steps` (1–256 in topological
order) and `output` (the final step ID). Each step has a unique `id`, an
`op` and an ordered `inputs` array referring to earlier values. All inputs
and stages must contribute to the result.

| Operation | Behavior |
| --- | --- |
| `map` | Apply `fn` to one to four vectors, lane by lane. Multiple vectors give zip semantics. |
| `scan` | Inclusive prefix using `combine`. Optionally apply `fn` before scanning. |
| `reduce` | Terminal aggregate using `combine`. Optionally apply `fn` before reducing. |
| `filter` | Terminal stable compaction of one vector using a nonzero `fn` result as true. |
| `gather` | Read values at indices. An out-of-range read yields zero. |
| `scatter` | Start with zeros and OR values into indexed destinations. Ignore out-of-range writes. |

For scans and reductions, `combine` is one of `add`, `mul`, `and`, `or` or
`xor`. With no `fn`, supply one vector. Gather and scatter take values
first and indices second. An explicit graph describes host-side composition.
The Bend checker verifies its scalar functions, and the planner validates
their wiring.

## Verification

Plain `node --test` runs dependency-free unit tests. Set `BEND_ROOT` to
enable upstream checks. The full legacy suite additionally requires
Emscripten on PATH. The optional Dawn preload enables WebGPU execution.
To run the browser subset without Emscripten and generate an adapter report,
use the following from the repository root.

```sh
export BEND_ROOT="$(cd ../upstream-bend && pwd)"
npm install --no-save --package-lock=false webgpu@0.6.2
node --import ./tools/dawn.mjs --test test/{browser,frontend,gpu,wasm,bloom}.test.mjs
node --import ./tools/dawn.mjs tools/verify.mjs
```

The [recorded results](evidence/browser-swiftshader.json) used Node 24.22.3,
Dawn with `BEND_DAWN_BACKEND=vulkan` and
`VK_ICD_FILENAMES=/usr/lib/chromium/vk_swiftshader_icd.json` on Linux.
This is software WebGPU. The 19 runs include two batches of 1,048,576
Bloom queries, each matching Wasm with no false negatives against exact
membership. False positives are expected. Timings are individual samples
and do not establish hardware performance. The current Cloud Chrome exposed
no adapter. Its browser runs verified live compilation and Wasm fallback.

## Standalone playground

To bundle all ten presets into one offline HTML file, install the optional
bundler and set `BEND_ROOT` as above. The output path must be unused.

```sh
npm install --no-save --package-lock=false esbuild@0.27.3
node tools/playground.mjs build/playground.html
```

Open the HTML file in a recent browser. The page bundles the checker, Base,
code generators and runtime. The preset selector recompiles locally. Compare
output with the unfused interpreter and use **Download plan** to save the
current execution plan. GPU availability depends on browser and driver policy.
