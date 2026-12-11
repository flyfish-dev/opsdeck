# OpsDeck 0.11.2：第 17 次运行的 Windows 历史证据

本目录接受的是 [run 48756709570](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570) 中实际构建的 Windows 应用，源码为 [`a698da2c76757803f55b202e265049f0fec45278`](https://github.com/flyfish-dev/opsdeck/commit/a698da2c76757803f55b202e265049f0fec45278)。**该运行没有完成公开发布，不能据本目录宣称 `v0.11.2-preview.17` 已可下载。** 最终发布须使用对应新运行的证据。

## 已完成的检查

独立下载三个 GitHub evidence artifact ZIP，逐个核对 GitHub 提供的 SHA-256 和字节数。每个环境检查 MSI 实装、NSIS 实装、独立 EXE、便携 ZIP 解压所得 EXE，共 12 次实际应用启动；逐一核对启动、窗口和退出记录中的进程号，以及版本 `0.11.2`、`frontend-ready`、SQLite 完整性、前台窗口、五点内容命中、窗口处于工作区内和进程清理成功。

12 张原始应用截图均已人工查看：中文品牌、Ctrl K 搜索提示、经营总览、导航和版本号可见，没有遮挡应用内容的系统浮层。这里保留三个环境的 MSI 原图；完整 12 张原图及记录的摘要在 [verification.json](verification.json) 中，原始 ZIP 在下表链接中。

| 实际环境 | 作业 | 原始证据 | 启动模式 |
| --- | --- | --- | --- |
| Windows Server 2025 x64，原生 x64 | [149885902638](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570/job/149885902638) | [16506173721](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570/artifacts/16506173721) | 4 / 4 通过 |
| Windows 11 ARM64，原生 ARM64 | [149885902556](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570/job/149885902556) | [16507818014](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570/artifacts/16507818014) | 4 / 4 通过 |
| Windows 11 ARM64，运行同批 x64 包 | [149891800907](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570/job/149891800907) | [16507968189](https://github.com/flyfish-dev/opsdeck/actions/runs/48756709570/artifacts/16507968189) | 4 / 4 通过 |

安装器产物与独立 EXE 的比较只允许 Tauri 的 bundle 标记变化：MSI 为 `UNK→MSI`，NSIS 为 `UNK→NSS`，其余字节一致；实装执行文件摘要与预期安装载荷一致。仿真环境启动的四份 x64 文件摘要与原生 x64 环境逐一相同。

## 未编辑的实际窗口截图

### Windows Server 2025 x64：MSI 安装后

![Windows Server 2025 x64 中 MSI 安装后的 OpsDeck 0.11.2 工作区](x64-installed-msi.png)

### Windows 11 ARM64：ARM64 MSI 安装后

![Windows 11 ARM64 中 ARM64 MSI 安装后的 OpsDeck 0.11.2 工作区](arm64-installed-msi.png)

### Windows 11 ARM64：同批 x64 MSI 安装后

![Windows 11 ARM64 中仿真执行 x64 MSI 安装后的 OpsDeck 0.11.2 工作区](windows11-x64-emulation-installed-msi.png)

## 证据范围

原生 x64 作业使用 Windows Server 2025。Windows 11 上的 x64 检查使用 ARM64 仿真，不能替代原生 Intel / AMD Windows 10/11 客户机验收。未签名 MSIX 的元数据、架构和归档载荷接受检查，不宣称已通过客户机安装或 Store 认证。工作区成功打开不能单独证明全部账务操作或生产税务接口已验收；相关业务与公开下载须分别查看各自报告。
