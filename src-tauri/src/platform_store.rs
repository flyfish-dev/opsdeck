//! Durable v0.9 document storage. UI and desktop share one financial engine.
//! SQLite supplies atomic revision checks, immutable recovery snapshots, and attachment bytes.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};
#[path = "cloud_queue.rs"]
mod cloud_queue;

pub fn init(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS platform_documents (
      workspace_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, document_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS platform_recovery (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_key TEXT NOT NULL, revision INTEGER NOT NULL,
      document_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS platform_blobs (
      hash TEXT PRIMARY KEY, content BLOB NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);")
        .map_err(|e| e.to_string())?;
    cloud_queue::init(conn)
}

fn valid_key(key: &str) -> Result<(), String> {
    if !matches!(key, "main" | "demo") { return Err("账套标识不合法。".into()); }
    Ok(())
}

fn valid_workspace(key: &str, document: &Value) -> Result<(), String> {
    valid_key(key)?;
    if document.get("demo").and_then(Value::as_bool) != Some(key == "demo") {
        return Err("正式账套与演示账套不能互相覆盖。请切换到备份所属的账套后再恢复。".into());
    }
    Ok(())
}

fn parse_document(key: &str, revision: i64, json: &str) -> Result<Value, String> {
    let document: Value = serde_json::from_str(json).map_err(|e| format!("账套内容损坏，请从备份恢复：{e}"))?;
    valid_workspace(key, &document)?;
    if document.get("revision").and_then(Value::as_i64) != Some(revision) {
        return Err("账套版本记录不一致，请保留本机数据并从完整备份恢复。".into());
    }
    Ok(document)
}

pub fn load(conn: &Connection, key: &str) -> Result<Option<Value>, String> {
    valid_key(key)?;
    init(conn)?;
    let row: Option<(i64, String)> = conn.query_row("SELECT revision,document_json FROM platform_documents WHERE workspace_key=?1", params![key], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(|e| e.to_string())?;
    row.map(|(revision, json)| parse_document(key, revision, &json)).transpose()
}

pub fn load_recovery(conn: &Connection, key: &str) -> Result<Option<Value>, String> {
    valid_key(key)?;
    init(conn)?;
    let row: Option<(i64, String)> = conn.query_row("SELECT revision,document_json FROM platform_recovery WHERE workspace_key=?1 ORDER BY id DESC LIMIT 1", params![key], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(|e| e.to_string())?;
    row.map(|(revision, json)| parse_document(key, revision, &json)).transpose()
}

/// Recovery reads only the storage revision, never treating unreadable JSON as an empty book.
pub fn recovery_revision(conn: &Connection, key: &str) -> Result<i64, String> {
    valid_key(key)?;
    init(conn)?;
    let stored: Option<i64> = conn.query_row("SELECT revision FROM platform_documents WHERE workspace_key=?1", params![key], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    let revision = stored.unwrap_or(0);
    if !(0..9_007_199_254_740_991).contains(&revision) { return Err("账套存储版本异常，请保留本机数据并联系支持。".into()); }
    Ok(revision)
}

pub fn save(conn: &mut Connection, key: &str, document: &Value, expected_revision: i64, recovery: bool) -> Result<(), String> {
    valid_workspace(key, document)?;
    // Revisions travel through JavaScript; reject unsafe integers and addition overflow.
    let next_revision = expected_revision.checked_add(1).filter(|n| *n > 0 && *n <= 9_007_199_254_740_991).ok_or("账套版本不连续或数据格式错误。")?;
    if document.get("schemaVersion").and_then(Value::as_i64) != Some(9) ||
       document.get("revision").and_then(Value::as_i64) != Some(next_revision) {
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
    tx.execute("INSERT INTO platform_documents(workspace_key,revision,document_json) VALUES(?1,?2,?3) ON CONFLICT(workspace_key) DO UPDATE SET revision=excluded.revision,document_json=excluded.document_json,updated_at=CURRENT_TIMESTAMP", params![key, next_revision, json]).map_err(|e| e.to_string())?;
    cloud_queue::queue_saved_revision(&tx, key, next_revision)?;
    tx.commit().map_err(|e| e.to_string())
}

pub fn put_blob(conn: &Connection, hash: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > 25 * 1024 * 1024 { return Err("附件超过25 MB。".into()); }
    let actual = format!("{:x}", Sha256::digest(bytes));
    if hash != actual { return Err("附件SHA-256校验失败。".into()); }
    init(conn)?;
    // The bytes were verified above, so restoring the same hash must repair a damaged blob.
    conn.execute("INSERT INTO platform_blobs(hash,content) VALUES(?1,?2) ON CONFLICT(hash) DO UPDATE SET content=excluded.content", params![hash, bytes]).map_err(|e| e.to_string())?;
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
  fn doc(rev: i64) -> Value { json!({"schemaVersion":9,"revision":rev,"demo":false,"contracts":[],"invoices":[],"transactions":[],"vouchers":[],"filings":[],"periods":[],"attachments":[],"auditLog":[]}) }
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
    let mut conn=Connection::open_in_memory().unwrap(); let mut demo=doc(1); demo["demo"]=json!(true);
    assert!(save(&mut conn,"demo",&doc(1),0,false).is_err());
    assert!(save(&mut conn,"main",&demo,0,true).is_err());
    save(&mut conn,"demo",&demo,0,false).unwrap();
    assert_eq!(load(&conn,"main").unwrap(),None);
    assert_eq!(load(&conn,"demo").unwrap(),Some(demo));
    assert!(save(&mut conn,"main",&json!({"schemaVersion":8}),0,false).is_err());
    assert!(load(&conn,"../main").is_err());
  }
  #[test] fn verified_attachment_restore_repairs_damaged_blob() {
    let conn=Connection::open_in_memory().unwrap(); let bytes=b"original receipt"; let hash=format!("{:x}",Sha256::digest(bytes));
    put_blob(&conn,&hash,bytes).unwrap();
    conn.execute("UPDATE platform_blobs SET content=?1 WHERE hash=?2",params![b"corrupted".as_slice(),&hash]).unwrap();
    assert!(get_blob(&conn,&hash).is_err());
    assert!(put_blob(&conn,&hash,b"other bytes").is_err());
    put_blob(&conn,&hash,bytes).unwrap();
    assert_eq!(get_blob(&conn,&hash).unwrap(),bytes);
  }
  #[test] fn unsafe_revisions_are_rejected_without_overflow() {
    let mut conn=Connection::open_in_memory().unwrap();
    for revision in [-1, i64::MAX, 9_007_199_254_740_991] {
      assert!(save(&mut conn,"main",&doc(1),revision,false).is_err());
    }
    assert_eq!(load(&conn,"main").unwrap(),None);
  }
  #[test] fn stored_scope_and_revision_corruption_cannot_load() {
    let mut conn=Connection::open_in_memory().unwrap();
    save(&mut conn,"main",&doc(1),0,false).unwrap();
    conn.execute("UPDATE platform_documents SET revision=2",[]).unwrap();
    assert!(load(&conn,"main").is_err());
    let mut altered=doc(2); altered["demo"]=json!(true);
    conn.execute("UPDATE platform_documents SET document_json=?1",params![altered.to_string()]).unwrap();
    assert!(load(&conn,"main").is_err());
  }
  #[test] fn corrupted_document_restore_preserves_exact_original_and_requires_cas() {
    let mut conn=Connection::open_in_memory().unwrap();
    assert_eq!(recovery_revision(&conn,"main").unwrap(),0);
    save(&mut conn,"main",&doc(1),0,false).unwrap();
    let damaged="{broken financial JSON - retain original bytes";
    conn.execute("UPDATE platform_documents SET document_json=?1",params![damaged]).unwrap();
    assert!(load(&conn,"main").is_err());
    assert_eq!(recovery_revision(&conn,"main").unwrap(),1);
    assert!(save(&mut conn,"main",&doc(2),0,true).is_err());
    let unchanged:String=conn.query_row("SELECT document_json FROM platform_documents",[],|r|r.get(0)).unwrap();
    assert_eq!(unchanged,damaged);
    save(&mut conn,"main",&doc(2),1,true).unwrap();
    assert_eq!(load(&conn,"main").unwrap(),Some(doc(2)));
    let retained:String=conn.query_row("SELECT document_json FROM platform_recovery WHERE workspace_key='main' ORDER BY id DESC LIMIT 1",[],|r|r.get(0)).unwrap();
    assert_eq!(retained,damaged);
    assert_eq!(load(&conn,"demo").unwrap(),None);
    assert!(recovery_revision(&conn,"../main").is_err());
  }
  #[test] fn recovery_does_not_ignore_invalid_storage_revision() {
    let mut conn=Connection::open_in_memory().unwrap();
    save(&mut conn,"main",&doc(1),0,false).unwrap();
    for revision in [-1_i64, 9_007_199_254_740_991] {
      conn.execute("UPDATE platform_documents SET revision=?1",params![revision]).unwrap();
      assert!(recovery_revision(&conn,"main").is_err());
    }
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
