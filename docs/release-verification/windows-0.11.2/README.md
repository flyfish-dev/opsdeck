# OpsDeck 0.11.2：第 19 次运行的 Windows 验收

本目录记录 [run 48780987807 / #19](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807) 实际构建的 Windows 应用，源码为 [`5ba5ec4bd6015133ab96292bc607e9d98dacfc45`](https://github.com/flyfish-dev/opsdeck/commit/5ba5ec4bd6015133ab96292bc607e9d98dacfc45)。三项 Windows 作业均在第 1 次尝试成功，该批已作为 [v0.11.2-preview.19](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.2-preview.19) 公开。全量发布门禁、公开元数据与独立部分抽验见 [发布记录](../v0.11.2-preview.19.json)；本目录不使用第 17、18 次候选的截图或启动结果。

## 实际完成的检查

独立下载三个 GitHub evidence artifact ZIP，逐个核对 GitHub 提供的 SHA-256 和字节数。每个环境检查 MSI 实装、NSIS 实装、独立 EXE、便携 ZIP 解压所得 EXE，共 **12 次实际应用启动**。逐一核对启动、窗口和退出记录中的进程号，以及版本 `0.11.2`、`frontend-ready`、SQLite 完整性、前台窗口、五点内容命中、窗口处于工作区内和进程清理成功。

12 张原始应用截图均已人工查看：经营总览、中文品牌、Ctrl K 搜索提示、导航、`v0.11.2`、完整 `December 2026` 月份及“本月收入合计”“本月利润”可见，没有遮挡应用内容的系统浮层。这里保留三个环境的 MSI 原图；完整 12 张原图、启动、窗口、退出与安装载荷的摘要在 [verification.json](verification.json) 中，原始 ZIP 在下表链接中。

| 实际环境 | 成功作业 | 原始证据 ZIP | 启动模式 |
| --- | --- | --- | --- |
| Windows Server 2025 x64，原生 x64 | [149969045086](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807/job/149969045086) | [16522081019](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807/artifacts/16522081019) | 4 / 4 通过 |
| Windows 11 ARM64，原生 ARM64 | [149969045077](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807/job/149969045077) | [16522226633](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807/artifacts/16522226633) | 4 / 4 通过 |
| 独立 Windows 11 ARM64，运行同批 x64 包 | [149974866986](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807/job/149974866986) | [16520258305](https://github.com/flyfish-dev/opsdeck/actions/runs/48780987807/artifacts/16520258305) | 4 / 4 通过 |

安装器产物与独立 EXE 的比较只允许 Tauri 的 bundle 标记变化：MSI 为 `UNK→MSI`，NSIS 为 `UNK→NSS`，其余字节一致；实装执行文件摘要与预期安装载荷一致。仿真环境启动的四份 x64 文件摘要与原生 x64 环境逐一相同，没有另行编译替代包。

## 编译前桌面探针与恢复记录

[第 18 次运行](../v0.11.2-preview.18.json) 在 Windows ARM64 编译前两次遇到探针窗口未在约 10 秒内出现的失败。该阶段未保留子进程输出，无法确定究竟停在宿主、程序集加载或窗口显示的哪一步。最终源码将等待改为 60 秒有界等待，显式固定子进程参数，异步保留标准输出和错误输出，并保存启动阶段、进程架构、窗口和退出诊断。原有真实窗口、前台与五点命中条件继续执行；探针通过后仍必须验证四种实际应用。

本轮三台新运行机的实际探针结果如下。时间由探针自身的 Stopwatch 记录；“首次窗口”与整个捕获、清理过程分别列出。

| 测试桌面 | 首次真实窗口（秒） | 探针全程（秒） | 输出与退出 |
| --- | ---: | ---: | --- |
| Windows Server 2025 x64 | 4.088 | 8.919 | 完整，捕获成功，退出确认 |
| Windows 11 ARM64 原生构建机 | 6.416 | 17.947 | 完整，捕获成功，退出确认 |
| Windows 11 ARM64 独立仿真验收机 | 7.936 | 19.263 | 完整，捕获成功，退出确认 |

三项均记录 `script-entered`、`forms-loaded`、`form-created`、`show-dialog-entered`、`form-shown` 五个阶段，进程号、系统 PowerShell 路径、64 位架构、STA 和最终窗口一致；`failure`、`cleanupFailure` 均为空。**本轮首次窗口均未超过旧 10 秒预算，因此不能据此断定第 18 次失败的精确根因。** 这些结果证明新诊断正常运行，且第 19 次实际桌面和应用验收均通过。完整字段与输出摘要见 [verification.json](verification.json)，修复范围和本机检查见 [探针恢复记录](../windows-probe-recovery-2026-12-11.json)。

## 未编辑的实际窗口截图

### Windows Server 2025 x64：MSI 安装后

![Windows Server 2025 x64 中 MSI 安装后的 OpsDeck 0.11.2 工作区](x64-installed-msi.png)

### Windows 11 ARM64：ARM64 MSI 安装后

![Windows 11 ARM64 中 ARM64 MSI 安装后的 OpsDeck 0.11.2 工作区](arm64-installed-msi.png)

### Windows 11 ARM64：同批 x64 MSI 安装后

![Windows 11 ARM64 中仿真执行 x64 MSI 安装后的 OpsDeck 0.11.2 工作区](windows11-x64-emulation-installed-msi.png)

## 证据范围

原生 x64 作业使用 Windows Server 2025。Windows 11 上的 x64 检查使用 ARM64 仿真，不能替代原生 Intel / AMD Windows 10/11 客户机验收。未签名 MSIX 的元数据、架构和归档载荷接受检查，不宣称已通过客户机安装或 Store 认证。预发布没有可信 Windows 发布者签名；构建来源证明不替代平台签名。

工作区成功打开不能单独证明全部账务操作或生产税务接口已验收。实际业务界面检查另见 [浏览器验收单](../browser-0.11.2-2026-12-11.json)，公开下载的字节、版本、架构、来源和二次读回另见上方发布记录。
