// Copies the MediaPipe tasks-vision WASM (ES-module build, used by the module worker) from node_modules
// into public/ so it is served from the app's own origin and bundled into dist/. No network access.
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const dst = join(root, 'public', 'mediapipe', 'wasm');
mkdirSync(dst, { recursive: true });
for (const f of ['vision_wasm_module_internal.js', 'vision_wasm_module_internal.wasm']) {
  const from = join(src, f);
  const to = join(dst, f);
  if (!existsSync(from)) throw new Error(`Missing ${from}: run npm install`);
  if (existsSync(to) && statSync(to).size === statSync(from).size && statSync(to).mtimeMs >= statSync(from).mtimeMs) continue;
  copyFileSync(from, to);
  console.log(`copied ${f}`);
}
