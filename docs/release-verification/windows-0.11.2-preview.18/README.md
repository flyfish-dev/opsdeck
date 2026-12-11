# 第 18 次候选构建的 Windows x64 历史证据

源码 [`d484a94c19121340eea988b77ce0f27afdd4d51f`](https://github.com/flyfish-dev/opsdeck/commit/d484a94c19121340eea988b77ce0f27afdd4d51f)，[run 48776515341](https://github.com/flyfish-dev/opsdeck/actions/runs/48776515341)。**此候选构建没有公开发布。** 五个平台构建通过，但 Windows ARM64 两次在编译前桌面探针停止；Windows 11 上的 x64 仿真没有执行。最终版本必须接受新源码对应的原生与公开下载验收。

Windows Server 2025 原生 x64 [作业 149953671413](https://github.com/flyfish-dev/opsdeck/actions/runs/48776515341/job/149953671413) 通过。独立下载并核对 [artifact 16518998281](https://github.com/flyfish-dev/opsdeck/actions/runs/48776515341/artifacts/16518998281) 的 421,672 字节与 SHA-256，逐一查看 MSI、NSIS、独立 EXE、便携 EXE 四张原始截图，并核对启动、前台窗口、五点命中、SQLite 与退出记录的同一进程号。全部显示 0.11.2、新版“本月收入合计”文案及完整月份。

完整记录及原件摘要：[verification.json](verification.json)。这里仅保留该批 x64 MSI 原图，不将它作为之后发布版本或 ARM64 验收的证据。

![第18次候选构建，Windows Server 2025 x64中MSI实装后的工作区](x64-installed-msi.png)
