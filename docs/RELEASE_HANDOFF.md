# OpsDeck 0.13.0 预发布交接

更新：2026-12-14（Asia/Tokyo）。本版接续自动更新引擎，新增经营者和客户各自独立的加密云空间、自动同步、历史版本和换机恢复。上一版客户纠错与实装记录完整保留在 [0.11.3 交接](RELEASE_HANDOFF_0.11.3.md)。不同版本的源码、平台产物和截图分别标明来源。

## 1. 发布身份

应用版本为 **0.13.0**，桌面源码为 [`98502abfa9f7b24d573431b71e0005a0e34b65fa`](https://github.com/flyfish-dev/opsdeck/commit/98502abfa9f7b24d573431b71e0005a0e34b65fa)。[完整发布第 29 批](https://github.com/flyfish-dev/opsdeck/actions/runs/49249822149)已通过六个平台的原生测试、安装及启动验收，并通过 Windows 11 ARM 上的 x64 安装包兼容验证。所有文件上传并下载核验后，[`v0.13.0-preview.29`](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.13.0-preview.29)于 **2026-12-14 18:27:53（Asia/Tokyo）**公开，包含 24 个应用包及 4 个元数据文件。GitHub 返回 `draft=false`、`prerelease=true`、`immutable=false`；本版仍是预发布，不把字节校验或构建来源证明解释为 GitHub 已启用不可变发布。

## 2. 本版新增能力

### 官网自动更新

桌面端固定连接官网检查发布目录，识别版本、预发布批次、源码和系统架构。默认每日检查，可选择自动下载；后台下载支持取消、断点重试，完整文件大小与 SHA-256 校验通过后才允许进入安装。安装前重新核验发布元数据，并创建本机 SQLite 一致性快照和原件备份。Windows 打开安装程序，macOS 打开 DMG，Linux 提供已验证 AppImage 所在位置；安装由用户确认，启动安装器不会被显示成已升级成功。

官方更新来源不能由网页传入任意 URL、目录或启动命令；跨进程锁防止两个实例同时操作下载文件。系统来源标记和校验不能替代 Windows 可信发布者签名或 macOS Developer ID 公证。详细工程契约见 [更新架构](UPDATER_ARCHITECTURE.md)。

### 独立加密云空间

每个经营者和客户分别领取邀请码。本机生成恢复密钥，明确保存并确认后启用同步；密钥可选择保存在操作系统凭据库，凭据库不可用时需要下次重新输入。云服务接收 AES-256-GCM 密文，不保存解密密钥、明文账套或原件名称。资料使用独立私有存储桶，与公开安装包分开。

本机账套保存和待同步版本写入同一个 SQLite 事务，SQLite 使用 WAL 与 FULL 同步模式。后台处理持久化队列和加密缓存，获取服务端完整保存及读回确认后才清除对应版本；上传期间新保存的资料继续留在队列。网络失败自动退避重试，重启继续原任务；退出前提示尚未获得云端确认的内容。

多设备修改通过云端 head 比较后提交。服务器保留发生冲突的完整快照，客户端显示冲突并等待选择。新设备连接已有空间不会直接上传空账套。恢复先校验和预览，写入前再次读取云端 head，复用现有账套校验和 CAS 恢复事务，同时保留本机恢复点。恢复后确认失败只重试确认，不重复覆盖本机账套。

默认空间容量 2 GiB，最多 1,000 个历史版本，单次加密快照最多 160 MiB、512 个对象。容量或历史上限阻止新提交，已有恢复点保留；本版不自动删除历史。尚未上传或未确认的离线修改不具备云端恢复保证，仍应保留独立完整备份。协议和管理员操作见 [云同步协议](CLOUD_SYNC_PROTOCOL.md)与[服务运维](../cloud/README.md)。

## 3. 当前源码验证

| 验证层 | 已完成结果 |
| --- | --- |
| 更新原生逻辑 | 48 项 Rust 回归通过 |
| 云同步原生逻辑 | 56 项 Rust 回归（含 4 项生产验收命令离线检查与 5 项私有导出检查）通过；默认跳过的真实 workerd 联调单独执行 |
| 客户端与财税业务 | TypeScript 检查、364 项 Node 回归通过 |
| 构建与发布脚本 | 120 项 Python 回归通过 |
| 本机服务 | 前端、网关构建及 HTTP/CSP、独立空存储、来源与 CSRF 检查通过；没有发送服务商请求 |
| 私有云运行时 | 13 项实际 workerd、SQLite Durable Objects 和私有 R2 测试，以及 19 项独立部署检查通过 |
| 官网 | 54 项 Node 与 84 项 Python 检查通过；部署后源码身份、HTML、演示 CSP 和手册文件逐字节核验通过 |
| 原生端到云服务 | 本机实际 workerd 联调与正式 HTTPS 云服务验收均通过；使用虚构账套、附件和独立测试邀请码 |

故障注入覆盖真实 TCP 提交后丢响应、SQL ack 已提交而 metadata 清理失败、新 revision 不被旧回执清除、持久 attempt 重启、同步基准事务回滚、错误密钥、凭据库失败、恢复截断、恢复前后 head 变化、取消后保持暂停、空闲远端检查与真实子进程锁。具体数字和原始日志摘要由本批机器可读验收记录绑定。

跨平台验收发现并修正了测试服务器 accepted socket 继承非阻塞模式的问题；新增延迟请求头回归在 Linux 上也强制覆盖该行为。原生 HTTPS 同时使用公开根证书和系统信任库，兼容管理员已配置的代理证书，保留证书和域名校验。最终源码门禁与提交字节的对应关系见 [平台修正本地回执](release-verification/cloud-0.13.0-platform-fixes-local.json)。

恢复密钥与财务导出共用私有持久文件写入器：Unix 创建即为 `0600`，文件完整写入并同步后才替换目标，再确认目录落盘；Windows 使用同目录的 write-through move。失败只清理临时文件，不删除已保存目标。写入在后台线程执行，保存成功才允许继续首次云端启用。五项针对性检查和最新源码门禁见 [私有导出回执](release-verification/cloud-0.13.0-private-export-local.json)。

本地容器缺少完整 GTK/GLib 桌面依赖，完整 Tauri 原生测试和 Windows/macOS/Linux 包安装、启动已由对应平台作业通过。Windows x64/ARM64 完整原生测试各为 89 项通过、1 项另行执行的真实云服务检查默认跳过；macOS 两架构各为 97 项通过、1 项默认跳过。私有导出在真实 Windows 执行 write-through move，在真实 macOS 执行文件同步与目录 `fsync`；这些检查没有模拟突然断电。20 份安装/启动回执及真实窗口证据见[平台验收](release-verification/opsdeck-0.13.0-platforms.json)。模拟凭据库和命令行恢复验收不当作用户设备上操作系统凭据库及交互式恢复的完整实操证明。

## 4. 生产验证与交付

私有云发布固定绑定 `opsdeck-cloud` Worker、`sync.opsdeck.flyfish.group` 和 `opsdeck-cloud-data` 私有桶；部署前检查资源所有权及公开访问关闭，拒绝覆盖其他域名服务。[云服务第 3 批](https://github.com/flyfish-dev/opsdeck/actions/runs/49249822180)已经成功部署并读回精确源码 `98502ab`；现有私有桶和资料保留；[部署回执](release-verification/cloud-0.13.0-deployment.json)包含独立下载并核对的工作流产物摘要。

正式云端验收于 2026-12-14 17:33—17:34（Asia/Tokyo）完成，使用独立 20 MiB 验收空间和虚构账套。65,549 字节附件经真实加密上传、另一设备下载解密后逐字节及 SHA-256 核对一致；空设备覆盖拦截、恢复前再核验、本机恢复点、并发冲突、明确保留本机版本和重启解锁后继续确认均通过。未认证及错误凭据请求均返回 401，测试保留 3 份历史快照，没有删除云端资料。见[原始生产验收回执](release-verification/cloud-0.13.0-production.json)。该命令使用内存凭据实现和明确的合成确认，不能当作操作系统凭据库或交互界面恢复实操的证明。

[官网第 57 批](https://github.com/flyfish-dev/opsdeck/actions/runs/49246729565)成功部署 `1fe1b085` 对应的云同步介绍、公开 HTML、演示入口及手册资源，原始回执保留当时尚未切换的旧下载目录，见[初次官网部署记录](release-verification/cloud-website-0.13.0-initial-deployment.json)。经营者私有激活文件单独交付，不进入源码、日志或手册；恢复密钥在用户设备上生成。

Windows x64/ARM64、macOS Intel/Apple Silicon、Linux x64/ARM64 的 24 个应用包已全部构建和验证，官网从完整发布目录读取独立发布批次，镜像逐个核验大小和 SHA-256。实际 Windows MSI 安装后的更新面板和云同步面板已加入本版手册，截图不包含邀请码或恢复密钥；云面板展示首次启用前的真实状态，不作为同步成功的证明。

[官网第 59 批](https://github.com/flyfish-dev/opsdeck/actions/runs/49254482599)已部署桌面发布源码 `98502abf`；[镜像第 63 批](https://github.com/flyfish-dev/opsdeck/actions/runs/49255042450)已将目录推进到 `v0.13.0-preview.29`，28 个公开文件均通过整包大小与 SHA-256 检查，另取得 Linux AppImage 的真实边缘缓存 `HIT` 回执。独立从官网下载 Windows x64 安装程序，实收 5,943,217 字节，摘要与 GitHub 发布资产一致，完整下载及 Range 请求也命中缓存。18:34:42（Asia/Tokyo）实际打开官网下载页，确认 Windows x64、新版本、边缘链接及未签名说明，并保留原图，见[浏览器截图回执](release-verification/browser-download-0.13.0.json)。

[原生更新验收第 1 批](https://github.com/flyfish-dev/opsdeck/actions/runs/49254464499)使用同一更新引擎及精确发布源码，以旧批次身份查询官网，识别新批次后从空缓存下载 Linux x64 AppImage，实收 85,903,864 字节，完整摘要为 `c8cbb493ef54e1d27b348489e5d717b82626977efecd53474be8977684243fa1`，最终状态为 `ready`。这证明实际检查和下载路径；没有启动安装器，也不把它当作用户现有系统已完成跨版本安装的证明。发布、镜像、原生更新和独立下载证据集中在[分发验收索引](release-verification/v0.13.0-preview.29-distribution.json)。

官网与安装包继续使用 [opsdeck.flyfish.group](https://opsdeck.flyfish.group/)，完整手册位于 [/manual/](https://opsdeck.flyfish.group/manual/)。图文源、在线版、PDF 与自包含 HTML 共同维护。旧版未改界面的原始截图保留原版本出处，新功能截图绑定实际运行版本。

最终图文手册包含 **21 章、37 张独立原图、42 处图片展示**；交付 PDF 为 **92 页、23 个目录书签**，中文字体和符号字体均子集嵌入并保留 ToUnicode。自包含 HTML 可离线阅读，图片原字节与源文件一致。34 张既有账务截图保留原来源，新增下载页、更新面板与云同步面板对应本次公开批次；22 张较早截图缺少最初捕获提交的历史情况已在图源记录中明确，没有补造来源。最终三个变化页面及完整页面图集已复核，图注和图片同页，无缺图、裁切或空白页。

## 5. 保留的业务范围与外部条件

账套标识与 v9 完整备份格式保持兼容；报税网关的独立任务库需要另行备份，不属于桌面云同步范围。浏览器演示和离线 HTML 不启用桌面云服务，不录入真实经营资料。

Gmail 客户反馈已纳入此前的进销项误录、发票回收、未过账凭证撤回、收付款补关联更正及收入说明。本轮按近期相关主题再次检索，未发现更新匹配邮件；没有修改客户真实账簿。见 [客户流程验收](CUSTOMER_FEEDBACK_ACCEPTANCE_2026-12-12.md)。

山西官方直连接入调查和企享云文档能力目录仍保留在 [税务 API 调查](tax-api/2026-12-13/README.md)。未取得官方生产接口授权和真实主体联调凭据，不能声称已经完成官方直连或所有企享云 API 的生产替代。VAT 自动写入保持关闭；受支持的经营所得路径仍需真实服务商权限、主体授权、适用性核对与用户确认。没有执行真实申报或扣款。

Windows 正式签名/Store 认证及 macOS Developer ID/公证尚未配置，继续按预发布交付。构建来源证明与完整性校验不替代平台认证。

## 6. 复现

使用 Node.js 24+、仓库固定 Rust 工具链和 Python：

```sh
npm ci
npm run check:release
npm ci --prefix cloud
npm test --prefix cloud
python3 -m unittest discover -s cloud/scripts/tests
node cloud/scripts/native-roundtrip.mjs
```

最后一项运行实际本地 workerd 与原生云客户端，创建临时虚构数据，输出无凭据的回执。生产验收命令只接受独立验收空间的邀请码文件，恢复密钥文件在调用前私有保存。客户的邀请码与恢复文件不进入公开仓库、工作流日志或操作手册。
