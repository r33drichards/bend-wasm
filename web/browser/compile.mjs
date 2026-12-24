import * as B from './checker.mjs';
import { lower } from './lower.mjs';
import { entriesFor } from './plan.mjs';
import { generate } from './codegen.mjs';
import { createEngine } from './engine.mjs';

// No eval, server, filesystem, package resolution, or JS code generation.
// This entry accepts exactly one source string and the pinned Base library.
async function loadBase() {
  const response = await fetch(new URL('base.bend', import.meta.url));
  if (!response.ok) throw new Error('Failed to load base.bend');
  return response.text();
}

export async function compileBend(source, { entry = 'kernel', graph, optimize = true } = {}, base) {
  graph = structuredClone(graph);
  const book = B.book_nil();
  const parse = text => B.parse_book(book, '/', text, '', Object.create(null));
  try {
    let useBase = false;
    const body = source.split('\n').map(line => {
      if (!/^\s*import\b/.test(line)) return line;
      if (!/^\s*import\s+Base\s*(#.*)?$/.test(line)) throw new Error('Browser compilation only supports import Base');
      useBase = true;
      return '';
    }).join('\n');
    if (useBase) {
      parse(base ?? await loadBase());
      for (const k of book.order) book.tlds[k].b = true;
    }
    parse(body);
    B.book_valid(book);
    const lowered = lower(B, book, entriesFor(entry, graph));
    const compiled = generate(lowered, { entry, graph, optimize });
    const assets = { wasm: () => compiled.wasm, shaders: () => compiled.shaders };
    return { ...structuredClone(compiled), createBend: options => createEngine(compiled.plan, assets, options) };
  } catch (error) {
    if (error?.$ === 'Err') throw new Error(B.err_show(error));
    throw error;
  }
}
