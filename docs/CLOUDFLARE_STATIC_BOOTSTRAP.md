# 将已发布的静态官网接入受保护的 Worker 部署流程

更新日期：2026-12-11。

仓库已提供一次性初始化工作流 `.github/workflows/bootstrap-cloudflare.yml` 和执行脚本 `website/scripts/bootstrap-cloudflare.py`。本文记录其 plan/apply 操作方法；本次初始化尚未在 Cloudflare 执行。普通发布继续使用 `website/scripts/deploy-cloudflare.py`；该脚本拒绝覆盖没有仓库身份标记的已有 Worker，这项保护保持不变。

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

HTTP 证据见 [首次静态发布验收记录](release-verification/website-static-6e00-2026-12-11.json)。Cloudflare 会在普通导航 HTML 中注入检测/统计脚本，因此该表示不与上传文件逐字节相同；XHR 首页原始表示、应用 JS、CSS、图片、版本目录和部署标记均已逐字节核对。不能为消除注入脚本的告警放宽 CSP。

## 2. 不采用未经证明的 Settings API 捷径

Cloudflare 的 `PATCH /accounts/{account_id}/workers/scripts/{script_name}/settings` 文档描述了通用绑定更新，但没有保证仅包含静态资源的 Worker 可以通过该接口初始化变量。该端点目前也被标为旧接口。

项目锁定的 Wrangler 4.172.1 在 `createWorkerUploadForm()` 中遇到仅静态资源模式时，会提前返回只包含 assets、annotations 和兼容配置的上传内容，不发送任何绑定。实际控制台同样不允许绑定。基于这些证据，不能把“直接 PATCH 两个变量就一定成功”写成已验证的接入流程，也不能让 CI 在保护失败后自动尝试它。

可采用官方支持的代码及资源版本上传：先上传一个完整 Worker 版本，检查它，再将该明确版本投入流量。仓库身份变量随真实 Worker 代码一起建立。此后普通 CI 使用原有保护检查继续发布。

## 3. 执行前必须留存的具体状态

由本次已授权目标的操作人员准备并审核一次性计划。凭据来自受控环境，不写入文档、聊天、命令参数或验收文件。此时只执行读取，不创建资源或部署版本。

1. 从已完成官网构建、测试、准备和产物留存的 CI 取得完整部署目录，调用现有 `verify_artifact()`，核对账号、Worker、域名、源码、所有文件哈希、校验清单和 `wrangler.upload.json`。后续普通部署因缺少身份标记而失败，不会使此前已经通过门禁并留存的产物失效；具体来源检查见第 4 节。生产源码必须是已审核的明确提交。`wrangler.upload.json` 的 `routes` 必须为空数组，不通过 Wrangler 自动覆盖域名。
2. 读取账号下唯一 active 的 `flyfish.group` Zone；读取目标 hostname、Worker 的全部自定义域名、Zone 路由、该 Worker 的跨 Zone 路由和目标 DNS 记录。必须证明 Worker 仅服务授权域名，目标域名仍属于该 Worker，不能有额外域名或外部路由。
3. 读取当前 Worker settings、当前部署及版本信息、service 的 `default_environment.script.last_deployed_from`、`workers.dev`/preview 开关，并与控制台看到的仅静态资源版本对应。不能根据曾操作控制台就假定来源字段一定是 `dash`。保存完整当前版本 ID 和部署 ID；控制台显示的短 ID 不能用于部署或回退。发现新绑定、新代码、不同版本、混合流量或无法读清的状态就停止。
4. 从公开域名重新获取部署标记、版本回退目录、JS、CSS 和图片，与已审核的线上静态产物逐项比较。公开内容只作为版本证据，必须与上一项经过授权的账号、域名和 Worker API 结果结合。
5. 在用户同意 R2 开通及相应计费条件后，确认 `opsdeck-releases` 已存在于同一账号，`r2.dev` 为关闭状态且没有启用的公开自定义域名。初始化代码版时使用这个已确认的私有存储，不能顺带创建或采用其他存储。
6. 保存本次计划使用的当前部署 ID、版本 ID、线上标记 SHA、准备产物源码与计划 SHA，以及预期新增的 `ASSETS`、`RELEASE_BUCKET`、`OPSDECK_SITE_REPOSITORY`、`OPSDECK_SITE_SOURCE_SHA` 配置。不得把未知远端配置简单替换为本地默认值。

只读 API 范围与正常部署保护一致：Zone、目标 DNS、自定义域名、Zone 路由、Worker 跨 Zone 路由、Worker settings/subdomain/deployments/versions、R2 bucket 和其公开域名状态。未授权的其他服务不属于初始化范围。

## 4. 通过手动工作流执行 plan / apply

### 4.1 固定入口、凭据与并发边界

在 `flyfish-dev/opsdeck` 的 Actions 页面选择 **Initialize the reviewed OpsDeck Cloudflare Worker**，仅对 `main` 手动运行。也可使用下面的 `gh workflow run` 示例。工作流会先安装锁定依赖并运行初始化失败路径测试，再获取指定产物；`plan` 只读 Cloudflare，`apply` 才能上传资源和版本、切换该明确版本的流量。

Cloudflare Token 只由 Actions 的 `CLOUDFLARE_API_TOKEN` secret 注入。当前获准的权限范围是固定账号的 `Workers Scripts Write`、`R2 Storage Read`，以及 `flyfish.group` Zone 的 `Workers Routes Write`、`Zone Read`、`DNS Read`。现代 [Get Worker](https://developers.cloudflare.com/api/workers/methods/get/) 和 [Get Worker Version](https://developers.cloudflare.com/api/workers/versions/methods/get/) 均明确接受现有 `Workers Scripts Write`，包括后者的 `include=modules` 读取；不需要为这两个读取增加 Workers Admin、Editor 或额外的读取权限。现有私有桶在初始化中只读，不要求对象上传权限。对象凭据留给后续镜像工作流使用。

工作流与普通官网部署共享 `opsdeck-production-website` 并发组，`cancel-in-progress: false`。脚本还会在上传前和切换前重新检查生产状态，最后一次切换前检查完整部署 ID。不过，[部署 API](https://developers.cloudflare.com/api/workers/deployments/methods/create/) 没有文档化的 `If-Match` 或“仅当前部署等于某 ID 才执行”的原子条件。这些检查能发现已发生的变化，但不能消除最后一次读取与 POST 之间其他控制台/API 写入的竞态。操作窗口内应协调其他生产写入，不把此流程称为原子 CAS。

### 4.2 准备明确的输入与来源证据

| 工作流输入 | plan | apply |
| --- | --- | --- |
| `operation` | `plan` | `apply` |
| `deployment_artifact_id` | 已审核官网部署产物的 GitHub artifact ID | 与计划完全相同 |
| `deployment_artifact_sha256` | 该产物完整 ZIP 的 64 位小写 SHA-256，不含 `sha256:` 前缀 | 与计划完全相同 |
| `deployment_source_sha` | 该产物的完整 40 位源码提交 | 与计划完全相同 |
| `upload_method` | 显式选择 `strict-cli` 或 `direct-api` | 执行以保留计划的 `uploadMethod` 为准；改这个表单值不会更换方法 |
| `approved_plan_artifact_id` | 留空 | 成功 plan 运行保留的计划 artifact ID，不是源码产物 ID |
| `approved_plan_sha256` | 留空 | 下载并审核的原始 `BOOTSTRAP_PLAN.json` 文件 SHA-256，不是计划 ZIP 的摘要 |

源码产物必须名为 `opsdeck-website-deployment-<run_id>-<run_attempt>`，来自本仓库 `main` 的 `.github/workflows/website-deploy.yml`。工作流使用经认证的 GitHub API 独立检查 artifact、原始运行及该次 attempt 的 jobs；同时核对 artifact ID、未过期状态、ZIP 大小和摘要、运行源码、`DEPLOYMENT_PLAN.json` 内的源码及运行/attempt 标识。下载后拒绝越界路径、重复项和符号链接，再执行完整产物校验。源码获取步骤没有 Cloudflare 凭据。

原始官网运行必须已经结束，结论可以为 `success`，也可以为 `failure`，但以下四步必须在同一 job 中全部成功：

1. `Build website and the protected Sites adapter`
2. `Verify website, release HTTP behavior, and deployment ownership guards`
3. `Prepare source-bound deployment files and dry-run the Worker`
4. `Retain exact deployment files before any Cloudflare mutation`

因此，准备成功之后，普通部署正确拒绝无身份标记的 Worker，可以作为初始化产物来源。构建、测试、准备或留存失败的运行不能使用。若运行记录的源码与实际保留产物不同，应取得新的来源一致产物，不能手工修补 receipt、源码 SHA 或校验清单。

### 4.3 运行只读 plan，并审核原始文件

下面的值均为非敏感产物/源码设置；尖括号内容应替换为本次已审核的值。示例不包含凭据，也不自动选取“最新”产物。可在 Actions 表单中填写相同字段。

```bash
OPSDECK_SOURCE_ARTIFACT_ID='<官网部署artifact ID>'
OPSDECK_SOURCE_ARTIFACT_SHA256='<完整ZIP的64位SHA-256>'
OPSDECK_SOURCE_SHA='<已审核的40位源码SHA>'
OPSDECK_UPLOAD_METHOD='strict-cli'

gh workflow run bootstrap-cloudflare.yml \
  --repo flyfish-dev/opsdeck --ref main \
  -f operation=plan \
  -f deployment_artifact_id="$OPSDECK_SOURCE_ARTIFACT_ID" \
  -f deployment_artifact_sha256="$OPSDECK_SOURCE_ARTIFACT_SHA256" \
  -f deployment_source_sha="$OPSDECK_SOURCE_SHA" \
  -f upload_method="$OPSDECK_UPLOAD_METHOD"
```

plan 必须重新证明当前生产仍是本指南固定的 `6e00a0f6403a0c56d08bf13b9ac72ce563b6f015` 静态版本：经过认证的账号/域名/Worker 状态、没有代码入口或绑定的版本、已知 `_headers` 控制模块，以及证据文件中的全部 10 个公开静态文件和 1,812 字节 XHR 首页。标记 SHA 必须仍为表中值。仅复核标记、只看页面正常或重新接受一个变化后的公开页面，都不能满足这个固定基线。

两种方法有各自明确的前提：`strict-cli` 要求 service API 的实际 `last_deployed_from` 为 `dash`、最新上传版本就是当前活动版本，并且没有会被 Wrangler 改写的 `cf:service=` / `cf:environment=` 标签。`direct-api` 使用独立审核的完整清单和代码上传请求。选择后写入计划；严格 CLI 拒绝时不会自动切换 API、删除 `--strict` 或再次尝试其他写入方法。需要改变方法时，应生成并审核新的 plan。

成功 plan 会保留 `opsdeck-cloudflare-bootstrap-plan-<run_id>-<run_attempt>`，其中只有 `BOOTSTRAP_PLAN.json`。执行负责人应下载这一原始文件，亲自检查内容并计算文件摘要，例如在下载目录运行：

```bash
sha256sum BOOTSTRAP_PLAN.json
```

保留原文件，不先编辑、重新排版或重建 JSON。文件摘要应与 plan 步骤输出的 `planSha256` 一致。人工复核至少包括：

- `artifact` 中的源码产物 ID、ZIP SHA、源码、run ID 和 attempt，及 `artifactPlanSha256`；目标源码与旧静态基线是两个不同字段，不能混用。
- `before.scope.workerId` 的不可变 Worker 身份、`before.deployment.id` 的完整旧部署 ID、`before.activeVersion.id` 的完整旧版本 ID，以及旧版本独占 100% 流量的配置。短 ID、示例 ID 和 `latest` 不能作为依据。
- `baselinePublic` 的固定源码、部署标记和完整文件哈希，`before.scope` 的域名、路由、DNS、关闭的预览开关、非版本设置及私有桶指纹。
- `expectedVersion` 的实际模块 SHA-256、四项绑定、兼容配置、资源路由、default export 的有效缓存设置，以及 `assetManifestSha256` 和 `assetCount`。静态文件只允许来自该产物的 `client/`，安全及缓存头必须符合保留合同。
- `uploadMethod`、`mutations` 和 `preserved`，以及 `implementationSha256` 中受保护实现及依赖/配置文件的哈希。apply 会重新比较这些哈希；初始化脚本、普通保护脚本、GitHub 来源辅助代码、依赖清单、工作流、头规则或基线证据变化，都需要新的 plan。
- `createdAt` 和 `expiresAt`。计划自创建起最多有效 24 小时；排队时间也计入有效期。过期时重新执行只读 plan，不能修改时间字段延长使用。

这一步是本次已授权初始化的具体操作复核。通过审核后记录该 plan 的 artifact ID 和原始文件 SHA，再手动触发 apply；一次 plan 成功不会自行部署。

### 4.4 apply 的版本检查与生产切换

使用同一组源码输入，以及上一节审核的计划标识：

```bash
OPSDECK_PLAN_ARTIFACT_ID='<成功plan运行的artifact ID>'
OPSDECK_PLAN_SHA256='<原始BOOTSTRAP_PLAN.json的64位SHA-256>'

gh workflow run bootstrap-cloudflare.yml \
  --repo flyfish-dev/opsdeck --ref main \
  -f operation=apply \
  -f deployment_artifact_id="$OPSDECK_SOURCE_ARTIFACT_ID" \
  -f deployment_artifact_sha256="$OPSDECK_SOURCE_ARTIFACT_SHA256" \
  -f deployment_source_sha="$OPSDECK_SOURCE_SHA" \
  -f upload_method="$OPSDECK_UPLOAD_METHOD" \
  -f approved_plan_artifact_id="$OPSDECK_PLAN_ARTIFACT_ID" \
  -f approved_plan_sha256="$OPSDECK_PLAN_SHA256"
```

apply 会重新经认证下载源码和计划，验证成功的 plan 运行、原始计划文件 SHA、24 小时期限、实现哈希及本地产物，再重新读取完整生产状态和公开基线。任何差异都先停止，不覆盖未知变化。

上传返回完整新版本 ID 后，脚本通过现代 `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules` 读回刚创建的明确版本。它比较模块原始字节的 SHA-256、模块名和 MIME 类型、精确绑定集合、兼容日期/flags、资源配置、全局缓存及 default export 的有效缓存；额外代码导出、Durable Object 导出或禁用缓存的覆盖均被拒绝。`_headers` / `_redirects` 在该现代读取表示中是 `text/plain` 模块。不会以旧接口的 etag、来源变量或源码文字声明代替真实代码比对，也不会保留 `assets.jwt`。

脚本随后确认旧活动版本、旧部署 ID、域名/路由/非版本设置和公开静态内容仍与计划相同。在最后一次完整部署 ID 检查之后，只提交一次部署 POST，将已校验新版本设为 100%；不使用 `force`、版本前缀或 `latest`。最后要求新部署 ID/流量读回一致、普通 `inspect_ownership()` 原样通过，并完成部署标记、回退目录、XHR 首页、直接页面和全部静态文件的字节/CSP/Cache-Control 验收。

### 4.5 按阶段证据处理失败，不自动重试或回退

apply 尽可能保留 `opsdeck-cloudflare-bootstrap-result-<run_id>-<run_attempt>` 中的 `BOOTSTRAP_RESULT.json`。文件记录旧部署/版本、已取得的新版本/部署 ID 和阶段，不包含 Token、上传 JWT 或原始 API 响应。若失败发生在创建结果文件之前的前置检查，可能没有该产物，应结合该次运行记录检查停止位置。

| `phase` | 能确认的事实与下一步 |
| --- | --- |
| `before-upload` | 已记录旧部署/版本。上传可能随后开始，甚至服务端已接收而响应丢失；缺少新 ID 不等于没有写入。先读取实际部署和版本清单。 |
| `version-staged` | 已取得 `stagedVersionId`。核对该版本及当前部署；模块、绑定或状态检查失败时，脚本不会继续发起流量切换。 |
| `promotion-requested` | 切换请求可能已经被接受。超时不能直接重发；先按已记录的新版本、旧部署和实际当前部署核对结果。 |
| `production-readback` | 已收到新 `deploymentId`，后续归属或公共验收尚未全部通过。保留现场并核查具体差异，不能把这一步写成初始化成功。 |
| `completed` | 只有 `success: true` 才表示初始化全部门禁通过；`releaseCacheHitVerified` 仍为 `false`，发布包加速尚需下一节验收。 |

失败时还会尝试保存 `observedDeploymentAfterFailure`；读取失败则记为 `unavailable`。它是一次观察，仍须在恢复操作前重读。apply 不自动重跑上传分支，不重发未知结果的流量切换 POST，也不回退或删除版本/Worker/域名/R2 数据。直接 API 请求没有自动重试；`strict-cli` 调用的锁定 Wrangler 会对部分瞬态资源/版本上传错误内部重试，因此故障后应核查实际新增版本，不能因缺少结构化新版本 ID 就断定没有上传。这些上传重试不会替代脚本对明确版本的审核和单次流量切换。

若已经变成代码版并通过归属检查，后续修复走普通官网部署，不把它重新当作固定静态基线。确需回退时，先确认当前仍是本次创建的完整部署 ID，再使用已记录的旧完整版本 ID 做明确恢复；其他写入已经改变生产时先协调处理。

### 4.6 恢复普通官网发布，再验收 28 文件与真实 HIT

初始化成功后，手动运行正常 `.github/workflows/website-deploy.yml`，确认主分支通过原有归属保护完成一次普通发布。bootstrap 本身不会触发镜像；正常官网工作流成功后，才由 `.github/workflows/website-release-sync.yml` 的 `workflow_run` 接续镜像，也可在官网可用后明确指定已验证公开 `tag` 手动运行镜像。

镜像结果必须覆盖同一发布的 24 个应用包和 4 个元数据附件，共 28 个文件：验证 GitHub 来源和构建证明、R2 条件写入与下载回读，再对 28 个实际公网下载逐项校验大小和 SHA-256，并核对 HEAD、ETag、304、Range、If-Range、416 及 Cloudflare 返回的真实 `Cf-Cache-Status: HIT`。保留镜像和公网验收产物，要求源码与明确 tag 一致。只有这些实际检查成功，才能宣称发布包镜像与边缘加速完成；静态文件 HIT、本地 workerd 测试、配置好凭据或 bootstrap 成功都不能替代它。运行方式和验收合同见 [官网部署说明](../website/README.md)。

## 5. 上传与切换协议参考

以下解释执行脚本使用的上传和部署协议，供审核或故障核查。生产初始化从第 4 节工作流发起，原始 API 示例不能代替计划、来源和状态检查。

### 5.1 先上传完整版本，不切换生产流量

使用仓库锁定的 Wrangler。`OPSDECK_BOOTSTRAP_ARTIFACT` 应指向上一节已经核对的完整 CI 产物目录，API Token 仅由环境注入。先执行 dry-run 并保留输出：

```bash
cd website
CI=true ./node_modules/.bin/wrangler versions upload \
  --config "$OPSDECK_BOOTSTRAP_ARTIFACT/wrangler.upload.json" \
  --strict \
  --dry-run
```

dry-run 跳过远端配置检查，只证明本地产物可编译。Wrangler 4.172.1 的 `--strict` 只有在非交互/CI 环境中才会自动拒绝确认，因此示例明确指定 `CI=true`。来源为 `dash` 时，仅增加配置一般可以通过；来源为 `api` 时，该版本会无条件要求确认，在 `CI=true --strict` 下会停止。不能把实际源码可编译当成远端上传必然成功。

完成上述具体状态审核，且远端来源及配置差异允许严格上传时，第 4 节的 apply 才运行不带 `--dry-run` 的严格上传。它保留 `CI=true` 和 `--strict`，清除会覆盖目标的环境变量；若报告冲突，重新核查并制定下面的显式 API 计划，不能自动删除严格参数重试。不要添加 `--name`、`--var`、`--assets` 等改变已审核产物的覆盖参数，也不要设置 preview alias。

`versions upload` 上传代码、资源和绑定并返回新版本 ID，不把该版本切换到生产流量。通过完整 CI 产物重新提交全部静态资源路径，避免依赖“最新上传版本”等可能变化的隐式状态。Cloudflare 可复用未变化的资源；不需要控制台再次逐文件上传。

初始化使用的是已审核的实际下载 Worker，包含 R2 绑定和两个身份变量。无需另写临时转发 Worker，也无需修改正常部署脚本的身份保护。

### 5.1.1 需要明确初始化差异时的 API 上传方案

如果经过读取确认，CLI 只是由于 `api` 来源或已经明确审核的初始化差异而拒绝，应先单独留存该差异与具体请求计划，再使用官方版本上传 API。它不是 CI 失败后的自动兜底；任何未解释的远端变化仍然必须停止。

1. 从同一份已校验的 `client/` 目录生成完整资源清单，包含每个需要继续提供的路径。沿用锁定 Wrangler 的过滤与哈希规则：根目录的 `_headers`、`_redirects` 不作为普通资源上传；本次固定实现遇到 `.assetsignore` 就停止，避免部分实现忽略规则。每个资源的服务端标识为文件 Base64 文本及扩展名的 BLAKE3 前 32 个十六进制字符，size 为原始字节数。这个服务端标识不能取代独立 SHA-256 验收。
2. 向固定账号/Worker 的 `POST /accounts/0602f2b38062606e1a22971acaccd4ee/workers/scripts/opsdeck-web/assets-upload-session` 提交完整 manifest。
3. 只上传服务端返回且存在于本地清单的 hash 分组，使用返回的上传 JWT，向 `POST /accounts/0602f2b38062606e1a22971acaccd4ee/workers/assets/upload?base64=true` 提交 multipart Base64 文件。成功的 HTTP 202 空结果不是完成证明，批量模式须取得 HTTP 201 的完成 JWT；如果初始分组为空，初始 JWT 就是完成 JWT。若服务端会话明确带有 `wrangler_single_asset_uploads: true`，则按锁定 Wrangler 的单文件协议向同账号 `workers/assets/upload/{hash}` 发送原始字节，并接受该协议的成功完成结果；不自行猜测协议或改用其他账号。JWT 只在内存中传递，不进入日志或交接文档。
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

### 5.2 检查新版本，再明确切换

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

### 5.3 读回并恢复普通 CI

读回当前部署、settings、域名、路由和公共预览状态。仓库变量必须明确等于 `flyfish-dev/opsdeck`，源码变量必须等于本次产物提交；`ASSETS` 和私有 `RELEASE_BUCKET` 绑定也必须符合计划。对 API 读取结果运行原有 `inspect_ownership()`，此时它应正常通过，无需任何例外开关。

再完成公共验收：部署标记、首页和直接页面路由、单一有效 Cache-Control、CSP、GitHub 回退，以及 API/下载错误的正确 JSON 状态。R2 还没有完整镜像时，只能认定代码与配置上线；只有全部发布文件回读哈希、范围请求和真实缓存命中通过后，才能认定下载加速完成。

`verify_live()` 通过明确的 `X-Requested-With: XMLHttpRequest` 和 `Accept-Encoding: identity` 获取首页原始资源表示，仍要求最终 URL、HTTP 200、HTML 类型及每个字节都与保留产物相符。普通导航可能包含 Cloudflare 附加脚本，应独立完成浏览器显示与操作验收；不移除响应脚本、不接受改写后的字节，也不放宽 CSP。结果中的 `htmlVerificationRepresentation` 明确记录使用的表示，不能据此声称普通导航 HTML 未经平台改写。

公开读回使用真实的应用 User-Agent `OpsDeck-deployment-verification/1.0`，不伪装浏览器。Cloudflare 官方 1010 文档明确要求应用以描述性标识取代 Python 等库的默认 User-Agent；这不要求关闭站点安全功能。将 API Token 配置在约定的 GitHub Actions secret 后，实际运行正常官网及镜像流程验证闭环。仍被平台安全规则拒绝时保持失败，不换出口或移除校验来获取成功标志。保存本次初始化的前后状态、具体新版本 ID、部署 ID、产物 SHA 和验收结果，证明以后不再依赖手工身份初始化。

如本次部署出现功能故障，只在生产部署仍是本次刚创建的部署时，使用已留存的原完整版本 ID 恢复 100% 流量。保留资源和证据，不删除 Worker、域名、发布文件或 R2 数据。若有其他操作已经改变部署，先核查当前状态。

## 6. 本地已完成的准备与实际限制

已取得源码 `1adb167bf8b975d9282fc5a375037a731a90f221` 的 CI 产物，官网运行 `48732185712`、artifact `16495905167`。ZIP SHA-256 为 `a9ad99364ec8cf70a06340861ada3e6c038cfa5f9b7b863ae9437429528f1d41`。已有严格产物校验通过，真实 workerd/ASSETS 与 R2 协议检查也通过。

另外，已对该原始产物执行锁定 Wrangler 4.172.1 的 `versions upload --strict --dry-run`，退出码为 0；确认完整 Worker 可编译，上传体为 19.67 KiB，打印的四项绑定正是计划中的私有 R2、ASSETS 和两个身份变量。此检查没有访问生产写接口。

这个产物仍使用 `v0.11.0-preview.6` 回退目录。最终执行时应选用最新成功完整发布之后生成、包含相应已验收版本目录的官网产物，并重新完成上述审核；不能把尚未成功的预发布 tag 写入下载页。

R2 已按用户授权开通，私有 `opsdeck-releases` 桶及对象访问凭据已按约定配置，尚未用于本次发布镜像。部署 Token 是否已可用，以 Actions 在受控环境中的实际读取和权限校验为准，本文不据 Secret 配置状态推断部署结果。可执行初始化工作流、失败路径测试和静态工作流检查已经准备；本次尚未执行 Cloudflare bootstrap，没有通过 Settings PATCH 绕过保护、上传代码版本或切换流量。首次代码部署及 28 文件镜像/HIT 结论仍须来自后续实际运行证据。

在 2026-12-11 07:30 UTC 的后续读回中，Python 默认 User-Agent 访问 `__deployment.json` 被 Cloudflare 返回 HTTP 403、`error code: 1010`。按照官方文档改为明确标识真实 OpsDeck 应用后，07:37 UTC 完整 `verify_live()` 实际通过：部署标记、回退目录和 XHR 首页均为 HTTP 200；标记及目录哈希与源码 `6e00a0f6403a0c56d08bf13b9ac72ce563b6f015` 的保留产物一致，首页 1,812 字节精确一致，严格 CSP 保持不变。证据已补充在首次静态发布验收记录中。21 项部署测试同时验证正确原文通过，以及错误 HTML、附加脚本、跳转、错误状态/类型和篡改目录均被拒绝。这个结果只确认当前静态版本的源文件读回，没有证明后续代码版部署或 R2 加速已完成，也没有改变 Zone 安全设置。

## 官方依据

- [Cloudflare 静态资源直接上传](https://developers.cloudflare.com/workers/static-assets/direct-upload/)：资源清单及完整代码/资源版本上传，说明版本上传与实际部署可以分离。
- [Workers 版本与部署](https://developers.cloudflare.com/workers/versions-and-deployments/)：版本和生产流量部署的关系。
- [现代 Get Worker](https://developers.cloudflare.com/api/workers/methods/get/)：不可变 Worker ID、账号下的 Worker 读取；明确接受 `Workers Scripts Write`。
- [现代 Get Worker Version](https://developers.cloudflare.com/api/workers/versions/methods/get/)：明确版本、`include=modules` 原始模块、资源配置、exports 与有效缓存检查；明确接受现有 `Workers Scripts Write`。
- [读取当前部署](https://developers.cloudflare.com/api/workers/deployments/methods/list/)：返回列表第一项是当前实际承接流量的部署，须保留完整部署 ID 和流量配置。
- [创建 Worker 部署](https://developers.cloudflare.com/api/workers/deployments/methods/create/)：明确版本与流量比例的部署请求。
- [Worker 版本上传 API](https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/create/)：上传后尚未部署的新版本及其绑定。
- [Multipart 代码和配置元数据](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/)：代码模块、资源和绑定的请求形式。
- [Worker Settings PATCH](https://developers.cloudflare.com/api/workers/legacy/scripts/script-and-version-settings/methods/edit/)：通用绑定更新接口；未承诺仅静态 Worker 的绑定初始化。
- [锁定 Wrangler 版本的上传实现](https://github.com/cloudflare/workers-sdk/blob/wrangler%404.172.1/packages/deploy-helpers/src/deploy/helpers/create-worker-upload-form.ts)：仅静态资源分支不发送 bindings。已同时检查本项目安装的该版本源码。
- [Cloudflare JavaScript 检测](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/javascript-detections/)：HTML 页面导航与 AJAX 等非页面请求的处理存在区别；原始资源验证和普通导航验收分别记录。
- [Cloudflare Error 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/)：默认库 User-Agent 可能被拒绝；应用应使用描述自身的标识，无须伪装成浏览器。
- [GitHub CLI 手动运行工作流](https://cli.github.com/manual/gh_workflow_run)：`--ref` 和 `-f` 输入的使用方式。
