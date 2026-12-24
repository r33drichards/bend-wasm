import path from 'node:path';
import fs from 'node:fs';
import { compileFrontend } from './frontend.mjs';
import { entriesFor, makePlan } from './plan.mjs';
import { crabSchema } from './crab-schema.mjs';
import { clusterClient, distribution } from './crab-cluster.mjs';
import { compileReactor } from './crab-reactor.mjs';

export async function compileCrabcraft(root, file, options = {}) {
  const { entry = 'kernel', graph, name = path.parse(file).name, baseUrl } = options;
  const lowered = await compileFrontend(root, file, entriesFor(entry, graph), { oracle: false });
  const plan = makePlan(lowered, options);
  const mode = plan.broadcast ? 'nullary' : graph || plan.collection ? 'vector' : 'scalar';
  const split = distribution(plan);
  const api = crabSchema({
    stages: split.stages,
    name, baseUrl, mode, inputs: plan.broadcast ? [] : plan.inputs,
    reduce: plan.steps.at(-1).op === 'reduce'
  });
  const wasm = compileReactor(plan, api, split.stages);
  const cluster = clusterClient(plan, {name, ...api}, wasm, split);
  return { name, wasm, cluster, ...api };
}

export function writeCrabcraft(dir, { name, wasm, wit, schema, manifest, cluster }) {
  fs.writeFileSync(path.join(dir, name + '-cluster.lua'), cluster);
  for (const [ext, content] of Object.entries({ wasm, wit, json: schema, yml: manifest })) {
    fs.writeFileSync(path.join(dir, name + '.' + ext), content);
  }
}
