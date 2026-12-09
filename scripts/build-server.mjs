import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await build({ entryPoints: [path.join(root, 'server/gateway.mjs')], outfile: path.join(root, '.server/gateway.mjs'), bundle: true,
  platform: 'node', format: 'esm', target: 'node24', packages: 'external', sourcemap: true, logLevel: 'info' });
