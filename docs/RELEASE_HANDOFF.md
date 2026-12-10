# OpsDeck 0.10.1 预发布交接

更新：2026-12-10。承接 `main@2c5d3a1` 及 0.10.0-preview.3 的交接。本轮用户已明确：目前没有 Windows/macOS 正式签名凭据，先预发布。旧批次的机器、签名及启动记录完整保留在 [0.10.0 历史交接](RELEASE_HANDOFF_0.10.0.md)，不作为本批次验收证据。

本文件描述本版行为与验收门禁。**某个下载批次是否已经通过，以该 Release 的 `RELEASE_MANIFEST.json`、构建链接和 `BUILD_PROVENANCE.sigstore.json` 为准。** 尚未生成这些文件的源码提交不表示已有可下载安装包。

## 1. 本轮修复

- 发票日期更正同时锁定原期间与目标期间；补开发票不能通过移到下一月绕过已结账月份。
- 修改发票的实质字段会撤销旧查验状态，保留更正历史；已收付款、合同及红冲关联不会被金额或方向修改破坏。
- 账套启用月份不能越过已有发票；流水导入拒绝方向与业务类型冲突，完整校验日期和时间。
- 正式、演示账套禁止交叉恢复；附件同时校验摘要与实际长度，重复上传与备份恢复可以修复丢失或损坏原件。
- 异步导入绑定开始时的账套与版本；旧窗口表单不能覆盖更新后的同一业务记录。普通附件补充不会误阻断未改变的业务表单。
- IndexedDB 连接阻塞或关闭后可以重试。损坏账套错误页可直接恢复完整/加密备份，先保存所有已校验附件，再以版本检查提交，保留被替换的原文恢复点。
- 报税作废且归档后可重新准备同一底稿，但仍须重新复核和明确提交。缺失或不匹配任务号、畸形回执不能结束任务；原始 64 位服务商任务号保真。
- 界面与各打包脚本统一从版本清单读取 0.10.1，保留既有应用标识、数据目录及 v9 备份格式。

## 2. 全平台文件矩阵

所有文件以 `OpsDeck_0.10.1_<platform>_<architecture>_<kind>` 命名。`architecture` 固定为 `x64` 或 `arm64`，不依赖目录遍历顺序。

| 平台 | 每种架构交付 | 两种架构合计 |
| --- | --- | ---: |
| Windows | `_msi.msi`、`_setup.exe`、`_standalone.exe`、`_portable.zip`、`_msix.msix` | 10 |
| macOS | `_dmg.dmg`、`_app.zip` | 4 |
| Linux | `_deb.deb`、`_rpm.rpm`、`_appimage.AppImage`、`_portable.tar.gz`、`_standalone.bin` | 10 |

合计 **24 个应用包**。此外发布 `SHA256SUMS.txt`、`RELEASE_MANIFEST.json`、`RELEASE_NOTES.md` 和 `BUILD_PROVENANCE.sigstore.json`，共 28 个附件。源码由 GitHub 的 Source code 链接提供。

Linux 独立二进制下载后需赋予执行权限；macOS APP ZIP 用系统归档工具解压以保留应用结构。便携包中的账套仍保存在当前用户数据目录，不在 ZIP 或解压目录内。不同机器/浏览器/端口迁移前先导出完整备份。

## 3. 自动构建与客户端下载

下载入口：[OpsDeck Releases](https://github.com/flyfish-dev/opsdeck/releases)。选择完整矩阵已通过的最新 `v0.10.1-preview.N`，其中 N 是完整发布工作流的运行序号。该标签固定对应一次提交，不移动旧标签、不覆盖已公开附件。

旧 `continuous` 和 0.10.0 预览保留供历史核对；新版不再用它们承载更新。每次 `main` 推送触发以下闭环：

1. Windows x64/ARM64、macOS Intel/Apple Silicon、Linux x64/ARM64 六个原生任务并行构建。
2. 每个任务检查版本一致性，执行 TypeScript、业务/协议/存储测试、发布工具测试、前后端构建及原生 Rust 测试。
3. 按平台实际执行架构、版本、载荷及启动检查，生成绑定 `sourceCommit`、`runId` 和具体文件摘要的构建清单。
4. 聚合器要求六份清单和精确的 24 包集合。缺失、重复、跨版本/提交/运行、验后变更、摘要不符或路径异常都会阻止发布。
5. GitHub/Sigstore 对 24 包及清单、说明、校验和生成构建溯源证明。工作流逐个验证证明的仓库、工作流、源提交及文件摘要。
6. 创建草稿 Release，上传 28 个附件，逐个重新下载并校验；全部通过后才公开为预发布。网络失败保留草稿，已有公开版本不会被覆盖。

同一分支的新提交会取消尚未完成的旧批次，让修复及时进入构建。被中断的上传仍保留为未公开草稿；既有公开版本和文件不会被覆盖。

`SHA256SUMS.txt` 覆盖 24 包、清单和说明。溯源证明后生成，不把自身循环纳入校验和；发布器仍固定其摘要并执行下载复核。

### 下载后验证

在只包含此批次文件的目录运行：

```bash
sha256sum -c SHA256SUMS.txt
# macOS 也可用：shasum -a 256 -c SHA256SUMS.txt
# 将下列占位符替换为实际下载文件与 RELEASE_MANIFEST.json 的 sourceCommit：
gh attestation verify <下载文件> --repo flyfish-dev/opsdeck \
  --bundle BUILD_PROVENANCE.sigstore.json \
  --signer-workflow flyfish-dev/opsdeck/.github/workflows/full-release.yml \
  --source-digest <sourceCommit> --deny-self-hosted-runners
```

构建溯源证明用于核实文件由哪个仓库和提交产生，不能替代 Windows 发布者证书或 Apple 公证。

## 4. 本次自动验收的实际范围

| 平台 | 发布任务必须完成的检查 | 仍不在本次自动验收内 |
| --- | --- | --- |
| Windows 两种架构 | 原生 Rust 测试；PE 架构/GUI 子系统；MSI 数据库版本/架构；MSIX 清单与内嵌 EXE；解压 ZIP 字节一致性；独立与便携 EXE 启动和 SQLite 完整性 | 未签名 MSI/NSIS/MSIX 的客户机安装信任、WACK、Store 认证 |
| macOS 两种架构 | 在各自原生 macOS 15 runner 上构建测试；DMG 完整性；应用签名完整性；APP ZIP 解压后的签名/载荷；启动与 SQLite 完整性 | Developer ID、Apple 公证、所有历史 macOS 版本兼容 |
| Linux 两种架构 | Ubuntu 24.04 原生构建测试；DEB 实装、AppImage extract-and-run、便携包启动；SQLite 完整性；DEB/RPM 版本架构检查 | RPM 发行版实装、其他 Linux 发行版与所有桌面环境 |

原生启动检查意味着程序存活并成功初始化通过完整性检查的数据库，不把它写成全部界面操作验收。业务与异常状态通过共享领域、存储和网关回归覆盖。实际测试数量由本次输出生成，不沿用旧版 179 项。

Linux 包明确要求 glibc 2.39 或更高，对应当前 Ubuntu 24.04 构建基线；便携版仍依赖图形运行库，不能当作全静态二进制。

## 5. 本地复现与数据升级

需要 Node.js 24+；发布工具测试需要 Python 3.11+（CI 使用 3.13）；桌面构建需要仓库指定 Rust 工具链及各平台依赖。

```bash
npm ci
npm run check:release
npm run build:portable
npm start
```

`npm run check:release` 检查 npm/Tauri/Cargo 版本，执行前后端与发布回归并构建。各平台构建以 `.github/workflows/` 的命令为准；本地单平台打包不自动宣称通过完整六平台发布门禁。

升级前导出带原件的完整备份。应用标识继续使用 `com.wybaby168.indiebiz`，数据结构继续为 v9；不要手工删除旧数据库。损坏账套可在错误页选择备份恢复，恢复前必须确认账套类型，附件保存失败或其他窗口已更新时不会替换账套。

新校验会拒绝原本已经损坏的发票收付款或红冲关系，保留原数据供核对，不自动编造平衡记录。

## 6. Windows 签名与 Store 条件

本轮无正式签名凭据，工程包不会被标成客户正式签名包。MSIX 预览身份为开发用途，不能伪装 Partner Center 正式身份。正式 Store 流程见 [Microsoft Store 与 MSIX 发布指南](MICROSOFT_STORE.md)。

后续需真实 Partner Center 的 `MICROSOFT_STORE_IDENTITY_NAME`、`MICROSOFT_STORE_PUBLISHER`、`MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME`，并通过认证；Store 外分发需受信任 Authenticode 证书、时间戳及干净客户机安装验收。不要发布私钥、PFX、密码或开发根证书，也不要以关闭系统保护作为正式安装方案。

## 7. macOS 签名与公证条件

当前采用 ad-hoc 签名，仅用于完整性和启动验证，发布清单明确写 `self-signed`、`not-notarized`、`ready:false`。Developer ID 签名、Apple 公证、staple 和 Gatekeeper 验证完成前，稳定分发门禁保持关闭。

## 8. 报税业务范围和实操条件

本轮没有真实主体授权、生产 API 凭据或税局回执，不执行真实申报或扣款。自动能力与条件以 [接入指南](ONE_CLICK_TAX_SETUP.md)、[税务流程矩阵](TAX_WORKFLOW_MATRIX.md) 和 [法规核验记录](REGULATIONS_2026-12-09.md) 为准。

- 本机同源网关版本支持已验证范围内的单一经营者经营所得 A 表准备、复核、提交、查询和证据闭环；真实提交默认关闭。
- 小规模 VAT 仅限当前规定的 2026 所属期、当年截至当期无销售且完整初始化为零；尚未适配的最终反馈必须官方核验，不把服务商受理当成税局申报成功。
- 桌面和离线 HTML 不连接本机报税网关；自动 API 使用 `npm start` 同源版本。不能把桌面下载等同于已具备生产一键报税。
- 缴款、更正、正式作废、退款/抵缴在相应官方渠道办理并登记独立证据。API 缴款回执与银行实际付款日期核对后再关联税款流水，不能用同步时间推断银行记账日期。
- 所有真实提交仍需要当期表版、主体权限、授权和人工复核，未知结果不会自动重发。

## 9. 转正式版所需证据

用户本轮批准的是预发布。稳定发布选项会严格检查六个平台的 `distribution.ready`；当前 Windows/macOS 故意保持不满足，不能单改 Release 的预发布标记冒充验收。

转正式版需补齐 Windows 可信分发/Store 认证、macOS Developer ID 与公证、目标发行版/客户机安装和升级验收；如要宣称生产一键报税，另需对应主体和表版的生产联调证据。每项结果都应关联实际文件摘要、提交和执行时间，不能直接复用本文件中的计划描述。
