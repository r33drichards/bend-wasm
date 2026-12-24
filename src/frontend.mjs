import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflight } from './compiler.mjs';
import { lower } from './lower.mjs';

// The CLI verifies the checkout before loading these modules. Keep all filesystem
// work here so that the same lowering runs on books checked inside a browser.
export async function compileFrontend(root, file, entries = ['kernel']) {
  preflight(file);
  const load = name => import(pathToFileURL(path.join(root, 'bend2', name)));
  const [B, C] = await Promise.all([load('bend.ts'), load('comp.ts')]);
  const book = B.book_nil();
  try {
    await B.book_load(book, fs.realpathSync(file), '', new Map());
    B.book_valid(book);
    const ir = lower(B, book, entries);
    return { ...ir, oracle: C.js_lib(book, true) };
  } catch (error) {
    if (error?.$ === 'Err') throw new Error(B.err_show(error));
    throw error;
  }
}
