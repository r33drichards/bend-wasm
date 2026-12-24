import { createEngine } from './engine.mjs';

async function load(path) {
  const response = await fetch(new URL(path, import.meta.url));
  if (!response.ok) throw new Error(path + ' HTTP ' + response.status);
  return response;
}

export async function createBend(options = {}) {
  const plan = await (await load('execution-plan.json')).json();
  return createEngine(plan, {
    wasm: async () => (await load('app.wasm')).arrayBuffer(),
    shaders: async () => Object.fromEntries(await Promise.all(plan.shaders.map(async key =>
      [key, await (await load('kernels/' + key + '.wgsl')).text()])))
  }, options);
}
