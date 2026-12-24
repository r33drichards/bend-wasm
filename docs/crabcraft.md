# Deploy Bend on CrabCraft

`--target crabcraft` compiles a checked Bend program into a warm
[CrabCraft v0 reactor](https://github.com/r33drichards/crabcraft/blob/e869cd19c4d0914d3a0c5b995fd1ce8420b61c22/docs/WIRE.md).
A client calls a typed function through the gateway. The gateway routes it
to the worker holding the workload, where WasmCraft runs the entire graph
in one Wasm instance. Different workloads can run on different workers.
There is no automatic partitioning of a single request across workers.

## Build and deploy

Use Node 22.18+ and the [pinned Bend checkout](../README.md#run-the-browser-target).
The compiler emits the Wasm binary directly. Workers need only CrabCraft
and its WasmCraft runtime. These commands use a new directory for each build.

```sh
export BEND_ROOT="$PWD/../upstream-bend"
node bin/bend-wasm.mjs doctor --target crabcraft --bend-root "$BEND_ROOT"
node bin/bend-wasm.mjs build examples/kernel.bend --target crabcraft \
  --bend-root "$BEND_ROOT" --out build/crab/kernel
```

Start a gateway, workers with free slots and a client following the
[CrabCraft quickstart](https://github.com/r33drichards/crabcraft#in-game-quickstart).
For the local manifest, distribute the files in `build/crab/kernel` as follows.

| File | Destination |
| --- | --- |
| `kernel.wasm` | Working directory of **every eligible worker**. The worker resolves `file:kernel.wasm` locally. |
| `kernel.yml`, `kernel.json` | Client working directory. The CLI reads the manifest and sends the resolved WIT schema to the gateway. |
| `kernel.wit` | Reference interface for developers |
| `build.json` | Local toolchain record. Called `build-info.json` if the workload itself is named `build`. |

From the ComputerCraft client shell, deploy and check the placement.

```text
crb deploy kernel.yml
crb ls
```

When the workload is `running`, inspect the schema and invoke the scalar entry.

```text
crb schema kernel
crb invoke kernel run x=5
```

The kernel computes `3 * x + 7` and returns `22`. Add `-g gw` to select a
gateway named `gw` if there are multiple gateways.

For HTTP distribution, pass `--base-url https://example.org/artifacts/`
at build time and serve `kernel.wasm` and `kernel.json` at that directory.
Copy only the YAML to the client. The client fetches the JSON and workers
fetch the binary, so HTTP access must be enabled on both. The compiler
writes URLs into the manifest and does not upload files.

## Calling conventions

The [Bend subset](language.md) and graph optimizer are shared with the
browser target. The default entry is `kernel`. Use `--entry NAME` to choose
a definition or `--graph FILE.json` to compose scalar functions. Pass
`--no-fusion` to keep each step separate. The workload name defaults to the
file stem. Use `--name my-guest` to choose a lowercase kebab-case identifier.

| Source | Export | Result |
| --- | --- | --- |
| Closed U32 entry, e.g. `answer.bend --entry main` | `run()` | `u32` |
| Scalar entry, one to four U32 or bounded Nat arguments | `run` with one `u32` per argument | `u32` |
| Same scalar entry, batched | `process` with one `list<u32>` per argument | `list<u32>` |
| List or Array traversal, or explicit graph | `process` with one `list<u32>` per input | `u32` for terminal reductions, otherwise `list<u32>` |

Addresses have the form `crab:kernel/compute@0.1.0#run`. Implicit parameters
are `x`, `y`, `z`, `w` in declaration order. Explicit graph inputs are
converted to WIT identifiers in graph order. See the emitted WIT for the
exact names, including any disambiguation.

Build the two workloads used in the CraftOS-PC simulation.

```sh
node bin/bend-wasm.mjs build examples/traversal.bend --target crabcraft \
  --bend-root "$BEND_ROOT" --out build/crab/traversal
node bin/bend-wasm.mjs build examples/bloom.bend --target crabcraft \
  --graph examples/bloom.json --bend-root "$BEND_ROOT" --out build/crab/bloom
```

After deploying both manifests as above, call them from Lua with CrabCraft's
`host/` modules on the client module path. The simulation uses the same proxy.

```lua
local cluster = require("client").connect("gw")
local traversal = cluster:workload("traversal")
assert(traversal.process{x={1,2,3,4}} == 42)
local bloom = cluster:workload("bloom")
local hits = bloom.process{
  keys={17,23,41,59}, queries={17,58,41,7}, widths={4,4,4,4}
}
assert(table.concat(hits, ",") == "1,0,1,0")
```

## Runtime bounds

- All lists in a call must have equal length, up to 4,096 words each.
  Bend Array inputs also require a nonzero power of two. List reductions
  on empty inputs return the combiner identity. Rednet packet sizes and
  worker timeouts can impose lower practical limits.
- Each call runs on one CPU. Tail recursion allows 4,096 iterations per
  lane. Binary recursion allows depth below 64 and 1,048,576 tasks per call.
  Exceeding a bound returns a wire error. Smaller calls can use the same instance.
- The module imports nothing. It exports `memory`, `crab_alloc`, `crab_schema`
  and `crab_invoke`. The embedded schema matches the deployed JSON. The
  guest handles unsigned LEB128 words, list counts, dispatch and length-prefixed
  replies. Malformed inputs and unknown addresses produce status 1.
- Memory is fixed at build time. Separate request and reply regions keep the
  last result readable during the next allocation. The request arena holds
  at least 64 KiB and fits a maximum-size valid call even with five-byte words.
  An allocation beyond the arena resets the allocator and traps. The
  CrabCraft worker catches this as a worker error.

## Reproduce the tests

Run `node --test test/crab*.test.mjs` for the wire and schema tests.
Set `BEND_ROOT` for CLI integration and `WASM_TOOLS` to a `wasm-tools`
executable for comparison against `component wit --json` (tested with 1.251.0).
External tests report a skip when their inputs are absent.

### Lua cluster

Use Lua 5.4 and the following checked-out sources. No Lua packages are required.

```sh
git clone https://github.com/r33drichards/crabcraft.git ../crabcraft
git -C ../crabcraft checkout e869cd19c4d0914d3a0c5b995fd1ce8420b61c22
git clone https://github.com/r33drichards/wasmcraft.git ../wasmcraft
git -C ../wasmcraft checkout bebb0f7c2d13ed9ed2f14bd0efd3484180d5aad9
export CRABCRAFT_ROOT="$PWD/../crabcraft"
export WASMCRAFT_ROOT="$PWD/../wasmcraft"
LUA=lua5.4 node --test test/crabcraft-cluster.test.mjs
```

The test builds seven workloads from source. It runs the actual `crb`,
client, gateway, worker and WasmCraft code with simulated files, timers and
rednet on four Lua nodes. It verifies warm placement, 21 routed calls,
five error responses and recovery. This includes malformed wire input,
recursion exhaustion and unsigned wraparound.

### CraftOS-PC cluster

For full computer emulation, use Python 3 and CrabCraft's
[simulation driver](https://github.com/r33drichards/crabcraft/blob/e869cd19c4d0914d3a0c5b995fd1ce8420b61c22/test/e2e_sim.py).
The driver expects these paths under the invoking user's home directory.

- `~/craftos2/mcp/target/release/craftos-mcp` from
  [craftos2 at 3e99fae](https://github.com/r33drichards/craftos2/tree/3e99fae03678cc384292bccccd0720e8b3e98766)
  with its embedded emulator and Lua library built
- `~/craftos2-rom` from
  [the matching ROM](https://github.com/MCJack123/craftos2-rom/tree/e6f63a1b168a4e37c5b06b090003219085f638cf)
- `~/wasmcraft/dist/wasmcraft.lua` from the WasmCraft revision above.
  This driver uses the home directory even when `WASMCRAFT_ROOT` is set.

Use the local traversal and Bloom builds above, with `CRABCRAFT_ROOT` set.
Run one simulator at a time because the emulator shares a temporary directory.

```sh
python3 tools/crabcraft-sim.py build/crab
```

The test boots a gateway, two single-slot workers and a client. It uses
`crb deploy` with the generated files and checks that the workloads run on
distinct workers. It checks both results, rejects unequal Bloom inputs,
then calls both workloads again. These are simulated directory slots.
Physical disks and HTTP distribution are outside the simulation.
