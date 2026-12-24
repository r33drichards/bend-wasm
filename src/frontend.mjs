import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';
import { preflight } from './compiler.mjs';
import { lower } from './lower.mjs';

// The CLI verifies the checkout before loading these modules. Keep all filesystem
// work here so that the same lowering runs on books checked inside a browser.
export async function compileFrontend(root, file, entries = ['kernel'], { oracle = true } = {}) {
  preflight(file);
  const load = name => import(pathToFileURL(path.join(root, 'bend2', name)));
  const B = await load('bend.ts');
  const book = B.book_nil();
  try {
    await B.book_load(book, fs.realpathSync(file), '', new Map());
    B.book_valid(book);
    const ir = lower(B, book, entries);
    if (!oracle) return ir;
    const C = await load('comp.ts');
    return { ...ir, oracle: C.js_lib(book, true) };
  } catch (error) {
    if (error?.$ === 'Err') throw new Error(B.err_show(error));
    throw error;
  }
}

// Extract the pinned checker, without its Node-only file and hub loader.
// The CLI verifies an exact git revision before this transformation. Leave
// the original checkout untouched and include its license in every bundle.
export function portableChecker(root) {
  const source = fs.readFileSync(path.join(root, 'bend2/bend.ts'), 'utf8');
  const start = source.indexOf('export const BEND_DIR = ');
  const end = source.indexOf('export function tele_bind(');
  if (start < 0 || end <= start) throw new Error('Unexpected Bend file loader layout');
  const checker = (source.slice(0, start) + source.slice(end)).replace(/^import .* from "node:.*";$/gm, '');
  return '// Adapted from bendlang/bend bend2/bend.ts (Apache-2.0). Removed Node loader and types.\n'
    + stripTypeScriptTypes(checker);
}
