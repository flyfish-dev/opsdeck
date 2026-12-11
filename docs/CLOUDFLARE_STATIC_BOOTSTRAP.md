# 将已发布的静态官网接入受保护的 Worker 部署流程

更新日期：2026-12-11。

本文是一次性初始化操作方案，尚未在 Cloudflare 执行。普通发布继续使用 `website/scripts/deploy-cloudflare.py`；该脚本拒绝覆盖没有仓库身份标记的已有 Worker，这项保护保持不变。

## 1. 当前状态与初始化原因

官网已经通过 Cloudflare 控制台发布为仅包含静态资源的 Worker，域名已绑定。静态页面和经过验证的 GitHub 下载回退可用。控制台在这一模式下不允许设置变量、绑定和 Worker 缓存配置，因此尚无 `OPSDECK_SITE_REPOSITORY` 身份变量。

仅配置 GitHub Actions 的 API Token 还不能完成首次自动部署：已有 Worker 缺少身份标记，正常部署脚本会停止。这是保护生效，不能删除检查、自动信任同名 Worker，或把公开的 `__deployment.json` 当作账号归属凭据。

目前已独立核实的目标如下。后续若静态官网更新，必须重新记录实际线上版本和哈希，再准备初始化计划；不能忽略版本不一致。

| 项目 | 已核实值 |
| --- | --- |
| Cloudflare 账号 | `0602f2b38062606e1a22971acaccd4ee` |
| 仓库 | `flyfish-dev/opsdeck` |
| Worker | `opsdeck-web` |
| 自定义域名 | `opsdeck.flyfish.group` |
| 所属 Zone | `flyfish.group`，必须处于 active 状态且属于上述账号 |
| 首次公开静态资源源码 | `6e00a0f6403a0c56d08bf13b9ac72ce563b6f015` |
| 首次公开 `__deployment.json` SHA-256 | `491fcc8e536d728a7bfd3516df0b809d80a878544b7306f22866d8b35b95062f` |
| 公开静态回退版本 | `v0.11.0-preview.6` |
| `workers.dev` 与版本预览 URL | 均已关闭；初始化后仍需读回确认关闭 |
| R2 | 用户已授权开通；已通过控制台创建同账号的私有 Standard 桶 `opsdeck-releases`，公开访问关闭。尚未完成发布镜像和边缘验收 |

HTTP 证据见 [首次静态发布验收记录](release-verification/website-static-6e00-2026-12-11.json)。Cloudflare 会在 HTML 中注入检测/统计脚本，因此 HTML 原文不与上传文件逐字节相同；应用 JS、CSS、图片、版本目录和部署标记均已逐字节核对。不能为消除注入脚本的告警放宽 CSP。

## 2. 不采用未经证明的 Settings API 捷径

Cloudflare 的 `PATCH /accounts/{account_id}/workers/scripts/{script_name}/settings` 文档描述了通用绑定更新，但没有保证仅包含静态资源的 Worker 可以通过该接口初始化变量。该端点目前也被标为旧接口。

项目锁定的 Wrangler 4.172.1 在 `createWorkerUploadForm()` 中遇到仅静态资源模式时，会提前返回只包含 assets、annotations 和兼容配置的上传内容，不发送任何绑定。实际控制台同样不允许绑定。基于这些证据，不能把“直接 PATCH 两个变量就一定成功”写成已验证的接入流程，也不能让 CI 在保护失败后自动尝试它。

可采用官方支持的代码及资源版本上传：先上传一个完整 Worker 版本，检查它，再将该明确版本投入流量。仓库身份变量随真实 Worker 代码一起建立。此后普通 CI 使用原有保护检查继续发布。

## 3. 执行前必须留存的具体状态

由本次已授权目标的操作人员准备并审核一次性计划。凭据来自受控环境，不写入文档、聊天、命令参数或验收文件。此时只执行读取，不创建资源或部署版本。

1. 从成功的官网 CI 保留产物取得完整部署目录，调用现有 `verify_artifact()`，核对账号、Worker、域名、源码、所有文件哈希、校验清单和 `wrangler.upload.json`。生产源码必须是已审核的明确提交。`wrangler.upload.json` 的 `routes` 必须为空数组，不通过 Wrangler 自动覆盖域名。
2. 读取账号下唯一 active 的 `flyfish.group` Zone；读取目标 hostname、Worker 的全部自定义域名、Zone 路由、该 Worker 的跨 Zone 路由和目标 DNS 记录。必须证明 Worker 仅服务授权域名，目标域名仍属于该 Worker，不能有额外域名或外部路由。
3. 读取当前 Worker settings、当前部署及版本信息、service 的 `default_environment.script.last_deployed_from`、`workers.dev`/preview 开关，并与控制台看到的仅静态资源版本对应。不能根据曾操作控制台就假定来源字段一定是 `dash`。保存完整当前版本 ID 和部署 ID；控制台显示的短 ID 不能用于部署或回退。发现新绑定、新代码、不同版本、混合流量或无法读清的状态就停止。
4. 从公开域名重新获取部署标记、版本回退目录、JS、CSS 和图片，与已审核的线上静态产物逐项比较。公开内容只作为版本证据，必须与上一项经过授权的账号、域名和 Worker API 结果结合。
5. 在用户同意 R2 开通及相应计费条件后，确认 `opsdeck-releases` 已存在于同一账号，`r2.dev` 为关闭状态且没有启用的公开自定义域名。初始化代码版时使用这个已确认的私有存储，不能顺带创建或采用其他存储。
6. 保存本次计划使用的当前部署 ID、版本 ID、线上标记 SHA、准备产物源码与计划 SHA，以及预期新增的 `ASSETS`、`RELEASE_BUCKET`、`OPSDECK_SITE_REPOSITORY`、`OPSDECK_SITE_SOURCE_SHA` 配置。不得把未知远端配置简单替换为本地默认值。

只读 API 范围与正常部署保护一致：Zone、目标 DNS、自定义域名、Zone 路由、Worker 跨 Zone 路由、Worker settings/subdomain/deployments/versions、R2 bucket 和其公开域名状态。未授权的其他服务不属于初始化范围。

## 4. 一次性上传与切换

### 4.1 先上传完整版本，不切换生产流量

使用仓库锁定的 Wrangler。`OPSDECK_BOOTSTRAP_ARTIFACT` 应指向上一节已经核对的完整 CI 产物目录，API Token 仅由环境注入。先执行 dry-run 并保留输出：

```bash
cd website
CI=true ./node_modules/.bin/wrangler versions upload \
  --config "$OPSDECK_BOOTSTRAP_ARTIFACT/wrangler.upload.json" \
  --strict \
  --dry-run
```

dry-run 跳过远端配置检查，只证明本地产物可编译。Wrangler 4.172.1 的 `--strict` 只有在非交互/CI 环境中才会自动拒绝确认，因此示例明确指定 `CI=true`。来源为 `dash` 时，仅增加配置一般可以通过；来源为 `api` 时，该版本会无条件要求确认，在 `CI=true --strict` 下会停止。不能把实际源码可编译当成远端上传必然成功。

完成上述具体状态审核，且远端来源及配置差异允许严格上传时，才可去掉 `--dry-run`。保留 `CI=true` 和 `--strict`；若它报告冲突，重新核查并制定下面的显式 API 方案，不能自动删除严格参数重试。不要添加 `--name`、`--var`、`--assets` 等改变已审核产物的覆盖参数，也不要设置 preview alias。

`versions upload` 上传代码、资源和绑定并返回新版本 ID，不把该版本切换到生产流量。通过完整 CI 产物重新提交全部静态资源路径，避免依赖“最新上传版本”等可能变化的隐式状态。Cloudflare 可复用未变化的资源；不需要控制台再次逐文件上传。

初始化使用的是已审核的实际下载 Worker，包含 R2 绑定和两个身份变量。无需另写临时转发 Worker，也无需修改正常部署脚本的身份保护。

### 4.1.1 需要明确初始化差异时的 API 上传方案

如果经过读取确认，CLI 只是由于 `api` 来源或已经明确审核的初始化差异而拒绝，应先单独留存该差异与具体请求计划，再使用官方版本上传 API。它不是 CI 失败后的自动兜底；任何未解释的远端变化仍然必须停止。

1. 从同一份已校验的 `client/` 目录生成完整资源清单，包含每个需要继续提供的路径。沿用锁定 Wrangler 的过滤与哈希规则：根目录的 `_headers`、`_redirects`、`.assetsignore` 不作为普通资源上传，遵守 `.assetsignore`，每个资源的服务端标识为文件 Base64 文本及扩展名的 BLAKE3 前 32 个十六进制字符，size 为原始字节数。这个服务端标识不能取代独立 SHA-256 验收。
2. 向固定账号/Worker 的 `POST /accounts/0602f2b38062606e1a22971acaccd4ee/workers/scripts/opsdeck-web/assets-upload-session` 提交完整 manifest。
3. 只上传服务端返回的 hash 分组，使用返回的上传 JWT，向 `POST /accounts/0602f2b38062606e1a22971acaccd4ee/workers/assets/upload?base64=true` 提交 multipart Base64 文件。必须取得完成 JWT；如果初始分组为空，初始 JWT 就是完成 JWT。JWT 不进入日志或交接文档。
4. 使用保留产物中已经校验的 `bundle/entry.js`，以 `application/javascript+module` 类型作为 `entry.js` part，向 `POST /accounts/0602f2b38062606e1a22971acaccd4ee/workers/scripts/opsdeck-web/versions` 提交 multipart 版本上传。另一个 `metadata` part 必须从已审核配置生成以下内容。

```json
{
  "main_module": "entry.js",
  "compatibility_date": "2026-12-10",
  "cache_options": { "enabled": true },
  "bindings": [
    { "name": "ASSETS", "type": "assets" },
    { "name": "RELEASE_BUCKET", "type": "r2_bucket", "bucket_name": "opsdeck-releases" },
    { "name": "OPSDECK_SITE_REPOSITORY", "type": "plain_text", "text": "flyfish-dev/opsdeck" },
    { "name": "OPSDECK_SITE_SOURCE_SHA", "type": "plain_text", "text": "<本次已审核产物的完整源码SHA>" }
  ],
  "assets": {
    "jwt": "<本次清单的完成JWT>",
    "config": {
      "not_found_handling": "single-page-application",
      "run_worker_first": ["/api", "/api/*", "/downloads", "/downloads/*"],
      "_headers": "<保留产物client/_headers的完整原文>"
    }
  }
}
```

这是请求结构说明，不能把尖括号内容作为实际配置发送。如果存在 `_redirects`，也须把其完整原文加入 `assets.config`；不新增、改写规则或加载其他目录。不要使用 `keep_assets` 或 `latest` 继承来代替已经固定的完整资源清单和四项绑定。该 API 是锁定 Wrangler 当前使用的版本上传端点，官方已将它归入旧版接口；执行时应再次核对文档及锁定版本支持情况，不能在错误后改投其他目标或即刻部署接口。

版本上传仍不切换流量。保存返回的完整新版本 ID，继续执行下一节的读取、比较与明确部署；不能换成会立即发布的 Worker PUT 接口。

### 4.2 检查新版本，再明确切换

读取刚返回的新版本，核对绑定、兼容日期、资源配置和来源提交；确认上传没有改动自定义域名和关闭的公共预览开关。再次读取当前生产部署和公开部署标记，必须与操作前留存的状态相同。版本上传成功也不等于可以跳过这次复核。

然后使用 Cloudflare 的部署 API，仅将刚核对的新版本设为 100% 流量：

```http
POST /accounts/0602f2b38062606e1a22971acaccd4ee/workers/scripts/opsdeck-web/deployments
Content-Type: application/json
```

```json
{
  "strategy": "percentage",
  "versions": [
    { "version_id": "<刚上传并核对的完整版本ID>", "percentage": 100 }
  ]
}
```

这里不提交 routes、DNS、Zone、账号订阅或其他 Worker 的设置。不能使用记录中的示例/短 ID，也不能选一个“最新版本”代替刚核对的完整 ID。

### 4.3 读回并恢复普通 CI

读回当前部署、settings、域名、路由和公共预览状态。仓库变量必须明确等于 `flyfish-dev/opsdeck`，源码变量必须等于本次产物提交；`ASSETS` 和私有 `RELEASE_BUCKET` 绑定也必须符合计划。对 API 读取结果运行原有 `inspect_ownership()`，此时它应正常通过，无需任何例外开关。

再完成公共验收：部署标记、首页和直接页面路由、单一有效 Cache-Control、CSP、GitHub 回退，以及 API/下载错误的正确 JSON 状态。R2 还没有完整镜像时，只能认定代码与配置上线；只有全部发布文件回读哈希、范围请求和真实缓存命中通过后，才能认定下载加速完成。

`verify_live()` 通过明确的 `X-Requested-With: XMLHttpRequest` 和 `Accept-Encoding: identity` 获取首页原始资源表示，仍要求最终 URL、HTTP 200、HTML 类型及每个字节都与保留产物相符。普通导航可能包含 Cloudflare 附加脚本，应独立完成浏览器显示与操作验收；不移除响应脚本、不接受改写后的字节，也不放宽 CSP。结果中的 `htmlVerificationRepresentation` 明确记录使用的表示，不能据此声称普通导航 HTML 未经平台改写。

公开读回使用真实的应用 User-Agent `OpsDeck-deployment-verification/1.0`，不伪装浏览器。Cloudflare 官方 1010 文档明确要求应用以描述性标识取代 Python 等库的默认 User-Agent；这不要求关闭站点安全功能。将 API Token 配置在约定的 GitHub Actions secret 后，实际运行正常官网及镜像流程验证闭环。仍被平台安全规则拒绝时保持失败，不换出口或移除校验来获取成功标志。保存本次初始化的前后状态、具体新版本 ID、部署 ID、产物 SHA 和验收结果，证明以后不再依赖手工身份初始化。

如本次部署出现功能故障，只在生产部署仍是本次刚创建的部署时，使用已留存的原完整版本 ID 恢复 100% 流量。保留资源和证据，不删除 Worker、域名、发布文件或 R2 数据。若有其他操作已经改变部署，先核查当前状态。

## 5. 本地已完成的准备与实际限制

已取得源码 `1adb167bf8b975d9282fc5a375037a731a90f221` 的 CI 产物，官网运行 `48732185712`、artifact `16495905167`。ZIP SHA-256 为 `a9ad99364ec8cf70a06340861ada3e6c038cfa5f9b7b863ae9437429528f1d41`。已有严格产物校验通过，真实 workerd/ASSETS 与 R2 协议检查也通过。

另外，已对该原始产物执行锁定 Wrangler 4.172.1 的 `versions upload --strict --dry-run`，退出码为 0；确认完整 Worker 可编译，上传体为 19.67 KiB，打印的四项绑定正是计划中的私有 R2、ASSETS 和两个身份变量。此检查没有访问生产写接口。

这个产物仍使用 `v0.11.0-preview.6` 回退目录。最终执行时应选用最新成功完整发布之后生成、包含相应已验收版本目录的官网产物，并重新完成上述审核；不能把尚未成功的预发布 tag 写入下载页。

R2 已按用户授权开通，私有 `opsdeck-releases` 桶已创建；部署和对象访问凭据仍需完成受控配置。本次只读准备没有尝试 Settings PATCH、上传 Cloudflare Worker 版本或切换代码版本。本文提供操作路径，不代表首次代码部署已经验收。

在 2026-12-11 07:30 UTC 的后续读回中，Python 默认 User-Agent 访问 `__deployment.json` 被 Cloudflare 返回 HTTP 403、`error code: 1010`。按照官方文档改为明确标识真实 OpsDeck 应用后，07:37 UTC 完整 `verify_live()` 实际通过：部署标记、回退目录和 XHR 首页均为 HTTP 200；标记及目录哈希与源码 `6e00a0f6403a0c56d08bf13b9ac72ce563b6f015` 的保留产物一致，首页 1,812 字节精确一致，严格 CSP 保持不变。证据已补充在首次静态发布验收记录中。21 项部署测试同时验证正确原文通过，以及错误 HTML、附加脚本、跳转、错误状态/类型和篡改目录均被拒绝。这个结果只确认当前静态版本的源文件读回，没有证明后续代码版部署或 R2 加速已完成，也没有改变 Zone 安全设置。

## 官方依据

- [Cloudflare 静态资源直接上传](https://developers.cloudflare.com/workers/static-assets/direct-upload/)：资源清单及完整代码/资源版本上传，说明版本上传与实际部署可以分离。
- [Workers 版本与部署](https://developers.cloudflare.com/workers/versions-and-deployments/)：版本和生产流量部署的关系。
- [创建 Worker 部署](https://developers.cloudflare.com/api/workers/deployments/methods/create/)：明确版本与流量比例的部署请求。
- [Worker 版本上传 API](https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/create/)：上传后尚未部署的新版本及其绑定。
- [Multipart 代码和配置元数据](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/)：代码模块、资源和绑定的请求形式。
- [Worker Settings PATCH](https://developers.cloudflare.com/api/workers/legacy/scripts/script-and-version-settings/methods/edit/)：通用绑定更新接口；未承诺仅静态 Worker 的绑定初始化。
- [锁定 Wrangler 版本的上传实现](https://github.com/cloudflare/workers-sdk/blob/wrangler%404.172.1/packages/deploy-helpers/src/deploy/helpers/create-worker-upload-form.ts)：仅静态资源分支不发送 bindings。已同时检查本项目安装的该版本源码。
- [Cloudflare JavaScript 检测](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/javascript-detections/)：HTML 页面导航与 AJAX 等非页面请求的处理存在区别；原始资源验证和普通导航验收分别记录。
- [Cloudflare Error 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/)：默认库 User-Agent 可能被拒绝；应用应使用描述自身的标识，无须伪装成浏览器。
