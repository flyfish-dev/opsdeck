import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTaxGateway } from '../.server/gateway.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../dist');
const version=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version;
const gateway=await createTaxGateway();
const port=gateway.config.port;
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('OPSDECK_PORT must be an integer from 1024 to 65535.');
const mime={'.html':'text/html;charset=utf-8','.js':'text/javascript;charset=utf-8','.css':'text/css;charset=utf-8','.json':'application/json;charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
const server=http.createServer(async(req,res)=>{
  if(await gateway.handle(req,res))return;
  if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);res.end();return;}
  try{
    const requested=decodeURIComponent(new URL(req.url||'/',`http://127.0.0.1:${port}`).pathname);
    const file=path.resolve(root,'.'+(requested==='/'?'/index.html':requested));
    if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}
    if(!(await stat(file)).isFile()){res.writeHead(404);res.end();return;}
    const body=await readFile(file);
    res.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream','Cache-Control':requested.startsWith('/assets/')?'public,max-age=31536000,immutable':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"});
    res.end(req.method==='HEAD'?undefined:body);
  }catch{res.writeHead(404);res.end('Not found');}
});
server.on('error',error=>{console.error(`无法启动本地服务：${error.message}\n若4173端口已被占用，请关闭旧窗口或设置 OPSDECK_PORT。更换端口会使用独立浏览器存储，请先备份。`);process.exitCode=1;});
server.listen(port,'127.0.0.1',()=>console.log(`OpsDeck v${version} 已启动，请在浏览器打开 http://127.0.0.1:${port}/\n账本与报税任务保存在本机；服务商凭证只由本机网关使用。\n正式申报必须先完成授权、配置、表单复核和提交确认。`));
server.requestTimeout=120000;server.headersTimeout=15000;
let stopping=false;
async function stop(){if(stopping)return;stopping=true;server.close(async()=>{await gateway.close();process.exit(0);});setTimeout(()=>process.exit(1),10000).unref();}
process.once('SIGINT',stop);process.once('SIGTERM',stop);
