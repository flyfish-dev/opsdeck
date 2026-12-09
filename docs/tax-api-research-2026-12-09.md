# 税务 API 接入核验与申报闭环

核验日：2026-12-09。目标：山西省个体工商户、小规模纳税人、查账征收。本文记录公开资料能够证明的接口事实和工程边界；接口存在、签约可用、当前企业获授权、申报成功是四件不同的事。本轮仅研究公开文档，未申请服务商账号、未验证真实凭证、未调用任何真实申报或扣款接口。

## 1. 可交付的接入方案

企享云官方文档公开了 OAuth、请求签名、企业税申报、经营所得、异步查询、缴款及凭证下载协议，可据此开发真实适配器。它是商业服务商通道，不能把它称为无需准入的国家税务总局公共 API。旧文档明确引导至新版；实现应以新版为准。[P01][P02]

建议把密钥与请求签名放在本机或受控服务端。前端只提交经过校验的业务操作。固定主机、固定路径白名单；对每个纳税人分别保存授权范围、产品权限、税种覆盖及终止状态。技术适配器通过测试后，仍需取得合同产品权限、企业订购、本人或合法代理办税权限，并完成对应地区、税种、表版的联调，才允许生产申报。

### 接入所需条件

| 层次 | 可公开核验的事实 | 产品应采取的行为 |
| --- | --- | --- |
| ISV 接入 | 注册审核、合作主体认证、应用 AppKey/Secret、产品权限申请；收费范围按合同 | 未配置或无产品权限时给出准确缺项，不伪装连通 |
| 企业订购 | 非公共流量服务通常须先为企业订购；同一流程须使用同一 AppKey | 租户和 AppKey 隔离，不能跨应用拼接 taskId |
| 税局身份 | 服务商令牌不能替代纳税人及办税人身份、实名和代理权限 | 在申报前校验具体企业与操作范围；验证码、人脸等交给本人处理 |
| 生产环境 | 企业税文档公布 `https://api.qixiangyun.com` | 生产域必须显式配置；未获生产资格时阻断写入 |
| 个税沙箱 | 个税独立提供 `https://sandbox-api.qixiangyun.com`，须生成测试税号并按产品流程建档 | 仅个税产品使用；VAT、印花税等不得套用此域 |
| 授权撤销 | 税局的人企关联、代理协议、服务商订购及本地访问分别有生命周期 | 任一必要授权失效停止后续写入；保留审计历史并清理活动凭证 |

依据：服务商接入指引、接口调用、个税指引；办税权限使用税务机关公开操作说明。[P02][P03][P06][L04][L05]

## 2. 乐企直连是否适合普通个体户

山西公开的 2023 年乐企自用指引要求直连单位通常为总公司、集团总部或控制单位，列有收入、开受票量、信用等级、技术及安全等准入条件。其中收入门槛为合计上年度 5,000 万元；前 12 个月开受票量达到 5 万份，或开票金额达到 5 亿元等。普通单户不能仅凭营业执照假定有直接接入资格。[L01]

2026 年上海乐企联用指引允许符合条件的个体工商户作为使用单位，并规定平台邀请、使用单位确认及授权关系管理。这可以说明联用模式的存在，**不构成山西已经批准本项目接入的证据**。[L02]

本轮没有取得本企业的乐企准入结果、能力订阅、完整官方直连接口合同、签名证书或网关授权。不得从第三方演示文档拼出所谓“税局通用申报接口”；不得把电子税务局网页内部请求、RPA 或服务商渠道混称为官方开放 API。

## 3. 已核验的认证及请求协议

来源：[P03][P04][P05]。所有下列相对路径基于生产主机 `https://api.qixiangyun.com`，业务请求采用 POST JSON。个税沙箱的允许范围见上节。

### 3.1 OAuth

`POST /v2/public/oauth2/login`

```json
{
  "grant_type": "client_credentials",
  "client_appkey": "<应用 AppKey>",
  "client_secret": "<AppSecret 的小写 32 位 MD5 十六进制>"
}
```

请求头为 `Content-Type: application/json;charset=UTF-8`。公开示例返回 `code: "2000"`、`success: true` 及 `data.access_token`。身份认证文档称默认有效期为 15 天，并要求缓存、避免频繁登录；通用示例又出现 `expires_in: 7200`。实现优先采用真实返回有效期，缺少时用保守缓存期限与过期处理，不将任何文档示例当作固定生产期限。[P03][P04]

### 3.2 签名

业务请求头为 `access_token`、`req_date`、`req_sign`。`req_date` 是毫秒时间戳；与服务端相差超过 15 分钟会被拒绝。

```text
bodyMd5 = lowercaseHex(MD5(exactUtf8RequestBody))
signText = METHOD + "_" + bodyMd5 + "_" + req_date + "_" + access_token + "_" + AppSecret
signature = Base64(UTF8(lowercaseHex(MD5(UTF8(signText)))))
req_sign = "API-SV1:" + AppKey + ":" + signature
```

Base64 的输入是 MD5 十六进制字符串，不是原始 MD5 二进制。签名与发送必须使用完全相同的正文；不能签名后重新序列化。密钥、令牌、身份证、申报密码及银行账号不得进入前端构建产物或普通日志。[P03]

### 3.3 返回值不是单一成功标记

公共包装包括 `reqId`、`code`、`success`、`message`、`data`。公共码表以字符串 `"2000"` 表示调用完成；但企业信息、申报条目和初始化接口的公开成功示例使用 `"SUCCESS"`。有的参数错误示例仍为 `success: true`。应按具体接口契约解析，保留原始业务码，未知码进入待核实，不能只判断 HTTP 200 或布尔值。[P05][P08][P10][P12]

关键错误：`40100/40101/40102` 为登录或版本相关；`401103` 为 IP 未授权；`505017/505018/505019` 为签名或时间异常；`product_binding_check/505069/505070` 为产品权限或配额；`400429` 为限流；`504001` 为调用超时。超时后的申报或扣款不得自动重新提交，先查询是否已受理。[P05]

实现注意：认证失效业务码可能经 HTTP 200 返回，也应使本地令牌缓存失效。写操作的超时、后端异常和未知业务码不能统一映射为“明确拒绝”，否则会错误解除同主体、税种、属期的重复申报保护。

## 4. 企业税：认定、清册、初始化、提交、回执

下面列出已公开核验的真实路径。请求示例中的企业 ID、税表码、期间必须来自当前企业；不能照抄文档中的一般纳税人、企业所得税或测试主体信息。

| 环节 | POST 路径 | 已核验的参数/返回要点 | 来源 |
| --- | --- | --- | --- |
| 发起税务底档采集 | `/v2/public/org/loadOrgTaxInfo` | 异步采集；获取任务和底档状态，不能只读旧缓存即判有效 | P07 |
| 查询企业信息 | `/v2/public/org/queryOrgInfo` | 示例请求 `aggOrgId`；返回认定、身份、财报备案等 | P08 |
| 应申报条目 | `/v2/tax/qys/loadTaxItemTask` | `aggOrgId, year, period`，年份和月份要求当前申报月 | P09 |
| 查询条目结果 | `/v2/tax/qys/queryTaskTaxInfo` | `aggOrgId, taskId`；`businessStatus: 3` 示例为成功，返回 `detail` | P10 |
| 发起初始化 | `/v2/tax/qys/loadInitDataTask` | `aggOrgId,year,period,zsxmList:[{yzpzzlDm,ssqQ,ssqZ}]`；与 `yzpzzlDms` 互斥 | P11 |
| 获取初始化数据 | `/v2/tax/qys/getInitData` | `aggOrgId,year,period,yzpzzlDm`；返回 `data.initData` | P12 |
| 全表上传并申报 | `/v2/tax/qys/writeTaxData` | 示例 `orgId,year,period,isDirectDeclare` 加税表节点；一次一个税种、完整整表 | P13 |
| 查询上传/申报任务 | `/v2/tax/qys/queryTaskInfo` | `aggOrgId,taskId`；读取具体税种结果，不把任务创建当申报完成 | P14 |
| 更正 | `/v2/tax/qys/writeTaxDataWithGzDeclare` | `aggOrgId,skssqq,skssqz,yzpzzlDm,yjkgz,isDirectDeclare` 和整表；结果用 `queryTaskInfo` | P17 |
| 缴款 | `/v2/tax/qys/loadPaymentTask` | `aggOrgId,year,period,detail[]`；含税表、所属期、金额、缴款方式、银行/协议等 | P18 |
| 查询缴款任务 | `/v2/task/qys/queryPayTask` | `aggOrgId,taskIds[]`；不是已停止维护的旧查询接口 | P19 |
| 申报表 PDF | `/v2/tax/qys/loadPdfTask` | `aggOrgId,year,period,analysisPdf,zsxmList`；当期/往期均支持；结果用 `queryTaskInfo` | P20 |
| 漏报检查 | `/v2/tax/qys/loadTaxCheckTask` | 返回任务，再用 `queryTaskTaxInfo` | P22 |

原独立“申报提交”目录明确标为未维护，`api-69611258` 列为已废弃；新开发使用全表上传并申报流程。2026 年 10 月版本说明进一步明确 `isDirectDeclare=false` 已不允许，不能把全表上传作为云端试算或暂存使用。[P13][P23][P35]

`writeTaxData` 的响应包含后续任务这一事实可从流程指引确认，但该接口成功示例及 `queryTaskInfo` 成功响应的完整 Schema 未在本轮可读取正文中展开。保留未知响应、继续查询或人工核验，不能凭猜测的嵌套字段认定申报成功。`queryTaskTaxInfo` 可以查询由不同接口创建的条目、漏报、申报查询任务；它不是对 `queryTaskInfo` 的通用替代。[P14][P38][P39]

申报业务结果还包括 `2000`（本通道已申报）、`2002`（非本通道已有申报，或缓存比对存在差异）和 `4302`（税局已申报，请勿重复）。`2002` 不证明本次上传内容已被税局采纳，应先取得原申报金额、表单及属期进行比对。[P38][P40]

### 4.1 底档与申报月

`queryOrgInfo` 的公开返回包含 `sfzxxDtos`（`yxqq/yxqz/sbxm/sbpm/nsqxdm/nsqxdmName/slhdwse/zsfs`）、`nsxxDto`（税号、登记类型、办税人等）、`zgrdDtos`（资格及有效期）、`financeReportSettingDto`（会计制度及报送周期）。文档样例是一般企业，不可把样例的资格代码直接解释为本个体户身份。[P08]

条目返回 `fromDate/toDate/yzpzzlDm/taxProjectCode/taxProjectName/projectType/kjzdzzDm/zlbsxlDm/sbywbm/zspmDm` 等。它只表示应申报条目，**不含申报状态**。`year/period` 表示申报年月，`fromDate/toDate` 或 `ssqQ/ssqZ` 才是税款所属期，季度号不能直接充当月份。漏报检查也不是历年所有欠税的完整清单，应保留其当年期限范围。[P09][P10][P22]

### 4.2 小规模 VAT 表数据

`xgmData` 公开结构包括主表 `zzssyyxgmnsr`、附加 `fjssbb`、减免明细 `zzsjmssbmxb`，以及按实际业务出现的附表。主表含 `sbbhead`（主体、申报日、所属期）和 `slxxForm`（办理人员）；`zzsxgmGrid.zzsxgmGridlb` 用列序号 `ewblxh` 区分货劳本期、服务本期、货劳累计、服务累计。金额为两位小数字符串。[P15]

工程映射需遵循以下原则：

- 先获取税局初始化，保留已认定的办税人员、税目、政策事项和期初/累计值，再合并本平台已审核本期数据。
- 普通单一业务可生成具体栏次；未开票收入、红冲、专票放弃免税/减税必须分别进入正确项目。
- 个体工商户未达起征点应落到对应个体栏次，不能把企业“小微企业免税”列直接复用。
- 附加税率、减免性质与已缴数从认定和初始化取得；不能统一使用市区 7%，不能以 0 覆盖真实已缴数。
- 公开样例的 `sfzxsb` 字段名与注释存在歧义，1%减征行仍引用 2023 年第 19 号。生产实现不得猜测，应采用当前初始化值及服务商确认的 2026 事项码。
- 没有完整累计数、政策事项码、交易分类或现行税表版本时，阻断自动提交并保留导出/人工办理流程。

上述是本项目的实现约束，不代表服务商已对项目生成的每个栏次完成验收。

`getInitData` 明确称其结果为“当期增值税期初数据”，但公开协议没有保证主表累计列已包含本期，也没有给出统一的累计合并算法。故“提交累计列必须原样等于初始化”只可防止误改数据，不能证明非零本期报表正确。[P12][P15] 当前拟交付的生产白名单进一步收紧为：本期与本年账本销售均为零，完整初始化及拟提交主表的本期/累计金额均为零，附加、差额、减免及其他业务余额不存在未适配项目。非零 VAT 及累计口径不明的表单仍需完成地区联调后才开放自动报送，导入 JSON 不应绕过这项限制；保留官方办理与回执回填流程。

### 4.3 2026 与 2027 表版切换

2026 年第 6 号公告自 2026-02-01 调整现有申报表部分填报要求。2026-12-01 发布的第 24 号公告在核验日尚未生效，统一新表适用于 2027-01-01 之后的税款所属期；全国月报首次为 2027 年 2 月、季报首次为 2027 年 4 月。服务商标题“2026增值税报文”也在正文列明这个生效安排。不能按标题或当前申报日期直接套用，应按所属期、税局实际表版及资格选择映射。[L06][L07][P16]

## 5. 经营所得：预缴 A、年度 B、多处 C

经营所得按年计算，月/季终了后依法预缴 A 表；次年 3 月 31 日前 B 表汇算。两处以上经营所得，在各处汇算后还需选择一处做 C 表汇总，不能把工资薪金扣缴、企业所得税 A 表、经营所得 A 表混用。[L08][L09]

企享云将生产经营单列为 `/v2/scjy/` 产品。其公开文本足以确认以下通道存在，但本轮未从公开文本核验年度 B/C 的完整报文必填 Schema 和全部反馈状态。不得把预缴 `yjns` 示例自动用于 B/C。[P06][P24][P25]

| 操作 | 真实 POST 路径 | 已核验约束 | 来源 |
| --- | --- | --- | --- |
| 企业/投资者信息 | `/v2/scjy/basic/getEnterpriseAndInvestorInfo` | `aggOrgId,accountId,skssqq,skssqz`；返回征收方式、投资者、纳税期限等 | P31 |
| 收入费用及预缴基线 | `/v2/scjy/calculateTax/getRevenueExpenseAndPrepaymentInfo` | 同上并指定 `bbmc`；返回投资者已预缴额及减除费用可用性等 | P34 |
| 异步算税 | `/v2/scjy/calculateTax/calculateASynIndividualIncomeTax` | 同主体/属期及 `yjns`；返回 `data.taskId` | P32 |
| 算税反馈 | `/v2/scjy/calculateTax/getASynIndividualIncomeTaxFeedback` | `aggOrgId,accountId,taskId`；本轮未取得完整成功 Schema | P33 |
| 报送 | `/v2/scjy/report/send` | `aggOrgId,accountId,skssqq,skssqz`，`yjns` 预缴对象；返回 `data.taskId` | P24 |
| 报送反馈 | `/v2/scjy/report/getFeedback` | `aggOrgId,accountId,taskId`；`data.result` 及逐投资者 `sbqklb` | P25 |
| 启动更正 | `/v2/scjy/report/correct` | 同步；仅当前登记投资者；只改变申报状态，仍须修改数据再报送 | P27 |
| 作废 | `/v2/scjy/report/abandoned` | 仅成功无需缴款/未缴款；整组投资者作废，不能仅作废其中一人 | P28 |
| 三方缴款 | `/v2/scjy/payment/thirdAgreementPayment` | 异步；协议所属税务机关与欠费记录必须匹配 | P29 |
| 缴款状态 | `/v2/scjy/payment/checkStatus` | `aggOrgId,accountId,skssqq,skssqz,bbmc`；逐人返回扣款反馈 | P30 |
| 申报记录 | `/v2/scjy/report/checkStatus` | `aggOrgId,accountId,skssqq,skssqz`；返回 `yjnslb/ndhjlb`，注意同步延迟 | P36 |
| 欠费查询 | `/v2/scjy/payment/queryArrearage` | 同主体及属期，返回 `data.taskId` | P37 |
| 欠费反馈 | `/v2/scjy/payment/getArrearageQueryFeedback` | 同主体和 `taskId`；公开例未给出有效欠费明细 | P37 |

### 5.1 公开预缴字段及缺口

报送示例有 `yjns.rylb` 人员列表、`yjns.sfrysb` 和 `yjns.yjnssb`。人员字段包含 `xm/zzlx/zzhm`、纳税人状态及联系方式等；投资者列表 `tzzxxlb` 包括相同证件身份、分配比例 `fpbl`、基本减除费用选项 `sfjcfy`、`ynssde/ybtse/jmse` 及保险、住房公积金、捐赠、减免事项等。示例还有 `zsfs`、收入总额 `srze`。[P24]

随后进一步核验的**算税**协议提供查账示例：`yjns.yjnssb` 包含 `zsfs: "1"`、`srze`、`cbfy`、`mbyqndks`、`tzzxxlb`。企业及投资者信息文档明确 `1` 为查账据实预缴、`2` 为查账按上年应纳税所得额，不能使用报送页核定征收示例的 `4` 代替。投资者身份必须与实时 `tzzxxlb` 一致。[P31][P32]

只读基线接口返回 `tzzxxlb[].yjse` 以及 `tzzjcfy` 可用性。2026 年 10 月个税版本说明表示：合资格个体户可由服务商自动算减半并生成附表；若调用方已传减免税额，则以传入值为准，不自动调整。新增金额字段 `tzzjcfy` 有上限约束。不能把基线中的“可使用”字符串当作该金额字段直接提交。[P34][P41]

预缴表采用本年累计收入、成本费用及扣除。经营所得 API 属期应单独确定，不能把增值税季度起日与累计数直接拼接；税务机关扣缴端示例显示 1 月 1 日至当期月末，首年开业应结合实时 `kyrq` 及服务商确认的起期处理。[L14][P31] 正式提交前匹配同一投资者、属期的只读基线，将税局已预缴 `yjse` 与本地累计预缴核对，金额不符或数据未完整返回时先处理差异。

首年起期还有一个应显式确认的接口边界：开灵同类协议要求开业所在月份的 1 日；本轮未完整读取企享云自身对应字段说明。因此不应未经核验就把营业执照具体日期当作 API 起日。[X01] 同样，实时信息把查账据实与按上年所得两种方式都显示为“查账征收”，经审核模板本身必须已指定 `zsfs=1`，不能将 `2` 静默改为 `1`；基本费用扣除选项也必须与本地年度选择一致。[P31]

**仍有缺口：**算税反馈完整成功 Schema、其结果到正式申报 payload 的无损映射、全部必填和条件必填字段、企享云自身 `sfjcfy` 选项文本及 B/C 模型在本轮未完整核验。因此可支持经过审核的完整模板，将已明确的收入、税前成本和亏损填入后复核，或展示原始算税结果；不能凭空补足其他字段并声称已完成无模板全自动 A/B/C。另一服务商开灵公开同名模型 `sfjcfy=1使用/2不使用`，但其主机和鉴权不同，不能直接视为企享云契约。[X01]

### 5.2 个税状态必须分层

| 层次/字段 | 公开业务码 |
| --- | --- |
| 申报状态 | `1` 未申报；`3` 申报失败；`5` 成功无需缴款；`6` 成功未缴款；`7` 已缴款 |
| 申报反馈 | `1` 成功无需缴款；`2` 成功未缴款；`4` 失败；`5` 已缴款 |
| 作废反馈 | `8` 成功；`10` 失败 |

来源为个税业务码表；两个字段的相同数字含义不同。任务示例 `taskStatus: "3"` 是执行成功，仍须逐投资者核对 `sbztbj/fkztbj/ybtse/fknr`。未知值、部分人失败、税额不一致均保留待处理，不变成整户成功。[P25][P26]

缴款只读查询 `checkStatus` 的公开示例为 `data` 数组，逐人含 `sbzt: "7"`、`kkfhlb[].kkfhDm: "000"` 和实际缴款额 `sjse`。已缴认定还应核对姓名/证件、当前请求属期和本笔应缴金额。申报记录查询明确指出“未申报”也可能是数据未同步，空数组不能作为安全重试报送的证据。[P30][P36]

## 6. 完整业务闭环及异常分支

以下流程是基于税务事项及接口事实提出的产品实现要求。

1. **建档与授权**：核对主体、征收方式、财务制度、经营者、办税人、代理资格和服务商产品；按税种记录有效期及撤销。
2. **取得申报义务**：同步税费种认定、当期条目、已有申报、待缴及欠税。分别处理月/季/年/按次，避免每个月给季报户生成假义务。
3. **归集与对账**：收入、未开票、进销发票、合同、银行、凭证与税表勾稽；已更正或红冲记录不能丢失关联。税额为 0 仍可能需要正常申报，免税销售不等于全部栏次为 0。[L10]
4. **锁定并复核**：形成不可变草稿、数据摘要、政策版本、属期、收款/扣款账户和完整预览。检查完整性后由有权限的用户确认正式报送；付款单独确认或依据明确授权策略。
5. **受理与恢复**：请求前落盘请求 ID、正文摘要和业务键；记录服务商 reqId/taskId。网络断开、超时、应用退出或崩溃后继续查询，不能因没收到响应就重复发起申报/扣款。
6. **状态核验**：区分已受理、处理中、申报失败、申报成功待缴、无须缴款、缴款中、已缴、归档。反馈乱序或重复不能回退终态；部分成功保留逐税种/逐人子任务。
7. **缴款与凭证**：按税局确认金额和当前可用协议缴款，核对税务机关、账户、金额、滞纳金；取得申报表、受理信息及完税/缴款凭证后归档并回写会计记录。
8. **更正、作废及退抵**：更正须新版本保留旧记录和原因。已缴款经营所得通常只能更正；作废不是删除本地数据。[L11] 多缴税款进入退抵申请、审核、补正、到账和凭证流程，不能通过更正负数自动生成退款。[L12]
9. **漏报检查与结账**：核对当期所有税种状态、所有待缴、回执缺失及财务报表要求，仍有未知结果不得关账为“全部完成”。

### 必须保留的边界

- **印花税**：山西已登记主体的应税合同通常按季，不经常发生业务可按次；产权转移书据、营业账簿另有周期。税源及合同性质逐项判断，不能所有合同一律征税。服务商能力表明确印花税支持申报/缴款/作废而不支持更正；应提供官方人工更正入口及凭证回填。[L13][P21]
- **已缴款更正**：企享云说明更正后 `taxAmount` 可包含补缴及滞纳金，未拆分。因同步延迟等可能返回 0，必须用税种、属期、申报日期再核验待缴及欠税，不据此自动关闭。[P17]
- **回调**：公开企业税回调文档说明 `STATE_SUCCESS/STATE_FAILED`、验证码/确税通知，但本轮未获得可完整核验的回调验签协议。应以已签名的主动查询作为依据；回调只能触发查询，不能无鉴权直接改“已缴”。本机服务通常也不能被供应商公网回调直接到达。[P23]
- **下载**：服务商返回的链接按允许域、安全重定向、大小和文件类型校验下载。保存实际文件、摘要与来源，不仅保存可能过期 URL。申报表 PDF 与完税证明是不同凭证。[P20]
- **其他税种**：个体户可能另有工资扣缴、社保、房产土地、消费税、跨区域及特殊行业义务。无覆盖时明确待办理，不能因为本平台只支持三类税就隐藏税局清册中的其他税。

## 7. 当前可证明与尚不能证明的事项

| 事项 | 结论 |
| --- | --- |
| 企享云 OAuth/签名/真实请求路径 | 已从官方服务商文档核验，可据此实现 |
| 山西个体户能否获得指定商业套餐 | 未签约未核验，不作自动承诺 |
| 本应用已经获得乐企直连批准 | 没有证据 |
| 本轮完成真实企业端到端申报/缴款 | 没有执行 |
| 普通小规模 VAT 自动生成 | 公开结构可支持受限映射；须取实时初始化、政策码及累计数，生产联调尚需完成 |
| 经营所得查账 A 表自动生成全部字段 | 已确认查账算税基础输入；仍缺完整反馈与条件必填契约，保留模板复核和联调门槛 |
| 年度经营所得 B/C、退税 API 全覆盖 | 未核验完整契约，必须保留人工闭环 |
| 未来法规自动更新且自动合规 | 没有这样的保证；规则、表版、截止日需独立维护和回归验证 |

## 8. 来源目录

### 税务机关一手来源

- **L01** 山西税务，乐企自用直连规范指引（2023-06-01）：https://shanxi.chinatax.gov.cn/web/detail/sx-11400-522-1776058
- **L02** 上海税务，乐企联用规范指引（2026-01-28）：https://shanghai.chinatax.gov.cn/xxgk/tzgg/202601/t479230.html
- **L04** 上海税务，办税人员专题（2026）：https://shanghai.chinatax.gov.cn/jstax/ztzl/yshj/sycz/202606/t480646.html
- **L05** 辽宁税务，电子税务局新登录体系及关系解除：https://liaoning.chinatax.gov.cn/art/2023/5/16/art_1920_123373.html
- **L06** 国家税务总局公告2026年第6号：https://fgk.chinatax.gov.cn/zcfgk/c100012/c5247507/content.html
- **L07** 国家税务总局公告2026年第24号（2027-01-01生效）：https://fgk.chinatax.gov.cn/zcfgk/c100012/c5254020/content.html
- **L08** 上海税务，经营所得汇算问答（2026）：https://shanghai.chinatax.gov.cn/zcfw/rdwd/202602/t479416.html
- **L09** 天津税务，经营所得年度申报（2026-03-13）：https://tianjin.chinatax.gov.cn/11200000000/0600/060003/06000305/20260313093005347.shtml
- **L10** 上海税务，创业申报问答、未开票与零收入（2026-09-24）：https://shanghai.chinatax.gov.cn/tax/zcfw/rdwd/202609/t481624.html
- **L11** 国家税务总局，申报后更正与作废：https://www.chinatax.gov.cn/n810356/n3255681/c5155550/content.html
- **L12** 浙江税务，误收多缴退抵税（2026-04-08）：https://zhejiang.chinatax.gov.cn/art/2026/4/8/art_26348_652774.html
- **L13** 山西税务，印花税申报及本省周期：https://shanxi.chinatax.gov.cn/web/bszn/sx-11400-11-755
- **L14** 广东税务，查账征收经营所得预缴操作，包含年度累计属期截图（第 21 页）：https://guangdong.chinatax.gov.cn/gdsw/zssw_nsrwkt_sphg_zbsp/2023-12/08/5eb13019a8eb49dd90fe567d62903ed3/files/4958cc46910f4ef6b779c42f065cd7bd.pdf

### 企享云一手协议

以下 Apifox 站点是企享云新版文档的公开承载地址，可由官方旧站和新版域交叉核验。

- **P01** 官方文档入口与迁移：https://opendoc.qixiangyun.com/ ；新版 https://openapi.qixiangyun.com/
- **P02** 接入申请、AppKey、订购及环境：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2162821
- **P03** 通用请求及签名：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2182015
- **P04** OAuth：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2179954
- **P05** 公共码表：https://s.apifox.cn/apidoc/docs-site/2393904/doc-8506205
- **P06** 个税指引及专用沙箱：https://s.apifox.cn/apidoc/docs-site/2393904/doc-5982787
- **P07** 企业底档能力：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2150451
- **P08** 查询企业信息：https://s.apifox.cn/apidoc/docs-site/2393904/api-66706506
- **P09** 发起条目：https://s.apifox.cn/apidoc/docs-site/2393904/api-66960663
- **P10** 查询条目：https://s.apifox.cn/apidoc/docs-site/2393904/api-67007395
- **P11** 发起初始化：https://s.apifox.cn/apidoc/docs-site/2393904/api-69420373
- **P12** 初始化数据：https://s.apifox.cn/apidoc/docs-site/2393904/api-69497719
- **P13** 上传整表并申报：https://s.apifox.cn/apidoc/docs-site/2393904/api-67298736
- **P14** 查询任务：https://s.apifox.cn/apidoc/docs-site/2393904/api-67919304
- **P15** 小规模税表结构：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2220643
- **P16** 新版增值税报文及生效说明：https://s.apifox.cn/apidoc/docs-site/2393904/doc-9285610
- **P17** 更正说明：https://s.apifox.cn/apidoc/docs-site/2393904/doc-5640387 ；请求：https://s.apifox.cn/apidoc/docs-site/2393904/api-239092838
- **P18** 发起缴款：https://s.apifox.cn/apidoc/docs-site/2393904/api-67662292
- **P19** 缴款任务查询：https://s.apifox.cn/apidoc/docs-site/2393904/api-145036801
- **P20** PDF请求：https://s.apifox.cn/apidoc/docs-site/2393904/api-67645165 ；下载说明：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2227844
- **P21** 支持能力表（2026-11-30更新）：https://s.apifox.cn/apidoc/docs-site/2393904/doc-9740955
- **P22** 漏报检查范围：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2233817
- **P23** 文档完整目录：https://s.apifox.cn/apidoc/docs-site/2393904/llms.txt ；企业税回调：https://s.apifox.cn/apidoc/docs-site/2393904/api-177984517
- **P24** 经营所得报送：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566702
- **P25** 经营所得反馈：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566703
- **P26** 个税业务码表：https://s.apifox.cn/apidoc/docs-site/2393904/doc-5750636
- **P27** 经营所得更正：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566708
- **P28** 经营所得作废：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566706
- **P29** 经营所得三方缴款：https://s.apifox.cn/apidoc/docs-site/2393904/api-287202562
- **P30** 经营所得缴款状态：https://s.apifox.cn/apidoc/docs-site/2393904/api-285032081
- **P31** 企业及投资者信息、征收方式映射：https://s.apifox.cn/apidoc/docs-site/2393904/api-280664069
- **P32** 经营所得异步算税：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566700
- **P33** 经营所得算税反馈：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566701
- **P34** 收入费用及预缴信息：https://s.apifox.cn/apidoc/docs-site/2393904/api-278152245
- **P35** 企业税2026年10月更新、直接申报约束：https://s.apifox.cn/apidoc/docs-site/2393904/doc-9647497
- **P36** 经营所得申报记录及同步延迟：https://s.apifox.cn/apidoc/docs-site/2393904/api-286566705
- **P37** 经营所得欠费查询：https://s.apifox.cn/apidoc/docs-site/2393904/api-322067518 ；反馈：https://s.apifox.cn/apidoc/docs-site/2393904/api-322067522
- **P38** 上传申报流程及2000/2002/4302语义：https://s.apifox.cn/apidoc/docs-site/2393904/doc-2228019
- **P39** 查询申报信息任务：https://s.apifox.cn/apidoc/docs-site/2393904/api-67183686
- **P40** 企业税常见问题及缓存说明：https://s.apifox.cn/apidoc/docs-site/2393904/doc-8790154
- **P41** 个税2026年10月更新：https://s.apifox.cn/apidoc/docs-site/2393904/doc-9648182

### 独立服务商资料，仅作交叉参考

- **X01** 开灵科技个税生产经营报送 Schema：https://openapi.kailingteck.com/docs/iit/scjy-report-send 。这是其自身 `/api/v1/iit/scjy/report/send`、`X-App-Key/X-Timestamp/X-Sign` 协议，未证明与企享云可无差别互换，不纳入企享云生产路径白名单。
