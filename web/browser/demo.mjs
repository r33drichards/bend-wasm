import { createBend } from './app.mjs';
import { mount, fail } from './ui.mjs';
import oracle from './cpu-oracle.mjs';

try {
  const [spec, plan] = await Promise.all(['source.json','execution-plan.json'].map(async path => (await fetch(path)).json()));
  spec.binary = !!plan.binary;
  spec.name = spec.graph ? 'Compute graph' : spec.entry + '(…)';
  const compile = async (...args) => (await import('./compile.mjs')).compileBend(...args);
  await mount([spec], compile, { plan, createBend, oracle });
} catch (error) { fail(error); }
