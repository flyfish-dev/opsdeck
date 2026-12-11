import { build } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only the browser application is published. The local gateway, credentials,
// native storage and all real ledgers are absent from this build.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await build({
  root,
  mode: 'public-demo',
  base: '/demo/',
  build: { outDir: path.join(root, 'website/public/demo'), emptyOutDir: true },
});
