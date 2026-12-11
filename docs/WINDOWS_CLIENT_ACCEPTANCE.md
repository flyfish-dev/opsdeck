# Windows 启动与安装验收

## 本次已发布版本与真实验收

[v0.11.2-preview.19](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.2-preview.19) 已于 2026-12-11 21:37:28（Asia/Tokyo）发布，源码为 `5ba5ec4bd6015133ab96292bc607e9d98dacfc45`。Windows Server 2025 x64、Windows 11 ARM64、独立 Windows 11 ARM64 上的 x64 仿真，共完成 12 次实际安装/启动到工作区的验收；发布流程在公开前对全部 28 个附件重新下载并校验。原始截图、进程/SQLite/窗口结果及完整来源见[本次 Windows 验收报告](release-verification/windows-0.11.2/README.md)。公开后的独立 4 文件抽验及全部 28 项元数据二次读回见[发布验收记录](release-verification/v0.11.2-preview.19.json)；全部 28 文件的公开分发字节验收另见[官网及镜像证据](release-verification/website-final-2026-12-11/)。

客户重新下载 Windows x64 安装版时，应选择 `OpsDeck_0.11.2_windows_x64_setup.exe`，4,562,294 字节，SHA-256 为 `6bc96c14dd450c8791e3e1f6df664dd79d4ee38f86b4ba04253b9a25ddce6754`。这份安装器已完成真实安装和内部 x64 应用启动检查；预发布尚无可信发布者签名。客户具体硬件和操作系统仍以该设备复验为准。

## 2026-12-11 发现的旧下载问题

旧 `continuous` 发布中的通用名称 `indiebiz-manager.exe` 实际是 **ARM64**：PE Machine `0xaa64`，14,947,840 字节，SHA-256 `e464bceb2838301a03f19e50dcdb6d7624c6d673ca9ffa1f23d7cf2339ca88c6`。它不能在 Intel / AMD x64 Windows 上执行。旧版聚合脚本按路径排序，把第一个同名文件保留为通用名称，之后才给重复名称加目录前缀，因此 ARM64 文件获得了容易误选的短名称。

这个下载缺陷能够解释“此应用无法在你的电脑上运行”的报错，但尚未取得客户实际文件的 SHA-256 和 Windows 系统类型，不能认定每一个相同报错都由此导致。客户可能下载了旧文件、选错架构、使用了 32 位 Windows，或下载未完整完成。

已独立检查公开的 `v0.11.0-preview.6` x64 文件：

| 文件 | 实际类型 | 字节 | SHA-256 |
| --- | --- | ---: | --- |
| `OpsDeck_0.11.0_windows_x64_standalone.exe` | PE32+ / x64 / Windows GUI | 17,604,096 | `6bd30734028f371b27cc42ad0dc360c8252acec2c6ddc91d1e421e5ad44c39ce` |
| `OpsDeck_0.11.0_windows_x64_setup.exe` | NSIS 的 PE32 / x86 引导器 | 4,547,823 | `fa41dc0f98e8482a06268ae70324d0c5cee8b1aee6b7aed18ccc855483d6ea5d` |

NSIS 引导器为 x86 不代表其安装的应用是 32 位；必须继续验证安装后的应用载荷。上述两个公开文件的大小和 SHA-256 与 GitHub Release 元数据一致，独立解析的 PE 文件边界、代码段、入口地址和 GUI 子系统有效。它们不是伪装成 EXE 的网页，也未在发布源中被替换成 ARM64。

参考：[旧版聚合脚本](https://github.com/flyfish-dev/opsdeck/blob/2c5d3a1ad67faab9c1b023f6ad0dadcee3ce3213/scripts/prepare-release-assets.py)、[上一版核验下载](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.0-preview.6)、[Microsoft PE 格式](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format)。

## 当前发布的必需检查

1. 聚合后再次检查最终下载文件的命名和实际 PE 结构，拒绝没有版本、平台、架构和格式的通用文件名；x64/ARM64 以二进制实际 Machine 字段为准。
2. 解开 ZIP 和 MSIX，核对应用架构、完整载荷 SHA-256 和 MSIX 身份；NSIS 引导器与内部应用分开识别。
3. 在 Windows 构建机实际安装 MSI、执行 NSIS 安装器，核对安装后的应用与该批次原始 EXE。Tauri CLI 2.11.2 会把唯一的 `__TAURI_BUNDLE_TYPE_VAR_UNK` 标记替换为 `MSI` 或 `NSS`，再恢复独立 EXE，因此只允许该处 3 字节变化，其余每个字节必须相同。记录实际安装文件 SHA-256、预期安装 SHA-256 和标记偏移，然后启动应用并卸载。参考：[该版本的官方打包实现](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.2/crates/tauri-bundler/src/bundle.rs)。
4. 启动必须同时满足当前进程的前端工作区就绪报告、可见窗口、持续运行和 SQLite 完整性；不再只依据旧数据库文件或进程存活判定成功。截图前后都核对当前进程拥有前台窗口，并对窗口内部五个位置执行系统命中测试，防止其他界面覆盖。窗口必须完全位于排除任务栏后的显示工作区。保留实际截图、前台校验记录和不含账务信息的启动记录供人工复核。
5. 在单独的 Windows 11 ARM64 作业中下载本次 x64 构建产物，不重新编译，重复安装版和便携版启动检查。这只证明该 Windows 11 环境中的 x64 仿真运行。

这些检查在当前批次 CI 实际通过后才构成该批次证据。新增检查的代码本身不等于验收通过。`windows-latest` 的实际运行环境是 Windows Server；它不证明客户使用的 Windows 10/11 Intel/AMD 硬件已经通过测试。原生 Windows 10/11 x64 硬件仍需客户环境或独立测试主机复验。MSIX 未获得受信任签名，不能把工程包安装当作客户分发认证。

参考：[GitHub 托管运行环境](https://github.com/actions/runner-images)、[Tauri Windows 安装器与运行库说明](https://v2.tauri.app/distribute/windows-installer/)。

### 托管测试桌面的两个实际问题

2026-12-11 的[第 8 次完整构建](https://github.com/flyfish-dev/opsdeck/actions/runs/48730480836)中，x64 Server 和 ARM64 构建作业完成了实际安装和启动，但人工查看 ARM64/Win11 截图发现首次登录的 Windows 隐私设置页面遮住了应用。独立 Win11 x64 仿真作业在四种应用启动检查后，还遇到便携 EXE 的删除拒绝。因此这次作业不作为完整验收通过的证据，也不能把 `IsWindowVisible` 单独等同于无障碍可操作。

测试脚本现在仅在 `GITHUB_ACTIONS=true` 且 `RUNNER_ENVIRONMENT=github-hosted` 时准备截图桌面：临时启用当前测试用户的 `DisablePrivacyExperience` 策略，关闭该会话中来自 Windows 系统目录的 `UserOOBEBroker` / `WWAHost`，完成截图后恢复原策略值。不修改客户系统、不自动选择隐私选项，也不关闭安全功能。这个托管镜像问题见 [GitHub runner-images #14069](https://github.com/actions/runner-images/issues/14069)；策略语义见 [Microsoft 官方说明](https://learn.microsoft.com/windows/client-management/mdm/policy-csp-privacy#disableprivacyexperience)。

编译前还会运行标为 `CI desktop probe` 的临时窗口检查，及早识别托管桌面被遮挡的问题，避免编译完所有安装包后才发现测试桌面不可用。探针不代表 OpsDeck 启动成功；之后仍须完成四种真实应用的安装/启动与截图检查。捕获失败时，独立保存 `.failure.json` 的前台与五个命中位置的窗口/PID/进程名以及 `.failure.png`，随后继续让作业失败；这些失败文件不能作为通过证据。

[第 18 次构建](release-verification/v0.11.2-preview.18.json)在两个新的 Windows ARM64 运行机上均于编译前因十秒探针等待超时停止，未发布。后续源码将这一等待改为 60 秒有界等待，显式使用 `-NoProfile -NonInteractive -STA`，保留子进程标准输出、错误输出、五个启动阶段、真实窗口及退出诊断；没有增加执行策略绕过，也没有放宽实际窗口、前台、遮挡或应用启动条件。[第 19 次的三项 Windows 验收](release-verification/windows-0.11.2/README.md)全部通过：x64 原生、ARM64 原生及独立 ARM64 仿真主机的首次探针窗口分别耗时 4.088、6.416、7.936 秒，随后 12 次实际应用启动全部通过。由于本轮首次窗口都未超过旧十秒预算，不能据此确定第 18 次失败的精确原因；新增诊断用于使后续失败能够被准确定位。

[第 11 次构建](https://github.com/flyfish-dev/opsdeck/actions/runs/48738845681)的编译前探针进一步确认：当前前台为 `SearchHost` 的 `Search`，中央位置被 `StartMenuExperienceHost` 的 `Start` 遮挡，右下位置被 `ShellExperienceHost` 的 `New notification` 自动播放通知遮挡。因此只在同一临时 CI 会话内，对进程名、窗口类和标题均与这三项记录完全一致的宿主面板调用 [ShowWindow(SW_HIDE)](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-showwindow)；不终止这些 shell 进程、不更改通知设置、不关闭其他对话框。隐藏请求后仍必须实际通过前台、五点命中及截图检查，未知遮挡会继续导致失败。

这些面板直接从当前前台和五个实际命中位置取得窗口句柄，再核对上述白名单和同一会话。不能依赖全局 `EnumWindows` 枚举现代 shell 窗口；[微软文档](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-enumwindows)明确说明 Windows 8 起它只枚举桌面应用的顶层窗口。第 12 次构建保留的失败证据也显示，面板出现在实际命中结果里，却未被该枚举匹配。

第 13 次构建中这三项面板已消失，实际截图和五个命中点都归测试窗口，但隐藏的 Search 窗口仍持有前台焦点。对此只在窗口内容和标题栏命中都已归当前应用、且有超时的 `WM_NCHITTEST` 明确返回原生标题栏 `HTCAPTION` 时，通过 [SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput) 在该位置发送一次普通鼠标激活，并恢复光标位置；不点击业务按钮、不修改系统焦点锁设置。随后必须重新核对真实前台 PID 和五点命中，不能凭发送输入成功判为通过。成功证据的 `titleBarActivationClick` 会注明是否使用过该激活步骤。

[第 14 次构建](https://github.com/flyfish-dev/opsdeck/actions/runs/48743890204)的失败截图和命中记录又识别出托管镜像自动打开的 WSL 更新提示：系统 `System32\wsl.exe` 控制台覆盖了窗口上方和中央三点，因此受保护的标题栏点击没有执行。脚本只对实际命中的同会话窗口，核对 `wsl` 进程、`ConsoleWindowClass`、完整系统路径标题和进程映像路径均一致后隐藏该控制台；不终止 WSL、不安装更新、不回应提示或改变 WSL 设置。任何其他终端仍会阻断验收。失败 JSON 另外记录标题栏候选点的实际根窗口及 `WM_NCHITTEST` 返回值，以区分内容被遮挡、候选点不是原生标题栏和前台激活失败。

每个测试进程在结束时记录 `taskkill` 结果，并等待应用确实退出；强制终止后仍超时会失败。只对 Windows 临时目录删除的 `PermissionError` 重试，最多 10 秒，持续占用仍会让发布失败。相关回归测试包含短暂锁、持续锁、非 Windows 权限错误、其他 IO 错误及无法终止的进程，不使用忽略清理错误的选项。

## 客户应如何选择和核对

在 Windows“设置 → 系统 → 系统信息 → 系统类型”中确认系统类型。Intel / AMD 的 64 位系统选择 **Windows x64 安装版**；Windows on Arm 选择 **ARM64**。32 位 Windows 没有对应安装包。首次使用优先安装版，单独的免安装 EXE 不负责安装 WebView2。

便携包内的 `Start-OpsDeck.cmd` 会在明确的架构不匹配时阻止启动并显示下载说明；`Check-OpsDeck.ps1` 可只读输出 Windows 版本、应用架构、SHA-256、签名和 WebView2 状态，不读取账套、不发送网络请求。如果企业执行策略阻止脚本，请由管理员处理，不要求客户更改策略或关闭 Windows 安全功能。

应用成功启动后，在本地应用数据目录写入 `startup-status.json`。它仅包含 schemaVersion、进程 ID、版本、CPU 架构、操作系统、就绪阶段和时间，不含经营主体、账务、附件路径或凭据。主工作区成功加载并完成渲染后才报告 `frontend-ready`；恢复或加载失败页面不会误报就绪。

参考：[Microsoft WebView2 Runtime 检测](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。
