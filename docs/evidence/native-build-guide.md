# 个体管家 0.9.0：Linux 原生构建说明

本说明与 `native-*-build.txt`、`native-*-test.txt`、`native-*-bundle.json` 构成桌面构建证据。以 `release` 命名的最终日志和产物清单为交付依据；`preflight` 仅为排查构建环境而保留的预检，不代表最终前端版本。

最终安装包为 `IndieBiz-Manager-v0.9-Linux-amd64.deb`，大小 8,546,650 字节；内含版本 `0.9.0` 和最终前端入口 `index-D0bd4Up-.js`。SHA-256：

```text
b6fd90a8c015c8e188e44b2a41711d72bce2addd8b0492f1db55e71463c86861
```

最终构建前后前端与原生源码哈希一致；包控制字段、文件列表、解压、执行权限和中文桌面入口均已检查，全部共享库在构建主机可解析。完整检查见 `native-release-inspection.json`，该证据同时明确未验证的范围。

## 1. 已验证的构建目标

构建平台为 Debian 13（trixie）、x86_64，Rust 工具链固定为 `1.100.1`，依赖版本由 `src-tauri/Cargo.lock` 锁定。桌面包使用真实 GTK 3、WebKitGTK 4.1、JavaScriptCoreGTK、libsoup 和系统动态库编译链接，没有替代库或伪造版本。

`src-tauri/tauri.linux.conf.json` 将 Debian 包标识固定为合法 ASCII 名称 `indiebiz-manager`，桌面入口模板仍显示“个体管家”。这是修复预检中发现的真实打包错误：Tauri 默认把中文产品名直接写进 Debian `Package` 字段，系统包工具拒绝解析。该平台配置同时补充应用直接链接的基础运行库依赖。

本轮没有 macOS 或 Windows 原生构建环境，因此不将源码的跨平台支持表述为这两个系统的安装包已通过验证。Linux 安装包不含发行者数字签名。

已验证的开发库版本：

| 组件 | 版本 |
|---|---|
| GTK 3 | 3.24.49 |
| WebKitGTK 4.1 | 2.54.3 |
| JavaScriptCoreGTK 4.1 | 2.54.3 |
| GLib | 2.84.4 |
| libsoup 3 | 3.6.5 |

不同 Linux 发行版可能存在 ABI 差异。本包的直接目标是上述 Debian 13 amd64 环境；不能从 `.deb` 格式推断所有旧版 Debian/Ubuntu 均可运行。Tauri 官方要求用计划支持的最老系统构建，以避免新系统的 glibc 符号依赖使旧系统无法启动。[T2]

## 2. 常规开发机准备

安装 Rust 官方工具链和 Node.js，然后在 Debian/Ubuntu 开发机安装 Tauri 的开发依赖。以下系统安装步骤需要该机器管理员权限，由开发机所有者执行；本次验证没有修改系统目录。[T1]

```bash
sudo apt update
sudo apt install build-essential pkg-config python3 dpkg-dev curl wget file \
  libwebkit2gtk-4.1-dev libgtk-3-dev libdbus-1-dev \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
rustup toolchain install 1.100.1 --profile minimal --component rustfmt --component clippy
npm ci
```

`rust-toolchain.toml` 会选择固定工具链。请保留 npm 和 Cargo 的锁文件；不要为修复 MSRV 错误随机降级依赖。此次从原 `1.88.0` 升级，是因为锁定后的部分依赖明确要求至少 Rust 1.89，并已使用实际 1.100.1 完成编译验证。

## 3. 验证与打包

从项目根目录运行：

```bash
npm test
npm run check
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
bash scripts/native-build.sh
```

默认脚本先构建前端，再调用本项目锁定的 Tauri CLI 生成 release `.deb`。脚本记录工具链、开发库版本、前端文件哈希、Debian 控制信息、包体大小和 SHA-256，检查包版本与项目版本一致，并在构建期间前端内容改变时拒绝将其作为最终交付。

如果前端已经冻结并独立验证，可使用：

```bash
bash scripts/native-build.sh --frontend-ready
```

排查环境时可运行 `bash scripts/native-build.sh --preflight`；该模式跳过前端重建并显式写入预检证据，不应分发给用户作为最终版。

默认包目录为 `src-tauri/target/release/bundle/deb`。设置 `CARGO_TARGET_DIR` 后，以其 `release/bundle/deb` 目录为准；最终准确路径和哈希见 `docs/evidence/native-release-bundle.json`。

## 4. 本次无管理员权限环境的实际做法

本次容器有真实运行库，没有对应开发包和系统包管理索引。开发包从 Debian 官方 trixie 和 trixie-security 索引下载，按索引的 SHA-256 校验后仅解压到工作区，使用真实 `.pc` 元数据、头文件和系统动态库链接。来源、版本、哈希记录在 `native-dependencies.json`；未安装到系统、未建立伪造库、未放宽权限。

在同类受控构建环境中，若已准备好与系统运行库一致的开发 sysroot，可这样指定：

```bash
export INDIEBIZ_NATIVE_SYSROOT=/absolute/path/to/linux-sysroot
export CARGO_TARGET_DIR=/absolute/path/to/native-target
export CARGO_BUILD_JOBS=4
bash scripts/native-build.sh --frontend-ready
```

脚本会使用该目录下实际的 pkg-config 元数据。它不负责自动下载系统依赖，也不会伪造缺失包的版本。普通开发机按第 2 节安装开发包即可，无需 sysroot。

## 5. 证据与验证边界

原生单元测试检验 SQLite 持久化、并发修订保护、已过账历史不可修改、附件完整性、演示账套隔离、备份恢复与恢复点。当前完整 Tauri crate 的 5 项测试全部通过，原始输出见 `native-final-test.txt`。编译和单元测试不等于完成所有桌面窗口操作的人工验收；浏览器界面验收与原生持久化验证分别记录，不能互相替代。

本次构建容器没有可用桌面显示服务；隔离显示服务的准备在应用启动前失败，故未进行原生窗口或桌面截图验收。该限制见 `native-smoke.json`；没有通过关闭安全机制绕过环境限制。

安装包可使用 `dpkg-deb --info` 和 `dpkg-deb --contents` 只读检查。安装请在受支持的 Linux 桌面机器执行 `sudo apt install ./具体包名.deb`，由系统包管理器解决运行时依赖；本次不会在共享构建容器中冒称完成系统安装。

## 官方构建资料

- [T1] Tauri 2 prerequisites：https://v2.tauri.app/start/prerequisites/
- [T2] Tauri 2 Debian packaging and compatibility：https://v2.tauri.app/distribute/debian/
- [T3] Debian 官方 trixie 包索引：https://deb.debian.org/debian/dists/trixie/main/binary-amd64/Packages.xz
- [T4] Debian 官方安全更新索引：https://deb.debian.org/debian-security/dists/trixie-security/main/binary-amd64/Packages.xz
