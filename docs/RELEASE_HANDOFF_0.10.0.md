# OpsDeck 全平台构建、交付与正式上架交接

更新日期：2026-12-10。

本文对应 OpsDeck 0.10.0 的 `v0.10.0-preview.3` 工程预发布批次。当前代码基线为 `4b6d011`。文档覆盖 Windows、macOS 和 Linux 的交付文件、验证结果、复现命令以及 Windows 正式上架步骤。

当前仍有三个发布边界。Microsoft Store 尚未提交，macOS 尚未完成 Developer ID 签名和公证，所有 Store 外安装包仍需按渠道完成正式签名。工程预发布不等于客户正式版。

## 1. 必须交付的完整文件矩阵

### Windows

| 架构 | 必须交付的五类文件 | 验证状态 |
| --- | --- | --- |
| x64 | MSI、NSIS、独立 EXE、ZIP、MSIX | 云端构建通过，EXE 为 AMD64 Windows GUI |
| ARM64 | MSI、NSIS、独立 EXE、ZIP、MSIX | 云端构建通过，EXE 为 AArch64 Windows GUI，原生 MSIX 安装和 ZIP 启动通过 |

Windows 文件位于 `opsdeck-release/windows/<架构>/`。

| 类型 | x64 文件 | ARM64 文件 |
| --- | --- | --- |
| MSI | `OpsDeck_0.10.0_x64_en-US.msi` | `OpsDeck_0.10.0_arm64_en-US.msi` |
| NSIS | `OpsDeck_0.10.0_x64-setup.exe` | `OpsDeck_0.10.0_arm64-setup.exe` |
| 独立 EXE | `indiebiz-manager-0.10.0-x64.exe` | `indiebiz-manager-0.10.0-arm64.exe` |
| ZIP | `OpsDeck_0.10.0_x64_portable.zip` | `OpsDeck_0.10.0_arm64_portable.zip` |
| MSIX | `OpsDeck_0.10.0.0_x64_preview.msix` | `OpsDeck_0.10.0.0_arm64_preview.msix` |

ZIP 不需要安装器，但账套、SQLite 和附件仍写入当前 Windows 用户的应用数据目录，不保存在 ZIP 目录，也不通过 Store 自动更新。

### macOS

| 架构 | 必须交付的文件 | 验证状态 |
| --- | --- | --- |
| ARM64 | DMG、APP ZIP | 原生构建和启动通过，DMG 校验通过 |
| x64 | DMG、APP ZIP | x64 构建和 Rosetta 启动通过，DMG 校验通过 |

macOS 文件位于 `opsdeck-release/macos/<架构>/`。

| 架构 | DMG | APP ZIP |
| --- | --- | --- |
| ARM64 | `OpsDeck_0.10.0_aarch64.dmg` | `OpsDeck_arm64.app.zip` |
| x64 | `OpsDeck_0.10.0_x64.dmg` | `OpsDeck_x64.app.zip` |

本地构建和启动记录不能替代 Developer ID 签名及 Apple 公证。未公证版本不能直接描述为所有客户 Mac 均可无警告打开。

### Linux

| 架构 | 必须交付的文件 | 验证状态 |
| --- | --- | --- |
| x64 | DEB、RPM、AppImage、tar.gz 便携包、独立二进制 | 云端原生 x64 构建和结构检查通过 |
| ARM64 | DEB、RPM、AppImage、tar.gz 便携包、独立二进制 | 本地 DEB 安装、AppImage 和便携包图形启动通过，云端 ARM64 构建通过 |

Linux 文件位于 `opsdeck-release/linux/<架构>/`。

| 类型 | x64 文件 | ARM64 文件 |
| --- | --- | --- |
| DEB | `indiebiz-manager_0.10.0_amd64.deb` | `indiebiz-manager_0.10.0_arm64.deb` |
| RPM | `indiebiz-manager-0.10.0-1.x86_64.rpm` | `indiebiz-manager-0.10.0-1.aarch64.rpm` |
| AppImage | `indiebiz-manager_0.10.0_amd64.AppImage` | `indiebiz-manager_0.10.0_aarch64.AppImage` |
| 便携包 | `OpsDeck_0.10.0_linux_x64_portable.tar.gz` | `OpsDeck_0.10.0_linux_arm64_portable.tar.gz` |
| 独立二进制 | `indiebiz-manager-0.10.0-linux-x64` | `indiebiz-manager-0.10.0-linux-arm64` |

DEB 包含 WebKitGTK、GTK、DBus、XDo、OpenSSL、AppIndicator、RSVG、XZ 和 bzip2 依赖。RPM 使用对应的 Fedora 系依赖名。不同发行版和 glibc 版本的 ABI 不同，必须在目标发行版上验证，不能从一个 Ubuntu 构建推断所有 Linux 都兼容。

## 2. 构建与验证证据

| 平台 | 云端运行 | 本地补充验证 |
| --- | --- | --- |
| Windows x64 | `https://github.com/flyfish-dev/opsdeck/actions/runs/48461224733` | x64 MSIX、NSIS 和界面交互已在此构建系列中验证 |
| Windows ARM64 | `https://github.com/flyfish-dev/opsdeck/actions/runs/48461229922` | 原生 ARM64 MSIX 安装成功，WindowsApps 路径启动成功，ZIP 原生启动成功 |
| macOS ARM64/x64 | `https://github.com/flyfish-dev/opsdeck/actions/runs/48459819984` | 两种架构均启动成功，DMG 校验通过 |
| Linux x64/ARM64 | `https://github.com/flyfish-dev/opsdeck/actions/runs/48463908608` | ARM64 DEB 安装成功，DEB、AppImage、便携包在 Xvfb 中启动成功 |

共同验证结果如下。

- TypeScript 检查通过。
- JavaScript、业务和协议回归测试 179 项通过。
- Rust 原生测试 5 项通过。
- Windows ZIP 中 EXE 均为 GUI 子系统 `2`，x64 为 `0x8664`，ARM64 为 `0xAA64`。
- Windows CI 会生成 MSI、NSIS、EXE、ZIP 和 MSIX。
- macOS CI 会生成两种架构的 DMG 和 APP ZIP。
- Linux CI 会生成 DEB、RPM、AppImage 和 tar.gz 便携包。
- `opsdeck-release/SHA256SUMS.txt` 记录全部交付文件校验值。

以下验证尚未完成。

- WACK 在 ARM 虚拟机中仍因工具自身的 .NET 运行时错误退出，没有 WACK 通过结论。
- Microsoft Store 认证尚未提交。
- macOS Developer ID 签名和 Apple 公证尚未执行。
- 真实税务服务商申报、扣款和生产联调未验收。

## 3. 自动构建与客户下载

每次向 `main` 推送代码，`.github/workflows/full-release.yml` 会调用 Windows、macOS 和 Linux 三套可复用工作流。Windows 的 x64/ARM64、macOS 的 ARM64/x64 和 Linux 的 x64/ARM64 全部构建成功后，发布任务才更新下载页。

固定预发布地址为 `https://github.com/flyfish-dev/opsdeck/releases/tag/continuous`。

该页面使用滚动 `continuous` Tag，发布目标更新为最新成功提交，同名附件使用 `--clobber` 覆盖。客户不需要逐个提交记录查找安装包。`continuous` 不匹配其他工作流的 `v*` Tag 触发器，不会形成发布循环。

也可以手动触发全量构建：

```bash
gh workflow run full-release.yml --repo flyfish-dev/opsdeck --ref main
gh run watch <RUN_ID> --repo flyfish-dev/opsdeck --exit-status
```

发布脚本为 `scripts/prepare-release-assets.py`，负责整理唯一附件名并生成 `SHA256SUMS.txt` 和发布说明。上传前必须确认全部构建成功，不能发布部分平台的残缺包。

这个渠道解决自动构建和下载便利，不改变签名状态。Windows 客户正式使用仍应优先走 Microsoft Store 认证签名版。macOS 需要 Developer ID 和公证，其他 Store 外格式需要各自的签名和安全验证。

## 4. 本地目录与虚拟机状态

Mac 工作区信息如下。

- 源码位于 `/Users/wangyu/Library/Application Support/Codex API Workbench/workspace/unicodex-check-kdtb6b87/opsdeck`
- 全平台交付物位于 `/Users/wangyu/Library/Application Support/Codex API Workbench/workspace/unicodex-check-kdtb6b87/opsdeck-release`
- 早期 Windows 交付和日志位于 `opsdeck-windows-x64/`
- 临时构建工具与日志位于 `vm-tools/`

虚拟机状态如下。

- `Windows 11 Arm` 用于 Windows x64 仿真和 ARM64 原生验证，构建目录为 `C:\opsdeck-src`，工具目录为 `C:\opsdeck-tools`。
- `Ubuntu 24.04 ARM64` 用于 Linux ARM64 构建和验证，源码位于 `/opt/opsdeck-src`。
- 两台虚拟机都安装过构建工具和测试应用，不是干净客户环境。
- Preview MSIX 和开发证书信任已清理。正式验收应使用新的虚拟机或干净快照。

## 5. 复现构建

### Windows x64 和 ARM64

本地 Windows 需要 Node.js 24、Rust 1.100.1、Visual Studio Build Tools、对应架构的 MSVC 目标组件和 Windows SDK。

```powershell
npm ci
npm run check
npm test
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
npm run tauri -- build --target x86_64-pc-windows-msvc
pwsh scripts/build-msix.ps1 -Mode preview -Architecture x64
pwsh scripts/build-portable-zip.ps1 -Architecture x64

rustup target add aarch64-pc-windows-msvc
npm run tauri -- build --target aarch64-pc-windows-msvc
pwsh scripts/build-msix.ps1 -Mode preview -Architecture arm64
pwsh scripts/build-portable-zip.ps1 -Architecture arm64
```

跨架构编译 ARM64 时，需要 `Microsoft.VisualStudio.Component.VC.Tools.ARM64`，并确认链接器位于 `Hostx64\arm64` 或 `HostARM64\arm64`，不能误用 x64 目录。

云端手动构建命令如下。

```bash
gh workflow run windows-msix.yml --repo flyfish-dev/opsdeck --ref main \
  -f mode=preview -f architecture=x64 -f create_prerelease=false

gh workflow run windows-msix.yml --repo flyfish-dev/opsdeck --ref main \
  -f mode=preview -f architecture=arm64 -f create_prerelease=false
```

### macOS ARM64 和 x64

在 macOS 上执行。

```bash
npm ci
npm run check
npm test
bash scripts/build-macos.sh all
```

产物位于 `artifacts/macos/arm64/` 和 `artifacts/macos/x64/`。脚本会生成 DMG、APP ZIP、架构检查和 SHA-256。

云端手动构建命令如下。

```bash
gh workflow run macos-packages.yml --repo flyfish-dev/opsdeck --ref main
```

### Linux x64 和 ARM64

Ubuntu/Debian 构建依赖如下。

```bash
sudo apt-get update
sudo apt-get install -y build-essential pkg-config python3 dpkg-dev rpm file xdg-utils \
  libwebkit2gtk-4.1-dev libgtk-3-dev libdbus-1-dev libxdo-dev libssl-dev \
  libayatana-appindicator3-dev librsvg2-dev
```

构建命令如下。

```bash
npm ci
npm run check
npm test
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --target x86_64-unknown-linux-gnu
npm run tauri -- build --target x86_64-unknown-linux-gnu --bundles deb,rpm,appimage
bash scripts/build-linux-portable.sh x64

npm run tauri -- build --target aarch64-unknown-linux-gnu --bundles deb,rpm,appimage
bash scripts/build-linux-portable.sh arm64
```

使用 `umask 022` 构建 AppImage。若源码是在 `umask 077` 下克隆，先执行 `chmod -R a+rX /absolute/source/path`，否则图标会以 0600 权限进入 AppDir。

云端手动构建命令如下。

```bash
gh workflow run linux-packages.yml --repo flyfish-dev/opsdeck --ref main
```

## 6. Windows 正式上架步骤

### 第一步，准备 Partner Center 身份

由有权限的账号所有者完成：

1. 登录 Partner Center。
2. 创建或确认 Microsoft Store 开发者账号。
3. 保留 OpsDeck 应用名称。
4. 打开应用的产品管理和应用身份页面。
5. 复制三个准确值。

| GitHub Variable | Partner Center 字段 |
| --- | --- |
| `MICROSOFT_STORE_IDENTITY_NAME` | Package/Identity/Name |
| `MICROSOFT_STORE_PUBLISHER` | Package/Identity/Publisher |
| `MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME` | Package/Properties/PublisherDisplayName |

这些值不是私钥，可以配置为 GitHub Variables。不要使用 `OpsDeck.Preview` 或 `CN=OpsDeck Preview`，不要编造 Publisher。

```bash
gh variable set MICROSOFT_STORE_IDENTITY_NAME \
  --body '<Package/Identity/Name>' --repo flyfish-dev/opsdeck
gh variable set MICROSOFT_STORE_PUBLISHER \
  --body '<Package/Identity/Publisher>' --repo flyfish-dev/opsdeck
gh variable set MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME \
  --body '<Package/Properties/PublisherDisplayName>' --repo flyfish-dev/opsdeck
```

### 第二步，生成 Store 候选包

x64 Store 候选包构建命令如下。

```bash
gh workflow run windows-msix.yml --repo flyfish-dev/opsdeck --ref main \
  -f mode=store -f architecture=x64 -f create_prerelease=true \
  -f release_tag=v0.10.0-rc.1
```

ARM64 Store 候选包构建命令如下。

```bash
gh workflow run windows-msix.yml --repo flyfish-dev/opsdeck --ref main \
  -f mode=store -f architecture=arm64 -f create_prerelease=false
```

如果两个架构要进入同一个 Store 发布，建议分别构建后，把两个 MSIX 放入同一个 MSIX bundle 或按 Partner Center 支持的方式上传。当前仓库生成的是独立单架构 MSIX，不宣称已经生成 x64/ARM64 双架构 bundle。

查看并下载构建产物。

```bash
gh run list --repo flyfish-dev/opsdeck --workflow windows-msix.yml --limit 5
gh run watch <RUN_ID> --repo flyfish-dev/opsdeck --exit-status
gh run download <RUN_ID> --repo flyfish-dev/opsdeck \
  --name opsdeck-windows-x64-store --dir artifacts/store-x64
gh run download <RUN_ID> --repo flyfish-dev/opsdeck \
  --name opsdeck-windows-arm64-store --dir artifacts/store-arm64
```

提交前检查 `*.msix.json`：

- `Mode` 为 `store`。
- `RequiresStoreSigning` 为 `true`。
- Identity、Publisher 和 PublisherDisplayName 与 Partner Center 完全一致。
- 版本是四段数字，最后一段为 `0`。
- x64 清单为 `x64`，ARM64 清单为 `arm64`，不能混用。

### 第三步，准备商店资料

- 描述草案为 `packaging/store/listing.zh-CN.md`
- 截图位于 `packaging/store/Screenshots/dashboard.png` 和 `entry-form.png`
- 支持地址为 `https://github.com/flyfish-dev/opsdeck/issues`
- 隐私地址为 `https://github.com/flyfish-dev/opsdeck/blob/main/PRIVACY.md`
- 分类选择 Business / Accounting & finance
- 定价选择免费
- 系统选择 Windows 11，按实际上传包选择 x64、ARM64 或两者

年龄分级、隐私问卷、市场、可见性和发布日期必须由发布者按实际情况填写。不要宣称自动缴款、真实税务服务商联调或生产申报已经验收。

### 第四步，创建提交并上传包

1. 在 Partner Center 创建应用提交。
2. 上传 Store 候选 `.msix`。
3. 填写商店描述、属性、支持信息和隐私链接。
4. 上传截图。
5. 检查包身份、语言、架构、系统要求和依赖。
6. 首次发布可以选择平台提供的有限受众或不可发现方式，先做小范围验收。

Partner Center 的账号、服务协议、税务资料、法律条款和最终提交必须由有权限的人确认，不能使用脚本静默代替。

### 第五步，等待认证和 Microsoft 重新签名

Microsoft 在认证通过后免费重新签名 MSIX。候选包本身没有客户发布签名，不要把候选包直接发给客户侧载。

如果审核返回问题，先修改对应清单、资料或包，再提高版本号重新提交。不要通过开发根证书绕过认证。

### 第六步，Store 签名包验收

准备干净的 Windows 11 x64 和 ARM64 环境，保持智能应用控制开启，不安装开发证书。

逐项检查以下内容。

- 从 Store 或有限受众链接安装，没有未知发布者或智能应用控制拦截。
- 不需要单独安装 WebView2。
- 开始菜单显示 OpsDeck，主窗口正常响应。
- 使用独立演示账套新增、保存、查询一条流水，重启后仍存在。
- 导出备份，确认文件可用。
- 后续版本能覆盖更新，账套和附件仍可读取。
- 保存 Store 提交编号、认证结果、安装日志和截图。

只有全部通过，才能对客户宣称 Microsoft Store 渠道开箱即用。

### 第七步，正式发布

先小范围发布，再逐步扩大受众。工程预览可以继续保留为 prerelease，客户公告和正式 Release 应提供 Store 链接，不要求客户关闭安全功能，不提供开发证书。

## 7. 其他平台正式发布要求

### macOS

需要加入 Apple Developer Program，使用 Developer ID Application 证书签名 APP，并提交 Apple 公证。公证成功后 staple 票据，再生成 DMG。分别验证 Apple Silicon 和 Intel/Rosetta 环境。当前 DMG 和 APP ZIP 未经过该流程。

### Windows Store 外的 MSI、NSIS、EXE 和 ZIP

这些文件不会由 Microsoft Store 自动签名。若在 Store 外分发，需要受信任的 Authenticode 签名，并在开启智能应用控制的环境验证。MSI、NSIS、独立 EXE 和 ZIP 都不能用 MSIX 的签名状态替代。

### Linux

DEB/RPM 使用各自包管理器安装依赖。AppImage 和便携包仍需目标系统的图形桌面与必要运行库。当前包没有发行者签名，正式发布时应增加包签名、校验值和更新渠道，并覆盖目标发行版测试。

## 8. 禁止交付的内容

- PFX、P12、私钥和证书密码。
- Partner Center、Azure AD 或签名服务 Secret。
- 开发根证书及要求客户安装开发证书的说明。
- 真实账套、税务凭据、AppKey、AppSecret 或含敏感信息的附件。
- 未经验证的 WACK、Smart App Control、生产报税或缴款通过结论。

## 9. 正式完成定义

- 本文列出的所有平台、架构和格式都实际存在，并通过 SHA-256 检查。
- Windows Store 候选包使用真实 Partner Center 身份，认证后由 Microsoft 重新签名。
- Windows x64 和 ARM64 都能在开启智能应用控制时从 Store 安装并运行。
- macOS 完成 Developer ID 签名、公证和双架构启动验证。
- Linux 在声明支持的发行版和架构上完成安装、启动和依赖验证。
- 客户文档不包含关闭安全功能或安装开发证书的要求。
- 发布说明明确区分工程预发布、签名正式版和未验证的生产税务能力。
