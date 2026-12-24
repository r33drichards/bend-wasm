// Optional test preload. Install webgpu@0.6.2 locally to use it.
import { create, globals } from 'webgpu';
Object.assign(globalThis, globals);
const backend = process.env.BEND_DAWN_BACKEND;
Object.defineProperty(navigator, 'gpu', {
  configurable: true,
  value: create(backend ? ['backend=' + backend] : [])
});
