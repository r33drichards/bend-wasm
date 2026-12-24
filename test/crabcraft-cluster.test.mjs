import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const root = process.env.BEND_ROOT;
const crab = process.env.CRABCRAFT_ROOT;
const wasm = process.env.WASMCRAFT_ROOT;
const skip = !root || !crab || !wasm ? 'set BEND_ROOT, CRABCRAFT_ROOT and WASMCRAFT_ROOT' : false;

test('CrabCraft YAML deployment and typed calls via a simulated two-worker cluster', { skip }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'bend-crabcraft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CRABCRAFT_ROOT: resolve(crab), WASMCRAFT_ROOT: resolve(wasm) };
  function run(command, args) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  }
  for (const name of ['traversal', 'bloom', 'answer', 'kernel', 'filter', 'fib', 'map-reduce']) {
    const extra = name === 'bloom' ? ['--graph', 'examples/bloom.json'] :
      name === 'answer' ? ['--entry', 'main'] : name === 'fib' ? ['--entry', 'fib'] : [];
    run(process.execPath, ['bin/bend-wasm.mjs', 'build', 'examples/' + name + '.bend',
      '--target', 'crabcraft', '--bend-root', resolve(root), '--out', join(dir, name), ...extra]);
  }
  const output = run(process.env.LUA || 'lua5.4', ['test/crabcraft-cluster.lua', dir]);
  assert.match(output, /PASS: 7 warm reactors, 2 workers, 21 routed calls/);
});
