import { build } from 'esbuild';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(root,'portable');await mkdir(output,{recursive:true});
const result=await build({entryPoints:[path.join(root,'src/main.tsx')],bundle:true,write:false,outfile:path.join(output,'app.js'),format:'iife',platform:'browser',target:['es2022'],minify:true,legalComments:'inline',define:{'process.env.NODE_ENV':'"production"'},logLevel:'warning'});
const javascript=result.outputFiles.find(f=>f.path.endsWith('.js')).text.replace(/<\/script/gi,'<\\/script');
const css=result.outputFiles.find(f=>f.path.endsWith('.css'))?.text||'';
const pkg=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
const portableName=`OpsDeck-v${pkg.version}.html`;
const title=`OpsDeck v${pkg.version} · 离线便携版`;
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title}</title><style>${css}</style></head><body><div id="root"></div><noscript>请启用JavaScript后打开本机账套。</noscript><script>${javascript}</script></body></html>`;
await writeFile(path.join(output,portableName),html);
console.log(`Built portable HTML: ${Buffer.byteLength(html)} bytes. No CDN, no external assets.`);
await writeFile(path.join(output,'build-info.json'),JSON.stringify({version:pkg.version,createdAt:new Date().toISOString(),file:portableName},null,2));
