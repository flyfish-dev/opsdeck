import { build } from 'esbuild';
import { readdir, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const files=(await readdir(path.join(root,'tests'))).filter(f=>f.endsWith('.test.ts')).sort();
await mkdir(path.join(root,'.test-build'),{recursive:true});
await build({entryPoints:files.map(f=>path.join(root,'tests',f)),outdir:path.join(root,'.test-build'),bundle:true,platform:'node',format:'esm',packages:'external',target:'node22',outExtension:{'.js':'.mjs'},logLevel:'warning'});
const child=spawn(process.execPath,['--test',...files.map(f=>path.join(root,'.test-build',f.replace(/\.ts$/,'.mjs')))],{cwd:root,stdio:'inherit'});
child.on('exit',code=>{process.exitCode=code??1;});
child.on('error',error=>{console.error(error);process.exitCode=1;});
