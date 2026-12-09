# 数据模型

## 核心实体关系

```text
Customer 1 -- N Contract
Contract 1 -- N Invoice
Contract 1 -- N Transaction
Invoice 0..1 -- N Transaction
File 1 -- N Contract / Invoice / Transaction
```

## 表设计

详见 `src-tauri/migrations/001_init.sql`。

关键设计：

- 金额均使用 REAL 存储 MVP；生产级可改为整数分 `amount_cents`。
- 日期使用 `YYYY-MM-DD` 文本，便于 SQLite 查询和导出。
- 附件不直接进数据库，数据库只保存文件 hash 和相对路径。
- 发票表对 `direction + invoice_no + invoice_code` 建唯一约束，避免重复录入。
- 年报、税报均保存 `generated_json` 或 `payload_json`，方便追溯当时生成依据。

## 备份格式

`.ibizbak` 是 zip 文件：

```text
manifest.json
app.sqlite3
files/<sha256-prefix>/<sha256>
```

manifest 未来应包含：

- app_version
- schema_version
- created_at
- file_count
- db_sha256
- encrypted: true/false
```
