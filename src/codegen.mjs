import { scalarWGSL, compileWGSL } from './wgsl.mjs';
import { compileWasm } from './wasm.mjs';
import { makePlan } from './plan.mjs';

// Split the checked recurrence into a leaf, two child arguments and a join.
// The lowering pass has proved that both children decrease and cannot alias.
function frontierShader(plan) {
  const { params, body } = plan.functions[plan.binary];
  const [left, right] = body.else.args;
  const scalar = body => ({ params, body, recursion: 'none' });
  const functions = {
    ...plan.functions,
    $done: scalar(body.cond), $base: scalar(body.then),
    $left: scalar(left.args[0]), $right: scalar(right.args[0]),
    $join: {
      params: ['a','b'], recursion: 'none',
      body: { op: body.else.op, args: ['a','b'].map(name => ({ op: 'var', name })) }
    }
  };
  const { code, names, needsStatus } = scalarWGSL({ ...plan, functions });
  if (needsStatus) throw new Error('Unsupported loop inside a binary recurrence');
  return `${code}
@group(0) @binding(0) var<storage,read_write> values: array<u32>;
@group(0) @binding(1) var<storage,read_write> children: array<u32>;
@group(0) @binding(2) var<uniform> level: vec4<u32>;
@group(0) @binding(3) var<storage,read_write> tasks: atomic<u32>;

@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= level.y) { return; }
  let i = level.x + id.x;
  if (level.z != 0u) {
    let child = children[i];
    if (child != 0u) {
      values[i] = ${names.get('$join')}(values[child], values[child+1u]);
    }
    return;
  }
  let x = values[i];
  if (${names.get('$done')}(x) != 0u) {
    children[i] = 0u;
    values[i] = ${names.get('$base')}(x);
  } else {
    let child = atomicAdd(&tasks, 2u);
    if (child + 1u >= level.w) { return; }
    children[i] = child;
    values[child] = ${names.get('$left')}(x);
    values[child+1u] = ${names.get('$right')}(x);
  }
}
`;
}

export function generate(lowered, options) {
  const plan = makePlan(lowered, options);
  const wasm = compileWasm(plan);
  const shaders = plan.binary ? {frontier: frontierShader(plan)} : compileWGSL(plan);
  plan.shaders = Object.keys(shaders);
  return { plan, wasm, shaders };
}
