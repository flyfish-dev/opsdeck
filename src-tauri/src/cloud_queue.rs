//! Lightweight transactional outbox hook shared by financial storage and cloud service.
//! This module has no crypto, keyring, network or Tauri dependencies.
use rusqlite::{Connection, Transaction};

pub fn init(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS cloud_state (
        workspace_key TEXT PRIMARY KEY CHECK(workspace_key='main'),
        vault_id TEXT, binding_id TEXT, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
        paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN(0,1)), head_snapshot_id TEXT,
        last_synced_revision INTEGER, last_synced_at TEXT, last_synced_content_sha256 TEXT);
      INSERT OR IGNORE INTO cloud_state(workspace_key) VALUES('main');
      CREATE TABLE IF NOT EXISTS cloud_outbox (
        workspace_key TEXT PRIMARY KEY CHECK(workspace_key='main'),
        revision INTEGER NOT NULL CHECK(revision>0 AND revision<=9007199254740991),
        queued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS cloud_uploads (
        workspace_key TEXT PRIMARY KEY CHECK(workspace_key='main'),
        vault_id TEXT NOT NULL, binding_id TEXT NOT NULL, snapshot_id TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL, base_snapshot_id TEXT, content_sha256 TEXT NOT NULL, created_at TEXT NOT NULL);")
        .map_err(|e| format!("无法初始化本机云备份队列：{e}"))
}

/// Must run inside the financial save transaction. A queue failure aborts that save.
pub fn queue_saved_revision(tx: &Transaction<'_>, key: &str, revision: i64) -> Result<(), String> {
    if key == "demo" {
        return Ok(());
    }
    if key != "main" {
        return Err("云备份只支持正式账套。".into());
    }
    if !(1..=9_007_199_254_740_991).contains(&revision) {
        return Err("云备份的本地版本无效。".into());
    }
    tx.execute("INSERT INTO cloud_outbox(workspace_key,revision) VALUES('main',?1)
        ON CONFLICT(workspace_key) DO UPDATE SET revision=MAX(cloud_outbox.revision,excluded.revision),
        queued_at=CASE WHEN excluded.revision>cloud_outbox.revision THEN CURRENT_TIMESTAMP ELSE cloud_outbox.queued_at END", [revision])
        .map_err(|e| format!("无法保存本机云备份待办，本次账套更改未提交：{e}"))?;
    Ok(())
}
