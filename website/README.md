# OpsDeck 官网与 Cloudflare 部署

生产域名固定为 **https://opsdeck.flyfish.group**，Worker 固定为 `opsdeck-web`。
同一主机提供静态官网、`/api/releases/*` 发布目录及 `/downloads/*` 安装包。
应用财务数据、报税 API 凭据、GitHub Token 和 Cloudflare Token 都不会进入网页或 Worker。

## 构建与验证

在仓库根目录执行：

```bash
npm ci
npm ci --prefix website
npm run build:website-demo
python3 website/scripts/build-user-guide.py --website
npm run build --prefix website
npm test --prefix website
python3 -m unittest discover -s website/scripts/tests -v
node website/worker/runtime-acceptance.mjs
```

正式构建先用只读 GitHub 凭据生成最近已验证的公开版本目录，再构建网页：

```bash
python3 website/scripts/sync-release.py \
  --prepare-only --channel preview \
  --assets-dir /absolute/path/release-input \
  --catalog-output website/public/releases/fallback.json
npm run build:website-demo
python3 website/scripts/build-user-guide.py --website
npm run build --prefix website
npm test --prefix website
```

## 在线演示

`https://opsdeck.flyfish.group/demo/` 提供使用虚构资料的独立练习应用。
网站工作流先安装根目录锁定依赖并运行 `npm run build:website-demo`，再将
生成的 `website/public/demo/` 与官网一并构建、保留哈希和部署。
生成目录不提交到源码仓库，部署始终从当前可信 `main` 重建。

公开演示使用单独的浏览器存储和账套标识，不允许切换到真实账套或导入真实备份。
报税服务实例不启用，`/demo/*` 的 CSP 另设 `connect-src 'none'`；该路径仅为
应用的动态布局允许内联样式，仍保留同源脚本、禁用对象嵌入及表单提交等约束。
主站的 CSP 不变。进入演示使用常规链接加载独立应用，不交给官网的 SPA 路由。
实际演示 HTML 字节与 CSP 会在生产部署后读回核验。

## 图文操作手册

`https://opsdeck.flyfish.group/manual/` 从 `docs/USER_GUIDE.md`、
`docs/USER_GUIDE_SCREENSHOT_PLAN.json` 和 `docs/user-guide/screenshots/` 构建。
工作流在官网 build 之前运行 `python3 website/scripts/build-user-guide.py --website`。
生成器会拒绝截图占位符、缺失图片和未覆盖的必需截图，再输出 HTML、独立 CSS、
原始截图和带 SHA-256 的清单。生成的 `website/public/manual/` 不重复提交到 Git。

手册入口使用常规链接加载，样式不依赖内联 CSS，继续使用主站严格 CSP。
部署前核对整个手册文件集合、图片引用与清单；部署后逐项读取公开 HTML、CSS、
清单和全部截图，核对精确字节、内容类型与主站 CSP。手册正文或截图更新会单独触发
官网部署，不需要修改应用源码或重新生成安装包。

完整测试包含构建产物检查，因此干净检出时必须先构建；正式发布会对 prepare 后的
实际版本目录及新生成的网页再次验收。

`GH_TOKEN` 只需要 `contents: read`、`actions: read` 和 `attestations: read`。
prepare 会验证完整 28 个公开附件、原发布运行与源码绑定、校验清单和构建证明；不使用
Cloudflare 凭据、不上传 R2、不执行安装包。已落盘的 `release-input` 逐文件验证后复用。
也可以显式指定 `--tag v0.11.0-preview.6`，不用当前源码版本猜测旧发布包版本。

构建输出包含 `dist/client`、受保护的 Sites 适配器 `dist/server/index.js` 及
`dist/.openai/hosting.json`。Cloudflare 部署仅使用 `dist/client` 和单独的
`worker/entry.mjs`，不会改动模板 `worker/index.js`。

## 生产配置

`wrangler.jsonc` 是审查用的生产基线。它启用 Workers Cache，并将 `/api`、`/api/*`、
`/downloads`、`/downloads/*` 交给 Worker 优先处理。其他网页路径采用静态资源的 SPA
回退。未知 API 返回 JSON 404，不会返回 HTML。`workers.dev` 和预览 URL 默认关闭。

| 设置 | 配置位置 | 作用 |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 可选 GitHub Actions Variable；也兼容同名 Secret | Actions 默认使用 2026-12-11 已在登录界面核对的账户 `0602f2b38062606e1a22971acaccd4ee`。本机命令仍需显式设置；该账户必须持有 active 状态的 `flyfish.group` zone，实际部署会再次核验。 |
| `CLOUDFLARE_API_TOKEN` | GitHub Actions Secret | 必填。复用用户已有、可部署该 Worker 的 Token；只注入实际部署步骤。 |
| `OPSDECK_RELEASE_BUCKET` | 可选 GitHub Actions Variable | 默认 `opsdeck-releases`。部署和镜像共用；覆盖值写入实际配置与部署产物，便于审查。 |
| `OPSDECK_R2_API_TOKEN` | 可选独立 Secret | 镜像可使用仅限目标桶的 R2 读写 Token；部署 Token 没有对象读写权限时使用。 |
| `CLOUDFLARE_API_TOKEN_ID` / `OPSDECK_R2_API_TOKEN_ID` | 可选 Variable | 镜像所用已有 Token 的 ID；缺省时仅读取该 Token 自身的 verify 接口。 |

没有额外“允许部署”变量。缺少必填设置时，部署明确失败并列出缺失的名称，不输出值。
已有设置也不会被脚本扩权或替换。R2 镜像的其他凭据选项与临时会话派生方式见
[下载服务文档](worker/README.md#writer-credentials-and-minimum-permissions)。

实际 Worker 只有以下绑定及公开标记：

| 名称 | 类型 | 值 |
| --- | --- | --- |
| `ASSETS` | Workers Static Assets | `dist/client` 的构建内容。 |
| `RELEASE_BUCKET` | 私有 R2 binding | 默认 `opsdeck-releases`，可由上述 Variable 覆盖。 |
| `OPSDECK_SITE_REPOSITORY` | 非敏感文本 | `flyfish-dev/opsdeck`，用于识别既有 Worker 的归属。 |
| `OPSDECK_SITE_SOURCE_SHA` | 非敏感文本 | 部署产物对应的完整 Git 源码 SHA。 |

### Token 权限边界

部署检查及上传需要目标账户的 Workers 读取/编辑权限；首次创建 Worker 需要允许创建
Worker 的权限（新授权模型中的 Workers Admin，或对应的现有 Workers Scripts Write）。
目标 `flyfish.group` zone 需要 Zone Read、DNS Read 和 Workers Routes 的读写权限，分别
用于核实归属、检查已有 DNS/路由以及绑定自定义域名。脚本不会手写或覆盖 DNS 记录。

私有桶已存在时，需要账户 R2 Storage Read 权限，以读取桶和公开访问设置；只有当前
Token 已有 R2 Storage Write 权限时，脚本才能创建缺失的同账户桶。R2 服务必须已经在
永久账户启用。没有创建权限时会明确失败，脚本不申请新权限，也不启用付费产品。

镜像写入使用单独的桶级 Object Read & Write 能力，不能由 Workers Scripts 权限推导。
可以复用已经具备该能力的部署 Token，或配置独立的桶级 Token。镜像仅在内存中派生
一小时临时凭据，并限制到该桶 `objects/`、`catalog/` 前缀的 Head/Get/Put；没有删除、
建桶或 Token Create 权限。网站运行时不需要任何这类凭据。

官方依据：[Workers 授权](https://developers.cloudflare.com/workers/authorization/workers/)、
[自定义域名](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)、
[R2 建桶接口](https://developers.cloudflare.com/api/r2/buckets/methods/create/)、
[R2 Token 权限](https://developers.cloudflare.com/r2/api/tokens/)。

## 可审查的部署命令

构建及设置账户 ID 后，先准备一个新的、无符号链接的绝对路径目录：

```bash
python3 website/scripts/deploy-cloudflare.py --output /absolute/path/site-deployment
```

此步骤不向 Cloudflare 写入，也不需要 Token。它验证已构建的备用目录、运行固定版本
Wrangler dry-run，保留客户端文件、Worker 源码、打包结果、`DEPLOYMENT_PLAN.json`、
`SHA256SUMS.txt` 和两份配置：

- `wrangler.desired.json`：包含最终域名、账户、R2 桶和源码 SHA。
- `wrangler.upload.json`：域名列表为空；供安全上传步骤使用。

设置原有 Token 后，部署同一份已经保留的产物：

```bash
python3 website/scripts/deploy-cloudflare.py --output /absolute/path/site-deployment --deploy
```

账户或桶配置改变时必须重新准备产物。文件哈希改变、增加未列入清单的文件、符号
链接或敏感配置文件都会阻断部署。不要直接使用非交互 `wrangler deploy`：固定的
Wrangler 4.172.1 在该路径下会打开域名/DNS 覆盖选项。本脚本先上传 `routes: []`
的配置，再调用同一域名绑定接口，明确将 `override_scope`、
`override_existing_origin`、`override_existing_dns_record` 全部设为 `false`。

部署前会检查 zone 归属、目标 DNS、该账户中 Worker 的全部自定义域名、目标 zone 的
路由、既有 Worker 在各 zone 的 production 路由以及仓库标记。其他源站、其他 Worker、
通配符覆盖其他主机或未完整读取的分页结果都会阻断；不会为了发布官网替换它们。
桶存在时保持其设置；如果已开放 `r2.dev` 或公开自定义域名，会停止而不是改变该桶。

成功后读取生产 HTTPS 的 `__deployment.json`、备用目录和首页，逐项核对源码 SHA、
目录 SHA-256 和 HTML 字节，保存 `DEPLOYMENT_RESULT.json`。首页使用明确的
`X-Requested-With: XMLHttpRequest` 和 `Accept-Encoding: identity` 请求原始资源表示，
与保留的 `index.html` 逐字节比较；结果记录 `htmlVerificationRepresentation`。
Cloudflare 对普通页面导航可能附加检测或统计脚本，导航显示和交互仍须通过浏览器验收。
这不会移除响应中的脚本、接受改写后的字节或放宽 CSP；原始表示不同、跳转、状态或内容
类型错误都会失败。公开读回的 User-Agent 明确标识 `OpsDeck-deployment-verification/1.0`，
遵循 Cloudflare 对应用客户端的要求，不伪装浏览器或更改站点保护。
DNS/证书尚未传播、访问受阻或返回旧页面时也不会标记成功。
该结果不会把网站部署成功冒充为下载镜像或缓存命中成功。

## Actions 自动闭环

| 工作流 | 自动入口 | 完成条件 |
| --- | --- | --- |
| `.github/workflows/website-deploy.yml` | `main` 网站相关文件 push、手动运行、完整原生发布成功后的 `workflow_run` | 完整公开发布 prepare、官网 build、Node/Python/workerd 验证、先保留产物、再部署并核对 HTTPS 实际内容。 |
| `.github/workflows/website-release-sync.yml` | 上述官网部署成功后的 `workflow_run`、手动运行、每 6 小时补偿 | 验证公开 GitHub 来源、条件写入并下载复核 R2 的 28 文件、发布不可变目录/最新指针、再对同一 tag 的 28 个公网下载核对哈希并要求真实 Cache HIT。 |

首次网站 push 本身就能完成初始化：网站部署步骤先创建或确认私有桶，再由成功事件
触发独立镜像，避免新账户的两个任务争用尚不存在的桶。后续完整发布成功也按同一路径
更新官网备用目录和镜像。网站部署不等待大文件镜像；期间前端明确显示已验证的
GitHub 备用源。镜像完成后 live API 自动更新，最长受最新指针的缓存 TTL 影响。

工作流只执行本仓库可信 `main` 的代码；不会执行从发布附件下载的脚本。完整发布
可能由 `GITHUB_TOKEN` 创建，所以使用 `workflow_run` 接续，不依赖 `release.published`
事件。两条任务各自串行执行，R2 仍使用原子条件写入防止其他入口竞态。手动镜像应在
首次部署成功、桶已经准备好后运行；显式 `OPSDECK_RELEASE_MIRROR_ENABLED=false` 只用于
运维暂停镜像，默认运行。

部署产物和结果、镜像收据与公网缓存验收 JSON 均以 Actions artifacts 保留 30 天。
job summary 显示实际源码 SHA、发布 tag 和验证结果。网站缺凭据会显示失败，不会
以绿色跳过冒充已上线。

## 公网下载验收

```bash
node website/scripts/check-downloads.mjs https://opsdeck.flyfish.group --all
node website/scripts/check-downloads.mjs https://opsdeck.flyfish.group --all --tag=v0.11.0-preview.6
```

此命令流式校验 28 个实际下载的大小和 SHA-256，并对最大安装包验证 HEAD、ETag、
304、Range、If-Range、416 及 Cloudflare 返回的真实 `Cf-Cache-Status: HIT`。
本地 Node/workerd 模拟测试不会被记为真实边缘缓存命中；没有公开域名、R2 镜像和
该验收的成功证据时，交付说明应明确这些环节尚未完成。
