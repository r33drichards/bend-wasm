import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { compileFrontend } from './frontend.mjs';
import { entriesFor } from './plan.mjs';
import { generate } from './codegen.mjs';

export async function compileBrowser(root, file, options = {}) {
  options = { entry: 'kernel', ...structuredClone(options) };
  const lowered = await compileFrontend(root, file, entriesFor(options.entry, options.graph));
  return { ...generate(lowered, options), oracle: lowered.oracle, source: fs.readFileSync(file, 'utf8'), options };
}

// Ship the same pinned checker, without its Node-only file and hub loader.
// The CLI verifies an exact git revision before this transformation. Leave
// the original checkout untouched and include its license in every bundle.
export function browserChecker(root) {
  const source = fs.readFileSync(path.join(root, 'bend2/bend.ts'), 'utf8');
  const start = source.indexOf('export const BEND_DIR = ');
  const end = source.indexOf('export function tele_bind(');
  if (start < 0 || end <= start) throw new Error('Unexpected Bend file loader layout');
  const checker = (source.slice(0, start) + source.slice(end)).replace(/^import .* from "node:.*";$/gm, '');
  return '// Adapted from bendlang/bend bend2/bend.ts (Apache-2.0). Removed Node loader and types.\n'
    + stripTypeScriptTypes(checker);
}

export function writeBrowser(dir, root, compiled) {
  const { plan, wasm, shaders, source, oracle, options } = compiled;
  const write = (file, bytes) => fs.writeFileSync(path.join(dir, file), bytes);
  const json = (file, obj) => write(file, JSON.stringify(obj, null, 2) + '\n');
  fs.mkdirSync(path.join(dir, 'kernels'));
  for (const [name, code] of Object.entries(shaders)) write('kernels/' + name + '.wgsl', code);
  write('app.wasm', wasm);
  write('cpu-oracle.mjs', oracle);
  json('execution-plan.json', plan);
  json('source.json', { source, ...options });
  for (const name of ['cpu', 'gpu', 'frontier', 'engine', 'plan', 'reference', 'lower', 'codegen', 'wasm', 'wgsl']) {
    fs.copyFileSync(new URL('./' + name + '.mjs', import.meta.url), path.join(dir, name + '.mjs'));
  }
  for (const file of ['index.html', 'app.mjs', 'compile.mjs', 'demo.mjs', 'ui.mjs', 'style.css']) {
    fs.copyFileSync(new URL('../web/browser/' + file, import.meta.url), path.join(dir, file));
  }
  write('checker.mjs', browserChecker(root));
  fs.copyFileSync(path.join(root, 'bend2/base.bend'), path.join(dir, 'base.bend'));
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(dir, 'LICENSE-Bend.txt'));
}
