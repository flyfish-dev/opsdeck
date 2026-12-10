OpsDeck {{VERSION}} Linux {{ARCH}} 便携包

启动

1. 解压到当前用户可读写的位置。
2. 在图形桌面环境运行 ./Start-OpsDeck.sh 或 ./indiebiz-manager。
3. 系统需要 GTK 3、WebKitGTK 4.1、JavaScriptCoreGTK、libsoup 3、DBus 和常见桌面运行库。

数据位置

便携包不运行 DEB/RPM 安装器，但账套、SQLite 和附件仍写入当前 Linux 用户的应用数据目录，不会自动保存在压缩包目录。迁移前必须在应用内导出备份。

兼容范围

请使用与压缩包架构一致的 x64 或 ARM64 系统。不同发行版和 glibc 版本的 ABI 不完全相同，应在目标发行版上验证。AppImage、DEB、RPM 和便携包不能互相替代依赖检查。

更新和签名

便携包不会通过系统包管理器自动更新。当前工程构建没有发行者签名，正式分发前需要按发行渠道完成签名、完整性和目标系统验证。
