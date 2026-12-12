# Windows 0.11.3 安装与启动验收

本目录记录源码 `2db9e5f910581e9790f75897575d02e7c11f4609` 在
[完整发布运行 #20](https://github.com/flyfish-dev/opsdeck/actions/runs/48984536203)
产生的 Windows 证据。实际发布身份和全平台结果见
[本次发布记录](../v0.11.3-preview.20.json)。

## 本轮实际验证范围

| 环境 | 被测应用 | 当前运行完成的检查 | 保留原图 |
| --- | --- | --- | --- |
| Windows Server 2025 x64，10.0.26100 | x64 | MSI 实装、NSIS 实装、独立 EXE、解压便携 EXE；共 4 次启动 | [x64-installed-msi.png](x64-installed-msi.png) |
| Windows 11 ARM64，10.0.26200 | ARM64 | MSI 实装、NSIS 实装、独立 EXE、解压便携 EXE；共 4 次启动 | [arm64-installed-msi.png](arm64-installed-msi.png) |
| 独立的 Windows 11 ARM64 作业，10.0.26200 | x64 仿真 | 从同一运行下载 x64 原始包，重新执行上述 4 次安装/启动检查 | [windows11-x64-emulation-installed-msi.png](windows11-x64-emulation-installed-msi.png) |

这些检查由本次构建运行执行。本次审阅又独立下载三份证据 ZIP，核对 GitHub 产物元数据、运行来源、完整大小和 SHA-256，并逐项交叉检查 12 份启动、窗口和退出记录。

12 次记录均包含当前进程的 `frontend-ready` 握手、正确的 0.11.3 版本和架构、可见前台窗口、对应 PID、窗口内容命中检查及 SQLite 完整性结果。记录表明应用在测试清理之前保持运行；清理后的退出由测试进程树终止产生，不解释为用户正常关闭应用。

MSI / NSIS 的已安装主程序与该批独立程序逐字节比较，只有已记录的 Tauri 包类型标记 `UNK → MSI` 或 `UNK → NSS` 不同；期望及实际已安装摘要一致。代表性原图均显示真实工作区、可读导航与经营总览，左下角版本为 v0.11.3。

**本次实际视觉复核的是三张完整分辨率的 MSI 代表性原图。** 其余九张应用截图已检查文件摘要，但本记录不声称逐张视觉复核全部 12 张截图。保留的三张 PNG 与原始产物逐字节一致，没有拼接或补画。完整元数据、每次启动的来源文件摘要及代表图摘要在 [verification.json](verification.json)。

## 验证边界

- x64 原生运行环境为 Windows Server 2025；独立 Windows 11 的 x64 检查是在 ARM64 上仿真运行，不能写成客户 Intel / AMD Windows 10/11 的原生验收。
- 本次证据验证安装、工作区渲染、启动存储与清理，不单独证明每个平台上的全部业务操作。
- 未签名 MSIX 的客户信任、Authenticode 发布者签名与 Microsoft Store 认证未由这些检查建立。
- 构建来源证明与发布者签名分别核实；来源可追溯不替代平台签名。
- 没有实际税务申报、缴款或生产税务服务商联调。

本目录没有沿用旧版本的截图、进程记录或启动结论。
