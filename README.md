# bend-wasm

Compile a subset of Bend 2 for the browser or a
[CrabCraft cluster](docs/crabcraft.md). Both targets check Bend source,
recognize parallel traversals, fuse operations and generate WebAssembly.
The browser target also generates WebGPU shaders and a local editor.

## Run the browser target

Use Node 22.18+ and a clean, pinned Bend checkout. No npm install or
Emscripten is needed for this target. From the repository root, run

```sh
git clone https://github.com/bendlang/bend.git ../upstream-bend
git -C ../upstream-bend checkout 4f99f4c19e1a91fd4c3a9377363d580171d4d40c
node bin/bend-wasm.mjs build examples/traversal.bend --target browser \
  --bend-root ../upstream-bend --out build/traversal
python3 -m http.server 8766 --bind 127.0.0.1 --directory build/traversal
```

Open <http://127.0.0.1:8766/>. Try changing the multiplier in the recursive
sum and pressing **Run**. Select **WebGPU** to require a GPU adapter. Auto
uses Wasm for small inputs and when WebGPU is unavailable. Every build needs
a new output directory.

To call the compiled program from another browser module in the output folder, use

```js
import { createBend } from './app.mjs';

const bend = await createBend({ device: 'auto' });
try {
  const answer = await bend.process(Uint32Array.of(1, 2, 3, 4));
  console.log(answer[0]); // 42
  console.log(bend.stats());
} finally {
  await bend.destroy();
}
```

| Target | What it builds |
| --- | --- |
| `browser` | Portable library, editable demo, optimized plan, Wasm module and WebGPU shaders |
| [`crabcraft`](docs/crabcraft.md) | Warm Wasm reactor, automatic multi-worker Lua client, WIT interface, schema and manifest |
| `webgpu` | Original single-map U32 shader and browser validation harness |
| `wasm` (default) | Original pure-program C adapter with Emscripten and Node launcher |

See the [browser architecture, API and validation guide](docs/browser.md),
[supported Bend programs](docs/language.md) and [Bloom filter](docs/bloom.md).
The browser backend covers word-sized data, selected collection operations and
bounded recursion. It does not implement all of Bend or the native GPU runtime.

## Compile inside ComputerCraft

The [ComputerCraft bridge](docs/computercraft.md) runs the Bend 2 checker
and CrabCraft backend in WasmCraft. Load the compiler from a mounted disk
or use the compressed image on the computer. After installing the package,
these commands compile the same source locally and run it offline or on
a CrabCraft cluster.

```text
bend-cli run kernel.bend --args single.json
bend-cli run kernel.bend --method process --args batch.json --gateway gw
```

See [setup and measurements](docs/computercraft.md) for disk sizes, worker
setup, the Lua API and simulated cluster benchmarks.

## Run on CrabCraft

With the same Node and Bend checkout, build a workload for ComputerCraft.

```sh
node bin/bend-wasm.mjs build examples/kernel.bend --target crabcraft \
  --bend-root ../upstream-bend --out build/crab/kernel
```

Put the same `kernel.wasm` on every eligible worker. On the client, put
`kernel-cluster.lua` next to CrabCraft's `crblib.lua`. This Lua program
deploys replicas through the gateway and processes one batch across them.

```lua
local pool = require("kernel-cluster").connect("gw")
local results = pool.process{x={1,2,3,4,5}}
print(table.concat(results, ", "))  -- 10, 13, 16, 19, 22
print(pool.stats().workers)
```

See the [cluster guide and benchmarks](docs/crabcraft.md) for setup,
chunk sizes, cleanup, and single-worker deployment with `crb`.

## Original Wasm target

Use an existing Emscripten installation, Node with TypeScript stripping, and a
clean checkout of [official Bend](https://github.com/bendlang/bend) at
`4f99f4c19e1a91fd4c3a9377363d580171d4d40c` (version 2.0.39 in its CLI source).
The CLI checks this revision and refuses modified compiler files. It installs
nothing and does not download Bend packages.

From this repository:

```sh
node bin/bend-wasm.mjs doctor --bend-root ../upstream-bend
node bin/bend-wasm.mjs build examples/answer.bend --bend-root ../upstream-bend --out build/answer
node build/answer/program.cjs
# 42

node bin/bend-wasm.mjs build examples/sum.bend --bend-root ../upstream-bend --out build/sum
node build/sum/program.cjs
# 5050n
```

Choose a new output directory for each build; existing directories are preserved.
Outputs include `program.c`, `program.cjs`, `program.wasm`, and a toolchain record
in `build.json`. Emscripten builds its normal system libraries into `.emcache`
beside the output directory; set `BEND_WASM_CACHE` to reuse another local cache.
Use `--emcc PATH` to select an existing compiler.

### Wasm limits

- Pure entry points only; explicit IO programs, custom FFI, hub imports, and
  reachable `!` execution are rejected.
- The Wasm target uses one CPU thread, no GPU, and no browser integration. Runtime options that enable
  more threads or a GPU are rejected.
- The adapter replaces native address reservations with a fixed 512 MiB corpus
  and a 16 MiB evaluation stack. Much of the corpus is runtime metadata. Heap
  growth is disabled; evaluation-stack pushes are checked against the fixed bound.
  Wasm linear memory has a 1 GiB maximum, including other allocations.
- Requires Wasm tail calls. Tested with Node 26.3.0 and Emscripten 5.0.7-git;
  other versions and larger programs are unverified.

This is a proof of feasibility, not a general Bend portability guarantee. See
[the backend investigation](docs/backends.md) and [existing compiler evaluation](docs/existing-tools.md) for runtime changes and GPU
constraints.

## Original WebGPU subset

```sh
node bin/bend-wasm.mjs build examples/kernel.bend --target webgpu --bend-root ../upstream-bend --out build/kernel
python3 -m http.server 8766 --bind 127.0.0.1 --directory build
# Open http://127.0.0.1:8766/kernel/ in a WebGPU-capable browser.
```

The compiler reads the checked Bend term tree and generates WGSL for any program
in this subset: `U32` literals and parameters, local bindings, acyclic direct
calls, and `U32.add/sub/mul/and/or/xor`. It rejects other primitives, recursion,
closures, parallel calls, and other term forms. Helpers take up to eight U32
parameters; the entry (default `kernel`, selectable with `--entry`) takes exactly
one U32 and returns U32. This supports array mapping, not general task graphs.

The host ABI uses group 0, binding 0 for a read-only U32 input storage buffer and
binding 1 for an equally sized output buffer. One invocation computes one item;
workgroups contain 64 invocations. The host must use nonempty equal-sized buffers
and dispatch enough workgroups within device limits. The generated harness does
this for four test sizes and compares every output with Bend's independent JS
backend, including U32 boundary values and deterministic pseudorandom inputs.

Outputs are `shader.wgsl`, `cpu-oracle.mjs`, `abi.json`, `build.json`, and a browser
harness. They contain compiler-generated shaders, not a handwritten demo kernel.
Emscripten is not required for this target. Browser execution requires a secure
context (localhost works) and an available WebGPU adapter.

Two different Bend programs ran on Chrome's non-fallback Apple Metal adapter:
139,396 results matched the CPU oracle, with zero mismatches. See
[raw evidence](docs/evidence/kernel.json) and [the helper/bitwise test](docs/evidence/bitmix.json).
The recorded timings are single samples with transfer and setup costs stated;
they do not establish a speedup. The new browser target runs the
[Bloom example](docs/bloom.md) using a graph of Bend functions.

## Test

```sh
BEND_ROOT=/absolute/path/to/upstream-bend node --test
```

Without `BEND_ROOT`, integration tests are explicitly skipped. With the pinned
checkout and Emscripten, the suite builds and runs both Wasm examples, checks Wasm
headers, and tests rejection of unsupported inputs and output overwrites. The suite also exercises browser compilation, Wasm, and shader emission. To
execute WebGPU tests with Dawn and reproduce the larger runs, follow
[the verification instructions](docs/browser.md#verification).
