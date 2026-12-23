// A graph edge carries N u32s. Only a terminal reduction or filter changes its shape.
export const identities = { add: 0, mul: 1, and: 0xffffffff, or: 0, xor: 0 };

function implicitMap(functions, entry) {
  check(Object.hasOwn(functions, entry), 'missing function ' + entry);
  const arity = functions[entry].params.length;
  check(arity <= 4, 'a mapped entry takes at most four inputs');
  // A closed program uses one implicit lane. A caller can supply a larger
  // extent to broadcast the same expression over a vector.
  if (!arity) {
    functions.$broadcast = {params: ['p0'], recursion: 'none', body: { op: 'call', name: entry, args: [] }};
  }
  const inputs = ['x', 'y', 'z', 'w'].slice(0, arity || 1);
  return { inputs, steps: [{id:'result', op:'map', inputs, fn: arity ? entry : '$broadcast'}], output:'result' };
}

export function entriesFor(entry = 'kernel', graph) {
  if (graph == null) return [entry];
  if (!Array.isArray(graph.steps)) throw new Error('Expected a graph with a steps array');
  const entries = new Set();
  for (const step of graph.steps) {
    check(step && typeof step === 'object', 'expected step object');
    if (step.fn == null) continue;
    check(typeof step.fn === 'string', 'expected function name');
    entries.add(step.fn);
  }
  return [...entries];
}

function check(ok, why) {
  if (!ok) throw new Error('Invalid browser graph: ' + why);
}

function validate(graph, functions) {
  const { inputs, steps, output } = graph;
  const known = new Set();
  function declare(id) {
    check(typeof id === 'string' && /^[A-Za-z_]\w*$/.test(id) && !(id in Object.prototype), 'bad id ' + id);
    check(!known.has(id), 'duplicate id ' + id);
    known.add(id);
  }
  check(Array.isArray(inputs) && inputs.length > 0 && inputs.length <= 32, 'expected 1–32 inputs');
  inputs.forEach(declare);
  check(Array.isArray(steps) && steps.length > 0 && steps.length <= 256, 'expected 1–256 steps');
  for (const [index, s] of steps.entries()) {
    check(['map', 'scan', 'reduce', 'gather', 'scatter', 'filter'].includes(s.op), 'unknown operation ' + s.op);
    check(Array.isArray(s.inputs) && s.inputs.length >= 1 && s.inputs.length <= 4, 'expected 1–4 operands for ' + s.id);
    for (const ref of s.inputs) check(known.has(ref), 'unknown or forward reference ' + ref);
    declare(s.id);
    if (s.op === 'reduce' || s.op === 'filter') check(index === steps.length - 1, s.op + ' must be terminal');
    if (s.op === 'filter') check(s.fn != null && s.inputs.length === 1, 'filter requires a unary predicate');
    if (s.op === 'reduce' || s.op === 'scan') {
      check(typeof s.combine === 'string' && Object.hasOwn(identities, s.combine), 'unsupported combine ' + s.combine);
    } else check(s.combine == null, 'unexpected combine for ' + s.id);
    if (s.op === 'gather' || s.op === 'scatter') {
      check(s.inputs.length === 2 && s.fn == null, s.op + ' needs values and indices');
    } else if (s.fn != null) {
      check(typeof s.fn === 'string' && Object.hasOwn(functions, s.fn), 'missing function ' + s.fn);
      check(functions[s.fn].params.length === s.inputs.length, 'wrong arity for ' + s.fn);
    } else check(s.op !== 'map' && s.inputs.length === 1, 'missing function for ' + s.id);
  }
  check(output === steps.at(-1).id, 'output must be the final step');
  const needed = new Set([output]);
  for (const step of steps.toReversed()) {
    check(needed.has(step.id), 'unused step ' + step.id);
    for (const id of step.inputs) needed.add(id);
  }
  for (const id of inputs) check(needed.has(id), 'unused input ' + id);
}

// Fuse single-consumer maps. Each input edge is counted, so a shared
// producer (even f(x,x)) stays materialized and is evaluated just once.
function fuse(steps, functions) {
  const users = new Map(), live = new Map();
  for (const s of steps) for (const x of s.inputs) users.set(x, 1 + (users.get(x) ?? 0));
  for (const step of steps) {
    let s = step;
    if (['map', 'scan', 'reduce'].includes(s.op)) {
      for (const id of step.inputs) {
        const prev = live.get(id);
        if (users.get(id) !== 1 || prev?.op !== 'map') continue;
        const inputs = [...new Set(s.inputs.flatMap(x => x === id ? prev.inputs : [x]))];
        if (inputs.length > 4) continue;
        const params = inputs.map((_, i) => 'p' + i);
        const variable = x => ({ op: 'var', name: params[inputs.indexOf(x)] });
        const inner = { op: 'call', name: prev.fn, args: prev.inputs.map(variable) };
        const args = s.inputs.map(x => x === id ? inner : variable(x));
        const fn = '$fused' + live.size + '_' + id;
        functions[fn] = { params, recursion: 'none', body: s.fn ? { op: 'call', name: s.fn, args } : inner };
        live.delete(id);
        s = { ...s, inputs, fn };
      }
    }
    live.set(s.id, s);
  }
  return [...live.values()];
}

export function makePlan(lowered, {entry = 'kernel', graph, optimize = true} = {}) {
  const functions = { ...lowered.functions };
  check(!graph || !lowered.graph, 'an explicit graph requires scalar functions');
  // Callers may reuse or edit a graph after compiling it, but the plan's
  // argument order and lifetime information must stay in sync with its code.
  const source = structuredClone(graph ?? lowered.graph ?? implicitMap(functions, entry));
  validate(source, functions);
  const { inputs, output, steps } = source;
  const binary = Object.keys(functions).filter(k => functions[k].recursion === 'binary');
  if (binary.length) {
    check(binary.length === 1 && steps.length === 1 && steps[0].op === 'map' &&
      steps[0].fn === binary[0] && inputs.length === 1 && steps[0].inputs.length === 1,
      'binary recursion requires a single unary map');
  }
  return {
    version: 1, inputs, output, functions,
    ...(functions.$broadcast ? { broadcast: entry } : {}),
    arrayInputs: lowered.graph?.arrayInputs ?? [],
    ...(lowered.graph ? { collection: { entry: lowered.graph.entry, resultType: lowered.graph.resultType } } : {}),
    sourceSteps: steps,
    steps: optimize ? fuse(steps, functions) : steps,
    maxIterations: 4096, maxTasks: 1048576, maxDepth: 64,
    ...(binary.length ? { binary: binary[0] } : {})
  };
}

export function bindInputs(plan, data) {
  if (plan.broadcast && data === undefined) data = new Uint32Array(1);
  const values = data instanceof Uint32Array && plan.inputs.length === 1 ? { [plan.inputs[0]]: data } : data;
  let n;
  for (const key of plan.inputs) {
    const xs = values?.[key];
    if (!(xs instanceof Uint32Array)) throw new TypeError('Expected Uint32Array input ' + key);
    n ??= xs.length;
    if (xs.length !== n) throw new RangeError('Input lengths differ');
  }
  if (plan.arrayInputs?.length && (!n || (n & (n - 1)))) throw new RangeError('Bend Array needs a nonzero power of two length');
  if (plan.binary && n > plan.maxTasks) throw new RangeError('Input exceeds maxTasks');
  return values;
}
