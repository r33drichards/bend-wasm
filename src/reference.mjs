import { bindInputs, identities } from './plan.mjs';

const ops = {
  add: (a,b) => a+b, sub: (a,b) => a-b, mul: Math.imul,
  div: (a,b) => b ? Math.floor(a/b) : 0, mod: (a,b) => b ? a%b : a,
  and: (a,b) => a&b, or: (a,b) => a|b, xor: (a,b) => a^b,
  shl: (a,b) => b < 32 ? a<<b : 0, shr: (a,b) => b < 32 ? a>>>b : 0,
  lt: (a,b) => a<b, le: (a,b) => a<=b, gt: (a,b) => a>b, ge: (a,b) => a>=b,
  eq: (a,b) => a===b, ne: (a,b) => a!==b
};

// Independent, unfused interpreter. A checked Bend JS library may replace
// the scalar evaluator for differential tests of the lowering itself.
export function interpret(plan, data, oracle) {
  const values = new Map(Object.entries(bindInputs(plan, data)));
  const n = values.get(plan.inputs[0]).length;
  let tasks = 0;
  function invoke(name, args, depth = 0) {
    const f = plan.functions[name];
    if (f.recursion === 'binary') {
      if (++tasks > plan.maxTasks) throw new RangeError('Exceeded maxTasks');
      if (depth >= plan.maxDepth) throw new RangeError('Exceeded maxDepth');
    }
    function evalExpr(e, env) {
      const sub = child => evalExpr(child, env);
      switch (e.op) {
        case 'var': return env[e.name];
        case 'const': return e.value;
        case 'if': return sub(e.cond) ? sub(e.then) : sub(e.else);
        case 'let': return evalExpr(e.body, { ...env, [e.name]: sub(e.value) });
        case 'call': {
          const next = e.args.map(sub);
          if (e.name === name && f.recursion === 'tail') return { next };
          return invoke(e.name, next, depth + 1);
        }
        default: return ops[e.op](sub(e.args[0]), sub(e.args[1])) >>> 0;
      }
    }
    for (let i = 0; i <= plan.maxIterations; i++) {
      const r = evalExpr(f.body, Object.fromEntries(f.params.map((p,j) => [p,args[j]])));
      if (typeof r === 'number') return r;
      args = r.next;
    }
    throw new RangeError('Exceeded maxIterations');
  }
  for (const s of plan.sourceSteps ?? plan.steps) {
    const xs = s.inputs.map(key => values.get(key));
    const out = new Uint32Array(s.op === 'reduce' ? 1 : n);
    let acc = identities[s.combine], kept = 0;
    for (let i = 0; i < n; i++) {
      if (s.op === 'gather') out[i] = xs[0][xs[1][i]] ?? 0;
      else if (s.op === 'scatter') {
        const at = xs[1][i];
        if (at < n) out[at] |= xs[0][i];
      } else {
        const args = xs.map(x => x[i]);
        const item = !s.fn ? args[0] : oracle ? oracle[s.fn](...args) : invoke(s.fn, args);
        if (s.op === 'map') out[i] = item;
        else if (s.op === 'filter') {
          if (item) out[kept++] = args[0];
        }
        else {
          acc = ops[s.combine](acc, item) >>> 0;
          if (s.op === 'scan') out[i] = acc;
        }
      }
    }
    if (s.op === 'reduce') out[0] = acc;
    values.set(s.id, s.op === 'filter' ? out.slice(0, kept) : out);
  }
  return values.get(plan.output);
}

export function bendOracle(plan, data, oracle) {
  if (plan.broadcast) {
    const {x} = bindInputs(plan, data);
    return new Uint32Array(x.length).fill(oracle[plan.broadcast]());
  }
  if (!plan.collection) return interpret(plan, data, oracle);
  const xs = bindInputs(plan, data)[plan.inputs[0]];
  const { entry, resultType } = plan.collection;
  const arg = plan.arrayInputs.length ? Array.from(xs) :
    xs.reduceRight((tail, head) => ({ $: 'Con', head, tail }), { $: 'Nil' });
  const result = oracle[entry](arg);
  if (resultType === 'U32') return Uint32Array.of(result);
  if (resultType === 'Array') return Uint32Array.from(result);
  const values = [];
  for (let p = result; p.$ !== 'Nil'; p = p.tail) values.push(p.head);
  return Uint32Array.from(values);
}
