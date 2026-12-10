# Microsoft Store 与 MSIX 发布指南

这条发布路径面向 Windows 11 x64。Microsoft Store 在认证通过后免费重新签名 MSIX，客户从 Store 安装时不需要购买证书，也不需要关闭智能应用控制。

直接下载的 NSIS、MSI 和本地测试签名 MSIX 都属于工程验证产物，不能替代 Store 签名正式版。

## 交付产物约定

完整工程交付必须同时包含以下五类文件，不能只提供其中一种。

| 类型 | 构建位置 | 用途与边界 |
| --- | --- | --- |
| MSI | `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/msi/` | Windows Installer 安装包，当前未签名 |
| NSIS | `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/` | 当前用户安装包，当前未签名 |
| 独立 EXE | `src-tauri/target/x86_64-pc-windows-msvc/release/indiebiz-manager.exe` | 免安装直接运行，Windows GUI 子系统 |
| ZIP 免安装版 | `artifacts/portable/` | EXE、启动脚本、许可和隐私说明，账套仍写入用户数据目录 |
| MSIX | `artifacts/msix/` | preview 用于开发验证，store 用于 Partner Center 提交 |

`scripts/build-portable-zip.ps1` 会校验 EXE 为 AMD64 和 Windows GUI 子系统，并检查 ZIP 内的 EXE、启动脚本、许可、隐私说明和便携版说明。ZIP 不会通过 Store 自动更新。

只有 MSIX 能利用 Microsoft Store 认证后的免费重新签名。MSI、NSIS、独立 EXE 和 ZIP 在 Store 外分发时仍需要各自的受信任发布签名和智能应用控制验证。

## 发布前需要的人工信息

在 Partner Center 创建开发者账号、保留应用名称，然后打开应用的产品管理和应用身份页面，记录以下三个值。

| 配置名 | Partner Center 来源 |
| --- | --- |
| `MICROSOFT_STORE_IDENTITY_NAME` | Package/Identity/Name |
| `MICROSOFT_STORE_PUBLISHER` | Package/Identity/Publisher |
| `MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME` | Package/Properties/PublisherDisplayName |

这些值不是签名私钥，可以配置为 GitHub Actions Variables。不要自行编造 Publisher，也不要把测试身份用于 Store 候选包。

Partner Center 账号、服务协议、税务与付款资料、应用名称保留和最终提交必须由有权限的账号所有者完成。仓库脚本不会代替用户接受法律条款。

## 可复现的 Store 构建

在 Windows 11 x64 或 `windows-latest` 中执行。

```powershell
npm ci
npm run check
npm test
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
npm run tauri -- build --target x86_64-pc-windows-msvc

$env:OPSDECK_MSIX_IDENTITY_NAME = '<Partner Center identity name>'
$env:OPSDECK_MSIX_PUBLISHER = '<Partner Center publisher DN>'
$env:OPSDECK_MSIX_PUBLISHER_DISPLAY_NAME = '<Partner Center publisher display name>'
pwsh scripts/build-msix.ps1 -Mode store
pwsh scripts/build-portable-zip.ps1
```

输出位于 `artifacts/msix/`。Store 模式会检查 x64 PE 架构、四段版本号、图标尺寸、清单和包内文件。生成的 MSIX 没有发布签名，应上传 Partner Center，由 Microsoft 在认证后签名。

Windows x64 CI 位于 `.github/workflows/windows-msix.yml`。RC Tag 使用 Store 模式，缺少 Partner Center Variables 时会直接失败，不会生成伪正式版。

## Parallels 本地预览

先完成 Windows x64 Tauri 构建，再执行。

```powershell
pwsh scripts/build-msix.ps1 -Mode preview
pwsh scripts/test-msix-local.ps1 -PackagePath artifacts/msix/OpsDeck_0.10.0.0_x64_preview.msix
```

预览包使用独立的 `OpsDeck.Preview` 身份。测试脚本在当前用户证书库创建七天有效的开发证书，将公钥放入当前用户的 Root 和本机 TrustedPeople，用 SignTool 签名并调用 `Add-AppxPackage` 安装。当前 Windows 版本的 Authenticode 使用当前用户 Root，应用部署服务使用本机 TrustedPeople。首次运行需要管理员 PowerShell，Windows 还会要求用户确认当前用户根证书警告，这两个安全确认不能静默绕过。后续在同一测试用户和虚拟机中运行时不需要重复导入。私钥不可导出，脚本不会生成 PFX，也不会读取或提交正式证书。

测试证书只适合专用虚拟机，不能发送给客户。测试结束后可以删除当前用户证书库中主题为 `CN=OpsDeck Preview` 的开发证书，并通过开始菜单卸载 OpsDeck Preview。

## 预发布与客户发布

GitHub prerelease 用于工程验收，其中 Store MSIX 仍需 Partner Center 签名。它不是客户直接安装渠道。

新应用首次提交时，在 Partner Center 完成年龄分级、属性、支持信息、隐私链接、截图和可见性设置。可以先选择平台提供的有限受众或不可发现方式，验证 Store 下载与更新后再扩大范围。Package flights 适合已经发布应用的后续分阶段测试，不代替新应用的首次认证。

最终客户验收必须从 Store 下载微软重新签名的包，并在开启智能应用控制的干净 Windows 11 x64 虚拟机中执行。只有该流程通过后，才能把版本描述为客户开箱即用。

## 当前验证记录与边界

2026-12-10 的 Parallels Windows 11 ARM 验证中，预览 MSIX 已通过 MakeAppx、测试签名、`Add-AppxPackage`、WindowsApps 路径启动和记一笔收支界面交互检查。这证明了 x64 仿真环境下的包结构和基本运行能力。

同一虚拟机的 WACK x64 主程序在补齐 SDK 组件后仍因 `.NET FileNotFoundException` 退出，因此没有 WACK 通过结论。正式提交前应在 Windows x64 环境再次执行 WACK，并以 Partner Center 认证结果为准。

## WebView2 与系统范围

当前清单要求 `Windows.Desktop 10.0.22000.0` 或更高版本，即 Windows 11 x64。Windows 11 包含 Evergreen WebView2 Runtime，避免把“另装运行时”作为首次启动步骤。

本版没有声明 Windows 10 或 ARM64 MSIX 支持。Windows ARM 虚拟机中的 x64 仿真验证用于发现兼容问题，不等于原生 ARM64 包。

## 商店资料

- `PRIVACY.md` 是隐私说明，公开链接为 `https://github.com/flyfish-dev/opsdeck/blob/main/PRIVACY.md`。
- `packaging/store/listing.zh-CN.md` 提供中文商店描述和功能边界。
- 支持入口为 `https://github.com/flyfish-dev/opsdeck/issues`。
- Store 候选包、截图和验证结果只作为审核材料，不应宣称真实税务申报已经验收。
