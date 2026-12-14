# 桌面更新引擎维护说明

本文描述 0.12.0 的实现与维护边界，供开发、发布和故障排查使用。应用源码基线为 `2e946f2c6b9e266de5d69aab6b1e8ad1d71f5c61`，Git tree 为 `fd553b6106baf27328b113af8d9e5243c049d476`。用户操作步骤见[操作手册](USER_GUIDE.md)，数据库恢复细节见[更新安装前数据库快照](updater-backup-notes.md)。

引擎完成版本检查、固定官网来源下载、文件校验、安装前备份和系统交接。`ready` 只表示安装包通过校验；`installer_opened` 只表示系统接受打开安装器、镜像或目录的请求。当前进程不会自动退出，状态中没有“升级成功”；完成安装后应重新启动并核对编译身份。

0.13.0 补充：HTTPS 同时读取公开根证书和操作系统信任库，兼容管理员已配置的企业代理证书。证书与域名校验保持开启，界面不能注入信任根、任意下载来源或关闭 TLS 校验。进程锁退出作用域时显式解锁，避免子进程暂时继承文件描述符后继续占用已经完成的任务锁。

## 1. 实现分层

| 组件 | 责任与源码 |
| --- | --- |
| 编译身份 | [scripts/build-identity.py](../scripts/build-identity.py) 校验发布工作流、完整提交、版本、通道与批次；[src-tauri/build.rs](../src-tauri/build.rs) 将身份编译进客户端。普通本地或独立平台构建使用 `development`。 |
| 原生 IPC | [src-tauri/src/updater.rs](../src-tauri/src/updater.rs) 只接受 `main` 窗口调用，解析平台与应用数据目录，注册命令；事件只发送到 `main`。更新初始化失败不会阻止打开已有账套。 |
| 原生引擎 | [src-tauri/src/update_engine.rs](../src-tauri/src/update_engine.rs) 维护状态、偏好、并发锁、官网契约、版本比较、续传与全文件校验。网络工作在后台线程运行。 |
| 一致性备份 | [src-tauri/src/update_backup.rs](../src-tauri/src/update_backup.rs) 生成整个本机账务库和旧附件目录的可核验快照，不读取独立税务网关。 |
| 系统交接 | [src-tauri/src/update_handoff.rs](../src-tauri/src/update_handoff.rs) 为 Windows / macOS 安装包记录下载来源，再交给系统正常打开。Linux 由 IPC 层打开目录。 |
| 应用级控制器 | [src/platform/updates.ts](../src/platform/updates.ts) 管理监听、定时检查、请求去重和状态顺序；页面切换不创建独立下载任务。 |
| 界面与账务门禁 | [src/workspace/Updates.tsx](../src/workspace/Updates.tsx) 显示状态与确认；[src/App.tsx](../src/App.tsx) 结合持久化版本、保存状态、导入预览和表单活动阻止不合时宜的安装。[共享表单与抽屉](../src/workspace/ui.tsx) 提供编辑跟踪和安装准备期间的禁用状态。 |

浏览器、官网演示和离线 HTML 不启动原生控制器，只显示官网下载入口。更新偏好属于设备应用设置，正式与演示账套共用，不随财务备份导出。

## 2. IPC 与状态契约

参数采用 Tauri 的 camelCase 调用方式。以下命令均返回 `UpdateStatus`；长任务首先返回已进入的阶段，后续以事件通知完成或失败。同步拒绝会返回错误文字，已经开始的后台任务失败还会写入 `phase`、`errorCode`、`lastError`。

| 命令 | 参数 | 语义 |
| --- | --- | --- |
| `updater_status` | 无 | 读取本进程状态，不发起网络请求。 |
| `updater_check` | `{ manual: boolean }` | 检查所选通道。手动检查绕过自动检查偏好与时间节流，仍遵守并发和来源校验。 |
| `updater_configure` | `{ preferences: { automaticCheck, automaticDownload, channel } }` | 保存三个偏好；`channel` 仅允许 `preview` / `stable`，输入拒绝额外字段。 |
| `updater_download` | `{ releaseTag }` | 从当前已选且较新的发行开始或恢复下载。 |
| `updater_cancel` | `{ operationId }` | 取消指定检查、下载或校验；旧任务 ID 不能取消新任务。安装准备不接受取消。 |
| `updater_skip` | `{ releaseTag: string \| null }` | 跳过当前版本的自动提醒与自动下载；`null` 解除跳过。 |
| `updater_install` | `{ releaseTag, workspaceKey, expectedRevision, confirmed: true }` | 重新核对发行与安装文件，按当前账套版本备份，再进行平台交接。账套仅允许 `main` / `demo`。 |
| `updater_reveal` | `{ releaseTag }` | 重新校验已下载文件，打开其所在目录，不执行安装包。 |

渲染层不能传入下载 URL、摘要、本机路径、安装命令或“备份已完成”标志。原生层自行选择这些值。

事件名为 `opsdeck:update-status`。完整字段类型以 [UpdateStatus](../src/platform/updates.ts) 和原生同名结构为准，维护时应同时修改：

| 字段组 | 内容与约束 |
| --- | --- |
| 顺序 | `sequence` 在本原生进程中单调增加；`operationId` 标识任务。前端先注册监听再调用 `status`，拒绝旧序号的返回与事件。 |
| 当前应用 | `current.version/channel/releaseTag/sourceCommit/runId/runNumber` 来自编译身份，不由官网返回值改写。 |
| 可用性与选择 | `supported/unsupportedReason/platform/architecture/installMode`；`release` 包含经过校验的发行与单一平台包。 |
| 阶段与比较 | `phase` 与 `comparison` 分开；`comparison` 为 `newer/same/ahead/unknown/no_release` 或 `null`，不能只凭 `phase=current` 判断“最新”。 |
| 进度与错误 | `downloadedBytes/totalBytes/bytesPerSecond` 为实际传输数据；未知总量不显示虚构百分比。`errorCode/lastError` 保存当前任务失败信息。 |
| 备份 | `backup` 由原生生成，包含 `path/createdAt/workspaceKey/revision`；原生收据还包含 `dbSha256`，当前 UI 类型仅消费前四项。收据不构成再次安装的许可。 |

控制器的挂载和清理带有 generation 检查，避免重复监听和卸载后的旧回调覆盖现态。关闭更新抽屉只关闭界面，不取消下载。`Ctrl/Cmd + Shift + U` 只打开抽屉。

## 3. 阶段、节流与重启恢复

| 阶段 | 进入条件与下一步 |
| --- | --- |
| `idle` | 启动或切换通道后尚未完成本次查询。 |
| `checking` | 正在请求与验证版本清单；结束为 `current`、`available` 或缓存校验后的 `ready`。 |
| `current` | 查询完成，但需结合 comparison 区分相同版本、当前较新、无法比较、通道无发布、已跳过的新版本。 |
| `available` | 存在较新的发行，尚无已通过校验的完整文件。 |
| `downloading` → `verifying` → `ready` | 接收或续传、校验完整长度与 SHA-256；下载写句柄和跨进程锁释放后才发出 `ready`。 |
| `cancelling` → `cancelled` | 指定任务收到取消信号，保留可重试的部分下载。 |
| `preparing_install` → `installer_opened` | 重新核对官网、文件、账套快照及平台交接。交接返回不证明安装完成。 |
| `error` | 任务失败；依错误类型重新检查、下载，或重新进行完整安装准备。 |

自动检查默认开启，自动下载默认关闭。首次通道跟随稳定版构建；其他构建默认选择预发布，已保存偏好优先。客户端进入账套后尝试一次自动检查，运行期间每小时再次尝试；原生按成功检查时间执行 24 小时节流。错误状态不被之前的成功时间压制，所以下一次定时尝试或手动操作可以恢复；没有额外的持续重试循环。

`updates/preferences.json` 仅保存 schema 版本、偏好、最近成功检查时间，以及待恢复下载的 tag/channel 提示；不保存可直接信任的 `ready` 或安装许可。时间和标签在读取时检查格式，异常的未来时间不用于长期节流。启动状态仍为 `idle`、`release=null`。若存在待恢复下载，首次自动检查可绕过正常时间节流，但仍受“自动检查”开关控制；必须重新查询官网并重新读取、校验完整缓存。官网当前目标变化时按新目标选择，不盲目恢复旧标签。自动检查关闭时，由手动检查触发同样的恢复流程。

跳过 `available` 的当前标签会立即转为 `current + newer`，取消侧栏提醒；手动检查仍会展示该标签，但不会因自动下载开关开启而自动下载被跳过的版本。用户可明确点击下载。后续不同标签不受此次跳过影响。

检查、下载、校验、取消或准备安装期间不能修改偏好。切换通道会清空当前发行选择、pending 提示、检查时间和跳过标签，但保留安装文件；需手动检查或等待下次定时尝试，不会在配置命令内部立即发起查询。旧标签或旧任务不能越过当前选择校验。

## 4. 官网协议与文件信任边界

固定来源为 `https://opsdeck.flyfish.group`，没有可由 IPC 配置的镜像或备用主机：

| 请求 | 用途 |
| --- | --- |
| `GET /api/releases/latest?channel=preview\|stable` | 查询所选通道；无发布的 404 返回 `no_release`，不会回退到另一通道。 |
| `GET /api/releases/{tag}` | 下载和安装前重新确认指定发行。 |
| `GET /downloads/{tag}/{canonicalPackageName}` | 获取所选平台、架构和种类的完整包。 |

原生拒绝 HTTP 重定向。清单上限 4 MiB，包上限 512 MiB；清单要求 schema、仓库、版本、标签、通道、源码提交、工作流与发布 URL、时间、24 个唯一平台包条目一致，包名、相对下载路径、GitHub 路径、尺寸与摘要均校验。客户端只选 Windows `setup`、macOS `dmg`、Linux `appimage` 的本机架构包。

版本先按数字化的 major/minor/patch 比较；同版本再比较稳定/预发布与预发布批次。同一标签若源码身份不同则拒绝；同版本缺少可比较的编译身份返回 `unknown`。较旧目标不会进入下载或安装。

下载缓存位于 `<应用数据目录>/updates/packages/<sha256>/<包名>`，未完成文件使用 `.part`。续传发送 `Range` 和对应摘要的 `If-Range`，验证 `ETag`、完整 `Content-Range`、声明长度与编码；服务器返回合规的 200 时从零接收。部分内容也参与最终 SHA-256，长度或摘要不符不能进入 `ready`。不匹配摘要的部分文件会清零，断网或明确取消时保留可重试部分。完整文件落盘、改名后才公布完成状态。

同一缓存上的更新操作使用操作锁避免多进程并发写入；路径、普通文件、链接与平台 reparse point 检查限制缓存访问。使用私有缓存并不等于抵御已经取得当前用户或系统权限的攻击者。HTTPS 来源与清单内 SHA-256 共同建立此实现的下载信任边界，SHA-256 不是独立发布者签名，也不能证明受信任源本身没有被替换。

## 5. 安装准备与备份门禁

前端安装确认绑定当前标签、通道、账套 ID 和数据版本。未保存表单、待提交表单、账务保存、流水解析或导入预览会阻止安装。最终操作复用账务互斥和持久化版本检查；原生异步返回 `preparing_install` 后，前端继续按该阶段禁用业务写入，直到交接完成或失败。下载阶段不占账务锁。

原生每次安装执行以下顺序：

1. 验证确认值、账套键和安全整数范围内的预期版本，确认目标仍是当前通道的较新发行。
2. 重新请求固定 tag 清单，核对选定包、源码与版本未变。
3. 对缓存完整文件重新检查长度和 SHA-256。
4. 创建本机一致性备份，核对当前账套版本及文档，发布备份收据。
5. 再次校验完整安装文件，随后调用对应平台交接函数。

安装允许从 `ready`、已有交接状态，或 `errorCode` 为 `BACKUP/INSTALLER/REVALIDATION` 的失败状态重新准备。每次都重走上述核对，不能只相信内存 phase、旧收据或渲染层确认。其他文件/摘要错误需重新下载和校验。`REVALIDATION` 包括指定发行重新核对失败；若发行身份确已变化，重复安装不会绕过检查，应重新查询发行。

快照包含整个 `app.sqlite3`：正式与演示账套、恢复记录、数据库内附件，以及旧 `files/` 附件树。SQLite Online Backup API 纳入 WAL 中已提交记录，独立快照运行完整性检查并逐文件复核摘要，最后用新连接再次确认原账套未变。快照按唯一目录发布，失败不覆盖既有完整备份。

快照不含独立税务网关任务、环境配置或外部服务数据；不加密、不自动回滚，也不是可直接通过 UI 导入的 `.ibiz9`。维护恢复、权限及残留 `.partial` 目录的处理见[备份说明](updater-backup-notes.md)。

## 6. 平台交接

| 平台 | 实际动作 | 成功返回的含义与限制 |
| --- | --- | --- |
| Windows x64 / ARM64 | 校验本地磁盘路径及包名；写入并读回 `Zone.Identifier` 下载来源，保留已有更严格或含糊的区域限制；通过 `ShellExecuteW` 的 `open` 动作交给系统。 | 系统接受打开请求。没有命令解释器、参数、`runas` 或静默安装开关；用户仍可能拒绝安全提示，安装器仍可能失败。 |
| macOS x64 / ARM64 | 使用公开 CFURL quarantine 属性 API 标记当前 DMG 的下载来源，并以新 URL 读回核验；执行 `/usr/bin/open` 并检查退出结果。 | 镜像打开请求被接受。不会移除隔离属性、自动复制应用或声称已通过 Gatekeeper、公证或发布者签名校验。 |
| Linux x64 / ARM64 | 完成同样的文件校验和备份后，打开 AppImage 所在目录。 | 目录已打开；不执行 AppImage、不提权、不替换应用。DEB / RPM 用户按发行版方式处理对应安装包。 |

来源标记或系统交接失败会阻止该次启动并返回错误，保留已下载文件和已经完成的备份。运行中的 OpsDeck 不自动退出；`installer_opened` 之后允许继续使用当前旧进程，界面明确要求按安装提示关闭并在重启后核对版本。

## 7. 维护排查顺序

| 现象 / 错误 | 检查与恢复 |
| --- | --- |
| `BUSY` / `STALE` | 检查另一进程及当前 operationId、通道和选择；读取新状态后重试，不复用旧任务。 |
| `NETWORK` / `HTTP` | 保留账套继续使用，恢复网络后手动检查或重试下载；自动错误恢复由下一次定时检查触发。 |
| `CATALOG` / `IDENTITY` / `RANGE` / `SIZE` / `CHECKSUM` | 核对完整 tag、源码、包名、服务器响应和摘要；不能通过改写缓存或接受另一来源跳过校验。 |
| `BACKUP` | 检查账套是否已刷新、数据库是否可读、磁盘与目录权限；修复后重新安装准备。不要创建空库来掩盖原库异常。 |
| `INSTALLER` | 检查系统来源标记、路径和系统打开错误；保留收据与文件后重试。不要以删除来源标记作为应用自动恢复步骤。 |
| `REVALIDATION` | 恢复官网访问，或重新检查发行身份后下载；没有离线跳过官网复核的安装分支。 |

排查记录优先包含当前编译身份、选定 tag、phase、sequence、operationId、errorCode 和包摘要。备份路径与快照含本机财务信息，不应原样放入公开 issue 或构建日志。更新网络请求不携带账套、税号或附件。

## 8. 验证层次与发布边界

[本地验证记录](release-verification/updater-0.12.0-local.json) 记录已观察结果及精确来源，不用本地测试代替原生安装验收。

| 验证入口 | 能证明什么 | 不能据此声称什么 |
| --- | --- | --- |
| `npm run check:release` | 版本/编译身份检查、Rust 引擎与 CLI 测试、TypeScript、Node 业务与 UI 测试、Python 发布测试、前后端构建、本地网关启动保护。 | 六个平台原生包已成功构建、安装或升级。 |
| `cargo test --locked --all-targets --manifest-path native-updater/Cargo.toml` | 无 Tauri GUI 依赖的原生逻辑；loopback HTTP、真实临时 SQLite/WAL 和文件夹，及官网验证 CLI 的参数/摘要测试。 | Windows / macOS 平台分支的真实系统交接已执行。 |
| [完整发布工作流](../.github/workflows/full-release.yml) 与原生平台检查脚本 | 在对应 runner 构建、检查平台产物和运行窗口；结果应绑定实际 tag、源码及工作流 run。 | 仅因工作流已配置就宣称该次执行通过。 |
| [官网原生下载验证](../.github/workflows/native-updater-verify.yml) | 在核实正式发布上下文后，使用[同一原生引擎](../native-updater/examples/verify_official.rs)检查官网并下载指定 Linux x64 AppImage，独立复算完成文件。 | 这是明确标记的模拟旧客户端身份；不执行下载文件、不启动安装器，也不证明真实旧版 UI 或操作系统升级成功。 |

本次工作环境缺少完整 Tauri Linux 桌面编译所需 GLib 开发依赖，完整桌面构建交由原生 CI 验证。本地纯 Rust 引擎测试通过与该环境限制同时成立。后续应另存 CI run、产物和真实窗口证据，不回填成已经在本机完成的安装结果。
