//! Durable v0.9 document storage. UI and desktop share one financial engine.
//! SQLite supplies atomic revision checks, immutable recovery snapshots, and attachment bytes.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub fn init(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS platform_documents (
      workspace_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, document_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS platform_recovery (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_key TEXT NOT NULL, revision INTEGER NOT NULL,
      document_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS platform_blobs (
      hash TEXT PRIMARY KEY, content BLOB NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);")
        .map_err(|e| e.to_string())
}

fn valid_key(key: &str) -> Result<(), String> {
    if !matches!(key, "main" | "demo") { return Err("账套标识不合法。".into()); }
    Ok(())
}
pub fn load(conn: &Connection, key: &str) -> Result<Option<Value>, String> {
    valid_key(key)?;
    init(conn)?;
    let json: Option<String> = conn.query_row("SELECT document_json FROM platform_documents WHERE workspace_key=?1", params![key], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    json.map(|j| serde_json::from_str(&j).map_err(|e| format!("账套内容损坏，请从备份恢复：{e}"))).transpose()
}

pub fn load_recovery(conn: &Connection, key: &str) -> Result<Option<Value>, String> {
    valid_key(key)?;
    init(conn)?;
    let json: Option<String> = conn.query_row("SELECT document_json FROM platform_recovery WHERE workspace_key=?1 ORDER BY id DESC LIMIT 1", params![key], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    json.map(|j| serde_json::from_str(&j).map_err(|e| format!("恢复点内容损坏：{e}"))).transpose()
}

pub fn save(conn: &mut Connection, key: &str, document: &Value, expected_revision: i64, recovery: bool) -> Result<(), String> {
    valid_key(key)?;
    if document.get("schemaVersion").and_then(Value::as_i64) != Some(9) ||
       document.get("revision").and_then(Value::as_i64) != Some(expected_revision + 1) || expected_revision < 0 {
        return Err("账套版本不连续或数据格式错误。".into());
    }
    for field in ["contracts", "invoices", "transactions", "vouchers", "filings", "periods", "attachments", "auditLog"] {
        if !document.get(field).is_some_and(Value::is_array) { return Err(format!("账套缺少{field}数据。")); }
    }
    let json = serde_json::to_string(document).map_err(|e| e.to_string())?;
    if json.len() > 64 * 1024 * 1024 { return Err("账套数据超过64 MB，请分年度归档。".into()); }
    init(conn)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    let current: Option<(i64, String)> = tx.query_row("SELECT revision,document_json FROM platform_documents WHERE workspace_key=?1", params![key], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(|e| e.to_string())?;
    if current.as_ref().map(|r| r.0).unwrap_or(0) != expected_revision { return Err("另一个窗口已经更新账套。本次没有覆盖，请刷新后重试。".into()); }
    // In addition to frontend guards, native persistence refuses changes to posted accounting history.
    // An explicitly requested backup restore keeps the old entire document in platform_recovery first.
    if !recovery {
      if let Some((_, old_json)) = current.as_ref() {
        let old: Value = serde_json::from_str(old_json).map_err(|e| e.to_string())?;
        let new_vouchers = document["vouchers"].as_array().ok_or("凭证格式错误")?;
        if let Some(old_vouchers) = old["vouchers"].as_array() {
          for voucher in old_vouchers.iter().filter(|v| v["status"] == "posted") {
            let same = new_vouchers.iter().find(|v| v["id"] == voucher["id"]);
            if same != Some(voucher) { return Err("已记账凭证不可删除或修改，请追加冲销凭证。".into()); }
          }
        }
      }
    }
    if recovery {
      if let Some((revision, old)) = current {
        tx.execute("INSERT INTO platform_recovery(workspace_key,revision,document_json) VALUES(?1,?2,?3)", params![key, revision, old]).map_err(|e| e.to_string())?;
      }
    }
    tx.execute("INSERT INTO platform_documents(workspace_key,revision,document_json) VALUES(?1,?2,?3) ON CONFLICT(workspace_key) DO UPDATE SET revision=excluded.revision,document_json=excluded.document_json,updated_at=CURRENT_TIMESTAMP", params![key, expected_revision + 1, json]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub fn put_blob(conn: &Connection, hash: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > 25 * 1024 * 1024 { return Err("附件超过25 MB。".into()); }
    let actual = format!("{:x}", Sha256::digest(bytes));
    if hash != actual { return Err("附件SHA-256校验失败。".into()); }
    init(conn)?;
    conn.execute("INSERT OR IGNORE INTO platform_blobs(hash,content) VALUES(?1,?2)", params![hash, bytes]).map_err(|e| e.to_string())?;
    Ok(())
}
pub fn get_blob(conn: &Connection, hash: &str) -> Result<Vec<u8>, String> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) { return Err("附件标识无效。".into()); }
    init(conn)?;
    let bytes: Vec<u8> = conn.query_row("SELECT content FROM platform_blobs WHERE hash=?1", params![hash], |r| r.get(0)).map_err(|_| "附件原件不存在，请从完整备份恢复。")?;
    if format!("{:x}", Sha256::digest(&bytes)) != hash { return Err("附件内容校验失败。".into()); }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;
  fn doc(rev: i64) -> Value { json!({"schemaVersion":9,"revision":rev,"contracts":[],"invoices":[],"transactions":[],"vouchers":[],"filings":[],"periods":[],"attachments":[],"auditLog":[]}) }
  #[test] fn persistence_and_cas() {
    let mut conn = Connection::open_in_memory().unwrap();
    assert_eq!(load(&conn,"main").unwrap(),None);
    save(&mut conn,"main",&doc(1),0,false).unwrap();
    assert_eq!(load(&conn,"main").unwrap(),Some(doc(1)));
    assert!(save(&mut conn,"main",&doc(1),0,false).is_err());
    assert_eq!(load(&conn,"main").unwrap(),Some(doc(1)));
    save(&mut conn,"main",&doc(2),1,true).unwrap();
    assert_eq!(conn.query_row("SELECT count(*) FROM platform_recovery",[],|r|r.get::<_,i64>(0)).unwrap(),1);
  }
  #[test] fn posted_history_immutable() {
    let mut conn=Connection::open_in_memory().unwrap(); let mut first=doc(1);
    first["vouchers"]=json!([{"id":"v1","status":"posted","amount":100}]);
    save(&mut conn,"main",&first,0,false).unwrap();
    let mut altered=first.clone(); altered["revision"]=json!(2); altered["vouchers"][0]["amount"]=json!(200);
    assert!(save(&mut conn,"main",&altered,1,false).is_err());
    let mut reversal=first.clone(); reversal["revision"]=json!(2); reversal["vouchers"].as_array_mut().unwrap().push(json!({"id":"v2","status":"draft","reversalOf":"v1"}));
    save(&mut conn,"main",&reversal,1,false).unwrap();
  }
  #[test] fn attachments_roundtrip_and_hash_guards() {
    let conn=Connection::open_in_memory().unwrap(); let bytes=b"receipt evidence"; let hash=format!("{:x}",Sha256::digest(bytes));
    put_blob(&conn,&hash,bytes).unwrap(); put_blob(&conn,&hash,bytes).unwrap();
    assert_eq!(get_blob(&conn,&hash).unwrap(),bytes);
    assert!(put_blob(&conn,&hash,b"changed").is_err()); assert!(get_blob(&conn,"../../file").is_err());
  }
  #[test] fn demo_isolation_and_schema_guard() {
    let mut conn=Connection::open_in_memory().unwrap(); save(&mut conn,"demo",&doc(1),0,false).unwrap();
    assert_eq!(load(&conn,"main").unwrap(),None);
    assert!(save(&mut conn,"main",&json!({"schemaVersion":8}),0,false).is_err());
    assert!(load(&conn,"../main").is_err());
  }
  #[test] fn recovery_point_preserves_and_swaps_previous_document() {
    let mut conn=Connection::open_in_memory().unwrap();
    assert_eq!(load_recovery(&conn,"main").unwrap(),None);
    save(&mut conn,"main",&doc(1),0,false).unwrap();
    save(&mut conn,"main",&doc(2),1,true).unwrap();
    assert_eq!(load_recovery(&conn,"main").unwrap(),Some(doc(1)));
    save(&mut conn,"main",&doc(3),2,true).unwrap();
    assert_eq!(load_recovery(&conn,"main").unwrap(),Some(doc(2)));
    assert_eq!(load_recovery(&conn,"demo").unwrap(),None);
  }
}
