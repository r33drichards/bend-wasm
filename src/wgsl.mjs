// WGSL ABI shared with gpu.mjs: inputs, outputs, optional block totals,
// optional error flag. Use numeric local names even for qualified Bend names.
const WIDTH = 128;
const ops = { add: '+', sub: '-', mul: '*', and: '&', or: '|', xor: '^' };
const comparisons = { eq: '==', ne: '!=', lt: '<', gt: '>', le: '<=', ge: '>=' };
const units = { add: 0, mul: 1, and: 0xffffffff, or: 0, xor: 0 };

// Make constants runtime values. WGSL rejects overflow at shader-creation
// time for constant expressions, whereas Bend specifies wrapping arithmetic.
const primitives = `
fn bend_const(x: u32) -> u32 { return x; }
fn bend_shl(x: u32, y: u32) -> u32 { return select(0u, x << (y & 31u), y < 32u); }
fn bend_shr(x: u32, y: u32) -> u32 { return select(0u, x >> (y & 31u), y < 32u); }
fn bend_div(x: u32, y: u32) -> u32 { return select(0u, x / max(1u, y), y != 0u); }
fn bend_mod(x: u32, y: u32) -> u32 { return select(x, x % max(1u, y), y != 0u); }`;

export function scalarWGSL(plan, entry) {
  const names = new Map();
  for (const [name, fn] of Object.entries(plan.functions)) {
    if (fn.recursion !== 'binary') names.set(name, 'bend_f' + names.size);
  }
  const reachable = new Set(entry === undefined ? names.keys() : [entry]);
  const definitions = [primitives];
  let needsStatus = false;
  function operation(t, args) {
    const [a, b] = args;
    if (t.op === 'call') {
      if (!names.has(t.name)) throw new Error('Unsupported WGSL call to ' + t.name);
      reachable.add(t.name);
      return `${names.get(t.name)}(${args.join(', ')})`;
    }
    if (t.op === 'const') return `bend_const(${t.value >>> 0}u)`;
    if (Object.hasOwn(ops, t.op)) return `(${a} ${ops[t.op]} ${b})`;
    if (Object.hasOwn(comparisons, t.op)) return `select(0u, 1u, ${a} ${comparisons[t.op]} ${b})`;
    if (['div', 'mod', 'shl', 'shr'].includes(t.op)) return `bend_${t.op}(${a}, ${b})`;
    throw new Error('Unsupported WGSL scalar expression: ' + t.op);
  }
  function expr(t, env) {
    if (t.op === 'var') {
      if (!env.has(t.name)) throw new Error('Unknown WGSL variable ' + t.name);
      return env.get(t.name);
    }
    return operation(t, (t.args ?? []).map(a => expr(a, env)));
  }
  // Iterating a Set also visits callees discovered during code generation.
  for (const name of reachable) {
    if (!names.has(name)) throw new Error('Unsupported WGSL function: ' + name);
    const { params, body, recursion } = plan.functions[name];
    const loop = recursion === 'tail';
    const env = new Map(params.map((p, i) => [p, (loop ? 'arg' : 'p') + i]));
    let counter = 0;
    const temp = () => 'v' + counter++;
    const lines = [];
    const line = (indent, code) => lines.push('  '.repeat(indent) + code);

    // A null destination means tail position. Keep control flow lazy, so
    // e.g. an untaken recursive call cannot consume the iteration budget.
    function emit(t, scope, depth, dest) {
      const value = x => {
        if (x.op === 'var' || x.op === 'const') return expr(x, scope);
        const v = temp();
        if (x.op === 'if' || x.op === 'let') {
          line(depth, `var ${v}: u32;`);
          emit(x, scope, depth, v);
        } else {
          line(depth, `let ${v} = ${operation(x, x.args.map(value))};`);
        }
        return v;
      };
      if (t.op === 'let') {
        const inner = new Map(scope).set(t.name, value(t.value));
        emit(t.body, inner, depth, dest);
      } else if (t.op === 'if') {
        line(depth, `if (${value(t.cond)} != 0u) {`);
        emit(t.then, scope, depth + 1, dest);
        line(depth, '} else {');
        emit(t.else, scope, depth + 1, dest);
        line(depth, '}');
      } else if (loop && t.op === 'call' && t.name === name && !dest) {
        line(depth, 'if (fuel == 0u) { atomicStore(&bend_error, 1u); return 0u; }');
        line(depth, 'fuel -= 1u;');
        // Snapshot arguments before assignment, including swaps of variables.
        const args = t.args.map(x => {
          const v = temp();
          line(depth, `let ${v} = ${value(x)};`);
          return v;
        });
        args.forEach((v, i) => line(depth, `arg${i} = ${v};`));
        line(depth, 'continue;');
      } else {
        line(depth, (dest ? dest + ' = ' : 'return ') + value(t) + ';');
      }
    }
    const signature = params.map((_, i) => `p${i}: u32`).join(', ');
    line(0, `fn ${names.get(name)}(${signature}) -> u32 {`);
    if (loop) {
      needsStatus = true;
      params.forEach((_, i) => line(1, `var arg${i} = p${i};`));
      line(1, `var fuel = ${plan.maxIterations}u;`);
      line(1, 'loop {');
    }
    emit(body, env, loop ? 2 : 1, null);
    if (loop) line(1, '}');
    line(0, '}');
    definitions.push(lines.join('\n'));
  }
  return { code: definitions.join('\n'), names, expr, needsStatus };
}

function kernel(plan, step, predicate = false) {
  const { op, inputs, fn, combine } = step;
  const bindings = [];
  function bind(name, access, type = 'array<u32>') {
    bindings.push(`@group(0) @binding(${bindings.length}) var<storage, ${access}> ${name}: ${type};`);
  }
  inputs.forEach((_, i) => bind('src' + i, 'read'));
  bind('dst', 'read_write', op === 'scatter' ? 'array<atomic<u32>>' : undefined);
  if (op === 'scan') bind('totals', 'read_write');
  const scalar = fn ? scalarWGSL(plan, fn) : null;
  if (scalar?.needsStatus) bind('bend_error', 'read_write', 'atomic<u32>');
  const args = inputs.map((_, i) => `src${i}[idx]`).join(', ');
  const value = fn ? `${scalar.names.get(fn)}(${args})` : 'src0[idx]';
  const item = predicate ? `select(0u, 1u, ${value} != 0u)` : value;
  const cooperative = op === 'reduce' || op === 'scan';
  const operator = ops[combine];
  let body;
  if (op === 'map') body = `if (idx < n) { dst[idx] = ${item}; }`;
  else if (op === 'gather') body = `if (idx < n) {
    let j = src1[idx];
    var x = 0u;
    if (j < n) { x = src0[j]; }
    dst[idx] = x;
  }`;
  else if (op === 'scatter') body = `if (idx < n) {
    let j = src1[idx];
    if (j < n) { atomicOr(&dst[j], src0[idx]); }
  }`;
  // The inclusive rank increases exactly at retained elements. Its old
  // value is a unique destination, independent of workgroup scheduling.
  else if (op === 'compact') body = `if (idx < n) {
    var previous = 0u;
    if (idx != 0u) { previous = src1[idx - 1u]; }
    if (src1[idx] != previous) { dst[previous] = src0[idx]; }
  }`;
  else if (op === 'carry') body = `if (idx < n && group > 0u) {
    dst[idx] = src0[group - 1u] ${operator} dst[idx];
  }`;
  else if (cooperative) {
    const init = `var x = ${units[combine]}u;
  if (idx < n) { x = ${item}; }
  tile[lane] = x;
  workgroupBarrier();`;
    // Every invocation participates in all barriers, even the padded lanes.
    if (op === 'reduce') body = `${init}
  for (var stride = ${WIDTH / 2}u; stride > 0u; stride >>= 1u) {
    if (lane < stride) { tile[lane] = tile[lane] ${operator} tile[lane + stride]; }
    workgroupBarrier();
  }
  if (lane == 0u && idx < n) { dst[group] = tile[0]; }`;
    else body = `${init}
  for (var stride = 1u; stride < ${WIDTH}u; stride <<= 1u) {
    if (lane >= stride) { x = tile[lane - stride] ${operator} x; }
    workgroupBarrier();
    tile[lane] = x;
    workgroupBarrier();
  }
  if (idx < n) { dst[idx] = x; }
  if (lane == 0u && idx < n) { totals[group] = tile[${WIDTH - 1}]; }`;
  } else throw new Error('Unsupported WGSL kernel ' + op);

  return `${bindings.join('\n')}
${scalar?.code ?? ''}
${cooperative ? `var<workgroup> tile: array<u32, ${WIDTH}>;` : ''}
@compute @workgroup_size(${WIDTH})
fn main(@builtin(workgroup_id) wg: vec3<u32>,
        @builtin(num_workgroups) grid: vec3<u32>,
        @builtin(local_invocation_index) lane: u32) {
  let group = wg.y * grid.x + wg.x;
  let idx = group * ${WIDTH}u + lane;
  let n = arrayLength(&${op === 'carry' ? 'dst' : 'src0'});
  ${body}
}
`;
}

export function compileWGSL(plan) {
  const shaders = {};
  plan.steps.forEach((source, i) => {
    const id = 'k' + i;
    const filter = source.op === 'filter';
    const step = filter ? { ...source, op: 'scan', combine: 'add' } : source;
    shaders[id] = kernel(plan, step, filter);
    // Only the initial level applies a fused map.
    if (step.fn && (step.op === 'reduce' || step.op === 'scan')) {
      shaders[id + '_fold'] = kernel(plan, { ...step, fn: null, inputs: ['partial'] });
    }
    if (step.op === 'scan') {
      shaders[id + '_carry'] = kernel(plan, { op: 'carry', combine: step.combine, inputs: ['prefix'] });
    }
    if (filter) shaders[id + '_compact'] = kernel(plan, { op: 'compact', inputs: ['items', 'ranks'] });
  });
  return shaders;
}
