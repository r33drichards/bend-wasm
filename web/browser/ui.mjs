import { interpret, bendOracle } from './reference.mjs';

const el = id => document.getElementById(id);
const set = (id, value) => { el(id).textContent = value; };
const number = n => n.toLocaleString('en-US');
const sample = xs => Array.from(xs.subarray(0, 10));
function inputs(plan, n) {
  let seed = 0x768;
  const data = {};
  for (const id of plan.inputs) {
    data[id] = Uint32Array.from({ length: n }, (_, i) => {
      if (plan.binary) return i % 10;
      if (plan.functions[plan.steps[0].fn]?.natParams?.length) return i % 32;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return [0, 1, 2, 255, 65536, 0x7fffffff, 0x80000000, 0xffffffff][i] ?? seed;
    });
  }
  if (data.widths && data.keys && data.queries) {
    data.widths.fill(n);
    for (let i = 0; i < n; i += 2) data.queries[i] = data.keys[i];
  }
  return data;
}

let download;
function draw(plan) {
  if (download) URL.revokeObjectURL(download);
  download = URL.createObjectURL(new Blob([JSON.stringify(plan, null, 2)], {type:'application/json'}));
  el('download').href = download;
  el('download').hidden = false;
  const device = el('device');
  const hybrid = device.querySelector('option[value="hybrid"]');
  if (plan.steps.at(-1).op === 'reduce') {
    if (!hybrid) device.add(new Option('Hybrid', 'hybrid'));
  } else if (hybrid) {
    if (device.value === 'hybrid') device.value = 'auto';
    hybrid.remove();
  }
  const flow = el('flow');
  flow.replaceChildren();
  function row(title, detail) {
    const node = document.createElement('div');
    node.className = 'stage';
    const label = document.createElement('span');
    label.textContent = detail;
    node.append(title, label);
    flow.append(node);
  }
  row('Input', plan.inputs.join(', '));
  for (const s of plan.steps) {
    const op = plan.binary ? 'Fork + join' :
      s.fn && ['scan', 'reduce'].includes(s.op) ? 'map + ' + s.op : s.op;
    row(op, s.inputs.join(', ') + ' → ' + s.id);
  }
  set('fusion', (plan.sourceSteps.length - plan.steps.length) + ' steps fused');
}

export async function mount(examples, compile, built) {
  let spec, app, previous, plan;
  const selector = el('example');
  for (const [i, example] of examples.entries()) selector.add(new Option(example.name, i));
  selector.hidden = examples.length === 1;
  function select() {
    spec = examples[Number(selector.value)];
    el('source').value = spec.source;
    set('title', selector.hidden ? spec.name : '');
    set('hint', spec.graph ? 'Edits recompile the functions used by the existing graph.' :
      'Edit ' + spec.entry + ' and run again to recompile locally.');
    const sizes = spec.binary ? [8, 64, 256, 1024] : [1, 64, 1024, 4096, 16384, 65536];
    el('length').replaceChildren();
    for (const n of sizes) el('length').add(new Option(number(n), n, false, n === (spec.binary ? 8 : 1024)));
    return run();
  }
  async function run() {
    const controls = document.querySelectorAll('button, select');
    for (const control of controls) control.disabled = true;
    el('source').readOnly = true;
    set('status', 'Running…');
    el('result').className = el('status').className = '';
    for (const id of ['time', 'read', 'passes', 'backend', 'stats', 'result']) set(id, '—');
    try {
      const source = el('source').value;
      let device = el('device').value;
      const n = Number(el('length').value);
      const changed = source !== spec.source;
      if (!app || previous.spec !== spec || previous.source !== source || previous.device !== device) {
        await app?.destroy();
        app = undefined;
        el('flow').replaceChildren();
        el('download').hidden = true;
        set('fusion', '');
        const fresh = !changed && built ? built : await compile(source, spec);
        plan = fresh.plan;
        draw(plan);
        device = el('device').value;
        app = await fresh.createBend({ device });
        previous = { spec, source, device };
      }
      const data = inputs(plan, n);
      const result = await app.process(data);
      const stats = app.stats();
      set('backend', stats.device === 'hybrid' ? 'Hybrid' : stats.device === 'webgpu' ? 'WebGPU' : stats.fallback ? 'Wasm (fallback)' : 'Wasm');
      set('time', stats.elapsedMs.toFixed(2) + ' ms');
      set('passes', stats.dispatches);
      set('read', number(stats.downloadedBytes) + ' B');
      const samples = Object.fromEntries(plan.inputs.map(k => [k, sample(data[k])]));
      set('stats', JSON.stringify({ samples, ...stats }, null, 2));
      const useOracle = built && !changed && n <= 4096;
      const expected = useOracle ? bendOracle(plan, data, built.oracle) : interpret(plan, data);
      const mismatch = result.findIndex((x, i) => x !== expected[i]);
      if (mismatch !== -1 || result.length !== expected.length) throw new Error('Reference mismatch at index ' + mismatch);
      set('status', '✓ Matches ' + (useOracle ? 'Bend JS' : 'unfused IR'));
      set('result', '[' + sample(result).join(', ') + (result.length > 10 ? ', …' : '') + ']');
      document.title = 'PASS · Bend';
    } catch (error) { fail(error); }
    finally {
      for (const control of controls) control.disabled = false;
      el('source').readOnly = false;
    }
  }

  selector.onchange = select;
  el('reset').onclick = select;
  el('run').onclick = run;
  await select();
}

export function fail(error) {
  set('status', 'Failed');
  set('result', error.message);
  el('result').className = el('status').className = 'error';
  document.title = 'FAIL · Bend';
}
