// Optional standalone distribution. All checking, code generation and execution
// take place on the user's computer, even when opened without a network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { capabilities } from '../src/compiler.mjs';
import { compileBrowser, writeBrowser } from '../src/browser.mjs';

const { root, bend } = capabilities(process.env.BEND_ROOT, null);
const repo = fileURLToPath(new URL('..', import.meta.url));
const output = path.resolve(process.argv[2] ?? 'build/playground.html');
fs.mkdirSync(path.dirname(output), { recursive: true });
const temp = fs.mkdtempSync(path.join(path.dirname(output), '.playground-'));
try {
  const samples = [
    ['traversal', 'Recursive traversal'], ['map-reduce','Array map and sum'],
    ['filter','Stable filter'], ['filter-sum','Filtered sum'],
    ['countdown','Tail recursion'], ['fib','Fibonacci'], ['fork','Binary tree'],
    ['pipeline','Prefix scan'], ['bloom','Bloom filter'], ['kernel','Arithmetic']
  ].map(([id, name]) => {
    const file = path.join(repo, 'examples', id);
    return {
      name, source: fs.readFileSync(file+'.bend','utf8'),
      graph: fs.existsSync(file+'.json') ? JSON.parse(fs.readFileSync(file+'.json')) : undefined,
      entry: id === 'fib' ? 'fib' : 'kernel', binary: ['fork','fib'].includes(id)
    };
  });
  const first = await compileBrowser(root, path.join(repo,'examples/traversal.bend'), {entry:'kernel'});
  writeBrowser(temp, root, first);
  const read = file => fs.readFileSync(path.join(temp, file), 'utf8');
  const {outputFiles} = await build({
    stdin: {
      resolveDir: temp,
      contents: `
        import { compileBend } from './compile.mjs';
        import { mount, fail } from './ui.mjs';
        import base from './base.bend';
        mount(${JSON.stringify(samples)}, (code, spec) => compileBend(code, spec, base)).catch(fail);
      `
    },
    write:false, bundle:true, format:'esm', minify:true, loader:{'.bend':'text'}
  });
  const html = read('index.html')
    .replace('<link rel="stylesheet" href="style.css">', () => '<style>' + read('style.css') + '</style>')
    .replace('<script type="module" src="./demo.mjs"></script>', () =>
      '<script type="module">' + outputFiles[0].text.replace(/<\/script/gi, '<\\/script') + '</script>')
    .replace('</footer>', () => `<details><summary>Bend compiler license</summary>
      <pre>Adapted from bendlang/bend ${bend}. Removed the Node loader, stripped types and bundled the checker and Base library.\n${read('LICENSE-Bend.txt').replaceAll('&','&amp;').replaceAll('<','&lt;')}</pre></details></footer>`);
  fs.writeFileSync(output, html, { flag:'wx' });
  console.log('Wrote ' + output);
} finally { fs.rmSync(temp, {recursive:true, force:true}); }
