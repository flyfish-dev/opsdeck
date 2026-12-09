use rusqlite::{Connection, Result as SqlResult};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

pub fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    fs::create_dir_all(dir.join("files")).map_err(|e| format!("cannot create files dir: {e}"))?;
    Ok(dir)
}

pub fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("app.sqlite3"))
}

pub fn connect(app: &AppHandle) -> Result<Connection, String> {
    let path = db_path(app)?;
    let conn = Connection::open(path).map_err(|e| format!("open sqlite failed: {e}"))?;
    apply_pragmas(&conn).map_err(|e| format!("sqlite pragma failed: {e}"))?;
    Ok(conn)
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let conn = connect(app)?;
    conn.execute_batch(include_str!("../migrations/001_init.sql"))
        .map_err(|e| format!("sqlite migration failed: {e}"))?;
    apply_incremental_upgrades(&conn).map_err(|e| format!("sqlite upgrade failed: {e}"))?;
    ensure_schema_updates(&conn).map_err(|e| format!("schema update failed: {e}"))?;
    seed_tasks(&conn).map_err(|e| format!("seed tasks failed: {e}"))?;
    Ok(())
}

fn apply_pragmas(conn: &Connection) -> SqlResult<()> {
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA foreign_keys=ON;
         PRAGMA temp_store=MEMORY;
         PRAGMA busy_timeout=5000;",
    )?;
    Ok(())
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> SqlResult<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols = stmt.query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(cols.iter().any(|c| c == column))
}

fn add_column_if_missing(conn: &Connection, table: &str, column: &str, ddl: &str) -> SqlResult<()> {
    if !table_has_column(conn, table, column)? {
        conn.execute_batch(ddl)?;
    }
    Ok(())
}

fn apply_incremental_upgrades(conn: &Connection) -> SqlResult<()> {
    add_column_if_missing(conn, "files", "document_type", "ALTER TABLE files ADD COLUMN document_type TEXT DEFAULT 'general';")?;
    add_column_if_missing(conn, "files", "extension", "ALTER TABLE files ADD COLUMN extension TEXT;")?;
    add_column_if_missing(conn, "files", "linked_entity_type", "ALTER TABLE files ADD COLUMN linked_entity_type TEXT;")?;
    add_column_if_missing(conn, "files", "linked_entity_id", "ALTER TABLE files ADD COLUMN linked_entity_id TEXT;")?;
    add_column_if_missing(conn, "files", "parsed_text", "ALTER TABLE files ADD COLUMN parsed_text TEXT;")?;
    add_column_if_missing(conn, "files", "status", "ALTER TABLE files ADD COLUMN status TEXT DEFAULT 'active';")?;
    add_column_if_missing(conn, "files", "updated_at", "ALTER TABLE files ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP;")?;
    add_column_if_missing(conn, "transactions", "source_import_id", "ALTER TABLE transactions ADD COLUMN source_import_id TEXT;")?;
    add_column_if_missing(conn, "transactions", "source_row_id", "ALTER TABLE transactions ADD COLUMN source_row_id TEXT;")?;
    add_column_if_missing(conn, "transactions", "match_status", "ALTER TABLE transactions ADD COLUMN match_status TEXT DEFAULT 'unmatched';")?;
    add_column_if_missing(conn, "transactions", "updated_at", "ALTER TABLE transactions ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP;")?;
    add_column_if_missing(conn, "annual_reports", "expense", "ALTER TABLE annual_reports ADD COLUMN expense REAL DEFAULT 0;")?;
    add_column_if_missing(conn, "annual_reports", "employees", "ALTER TABLE annual_reports ADD COLUMN employees INTEGER DEFAULT 0;")?;
    add_column_if_missing(conn, "tasks", "reminder_days_before", "ALTER TABLE tasks ADD COLUMN reminder_days_before INTEGER DEFAULT 3;")?;
    conn.execute_batch(include_str!("../migrations/001_init.sql"))?;
    Ok(())
}

fn ensure_schema_updates(conn: &Connection) -> SqlResult<()> {
    let _ = conn.execute("ALTER TABLE annual_reports ADD COLUMN expense REAL DEFAULT 0", []);
    let _ = conn.execute("ALTER TABLE invoices ADD COLUMN file_id TEXT", []);
    let _ = conn.execute("ALTER TABLE invoices ADD COLUMN ocr_text TEXT", []);
    let _ = conn.execute("ALTER TABLE invoices ADD COLUMN source TEXT", []);
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS reminders (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            module TEXT NOT NULL,
            due_date TEXT NOT NULL,
            priority TEXT NOT NULL DEFAULT 'medium',
            notes TEXT,
            status TEXT NOT NULL DEFAULT 'todo',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_date);
        CREATE TABLE IF NOT EXISTS auto_match_suggestions (
            id TEXT PRIMARY KEY,
            match_type TEXT NOT NULL,
            transaction_id TEXT,
            invoice_id TEXT,
            contract_id TEXT,
            score REAL NOT NULL,
            reason TEXT,
            applied INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );"
    )?;
    Ok(())
}

fn seed_tasks(conn: &Connection) -> SqlResult<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))?;
    if count > 0 { return Ok(()); }
    let tasks = [
        ("下载电子营业执照", "开办", "high", "微信/支付宝搜索“电子营业执照”。"),
        ("电子签平台完成个体户主体认证", "合同", "high", "用于网络合同签署。"),
        ("电子税务局做信息确认", "税务", "high", "确认主管税务机关、税费种、申报周期。"),
        ("问银行开户材料和费用", "银行", "medium", "先问目标网点是否需要公章、财务章、经营者名章。"),
        ("刻公章、财务章、经营者名章", "银行", "medium", "开户前做，发票专用章可后置。"),
        ("开个体工商户银行账户", "银行", "high", "第一笔企业/学校付款前完成。"),
        ("开户后 15 日内报送存款账户账号", "税务", "high", "在电子税务局办理存款账户账号报告。"),
        ("客户要票前开通数电票/发票票种", "发票", "medium", "优先普通发票，客户要求抵扣再开专票。"),
        ("建立标准合同模板和验收模板", "合同", "medium", "主体、交付、验收、售后、知识产权、责任上限写清。"),
        ("上传合同、发票、银行回单附件", "附件", "high", "合同 PDF、发票 PDF/OFD/XML、银行回单统一归档。"),
        ("导入第一份银行流水并自动匹配", "财务", "high", "CSV/Excel 导入后匹配合同、发票、流水。"),
        ("每季度生成申报包", "税务", "high", "按季度汇总收入、销项票、成本票和税费估算。"),
        ("每年 1 月 1 日至 6 月 30 日年报", "年报", "high", "软件生成草稿，最终在官方系统提交。"),
        ("定期导出加密备份", "备份", "medium", "换电脑前导出 .ibizenc，加密保存。"),
    ];
    for (title, module, priority, notes) in tasks {
        conn.execute(
            "INSERT INTO tasks(id,title,module,status,priority,notes,created_at,updated_at) VALUES(lower(hex(randomblob(16))),?1,?2,'todo',?3,?4,datetime('now'),datetime('now'))",
            (title, module, priority, notes),
        )?;
    }
    Ok(())
}
