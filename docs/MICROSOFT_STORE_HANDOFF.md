# OpsDeck Microsoft Store 发布交接

更新日期：2026-12-10。

全平台 Windows、macOS、Linux 交付矩阵和复现命令见 [OpsDeck 全平台构建、交付与正式上架交接](RELEASE_HANDOFF.md)。本文保留 Windows 专用发布细节。

这份文档用于继续完成 Partner Center 提交、Store 签名包验收和公开发布。当前已经完成 Windows x64/MSIX 工程化、Parallels 预览验证和 GitHub 工程预发布，但还没有 Microsoft Store 签名正式版，不能向客户承诺开箱即用。

## 1. 当前状态

| 项目 | 当前结果 |
| --- | --- |
| 默认分支 | `main`，本地与远程一致 |
| 功能与 CI 基线提交 | `64e525f8aa9335c5468bfa43f012d2c3f90556c2`，交接文档在此之后追加 |
| MSIX 功能提交 | `c92174261342653cda9640e8d8bd8eef3f9fcb9e` |
| 工程预发布 | `v0.10.0-preview.2`，已发布，不是草稿，包含五类交付产物 |
| Windows x64/MSIX/ZIP CI | 成功，运行 ID `48449341495` |
| 普通 CI | 成功，运行 ID `48449342333` |
| JavaScript、业务和协议测试 | 179 项通过 |
| Rust 原生测试 | 5 项通过 |
| Parallels MSIX 安装与启动 | 已通过 |
| MSIX 界面交互 | 经营总览、收支流水和记一笔收支表单已通过 |
| ZIP 免安装版 | 已实际解压启动，主窗口正常响应，ZIP 使用标准 `/` 路径 |
| 云端 MSIX 结构 | ZIP 可读取，主程序为 `0x8664`，清单为 x64，哈希一致 |
| WACK | 未通过，ARM 虚拟机中的工具自身仍有 .NET 运行时错误 |
| Partner Center | 尚未配置应用身份 |
| Store 候选包 | 尚未生成，等待真实应用身份 |
| Microsoft Store 认证 | 尚未提交 |
| 客户正式签名版 | 尚不存在 |

重要链接如下。

- 仓库 `https://github.com/flyfish-dev/opsdeck`
- 工程预发布 `https://github.com/flyfish-dev/opsdeck/releases/tag/v0.10.0-preview.2`
- 最终 Windows CI `https://github.com/flyfish-dev/opsdeck/actions/runs/48449341495`
- MSIX 构建指南 `docs/MICROSOFT_STORE.md`
- 隐私说明 `PRIVACY.md`
- 商店中文资料 `packaging/store/listing.zh-CN.md`

## 2. 已有文件和用途

| 路径 | 用途 |
| --- | --- |
| `packaging/windows/AppxManifest.xml` | 参数化 MSIX 清单，Windows 11 x64、FullTrust |
| `packaging/windows/Assets/` | 44、50、150、310 像素应用图标 |
| `scripts/build-msix.ps1` | 构建 preview 或 store MSIX，校验 PE、版本、图标和包内文件 |
| `scripts/build-portable-zip.ps1` | 构建并校验 ZIP 免安装版，强制要求 AMD64 和 Windows GUI 子系统 |
| `scripts/test-msix-local.ps1` | 仅在测试 Windows 中进行开发签名、安装和启动验证 |
| `.github/workflows/windows-msix.yml` | Windows x64 测试、Tauri、MSIX 和 RC 预发布流程 |
| `packaging/store/Screenshots/` | 两张 1920×1080 商店截图 |
| `packaging/store/listing.zh-CN.md` | 商店标题、简介、详细描述和关键词草案 |
| `PRIVACY.md` | Partner Center 可使用的公开隐私说明 |

当前 MSIX 清单要求 `10.0.22000.0` 或更高版本，即 Windows 11 x64。该范围利用 Windows 11 自带的 Evergreen WebView2 Runtime，避免客户另行安装运行时。本版没有声明 Windows 10 或原生 ARM64 支持。

完整工程交付必须同时包含以下五类产物。

| 类型 | 文件位置或命名 |
| --- | --- |
| MSI | `OpsDeck_0.10.0_x64_en-US.msi` |
| NSIS | `OpsDeck_0.10.0_x64-setup.exe` |
| 独立 EXE | `indiebiz-manager.exe`，Windows GUI 子系统 |
| ZIP 免安装版 | `OpsDeck_0.10.0_x64_portable.zip`，包含 EXE、启动脚本、LICENSE、PRIVACY 和 PORTABLE_README |
| MSIX | `OpsDeck_0.10.0.0_x64_preview.msix` 或对应 Store 候选包 |

ZIP 免安装版不运行安装器，但账套和附件仍写入当前 Windows 用户的应用数据目录，不会自动保存在 ZIP 文件夹。ZIP 也不会通过 Microsoft Store 自动更新。

只有 MSIX 能通过 Microsoft Store 认证获得免费重新签名。MSI、NSIS、独立 EXE 和 ZIP 在 Store 外分发时仍需受信任发布签名，不能把它们描述为已经通过智能应用控制的正式版本。

## 3. 本地和虚拟机环境

Mac 工作区信息如下。

- 源码位于 `/Users/wangyu/Library/Application Support/Codex API Workbench/workspace/unicodex-check-kdtb6b87/opsdeck`
- 构建交付物位于 `/Users/wangyu/Library/Application Support/Codex API Workbench/workspace/unicodex-check-kdtb6b87/opsdeck-windows-x64`
- MSIX 预览和日志位于 `opsdeck-windows-x64/msix/`

Parallels 虚拟机信息如下。

- 名称为 `Windows 11 Arm`
- Windows 构建目录为 `C:\opsdeck-src`
- 工具目录为 `C:\opsdeck-tools`
- 已安装 Node.js 24.24.0、Rust 1.100.1、Visual Studio Build Tools 2022 17.14.46 和 Windows SDK。
- Preview MSIX 已卸载，开发根证书、TrustedPeople 信任和开发私钥已清理。
- 之前安装的 NSIS OpsDeck 和构建工具仍在，不能把这台虚拟机当作干净客户环境。
- WACK 组件经过手工补装，仍不能正常运行。最终验收应使用新的 Windows 11 x64 虚拟机或干净快照。

## 4. 下一步必须完成的事项

### 4.1 准备 Partner Center 应用身份

由有权限的账号所有者完成：

1. 登录 Partner Center。
2. 创建或确认 Microsoft Store 开发者账号。
3. 保留 OpsDeck 应用名称。
4. 打开应用的产品管理和应用身份页面。
5. 复制下面三个准确值。

| GitHub Variable | Partner Center 字段 |
| --- | --- |
| `MICROSOFT_STORE_IDENTITY_NAME` | Package/Identity/Name |
| `MICROSOFT_STORE_PUBLISHER` | Package/Identity/Publisher |
| `MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME` | Package/Properties/PublisherDisplayName |

这些值不是签名私钥，可以放入 GitHub Variables。不要使用 `OpsDeck.Preview`、`CN=OpsDeck Preview` 或自行编造的 Publisher。

可以使用以下命令配置：

```bash
gh variable set MICROSOFT_STORE_IDENTITY_NAME \
  --body '<Package/Identity/Name>' \
  --repo flyfish-dev/opsdeck

gh variable set MICROSOFT_STORE_PUBLISHER \
  --body '<Package/Identity/Publisher>' \
  --repo flyfish-dev/opsdeck

gh variable set MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME \
  --body '<Package/Properties/PublisherDisplayName>' \
  --repo flyfish-dev/opsdeck
```

Partner Center 的 API 密钥、证书私钥和法律协议确认不能使用这些 Variables 代替，也不能提交到仓库。

### 4.2 生成 Store 候选包

推荐使用 GitHub Actions，避免本地环境差异。

```bash
gh workflow run windows-msix.yml \
  --repo flyfish-dev/opsdeck \
  --ref main \
  -f mode=store \
  -f create_prerelease=true \
  -f release_tag=v0.10.0-rc.1
```

该命令会执行全部测试、Tauri 构建和 Store MSIX 打包，并在成功后创建 `v0.10.0-rc.1` 工程预发布。RC 中的 MSIX 仍是等待 Store 签名的候选包，不能让客户直接侧载。

查看运行状态。

```bash
gh run list --repo flyfish-dev/opsdeck --workflow windows-msix.yml --limit 5
gh run watch <RUN_ID> --repo flyfish-dev/opsdeck --exit-status
```

下载成功产物。

```bash
gh run download <RUN_ID> \
  --repo flyfish-dev/opsdeck \
  --name opsdeck-windows-x64-store \
  --dir artifacts/store
```

提交前检查以下内容。

- `*.msix.json` 中 `Mode` 为 `store`。
- `RequiresStoreSigning` 为 `true`。
- Identity、Publisher 和 PublisherDisplayName 与 Partner Center 完全一致。
- 包版本为四段数字，最后一段为 `0`，当前默认 `0.10.0.0`。
- NSIS/MSI 仍是未签名工程附件，不要当作 Store 签名文件。

### 4.3 本地构建 Store 候选包的可选方式

只有在需要本地调试打包时才使用：

```powershell
npm ci
npm run check
npm test
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
npm run tauri -- build --target x86_64-pc-windows-msvc

$env:OPSDECK_MSIX_IDENTITY_NAME = '<Package/Identity/Name>'
$env:OPSDECK_MSIX_PUBLISHER = '<Package/Identity/Publisher>'
$env:OPSDECK_MSIX_PUBLISHER_DISPLAY_NAME = '<Package/Properties/PublisherDisplayName>'
pwsh scripts/build-msix.ps1 -Mode store
```

输出在 `artifacts/msix/`。缺少任何一个身份变量时，脚本会有意拒绝生成 Store 包。

### 4.4 创建 Partner Center 提交

在应用的提交页面完成：

1. 上传 Store 候选 `.msix`。
2. 使用 `packaging/store/listing.zh-CN.md` 填写描述。
3. 分类选择 Business / Accounting & finance。
4. 定价选择免费。
5. 支持地址填写 `https://github.com/flyfish-dev/opsdeck/issues`。
6. 隐私地址填写 `https://github.com/flyfish-dev/opsdeck/blob/main/PRIVACY.md`。
7. 上传 `packaging/store/Screenshots/dashboard.png` 和 `entry-form.png`。
8. 按实际情况填写年龄分级、隐私问卷、市场、可见性和发布日期。
9. 明确系统要求为 Windows 11 x64。
10. 不要宣称自动缴款、真实税务服务商联调或生产申报已经验收。

首次提交可以先使用平台提供的有限受众或不可发现方式。Package flights 适合已经发布应用的后续测试，不代替新应用首次认证。

提交、接受协议和最终发布必须由有权限的人确认，不能通过脚本静默完成。

## 5. Store 签名包验收清单

Microsoft 认证后会重新签名 MSIX。只有从这个 Store 渠道安装的版本才用于客户验收。

准备一台干净的 Windows 11 x64 虚拟机，保持智能应用控制开启，不安装开发根证书。

### 安装与启动

- 从 Store 或有限受众链接安装，不出现未知发布者、测试证书或智能应用控制拦截。
- 不需要单独安装 WebView2。
- 开始菜单显示 OpsDeck。
- 主窗口正常显示并响应。
- 应用版本和商店版本一致。

### 基本业务冒烟

- 使用独立演示账套打开经营总览。
- 进入收支流水并打开记一笔收支。
- 在演示账套新增、保存、查询一条测试流水，确认重启后仍存在。
- 删除测试数据或重新初始化演示账套，不接触真实账套。
- 导出一份备份，确认文件能够打开并包含预期数据。

### 更新与卸载

- 后续 RC 能覆盖安装，不保留两个相同入口。
- 更新后账套和附件可读取。
- 卸载前导出备份，确认卸载后的数据保留行为与文档一致。

### 发布证据

- 保存 Store 提交编号、认证结果和 Store 链接。
- 保存安装日志、截图、版本、包身份和测试日期。
- 将最终验证结果与 `docs/MICROSOFT_STORE.md` 中的边界说明同步更新。

只有以上项目完成后，才能把“Microsoft Store 渠道开箱即用”写入客户公告。

## 6. 本地预览测试方法

工程预览只用于开发机和 Parallels，不用于客户。

```powershell
pwsh scripts/build-msix.ps1 -Mode preview
pwsh scripts/test-msix-local.ps1 -PackagePath artifacts/msix/OpsDeck_0.10.0.0_x64_preview.msix
```

首次运行需要管理员 PowerShell，并由用户确认当前用户开发根证书警告。脚本会创建七天有效、私钥不可导出的 `CN=OpsDeck Preview` 开发证书，并写入当前用户 Root 和本机 TrustedPeople。Windows 在安装和启动预览包时都会检查签名信任。

测试结束后卸载 Preview 并删除该预览证书。先确认证书主题和指纹只属于本次预览，不要删除正式证书。

```powershell
Get-AppxPackage -Name OpsDeck.Preview | Remove-AppxPackage
$certificate = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
  Where-Object { $_.Subject -eq 'CN=OpsDeck Preview' } |
  Select-Object -First 1
if (!$certificate) { throw '没有找到可安全删除的 OpsDeck Preview 开发证书。' }
$thumb = $certificate.Thumbprint

Remove-Item "Cert:\CurrentUser\Root\$thumb" -ErrorAction SilentlyContinue
Remove-Item "Cert:\CurrentUser\TrustedPeople\$thumb" -ErrorAction SilentlyContinue
Remove-Item "Cert:\CurrentUser\My\$thumb" -ErrorAction SilentlyContinue
# 管理员 PowerShell 执行：
Remove-Item "Cert:\LocalMachine\TrustedPeople\$thumb" -ErrorAction SilentlyContinue
```

删除根证书时 Windows 可能再次要求确认。

## 7. 已知问题与排查

### 智能应用控制阻止安装

当前 GitHub 工程预发布和之前的 NSIS/MSI 都没有 Microsoft Store 发布签名。不要要求客户关闭智能应用控制，也不要发送开发根证书。正式解决路径是提交 Store 并安装微软重新签名的包。

### Store 构建提示缺少身份变量

这是预期的防错行为。完成第 4.1 步后重新运行，不要改用 preview 参数绕过。

### MSIX 安装返回 `0x800B0109`

只会出现在开发签名预览的信任配置中。检查当前用户 Root 和本机 TrustedPeople 是否包含同一个 `CN=OpsDeck Preview` 证书。正式 Store 包不需要这些证书。

### WACK 在 ARM 虚拟机中失败

当前 WACK 主程序在补齐 SDK 组件后仍因 `.NET FileNotFoundException` 退出，因此没有 WACK 通过结论。不要把日志中的组件安装成功写成应用认证通过。可以在干净的 Windows 11 x64 环境重新安装完整 Windows SDK/WACK 后重试，并以 Partner Center 认证结果为最终依据。

### 客户启动时缺少 WebView2

检查是否错误修改了清单的最低系统版本。当前方案只支持 Windows 11 x64，不要在不补充运行时方案的情况下扩展到 Windows 10。

### 版本号被拒绝

MSIX 使用四段版本号，最后一段保持 `0`。应用版本、Tag、Partner Center 版本和发布说明应保持一致。

## 8. 不要提交或公开的内容

- PFX、P12、私钥、证书密码。
- Partner Center API Secret、Azure AD Client Secret 或个人访问令牌。
- 开发根证书和让客户安装开发证书的说明。
- 真实账套、身份证明、税务凭据、AppKey、AppSecret 和含税附件。
- 未经验证的 WACK、Smart App Control、生产报税或缴款通过结论。

## 9. 完成定义

- Store 候选包使用真实 Partner Center 身份并成功提交。
- Microsoft 完成认证和重新签名。
- 干净 Windows 11 x64 环境中，智能应用控制开启时可以从 Store 安装。
- 启动、演示账套读写、备份和更新验证通过。
- 隐私、商店描述、截图和实际能力一致。
- 客户文档只提供 Store 安装方式，不要求关闭安全功能或安装测试证书。
- 再创建面向客户的正式 Release，工程预览继续保留为预发布。
