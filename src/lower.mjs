// Lower the pinned Bend frontend's checked, first-order terms to expressions
// over one machine type (u32). A Bool is 0 or 1. A Nat must fit in one word
// and can only be introduced by conversion, a literal, or a proven countdown.
const constant = value => ({ op: 'const', value });
const variable = name => ({ op: 'var', name });
const binary = (op, x, y) => ({ op, args: [x, y] });
const branch = (cond, yes, no) => ({ op: 'if', cond, then: yes, else: no });
const failure = reason => { throw new Error('Unsupported Bend graph expression: ' + reason); };
const identities = new Map([['add', 0], ['mul', 1], ['xor', 0], ['or', 0], ['and', 0xffffffff]]);
const isConst = (x, n) => x?.op === 'const' && x.value === n;
const isVar = (x, name) => x?.op === 'var' && x.name === name;

function primitive(name, args) {
  const [x, y] = args;
  const op = name.slice(4);
  if (/^U32\.(add|sub|mul|div|mod|and|or|xor)$/.test(name)) return binary(op, x, y);
  if (/^U32\.is_(eq|ne|lt|le|gt|ge)$/.test(name)) return binary(op.slice(3), x, y);
  if (/^U32\.sh[lr]n?$/.test(name)) return binary(op.slice(0, 3), x, y ?? constant(1));
  if (/^Bool\.(and|or|xor)$/.test(name)) return binary(name.slice(5), x, y);
  switch (name) {
    case 'U32.is_even': return binary('eq', binary('and', x, constant(1)), constant(0));
    case 'U32.inc': return binary('add', x, constant(1));
    case 'U32.is_zero': return binary('eq', x, constant(0));
    case 'U32.not': return binary('xor', x, constant(0xffffffff));
    case 'Bool.not': return binary('eq', x, constant(0));
    case 'U32.from_nat':
    case 'U32.to_nat':
    case 'Bool.to_u32': return x;
    default: failure('primitive ' + name);
  }
}

// A constructor match on Nat supplies a predecessor in the positive arm.
// Keep nested matches as (original - depth), making the range explicit.
const countdown = new WeakMap();
function predecessor(x, by = 1) {
  const [base, distance] = countdown.get(x) ?? [x, 0];
  const pred = binary('sub', base, constant(distance + by));
  countdown.set(pred, [base, distance + by]);
  return pred;
}

// Match one or two constant base cases, then prove that both children
// decrease by 1..threshold. A continuation remembers left and right slots,
// so a join need not be commutative or associative.
function binaryRecursion(body, name) {
  const eq = (t, x) => t?.op === 'if' && t.cond.op === 'eq'
    && isConst(t.cond.args[1], 0) && x(t.cond.args[0]);
  const sub = (x, n) => x.op === 'sub' && isVar(x.args[0], 'p0') && isConst(x.args[1], n);
  if (!eq(body, x => isVar(x, 'p0')) || body.then.op !== 'const') return;
  const n = variable('p0');
  let threshold = 1, base = body.then, join = body.else;
  if (eq(join, x => sub(x, 1))) {
    if (join.then.op !== 'const') return;
    threshold = 2;
    if (base.value !== join.then.value) {
      base = base.value === 0 && join.then.value === 1 ? n : branch(body.cond, base, join.then);
    }
    join = join.else;
  }

  // Eliminate a pair of bindings only if the join uses each exactly once.
  // Preserve the join's operand order, even if it reverses the bindings.
  if (join.op === 'let' && join.body.op === 'let') {
    const inner = join.body.body;
    const [a, b] = inner.args ?? [];
    if (isVar(a, join.name) && isVar(b, join.body.name)) {
      join = binary(inner.op, join.value, join.body.value);
    } else if (isVar(b, join.name) && isVar(a, join.body.name)) {
      join = binary(inner.op, join.body.value, join.value);
    } else return;
  }
  if (!['add', 'sub', 'mul', 'div', 'mod', 'and', 'or', 'xor', 'shl', 'shr'].includes(join.op)) return;
  if (!join.args.every(call => call.op === 'call' && call.name === name &&
    (sub(call.args[0], 1) || (threshold === 2 && sub(call.args[0], 2))))) return;
  return branch(binary('lt', n, constant(threshold)), base, join);
}

export function lower(B, book, entries = ['kernel']) {
  if (book.hols) failure('incomplete program');
  if (!Array.isArray(entries)) failure('missing entry');
  for (const def of Object.values(book.tlds)) {
    if (!def.b && def.i?.length) failure('foreign implementation');
  }
  const strip = B.term_strip;
  const functions = Object.create(null);
  const active = new Set();
  let budget = 10000, nextId = 0;
  function consume() {
    if (--budget < 0) failure('expression limit (10000 nodes)');
  }
  function spine(t) {
    const args = [];
    while (t.$ === 'App') {
      args.unshift(t.x);
      t = strip(t.f);
    }
    if (t.$ !== 'Ref') failure('indirect call or closure');
    return [t.k, args];
  }
  function type(raw) {
    const t = strip(raw);
    if (t.$ === 'Ref' && ['U32', 'Nat', 'Bool'].includes(t.k) && book.tlds[t.k]?.b) return t.k;
    if (t.$ === 'ADT' && ['Array', 'List'].includes(t.k) && book.tlds[t.k]?.b
      && type(t.x.at(-1)) === 'U32') return t.k;
    failure('type ' + (t.k ?? t.$));
  }
  function signature(name) {
    const def = book.tlds[name];
    if (def?.$ !== 'Def' || def.b || def.i || def.x || !def.e) failure('function ' + name);
    let t = strip(def.T);
    const types = [];
    while (t.$ === 'All') {
      if (types.length >= 8 || t.q.$ === 'None') failure('expected up to eight live parameters');
      types.push(type(t.A));
      t = strip(t.B(B.Var(t.k, -types.length)));
    }
    return { def, types, result: type(t) };
  }
  function scalar(name) {
    if (active.has(name)) failure('mutual recursion through ' + name);
    if (functions[name]) return functions[name];
    const { def, types, result } = signature(name);
    if (![...types, result].every(t => ['U32', 'Nat', 'Bool'].includes(t))) failure('scalar ' + name);
    const params = types.map((_, i) => 'p' + i);
    const natParams = params.flatMap((_, i) => types[i] === 'Nat' ? [i] : []);
    active.add(name);
    const self = { name, arity: params.length, tail: false, nested: false };
    let body = expression(def.e, new Map(), self, true, params.map(variable));
    active.delete(name);
    if (self.nested) {
      const tree = params.length === 1 && natParams.length === 1 && binaryRecursion(body, name);
      if (!tree) failure('non-tail recursion in ' + name);
      body = tree;
    }
    const recursion = self.nested ? 'binary' : self.tail ? 'tail' : 'none';
    return functions[name] = { params, body, recursion, natParams };
  }

  // A multi-binding is simultaneous. Build every right-hand side in its
  // original scope, then introduce fresh names to avoid variable capture.
  function expression(raw, env, self, tail, params = []) {
    consume();
    const t = strip(raw);
    if (params.length) {
      const [x, ...rest] = params;
      if (t.$ === 'Lam') {
        return expression(t.f, new Map(env).set(t.i, x), self, tail, rest);
      }
      if (t.$ === 'Mat') {
        const second = strip(t.m);
        if (second.$ !== 'Mat' || strip(second.m).$ !== 'Efq') failure('expected two exhaustive match arms');
        const arms = new Map([[t.k, t.h], [second.k, second.h]]);
        const arm = (k, ps = rest) => expression(arms.get(k), env, self, tail, ps);
        if (arms.has('True') && arms.has('False')) return branch(x, arm('True'), arm('False'));
        if (arms.has('Zero') && arms.has('Succ')) {
          return branch(binary('eq', x, constant(0)), arm('Zero'), arm('Succ', [predecessor(x), ...rest]));
        }
      }
      failure('expected explicit parameters, Bool match or Nat countdown');
    }
    const value = v => expression(v, env, self, false);
    if (t.$ === 'Lit' && ['U32', 'Nat'].includes(t.k)) {
      if (!Number.isInteger(t.v) || t.v < 0 || t.v > 0xffffffff) failure('literal exceeds U32');
      return constant(t.v);
    }
    if (t.$ === 'Var' && env.has(t.i)) return env.get(t.i);
    if (t.$ === 'Ctr') {
      if (t.k === 'True' || t.k === 'False') return constant(Number(t.k === 'True'));
      if (t.k === 'Zero') return constant(0);
      if (t.k === 'Succ') {
        const x = value(t.x[0]);
        const pred = countdown.get(x);
        if (pred) return pred[1] === 1 ? pred[0] : predecessor(pred[0], pred[1] - 1);
        failure('Nat successor without a proven predecessor');
      }
    }
    if (t.$ === 'Let') {
      const next = new Map(env);
      const bindings = t.v.map((v, i) => {
        const name = 'v' + nextId++;
        next.set(t.i[i], variable(name));
        return { op: 'let', name, value: value(v) };
      });
      return bindings.reduceRight((body, bind) => ({ ...bind, body }), expression(t.f, next, self, tail));
    }
    if (t.$ === 'App' || t.$ === 'Ref') {
      const [name, xs] = spine(t);
      const def = book.tlds[name];
      if (def?.b && name === 'Bool.pick') {
        if (xs.length !== 4 || type(xs[0]) !== 'U32') failure('Bool.pick expects U32 branches');
        return branch(value(xs[1]), value(xs[2]), value(xs[3]));
      }
      const args = xs.map(value);
      if (def?.b) {
        if (def.n !== args.length) failure('partial primitive application ' + name);
        return primitive(name, args);
      }
      if (name === self?.name) {
        if (self.arity !== args.length) failure('partial recursive call');
        if (tail) self.tail = true;
        else self.nested = true;
      } else {
        const target = scalar(name);
        if (target.params.length !== args.length) failure('partial application of ' + name);
        if (target.recursion === 'binary') failure('binary recursion must be a direct entry');
      }
      return { op: 'call', name, args };
    }
    failure('term ' + (t.k ?? t.$));
  }

  // The checker specializes closed ~ arguments and leaves calls such as
  // Array.map~0. Resolve them from the pinned compiler's template table:
  // each key contains the checked specialization's arguments as JSON terms.
  // Inspecting this table lets us distinguish actual Base instances from
  // similarly named user functions without parsing any Bend source.
  function collection(entry, sig) {
    const [input] = sig.types;
    if (sig.types.length !== 1 || !['U32', 'List', 'Array'].includes(sig.result)) {
      failure('expected one List or Array and a U32, List or Array result');
    }
    const steps = [];
    function emit(op, from, options) {
      const id = 'stage' + steps.length;
      steps.push({ op, id, inputs: [from], ...options });
      return { id };
    }
    function synthetic(body) {
      const fn = '$map' + steps.length;
      functions[fn] = { params: ['p0'], body, recursion: 'none', natParams: [] };
      return fn;
    }
    function unary(body) {
      return body.op === 'call' && body.args.length === 1 && isVar(body.args[0], 'p0')
        ? body.name : synthetic(body);
    }
    const templates = new Map();
    for (const base of ['Array.map', 'Array.to_list', 'List.map', 'List.filter', 'List.foldl', 'List.foldr']) {
      if (!book.tlds[base]?.b) continue;
      for (const [key, name] of book.tmps[base] ?? []) templates.set(name, { base, key });
    }

    function apply(term, args) {
      // A closed template argument is either a function, a partial direct
      // call, or a lambda with no free variables.
      let f = strip(term);
      if (f.$ === 'Lam') return expression(f, new Map(), null, false, args);
      const env = new Map();
      for (const [i, x] of args.entries()) {
        const index = -(i + 1);
        env.set(index, x);
        f = B.App(f, B.Var('_', index));
      }
      return expression(f, env, null, false);
    }

    function reduce(source, op, seed, element = variable('p0')) {
      const identity = identities.get(op);
      if (identity === undefined) failure('unsupported reduction ' + op);
      if (!isConst(seed, identity)) failure('fold must start with the identity ' + identity);
      // A rejected element contributes the identity. This also preserves a
      // completely empty filtered result without transferring a dynamic count.
      const item = source.predicate ? branch(source.predicate, element, seed) : element;
      const row = isVar(item, 'p0') ? source : emit('map', source.id, { fn: synthetic(item) });
      return emit('reduce', row.id, { combine: op });
    }

    // Recognize structural traversal of a user-defined List function. Check
    // both arms, the exact tail argument, the base case and the combiner.
    // Only the head is in scope when lowering the per-element expression.
    // This rules out accidental reads from the tail or a running accumulator.
    function traverse(name, match, source, seed) {
      const second = strip(match.m);
      if (second.$ !== 'Mat' || strip(second.m).$ !== 'Efq') failure('expected Nil and Con cases');
      const arms = new Map([[match.k, match.h], [second.k, second.h]]);
      if (!arms.has('Nil') || !arms.has('Con')) failure('expected a List traversal');
      const nil = strip(arms.get('Nil'));
      const head = strip(arms.get('Con'));
      if (head.$ !== 'Lam' || strip(head.f).$ !== 'Lam') failure('expected head and tail binders');
      const tail = strip(head.f);
      const cons = strip(tail.f);
      const row = term => expression(term, new Map([[head.i, variable('p0')]]), null, false);
      const bound = (x, v) => strip(x).$ === 'Var' && strip(x).i === v.i;
      function recursion(t, arity) {
        t = strip(t);
        if (t.$ !== 'App') return;
        const [callee, args] = spine(t);
        if (name === callee && args.length === arity && bound(args[0], tail)) return args;
      }
      if (cons.$ === 'Ctr' && cons.k === 'Con' && nil.$ === 'Ctr' && nil.k === 'Nil') {
        if (source.predicate || seed || !recursion(cons.x[1], 1)) failure('expected map over the direct tail');
        return emit('map', source.id, { fn: synthetic(row(cons.x[0])) });
      }
      // Right fold: op(f(head), self(rest)). Tail fold: self(rest, op(acc, f(head))).
      // The allowed word operations are both associative and commutative.
      let update = cons;
      if (seed) {
        if (nil.$ !== 'Lam' || !bound(nil.f, nil) || cons.$ !== 'Lam') failure('expected a fold accumulator');
        const call = recursion(cons.f, 2);
        if (!call) failure('expected a tail call on the rest of the list');
        update = strip(call[1]);
      }
      const [callee, args] = spine(update);
      const op = callee.slice(4);
      if (!book.tlds[callee]?.b || !callee.startsWith('U32.') || !identities.has(op) || args.length !== 2) {
        failure('unsupported structural fold combiner ' + callee);
      }
      const i = args.findIndex(v => seed ? bound(v, cons) : recursion(v, 1));
      if (i < 0) failure('expected exactly one accumulator or recursive result');
      const initial = expression(seed ?? nil, new Map(), null, false);
      return reduce(source, op, initial, row(args[1 - i]));
    }

    function visit(raw, env) {
      consume();
      const t = strip(raw);
      if (t.$ === 'Var' && env.has(t.i)) return env.get(t.i);
      if (t.$ === 'Let') {
        const next = new Map(env);
        t.v.forEach((v, i) => next.set(t.i[i], visit(v, env)));
        return visit(t.f, next);
      }
      const [name, args] = spine(t);
      const instance = templates.get(name);
      if (!instance) {
        const { types } = signature(name);
        if (!['Array', 'List'].includes(types[0]) || types.length !== args.length ||
            types.length > 2 || (types.length === 2 && types[1] !== 'U32')) {
          failure('collection operation ' + name);
        }
        return inline(name, visit(args[0], env), args[1]);
      }
      const { base, key } = instance;
      const params = key.split('\n').map(line => JSON.parse(line));
      const source = visit(args[0], env);
      const fold = base === 'List.foldl' || base === 'List.foldr';
      if (source.predicate && !fold && base !== 'List.filter') {
        failure('List.filter must be terminal or feed a fold or filter');
      }
      if (base === 'Array.to_list') return source;
      if (fold) {
        // A fold lambda may map the element before combining it. Only
        // expressions independent of the accumulation order are parallel.
        const xs = [variable('acc'), variable('p0')];
        const combine = apply(params.at(-1), base === 'List.foldl' ? xs : xs.reverse());
        const i = combine.args?.findIndex(x => isVar(x, 'acc')) ?? -1;
        const usesAcc = x => x && typeof x === 'object' &&
          (isVar(x, 'acc') || Object.values(x).some(usesAcc));
        if (!identities.has(combine.op) || i < 0 || usesAcc(combine.args[1 - i])) {
          failure('fold must combine an independent element using one of add/mul/and/or/xor');
        }
        const seed = expression(args[1], new Map(), null, false);
        return reduce(source, combine.op, seed, combine.args[1 - i]);
      }
      const body = apply(params.at(-1), [variable('p0')]);
      if (base === 'List.filter') {
        // Delay compaction until we know whether the consumer actually
        // needs a list. A second filter only tests surviving elements.
        const predicate = source.predicate ? branch(source.predicate, body, constant(0)) : body;
        return { ...source, predicate };
      }
      return emit('map', source.id, { fn: unary(body) });
    }
    function inline(name, source, seed) {
      if (active.has(name)) failure('recursive collection helper ' + name);
      const t = strip(book.tlds[name].e);
      active.add(name);
      let result;
      if (t.$ === 'Mat') result = traverse(name, t, source, seed);
      else if (t.$ === 'Lam' && !seed) result = visit(t.f, new Map([[t.i, source]]));
      else failure('expected a collection helper or List traversal');
      active.delete(name);
      return result;
    }
    let output = inline(entry, { id: 'x' });
    if (output.predicate) output = emit('filter', output.id, { fn: unary(output.predicate) });
    if (!steps.length) output = emit('map', 'x', { fn: synthetic(variable('p0')) });
    return {
      entry, inputs: ['x'], output: output.id, steps, resultType: sig.result,
      arrayInputs: input === 'Array' ? ['x'] : [],
      listInputs: input === 'List' ? ['x'] : [],
    };
  }

  for (const entry of entries) {
    const sig = signature(entry);
    if (sig.types.some(t => t === 'Array' || t === 'List')) {
      if (entries.length !== 1) failure('collection entry in an explicit graph');
      const graph = collection(entry, sig);
      return { functions, graph };
    }
    if (sig.types.includes('Bool') || sig.result !== 'U32') failure('entry expects U32 or Nat parameters and U32 result');
    scalar(entry);
  }
  return { functions };
}
