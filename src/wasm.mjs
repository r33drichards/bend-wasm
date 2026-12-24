// Minimal binary writer for the i32 subset of WebAssembly. No emcc, WAT
// parser, imports, or generated JavaScript are needed by the module.
function unsigned(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error('invalid Wasm index');
  const bytes = [];
  while (n >= 128) {
    bytes.push((n & 127) | 128);
    n >>>= 7;
  }
  return [...bytes, n];
}

// i32.const uses signed LEB128 even when the source language is unsigned.
function constant(n) {
  n |= 0;
  const bytes = [0x41];
  while (n < -64 || n > 63) {
    bytes.push((n & 127) | 128);
    n >>= 7;
  }
  return [...bytes, n & 127];
}

const vector = rows => [...unsigned(rows.length), ...rows.flat()];
const section = (id, data) => [id, ...unsigned(data.length), ...data];
const get = id => [0x20, ...unsigned(id)];
const set = id => [0x21, ...unsigned(id)];
const tee = id => [0x22, ...unsigned(id)];
const call = id => [0x10, ...unsigned(id)];
const I32 = 0x7f;
const END = 0x0b;
const LOAD = [0x28, 2, 0];
const STORE = [0x36, 2, 0];

const OPS = {
  eq: 0x46, ne: 0x47, lt: 0x49, gt: 0x4b, le: 0x4d, ge: 0x4f,
  add: 0x6a, sub: 0x6b, mul: 0x6c, div: 0x6e, mod: 0x70,
  and: 0x71, or: 0x72, xor: 0x73, shl: 0x74, shr: 0x76
};
const IDENTITY = { add: 0, mul: 1, and: 0xffffffff, or: 0, xor: 0 };

// Set the reason before trapping. This preserves unrelated WebAssembly errors.
const EXHAUSTED = 1, TASKS = 2, OUTPUT_LENGTH = 3;
const readGlobal = id => [0x23, id];
const writeGlobal = id => [0x24, id];
function scalar(plan, name, ids, reactor) {
  // A reactor must report bounded-recursion failures as wire errors and
  // remain callable. The browser executor instead catches a Wasm trap.
  const guard = (condition, reason) => [
    condition, 0x04, 0x40, constant(reason), writeGlobal(EXHAUSTED),
    reactor ? [constant(0), 0x0f] : 0x00, END
  ];
  const { params, body, recursion } = plan.functions[name];
  const tail = recursion === 'tail', binary = recursion === 'binary';
  const arity = params.length + Number(binary); // binary recursion receives depth
  let next = arity;
  const fuel = tail ? next++ : null;
  const f = ids.get(name);
  const env = new Map(params.map((param, i) => [param, i]));
  const code = [];

  if (reactor && (tail || binary)) {
    code.push(readGlobal(EXHAUSTED), 0x04, 0x40, constant(0), 0x0f, END);
  }
  if (tail) {
    code.push(constant(plan.maxIterations), set(fuel), 0x03, I32); // loop returning i32
  } else if (binary) {
    code.push(guard([get(params.length), constant(plan.maxDepth), OPS.ge], 2),
      guard([readGlobal(TASKS), 0x45], 3),
      readGlobal(TASKS), constant(1), OPS.sub, writeGlobal(TASKS));
  }

  // depth tracks the number of Wasm control labels between this expression
  // and the enclosing tail recursion loop. null denotes a non-tail position.
  function emit(expr, depth = null) {
    const { op, args } = expr;
    switch (op) {
      case 'const':
        code.push(constant(expr.value));
        return;
      case 'var':
        code.push(get(env.get(expr.name)));
        return;
      case 'let': {
        const previous = env.get(expr.name);
        emit(expr.value);
        code.push(set(next));
        env.set(expr.name, next++);
        emit(expr.body, depth);
        if (previous === undefined) env.delete(expr.name);
        else env.set(expr.name, previous);
        return;
      }
      case 'if': {
        emit(expr.cond);
        const nested = depth === null ? null : depth + 1;
        code.push(0x04, I32);
        emit(expr.then, nested);
        code.push(0x05);
        emit(expr.else, nested);
        code.push(END);
        return;
      }
      case 'call': {
        const id = ids.get(expr.name);
        for (const arg of args) emit(arg);
        if (id === f && tail) {
          if (depth === null) throw new Error('Non-tail call to ' + name);
          // Keep all arguments on the operand stack until they have been
          // evaluated, so a simultaneous parameter swap works as expected.
          code.push(guard([get(fuel), 0x45], 1), get(fuel), constant(1), OPS.sub, set(fuel));
          for (let i = args.length - 1; i >= 0; i--) code.push(set(i));
          code.push(0x0c, unsigned(depth));
        } else {
          if (plan.functions[expr.name].recursion === 'binary') {
            code.push(id === f ? [get(params.length), constant(1), OPS.add] : constant(0));
          }
          code.push(call(id));
        }
        return;
      }
      default: {
        if (!Object.hasOwn(OPS, op)) throw new Error('Unsupported Wasm expression ' + op);
        emit(args[0]);
        if (op === 'shl' || op === 'shr') {
          // Wasm masks shifts modulo 32. Bend defines large shifts as zero.
          const count = next++;
          emit(args[1]);
          code.push(tee(count), OPS[op], constant(0), get(count), constant(32), OPS.lt, 0x1b);
        } else if (op === 'div' || op === 'mod') {
          // Wasm would trap. Bend defines x / 0 = 0 and x % 0 = x.
          const lhs = next++, rhs = next++;
          code.push(set(lhs));
          emit(args[1]);
          code.push(tee(rhs), 0x04, I32, get(lhs), get(rhs), OPS[op],
            0x05, op === 'div' ? constant(0) : get(lhs), END);
        } else {
          emit(args[1]);
          code.push(OPS[op]);
        }
      }
    }
  }

  emit(body, 0);
  if (tail) code.push(END);
  return { arity, locals: next - arity, code };
}

// Place live vectors in disjoint slots of n U32s. Slot offsets are computed
// inside the module, so even multi-stage plans take a single host call.
function graph(plan, ids) {
  const lastUse = new Map();
  plan.steps.forEach((step, i) => step.inputs.forEach(id => lastUse.set(id, i)));
  lastUse.set(plan.output, plan.steps.length);
  const slots = new Map(plan.inputs.map((id, i) => [id, i]));
  const free = [];
  let count = slots.size;
  const N = 0, I = 1, ACC = 2, INDEX = 3;
  const address = (slot, i) => [
    constant(slot), get(N), OPS.mul, i, OPS.add, constant(2), OPS.shl
  ];
  const load = (id, i = get(I)) => [address(slots.get(id), i), LOAD];
  const code = [constant(0), writeGlobal(EXHAUSTED),
    constant(plan.maxTasks ?? 0), writeGlobal(TASKS)];

  for (const [index, step] of plan.steps.entries()) {
    const { op, inputs, fn, combine } = step;
    // Map and scan read each lane before overwriting it. Reduction writes
    // only after the entire loop. Gather can overwrite only its index buffer
    // and scatter must start with a fresh zero-filled destination.
    const retired = [...new Set(inputs)].filter(id => lastUse.get(id) === index);
    const reuse = retired.find(id => op !== 'scatter' && (op !== 'gather' || id !== inputs[0]));
    const out = slots.get(reuse) ?? free.pop() ?? count++;
    slots.set(step.id, out);
    const dest = i => address(out, i);
    const aggregate = op === 'scan' || op === 'reduce';
    if (aggregate) {
      if (!Object.hasOwn(IDENTITY, combine)) throw new Error('Unsupported combine ' + combine);
      code.push(constant(IDENTITY[combine]), set(ACC));
    }
    if (op === 'filter') code.push(constant(0), set(ACC));
    if (op === 'scatter') {
      // Clear reused slots before OR-ing collisions, including after a rerun.
      code.push(dest(constant(0)), constant(0), get(N), constant(2), OPS.shl, 0xfc, 11, 0);
    }

    code.push(constant(0), set(I), 0x02, 0x40, 0x03, 0x40, // block, loop
      get(I), get(N), OPS.ge, 0x0d, 1);                   // br_if done
    if (op === 'gather' || op === 'scatter') {
      if (op === 'gather') code.push(dest(get(I)));
      code.push(load(inputs[1]), tee(INDEX), get(N), OPS.lt);
      if (op === 'gather') {
        code.push(0x04, I32, load(inputs[0], get(INDEX)), 0x05, constant(0), END, STORE);
      } else {
        code.push(0x04, 0x40, dest(get(INDEX)), dest(get(INDEX)), LOAD,
          load(inputs[0]), OPS.or, STORE, END);
      }
    } else if (op === 'filter') {
      // Compact in place. The number of accepted lanes can never exceed
      // the read cursor, so this preserves order without clobbering input.
      code.push(load(inputs[0]), tee(INDEX), call(ids.get(fn)), 0x04, 0x40,
        dest(get(ACC)), get(INDEX), STORE,
        get(ACC), constant(1), OPS.add, set(ACC), END);
    } else if (aggregate || op === 'map') {
      if (op !== 'reduce') code.push(dest(get(I)));
      if (aggregate) code.push(get(ACC));
      for (const id of inputs) code.push(load(id));
      if (fn !== undefined && fn !== null) {
        if (plan.functions[fn].recursion === 'binary') code.push(constant(0));
        code.push(call(ids.get(fn)));
      }
      if (aggregate) code.push(OPS[combine], op === 'scan' ? tee(ACC) : set(ACC));
      if (op !== 'reduce') code.push(STORE);
    } else throw new Error('Unsupported Wasm step ' + op);

    code.push(get(I), constant(1), OPS.add, set(I), 0x0c, 0, END, END);
    if (op === 'reduce') code.push(dest(constant(0)), get(ACC), STORE);
    for (const id of retired) if (id !== reuse) free.push(slots.get(id));
  }
  const terminal = plan.steps.at(-1)?.op;
  code.push(terminal === 'filter' ? get(ACC) : terminal === 'reduce' ? constant(1) : get(N),
    writeGlobal(OUTPUT_LENGTH), address(slots.get(plan.output), constant(0)));
  return { arity: 1, locals: 3, code, slots: count };
}

// Both targets use the same i32 code and graph arena. The environment
// determines which entry points are exported and owns the remaining memory.
export function graphModule(plan, reactor = false, stages = []) {
  const names = Object.keys(plan.functions);
  const ids = new Map(names.map((name, id) => [name, id]));
  // Each entry reuses the same scalar code and is invoked in isolation.
  // Reserve the largest live arena, independent of the number of entries.
  const functions = names.map(name => scalar(plan, name, ids, reactor));
  const runIndex = functions.push(graph(plan, ids)) - 1;
  let slots = functions[runIndex].slots;
  const stageIndices = new Map();
  for (const { name, inputs, steps, output } of stages) {
    const run = graph({ ...plan, inputs, steps, output }, ids);
    stageIndices.set(name, functions.push(run) - 1);
    slots = Math.max(slots, run.slots);
  }
  const globals = [
    { initial: slots, mutable: false },
    ...[EXHAUSTED, TASKS, OUTPUT_LENGTH].map(() => ({ initial: 0, mutable: true }))
  ];
  return { functions, globals, runIndex, stageIndices, slots };
}

export function compileWasm(plan) {
  const { functions, globals, runIndex } = graphModule(plan);
  // Optional CPU tail of a GPU reduction. The GPU has already applied any
  // fused expression. Only combine the contiguous workgroup partials.
  const terminal = plan.steps.at(-1);
  const finish = terminal?.op === 'reduce';
  if (finish) functions.push(graph({
    inputs: ['partial'], output: 'total',
    steps: [{ id: 'total', op: 'reduce', inputs: ['partial'], combine: terminal.combine }]
  }, new Map()));
  return assemble({
    functions, globals, minPages: 1, maxPages: 32768,
    exports: [
      ['run', 0, runIndex], ['memory', 2, 0],
      ['slots', 3, 0], ['exhausted', 3, EXHAUSTED],
      ['outputLength', 3, OUTPUT_LENGTH],
      ...(finish ? [['finish', 0, runIndex + 1]] : [])
    ]
  });
}

export function assemble({functions, globals, exports, minPages, maxPages, data = []}) {
  const bodies = functions.map(({ locals, code }) => {
    const body = [locals ? [1, unsigned(locals), I32] : [0], code, END].flat(Infinity);
    return [...unsigned(body.length), ...body];
  });
  const bytes = Uint8Array.from([
    [0, 97, 115, 109, 1, 0, 0, 0],
    section(1, vector(functions.map(({ arity }) =>
      [0x60, ...unsigned(arity), ...Array(arity).fill(I32), 1, I32]))),
    section(3, vector(functions.map((_, id) => unsigned(id)))),
    section(5, [1, 1, ...unsigned(minPages), ...unsigned(maxPages)]),
    section(6, vector(globals.map(({ initial, mutable }) =>
      [I32, Number(mutable), ...constant(initial), END]))),
    section(7, vector(exports.map(([name, kind, index]) => {
      const key = new TextEncoder().encode(name);
      return [...unsigned(key.length), ...key, kind, ...unsigned(index)];
    }))),
    section(10, vector(bodies)),
    ...(data.length ? [section(11, vector(data.map(({ offset, bytes }) =>
      [0, ...constant(offset), END, ...unsigned(bytes.length), ...bytes])))] : [])
  ].flat());
  // The embedded QuickJS compiler returns bytes to WasmCraft for loading.
  // It has no WebAssembly API of its own.
  if (typeof WebAssembly !== 'undefined' && !WebAssembly.validate(bytes)) throw new Error('Generated invalid graph Wasm');
  return bytes;
}

// Instruction encoders for target-specific entry points.
export const i32 = {
  constant, unsigned, get, set, tee, call, readGlobal, writeGlobal,
  LOAD, STORE, OPS, END, EXHAUSTED, OUTPUT_LENGTH
};
