# OpsDeck 0.11.1：Windows 实际安装与启动验收

2026-12-11（JST）完成了三个 Windows 环境、每个环境四种启动路径的实际验收，共 **12 次应用启动**。全部通过工作区就绪、SQLite 完整性、当前进程前台窗口、五点无遮挡、截图和进程退出检查；12 张原始应用截图均经人工逐张查看。

对应源码为 [`5a592b21ba0ccb002e43fc5309d3b125aa568128`](https://github.com/flyfish-dev/opsdeck/commit/5a592b21ba0ccb002e43fc5309d3b125aa568128)，完整构建为 [run 48745202864 / 第 16 次构建](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864)。本目录保存原生验收 **attempt 1** 的证据；原始时间字段使用 UTC。逐次结果、时间、全部文件 SHA-256 和包来源见 [verification.json](verification.json)。

## 已完成的真实检查

| 环境 | 实际操作 | 本次结果与进程 ID | 原始作业 |
| --- | --- | --- | --- |
| Windows Server 2025 x64 | 安装并启动 MSI、安装并启动 NSIS、直接启动独立 EXE、解开便携 ZIP 后启动 EXE | 四次通过；8884 / 3460 / 3240 / 4604 | [x64 作业](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/job/149847148705) |
| Windows 11 ARM64 | 相同四种实际安装/启动路径，运行 ARM64 应用 | 四次通过；704 / 1100 / 5276 / 3044 | [ARM64 作业](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/job/149847148697) |
| 独立 Windows 11 ARM64 测试机上的 x64 仿真 | 下载本次已构建的 x64 artifact，校验摘要和来源，重复四种安装/启动路径 | 四次通过；772 / 5840 / 5668 / 10052 | [独立客户端作业](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/job/149853406354) |

两个原生构建作业各通过 10 个 Rust 测试。独立客户端作业使用已构建的 x64 文件，没有重新编译。MSI 和 NSIS 安装后实际运行，并完成卸载；所有 12 个应用进程均确认退出，便携文件清理通过。所有窗口均为 1008 × 704 像素，并完全处于排除任务栏后的显示工作区。原始记录同时核对启动 PID、前台窗口 PID 和清理 PID，防止旧数据库或其他进程造成误报。[逐次原始记录摘要](verification.json)

人工查看确认：工作区有实际内容，中文与图标显示正常，Windows 快捷键提示为 `Ctrl K`，品牌副标题没有孤立单字换行；没有白屏、首次登录隐私页、开始菜单或系统更新提示覆盖应用。每张截图前后均通过前台和窗口内部五点命中检查。12 张应用截图的 `titleBarActivationClick` 均为 `false`；仅两个 ARM64 测试机的编译前桌面探针使用过一次经 `HTCAPTION` 验证的标题栏激活。探针和应用验收分别保留记录。[截图与窗口记录摘要](verification.json)

## 原始证据完整性

下载下列 GitHub artifact ZIP 后，独立计算完整文件大小和 SHA-256，与 GitHub 元数据完全匹配，再解包检查：

| 证据 artifact | ID | 字节 |
| --- | ---: | ---: |
| [windows-client-evidence-x64](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/artifacts/16500279949) | 16500279949 | 421,116 |
| [windows-client-evidence-arm64](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/artifacts/16501314200) | 16501314200 | 533,119 |
| [windows-client-evidence-x64-on-windows11-arm](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/artifacts/16501228004) | 16501228004 | 543,946 |

完整 ZIP 摘要、每张 PNG 摘要、启动/窗口/清理 JSON 摘要、捕获日志摘要以及 artifact 与源码/run 的对应关系均写入 [verification.json](verification.json)。本目录保留每个环境的一张 MSI 原始截图，复制前后完整 SHA-256 相同，没有裁剪、重编码或其他图像编辑。其余 9 张应用截图仍位于上述原始 artifact 中，摘要已长期保存。

### x64：Windows Server 2025

![Windows Server 2025 x64 安装 MSI 后的原始工作区截图](x64-installed-msi.png)

### ARM64：Windows 11

![Windows 11 ARM64 安装 MSI 后的原始工作区截图](arm64-installed-msi.png)

### x64：独立 Windows 11 ARM64 仿真

![独立 Windows 11 ARM64 测试机运行同批 x64 MSI 的原始工作区截图](windows11-x64-emulation-installed-msi.png)

## 安装后载荷与发布文件的对应

实际安装后的应用以完整字节比较为准。固定版本 Tauri CLI 2.11.2 会把唯一的 `__TAURI_BUNDLE_TYPE_VAR_UNK` 标记末尾 3 字节改为 `MSI` 或 `NSS`；比较仅允许此处与该安装格式对应的变化，任何其他字节差异都会失败。[Tauri 官方打包代码](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.2/crates/tauri-bundler/src/bundle.rs)

| 架构 | 独立 EXE 字节 | 唯一标记偏移 | 本轮结果 |
| --- | ---: | ---: | --- |
| x64 | 17,596,416 | 13,661,106 | MSI、NSIS 除规定的 3 字节外完全一致；独立客户端的三个载荷 SHA-256 与原生 x64 构建相同 |
| ARM64 | 14,954,496 | 11,575,194 | MSI、NSIS 除规定的 3 字节外完全一致 |

独立 EXE 与便携 ZIP 解出的应用 SHA-256 相同。x64 独立应用摘要为 `e58c9dc0405a01239a6c1311996dd0e03166e1982673ac08208b3023bc237dab`，ARM64 为 `12cef0bc9f44c78509ecb71ed99302377cb2be55e26eb6922cf09900debf8725`。实际安装后 MSI/NSIS 摘要、预期摘要、唯一偏移和逐字节比较结果见 [verification.json](verification.json)。

## 验收范围与后续客户复验

Windows x64 原生作业使用 Windows Server 2025；独立 Windows 11 检查使用 ARM64 主机的 x64 仿真。客户使用的 Windows 10/11 Intel/AMD 原生硬件仍需在对应设备复验。MSIX 已完成包结构、身份和载荷检查，但当前缺少受信任签名，其客户安装、Store 认证和 SmartScreen 体验不在本次通过结论内。

这些证据覆盖实际安装、启动到已渲染工作区、数据库健康和退出清理。业务操作链路及尚未开通的报税服务商生产授权需结合项目的其他验收记录判断。客户最初报错的具体 EXE 与系统详情仍未取得；已确认并修复的旧版通用文件名指向 ARM64 的下载问题，详见 [Windows 客户验收说明](../../WINDOWS_CLIENT_ACCEPTANCE.md)，不能据此认定客户实际使用的未知文件。

完整发布作业首次在 GitHub 透明日志服务返回 HTTP 500 时中断，发生在平台验收、24 包矩阵和最终 Windows 文件复检通过之后。该外部发布重试与本目录已完成的原生 attempt 1 记录分别追踪。[首次 publisher 作业](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/job/149854903199)

随后仅重跑发布作业。第 2 次尝试完成来源签名验证并创建草稿，但即时读回未找到草稿而停止；独立读回确认唯一草稿 `477907390`、正确源码和零个资产后，第 3 次尝试复用同一草稿，完成全部 **28 个文件下载及 SHA-256 校验**，于 **2026-12-11 17:54:20 JST（08:54:20 UTC）** 发布 [v0.11.1-preview.16](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.1-preview.16)。最终发布作业为 `success`；保留的原生测试和截图仍来自 attempt 1，没有替换。本次发布保持预发布状态。[成功 publisher 作业](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864/job/149858061086)、[27 个文件的来源签名记录](https://github.com/flyfish-dev/opsdeck/attestations/79726723)
