OpsDeck {{VERSION}} Windows {{ARCHITECTURE}} 免安装版

启动方式

1. 将 OpsDeck 文件夹解压到当前用户可读写的位置。
2. 双击 indiebiz-manager.exe 或 Start-OpsDeck.cmd。
3. 本压缩包的应用架构为 {{ARCHITECTURE}}。Intel / AMD 的 64 位 Windows 请选择 x64；Windows on Arm 请选择 ARM64。32 位 Windows 不支持本次发布的应用。
4. 推荐 Windows 11，并需要 Microsoft Edge WebView2 Runtime。免安装 EXE 不会自动安装运行库；第一次使用建议在官网下载同架构的 setup.exe 安装版。

无法启动时

如果提示“此应用无法在你的电脑上运行”，先在“设置 → 系统 → 系统信息 → 系统类型”核对操作系统架构，再核对下载文件名和官网 SHA-256。旧 continuous 版本的无架构文件名 indiebiz-manager.exe 曾为 ARM64，不要把它作为 x64 包使用。

本压缩包的 Start-OpsDeck.cmd 会在架构不匹配时显示说明，不会更改系统配置。
Check-OpsDeck.ps1 为可选的只读检查工具，会输出 Windows 版本、实际 EXE 架构、SHA-256、WebView2 和签名状态，不读取账套或发送网络请求。在允许本地 PowerShell 脚本的环境中运行：
  powershell -NoProfile -File .\Check-OpsDeck.ps1
如果企业策略不允许运行脚本，请联系管理员；不要修改执行策略或关闭安全功能。也可以在 PowerShell 中单独执行 Get-FileHash .\indiebiz-manager.exe -Algorithm SHA256，并与官网校验值比较。

未签名预发布可能被 SmartScreen 或智能应用控制限制。“此应用无法运行”、运行库缺失和签名拦截需要分别诊断；不要统一归因于杀毒软件。

数据位置

免安装只表示不需要运行 MSI/NSIS 安装器。账套、SQLite 数据库和附件仍会写入当前 Windows 用户的应用数据目录，不会自动保存在 ZIP 所在文件夹。

更换电脑或清理数据前，请先在应用内导出备份。不要只复制 ZIP 文件夹就认定已经完成账套迁移。

安全和更新

本 ZIP 是工程构建产物。未获得受信任发布签名的版本可能被智能应用控制或 SmartScreen 阻止，不能据此要求客户关闭安全功能。Microsoft Store 正式版是客户优先安装渠道。

免安装版不会通过 Microsoft Store 自动更新。新版本发布后，应先导出备份，再使用新版程序，并核对更新说明。

许可和隐私

LICENSE 为 MIT 许可证。PRIVACY.md 说明本地数据、文件访问和网络边界。
