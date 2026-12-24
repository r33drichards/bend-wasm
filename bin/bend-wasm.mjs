#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileCrabcraft, writeCrabcraft } from '../src/crabcraft.mjs';
import { compileBrowser, writeBrowser } from '../src/browser.mjs';
import { compileWebGPU } from '../src/webgpu.mjs';
import { parseArgs } from 'node:util';
import { capabilities, emit, run } from '../src/compiler.mjs';
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'bend-root': { type: 'string' }, graph: { type: 'string' }, 'no-fusion': { type: 'boolean' }, emcc: { type: 'string', default: 'emcc' },
    name: { type: 'string' }, 'base-url': { type: 'string' },
    entry: { type: 'string' }, out: { type: 'string' }, target: { type: 'string', default: 'wasm' }, help: { type: 'boolean' }
  }});
  if (values.help || !positionals.length) {
    console.log(`bend-wasm doctor --bend-root PATH [--target TARGET]
bend-wasm build INPUT.bend --bend-root PATH --out NEW_DIRECTORY
  --target wasm       Pure programs with a Node launcher (default)
  --target webgpu     [--entry kernel] (U32 subset)
  --target browser    [--entry kernel | --graph FILE.json] [--no-fusion] (Wasm + WebGPU)
  --target crabcraft  [--entry kernel | --graph FILE.json] [--no-fusion] [--name NAME] [--base-url URL]`);
  } else {
    const [command, file, ...extra] = positionals;
    const browser = values.target === 'browser';
    const crab = values.target === 'crabcraft';
    if (!crab && (values.name !== undefined || values['base-url'] !== undefined)) throw new Error('--name and --base-url require --target crabcraft');
    if ((browser || crab) && values.graph !== undefined && values.entry !== undefined) throw new Error('Choose either --entry or --graph');
    values.entry ??= 'kernel';
    if (!browser && !crab && (values.graph !== undefined || values['no-fusion'])) throw new Error('--graph and --no-fusion require --target browser or crabcraft');
    if (!['wasm', 'webgpu', 'browser', 'crabcraft'].includes(values.target)) throw new Error('Unsupported target: use wasm, webgpu, browser or crabcraft; CUDA/Metal translation is not implemented');
    if (extra.length || !['doctor', 'build'].includes(command)) throw new Error('Expected doctor or build; use --help');
    const info = capabilities(values['bend-root'], values.target === 'wasm' ? values.emcc : null);
    Object.assign(info, values.target === 'webgpu' ? { target: 'WGSL U32 subset; browser buffer ABI v1', gpu: 'requires WebGPU adapter at execution', threads: null } : {});
    if (browser) Object.assign(info, {target: 'browser graph v1', gpu: 'optional WebGPU', threads: 1});
    if (crab) Object.assign(info, {target: 'CrabCraft v0 reactor', gpu: false, threads: 1});
    if (command === 'doctor') console.log(JSON.stringify(info, null, 2));
    else {
      if (!file || !values.out) throw new Error('build requires INPUT.bend and --out NEW_DIRECTORY');
      const out = path.resolve(values.out);
      if (fs.existsSync(out)) throw new Error('Output already exists; choose a new directory to preserve existing work');
      const gpu = values.target === 'webgpu';
      let compiled;
      if (browser || crab) {
        const graph = values.graph !== undefined ? JSON.parse(fs.readFileSync(values.graph, 'utf8')) : undefined;
        if (graph === null) throw new Error('Expected a graph object');
        const options = { entry: values.entry, optimize: !values['no-fusion'], graph };
        compiled = crab
          ? await compileCrabcraft(info.root, file, { ...options, name: values.name, baseUrl: values['base-url'] })
          : await compileBrowser(info.root, file, options);
      } else if (gpu) compiled = await compileWebGPU(info.root, file, values.entry);
      else compiled = await emit(info.root, file);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const temp = fs.mkdtempSync(path.join(path.dirname(out), '.bend-wasm-'));
      try {
        if (crab) writeCrabcraft(temp, compiled);
        else if (browser) writeBrowser(temp, info.root, compiled);
        else if (gpu) {
          fs.writeFileSync(path.join(temp, 'shader.wgsl'), compiled.shader);
          fs.writeFileSync(path.join(temp, 'cpu-oracle.mjs'), compiled.oracle);
          fs.writeFileSync(path.join(temp, 'abi.json'), JSON.stringify(compiled.abi, null, 2));
          for (const name of ['index.html', 'runner.mjs']) fs.copyFileSync(fileURLToPath(new URL('../web/' + name, import.meta.url)), path.join(temp, name));
        } else {
          fs.writeFileSync(path.join(temp, 'program.c'), compiled);
          run(values.emcc, [path.join(temp, 'program.c'), '-O2', '-mtail-call', '-sALLOW_MEMORY_GROWTH=1', '-sMAXIMUM_MEMORY=1073741824', '-sSTACK_SIZE=8388608', '-sENVIRONMENT=node', '-o', path.join(temp, 'program.cjs')], {
            env: { ...process.env, EM_CACHE: path.resolve(process.env.BEND_WASM_CACHE ?? path.join(path.dirname(out), '.emcache')) }
          });
        }
        // A reactor named "build" owns build.json as its deployed schema.
        const metadata = crab && compiled.name === 'build' ? 'build-info.json' : 'build.json';
        fs.writeFileSync(path.join(temp, metadata), JSON.stringify(info, null, 2) + '\n');
        fs.renameSync(temp, out);
      } catch (error) {
        fs.rmSync(temp, { recursive: true, force: true });
        throw error;
      }
      if (crab) console.log(`Built ${out}/${compiled.name}.{wasm,wit,json,yml} and ${compiled.name}-cluster.lua\n` +
        compiled.functions.map(f => f.address).join('\n'));
      else if (browser) console.log(`Built ${out}/app.mjs (Wasm + WebGPU). Serve ${out} over localhost or HTTPS.`);
      else if (gpu) console.log(`Generated ${out}/shader.wgsl and browser test harness`);
      else console.log(`Built ${out}/program.wasm\nRun: node ${out}/program.cjs`);
    }
  }
} catch (error) {
  console.error('bend-wasm: ' + (error?.message ?? String(error)));
  process.exitCode = 1;
}
