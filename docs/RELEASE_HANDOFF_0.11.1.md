# OpsDeck 0.11.1 预发布交接

更新：2026-12-11。本版针对 Windows 客户端无法运行的反馈，补充下载架构辨识、实际安装启动验收，并简化完整业务流程。按用户确认继续预发布；Windows 正式签名、macOS 公证和企享云生产授权尚未配置。上一版证据保留在 [0.11.0 历史交接](RELEASE_HANDOFF_0.11.0.md)。

**安装包只有在本批次完整 CI、下载字节与来源验证通过后才发布。源代码检查通过不代表客户机兼容或生产报税已经验收。**

## 1. 本轮变化与实际交付状态

- 查明旧 `continuous` 通用名称 `indiebiz-manager.exe` 是 ARM64。旧聚合脚本按路径排序并保留首个同名文件，导致 ARM64 获得通用名称。新增固定身份、大小、SHA-256 和 PE 的历史修复任务，只改同一附件名称和弃用说明，不替换二进制、不移动标签。客户实际文件尚未取得，故这是已证实的历史缺陷，不代表所有相同报错都已定位。
- Windows 发布增加最终聚合包的独立 PE 解析，核对规范文件名、真实架构、文件边界及 ZIP/MSIX 内部载荷；区分 NSIS x86 引导程序与实际 x64/ARM64 应用。
- Windows 实际安装 MSI/NSIS 后核对应用字节、启动并等待当前进程的前端就绪、可见窗口和 SQLite 完整性，保存窗口截图及安装日志。新增独立 Windows 11 ARM64 上的 x64 仿真验证；不能称为原生 Intel/AMD Windows 10/11 实机验收。
- 便携包增加只读诊断脚本、文件清单和架构提示；不修改安全策略、不关闭防护、不删除账套。
- 总览“记一笔”直接打开表单；合同和发票入口自动带入关联、收付方向和未结金额，兼容分期、红票和退款。保存仍须用户确认，银行核对和过账保持独立。
- 修复清空月份导致报表崩溃；修正已提交、缴款和归档快照被后续流水错误标记过期；零税额取得回执后直接归档。
- 桌面 CSV 模板、税表及诊断 JSON 统一走原生保存对话框，正确处理取消和写入失败。
- 串行业务验收覆盖建账、合同、发票、分期收付款、凭证、税费调整、底稿、测试回执归档、结账和加密备份原件恢复。详见 [业务贯通验收](BUSINESS_FLOW_ACCEPTANCE.md) 和 [Windows 客户端验收](WINDOWS_CLIENT_ACCEPTANCE.md)。
- 官网已通过 Cloudflare 静态资产发布到 [opsdeck.flyfish.group](https://opsdeck.flyfish.group/)，保持已选方案 1。下载按钮显示架构，帮助区按实际错误提供排查和所选文件 SHA 校验命令。用户已确认 R2 订阅和相应费用条款，私有 `opsdeck-releases` 桶已创建，部署与对象同步凭据已保存并逐项确认到本仓库 Actions Secrets。官网当前仍使用经过验证的 GitHub 下载；完整 Worker 初始化、镜像和公网下载验收完成前，不能写成边缘加速已经启用。

本版延续 0.11.0 的配置/连接/主体三步诊断、任务绑定、防重复提交、结果未知查询、完税 PDF 获取及证据同步。**VAT 自动写入继续关闭**；受支持 PIT A 表仍需要服务商应用、主体授权、适用性核对及明确报送确认。未获得生产凭据，不存在真实申报或缴款验收结论。

## 2. 全平台文件矩阵

所有文件以 `OpsDeck_0.11.1_<platform>_<architecture>_<kind>` 命名，`architecture` 固定为 `x64` 或 `arm64`。

| 平台 | 每种架构交付 | 两种架构合计 |
| --- | --- | ---: |
| Windows | MSI、安装 EXE、独立 EXE、便携 ZIP、MSIX | 10 |
| macOS | DMG、APP ZIP | 4 |
| Linux | DEB、RPM、AppImage、便携 tar.gz、独立二进制 | 10 |

共 24 个应用包，另有 `SHA256SUMS.txt`、`RELEASE_MANIFEST.json`、`RELEASE_NOTES.md`、`BUILD_PROVENANCE.sigstore.json`，合计 28 个附件。账套和附件保存在当前用户数据目录，不在下载包或解压目录内；升级或迁移前先导出完整备份。

## 3. 自动构建与客户端下载

本批次状态：**[v0.11.1-preview.16](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.1-preview.16) 已公开预发布**。发布时间为 2026-12-11 17:54:20（Asia/Tokyo），源码标签固定到 `5a592b21ba0ccb002e43fc5309d3b125aa568128`，完整发布运行 [48745202864](https://github.com/flyfish-dev/opsdeck/actions/runs/48745202864) 的第 3 次尝试成功。原生构建和 Windows 验收沿用同一运行已通过的固定产物；两次发布服务失败后仅重试发布任务，没有更换安装包、移动标签或降低验收条件。

Release `477907390` 含完整 28 个附件，共 373,902,566 字节，保持 `prerelease: true`。公开前已重新下载并核对全部附件，GitHub/Sigstore 构建溯源包含 27 个非证明文件。Windows 12 次真实应用启动的原始截图、当前 PID、前台状态、SQLite 和退出记录见[本版 Windows 原始验收证据](release-verification/windows-0.11.1/README.md)。

公开后另于 2026-12-11 18:06:35（Asia/Tokyo）完成独立下载复核：28 个附件的全部字节、26 条校验清单及 27 个来源证明 subject 均匹配；Windows PE、ZIP/MSIX 载荷、Linux ELF/DEB/RPM/AppImage 和 macOS Mach-O/DMG 结构检查通过，前后读回的 Release、标签和附件身份未改变。详细结果与未覆盖的运行/签名范围见[公开 Release 完整性复核](release-verification/v0.11.1-preview.16.json)。

客户普通 Intel/AMD 64 位 Windows 的推荐入口是 [OpsDeck_0.11.1_windows_x64_setup.exe](https://github.com/flyfish-dev/opsdeck/releases/download/v0.11.1-preview.16/OpsDeck_0.11.1_windows_x64_setup.exe)，大小 4,554,238 字节，SHA-256：

```text
b0d189ac6e29a8e3e6defa31f946b7056d15653574fd8b4db3d82c3c44689dbc
```

1. 六个平台/架构原生构建，执行源码、业务、协议、存储与发布测试。
2. 按平台验证打包、架构、版本与实际启动，Windows 另做安装版验证和 Windows 11 x64 仿真检查。
3. 聚合精确的 24 包矩阵，检查每份清单的版本、提交、运行和哈希；再对最终 Windows 分发包独立解析。
4. GitHub/Sigstore 对文件生成并验证构建溯源。新建草稿、上传、逐文件重新下载验证后才公开为 `v0.11.1-preview.N`；N 为完整发布工作流运行序号。
5. 已公开的版本标签与附件不覆盖。官网和文档专属变更使用独立流程。

首次安装 Windows 建议选择文件名含正确架构的 `_setup.exe`；`_standalone.exe` 不负责安装 WebView2。64 位处理器不等于已安装 64 位 Windows。具体报错、下载 SHA 和系统类型的检查方法见 Windows 验收文档。

## 4. 自动验收门禁与范围

本批本地源码门禁已通过：273 项 Node 业务/协议/存储回归、84 项 Python 发布工具回归、TypeScript、前后端构建及本机网关启动/同源保护。官网另通过 46 项 Node、原有 42 项 Python 和实际 workerd/R2/ASSETS 运行验收；一次性初始化另有来源、归属、版本和失败路径测试，实际运行以保留产物为准。原生任务与客户机结果仍以本次 CI 和发布清单为准。业务贯通使用合成账套与受控回执；生产报税、银行扣款未执行。

| 范围 | 本批门禁 | 不能据此声称 |
| --- | --- | --- |
| 业务与备份 | 合同、发票、银行流水、凭证、报表、申报底稿、回执归档、期间锁定、完整加密备份恢复 | 真实税局成功、实际银行到账 |
| Windows | Windows Server 2025 x64 原生、Windows 11 ARM64 原生、独立 Windows 11 ARM64 x64 仿真；每组 MSI/NSIS/独立 EXE/便携解压共 12 次启动，当前 PID 前端就绪、前台及五点无遮挡、SQLite、原始截图和退出清理均通过 | 原生 Intel/AMD Win10/11 全兼容、可信发布者签名、Store/WACK 认证 |
| macOS | 对应架构原生构建、DMG、APP ZIP、签名完整性、启动及 SQLite | Developer ID、公证或全部历史系统支持 |
| Linux | Ubuntu 24.04 原生构建、DEB 实装、AppImage 与便携启动、SQLite、包身份 | RPM 发行版实装、全部发行版支持 |
| 官网浏览器 | 已实际打开首页、下载页和指南，操作架构选择、校验值、格式菜单、图片弹窗、键盘标签及指南锚点，并保存截图 | 移动端与全部无障碍已验收、桌面应用手工业务流程已验收 |
| 应用手工流程 | 本地应用预览被浏览器 URL 安全策略 `ERR_BLOCKED_BY_CLIENT` 阻止；业务串行自动化与原生启动单独验收 | 已手工点击完成每个应用业务页面 |
| 官网/CDN | 静态官网已上线，公开资产与已验证 GitHub 下载可核验；R2 镜像和安装包公网缓存 HIT 待完成 | 静态页面缓存等同于 Release 文件已通过边缘加速 |

Linux 基线仍为 Ubuntu 24.04 / glibc 2.39。未签名的预发布包可能不满足受管设备的安装策略；校验和与构建溯源不能替代平台发布者签名。

## 5. 本地复现与数据升级

需要 Node.js 24+；发布工具测试需要 Python 3.11+（CI 使用 3.13）；桌面构建需要仓库指定 Rust 工具链及各平台依赖。

```bash
npm ci
npm run check:release
npm run build:portable
npm start
```

`npm run check:release` 检查 npm/Tauri/Cargo 版本，执行前后端与发布回归并构建。各平台构建以 `.github/workflows/` 的命令为准；本地单平台打包不自动宣称通过完整六平台发布门禁。

升级前导出带原件的完整备份。应用标识继续使用 `com.wybaby168.indiebiz`，数据结构继续为 v9；不要手工删除旧数据库。损坏账套可在错误页选择备份恢复，恢复前必须确认账套类型，附件保存失败或其他窗口已更新时不会替换账套。

新校验会拒绝原本已经损坏的发票收付款或红冲关系，保留原数据供核对，不自动编造平衡记录。报税任务新增连接绑定；没有绑定摘要的旧任务不能直接复用当前凭据查询或发送。未提交草稿可以关闭后重新准备，已发送任务先核实外部事实，不能删除任务库从空白状态重报。

完税 PDF 保存在报税任务库；只有再次同步到账套之后，原件才会同时进入账套的完整备份。两套存储仍须分别备份，不能把一次账套备份当成全部网关任务备份。

## 6. Windows 签名与 Store 条件

本轮无正式签名凭据，工程包不会被标成客户正式签名包。MSIX 预览身份为开发用途，不能伪装 Partner Center 正式身份。正式 Store 流程见 [Microsoft Store 与 MSIX 发布指南](MICROSOFT_STORE.md)。

后续需真实 Partner Center 的 `MICROSOFT_STORE_IDENTITY_NAME`、`MICROSOFT_STORE_PUBLISHER`、`MICROSOFT_STORE_PUBLISHER_DISPLAY_NAME`，并通过认证；Store 外分发需受信任 Authenticode 证书、时间戳及干净客户机安装验收。不要发布私钥、PFX、密码或开发根证书，也不要以关闭系统保护作为正式安装方案。

## 7. macOS 签名与公证条件

当前采用 ad-hoc 签名，仅用于完整性和启动验证，发布清单明确写 `self-signed`、`not-notarized`、`ready:false`。Developer ID 签名、Apple 公证、staple 和 Gatekeeper 验证完成前，稳定分发门禁保持关闭。

## 8. 报税业务范围和实操条件

本轮没有真实主体授权、生产 API 凭据或税局回执，不执行真实申报或扣款。自动能力与条件以 [接入指南](ONE_CLICK_TAX_SETUP.md)、[税务流程矩阵](TAX_WORKFLOW_MATRIX.md) 和 [法规核验记录](REGULATIONS_2026-12-09.md) 为准。

- 本机同源网关版本支持已验证范围内的单一经营者经营所得 A 表准备、复核、提交、查询和证据闭环；真实提交默认关闭。
- 小规模 VAT 自动写入关闭，包含原来受限的 2026 零申报路径。可读取最近已采集的企业资料、查询实际表版和清册；原连接绑定及授权有效的历史任务保留查询。已升级或未知表版不发送旧 `xgmData`，新表尚未适配时在官方系统办理。
- 桌面和离线 HTML 不连接本机报税网关；自动 API 使用 `npm start` 同源版本。不能把桌面下载等同于已具备生产一键报税。
- 缴款、更正、正式作废、退款/抵缴在相应官方渠道办理并登记独立证据。API 缴款回执与银行实际付款日期核对后再关联税款流水，不能用同步时间推断银行记账日期。
- 完税证明只对已核实正数实缴、单投资者且未作废的生产 PIT A 任务主动获取；后来发生作废仍保留已取得原件作为历史证据。`requestedPeriod` 只绑定请求，接口没有独立返回 PDF 期间，不自动验证正文税号、金额或数字签名。
- 所有真实提交仍需要当期表版、主体权限、授权和人工复核，未知结果不会自动重发。

## 9. 转正式版所需证据

用户本轮批准的是预发布。稳定发布选项会严格检查六个平台的 `distribution.ready`；当前 Windows/macOS 故意保持不满足，不能单改 Release 的预发布标记冒充验收。

转正式版需补齐 Windows 可信分发/Store 认证、macOS Developer ID 与公证、目标发行版/客户机安装和升级验收；如要宣称生产一键报税，另需对应主体和表版的生产联调证据。每项结果都应关联实际文件摘要、提交和执行时间，不能直接复用本文件中的计划描述。

## 10. 官网与 Cloudflare 下载分发

目标域名已在部署配置中固定为 `opsdeck.flyfish.group`，网站源码位于 [`website/`](../website/README.md)。本轮已按用户选择的 Product Design 方案 1 实现首页、下载页和接入指南：浅色页面、森林绿操作色、官方应用图标、实际桌面截图、官方图标库的平台标志；下载支持系统与架构选择、完整预发布编号、所有安装格式、SHA-256 和 GitHub 备用入口。

网站构建、源目录检查、Worker 的真实本地运行以及部署产物复验已通过。部署和下载镜像使用独立 Actions：先准备实际公开 Release 目录和静态网页，保留有摘要的部署产物，再部署目标域名；成功后自动镜像 28 文件，复核 R2 原件并执行公网摘要、范围下载与真实缓存命中验收。缺少 Cloudflare 账户或 Token 时明确失败，不能写成成功或静默跳过。

2026-12-11 15:42:06（Asia/Tokyo）首次静态发布成功，源码为 `6e00a0f6403a0c56d08bf13b9ac72ce563b6f015`，Cloudflare 版本短标识 `102f8923`。已绑定指定域名，并关闭额外的 workers.dev 与预览入口。公开首页、下载页、指南及静态资产实际访问正常；首批页面使用已验证的 [v0.11.0-preview.6](https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.0-preview.6) GitHub 下载，源标记、目录和文件摘要与上传产物相同。证据见[首次官网 HTTP 验证](release-verification/website-static-6e00-2026-12-11.json)。

首次后台上传只发布静态资产，没有安装下载 Worker 或绑定 R2。静态站的 `/api/releases/latest` 和 `/downloads/` 缺失路径可能返回 SPA 页面；前端拒绝把该 HTML 当作版本清单，并明确使用经过验证的 GitHub 链接。R2 已开通、私桶已创建，`CLOUDFLARE_API_TOKEN`、`R2_ACCESS_KEY_ID` 和 `R2_SECRET_ACCESS_KEY` 均已在本仓库 Actions Secrets 保存成功。三项凭据限定到已批准的账户、区域或桶，截止 2027-03-10；交接文件不包含凭据值。完整 Worker 初始化、28 文件镜像和公网缓存命中仍需以实际执行结果补充。

官网桌面页面的真实截图和方案 1 组合比较已保存。首轮发现下载页标题断行及静态资源重复缓存指令，两项代码均已修复，实际 workerd 缓存头验证通过；最终部署后仍需复拍并核对公网响应。部署设置、权限和启动命令见[官网部署文档](../website/README.md)，视觉验收状态见[设计 QA 记录](../website/design-qa.md)。

官网发布应单独记录实际部署时间、提交、域名和访问验证。下载镜像应只承接已经公开且通过完整矩阵的批次，保持文件摘要和溯源链，验证成功后才切换对外版本；构建草稿、上传中的部分附件和历史失败批次不能作为当前下载版本。

官网或加速服务上线不改变应用的预发布属性，也不代表企业 API 已开通或真实税务联调通过。后续上线结果需在对应部署记录中补充，不借用本文件中的计划描述。
