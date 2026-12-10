use crate::{db, platform_store};
use rusqlite::{params, types::ValueRef};
use serde_json::{Map, Value};
use tauri::AppHandle;

#[tauri::command]
pub fn platform_load(app: AppHandle, workspace_key: String) -> Result<Option<Value>, String> {
  platform_store::load(&db::connect(&app)?, &workspace_key)
}
#[tauri::command]
pub fn platform_load_recovery(app: AppHandle, workspace_key: String) -> Result<Option<Value>, String> {
  platform_store::load_recovery(&db::connect(&app)?, &workspace_key)
}
#[tauri::command]
pub fn platform_recovery_revision(app: AppHandle, workspace_key: String) -> Result<i64, String> {
  platform_store::recovery_revision(&db::connect(&app)?, &workspace_key)
}
#[tauri::command]
pub fn platform_save(app: AppHandle, workspace_key: String, document: Value, expected_revision: i64, recovery: bool) -> Result<(), String> {
  platform_store::save(&mut db::connect(&app)?, &workspace_key, &document, expected_revision, recovery)
}
#[tauri::command]
pub fn platform_put_blob(app: AppHandle, hash: String, bytes: Vec<u8>) -> Result<(), String> {
  platform_store::put_blob(&db::connect(&app)?, &hash, &bytes)
}
#[tauri::command]
pub fn platform_get_blob(app: AppHandle, hash: String) -> Result<Vec<u8>, String> {
  platform_store::get_blob(&db::connect(&app)?, &hash)
}

/// Read-only migration. Original v0.8 tables remain available for recovery.
#[tauri::command]
pub fn platform_legacy_export(app: AppHandle) -> Result<Value, String> {
  let conn = db::connect(&app)?;
  let mut output = Map::new();
  for table in ["profiles","contracts","invoices","transactions","vouchers","voucher_lines","fiscal_periods","files","tax_reports","annual_reports","tasks","audit_log"] {
    let mut stmt=conn.prepare(&format!("SELECT * FROM {table}")).map_err(|e|e.to_string())?;
    let columns:Vec<String>=stmt.column_names().iter().map(|s|s.to_string()).collect();
    let rows=stmt.query_map([],|row| {
      let mut item=Map::new();
      for (i,name) in columns.iter().enumerate() {
        let value=match row.get_ref(i)? {
          ValueRef::Null=>Value::Null,
          ValueRef::Integer(v)=>Value::from(v),
          ValueRef::Real(v)=>Value::from(v),
          ValueRef::Text(v)=>Value::String(String::from_utf8_lossy(v).into_owned()),
          ValueRef::Blob(_)=>Value::Null,
        };
        item.insert(name.clone(),value);
      }
      Ok(Value::Object(item))
    }).map_err(|e|e.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
    output.insert(table.into(),Value::Array(rows));
  }
  Ok(Value::Object(output))
}
#[tauri::command]
pub fn platform_legacy_file(app: AppHandle, id: String) -> Result<Vec<u8>, String> {
  let conn=db::connect(&app)?;
  let saved:String=conn.query_row("SELECT storage_path FROM files WHERE id=?1",params![id],|r|r.get(0)).map_err(|e|e.to_string())?;
  let root=db::app_data_dir(&app)?.canonicalize().map_err(|e|e.to_string())?;
  let path=std::path::PathBuf::from(saved);
  let candidate=if path.is_absolute(){path}else{root.join(path)};
  let canonical=candidate.canonicalize().map_err(|e|format!("旧附件不存在：{e}"))?;
  if !canonical.starts_with(root.join("files")) {return Err("旧附件不在应用资料目录内。".into());}
  let meta=std::fs::metadata(&canonical).map_err(|e|e.to_string())?;
  if meta.len()>25*1024*1024{return Err("旧附件超过25 MB，请手动归档。".into());}
  std::fs::read(canonical).map_err(|e|e.to_string())
}

#[tauri::command]
pub fn platform_write_export(path: String, bytes: Vec<u8>) -> Result<(), String> {
  let target=std::path::PathBuf::from(&path);
  let extension=target.extension().and_then(|e|e.to_str()).unwrap_or("").to_lowercase();
  if !["csv","json","html","ibiz9","ibiz9enc","pdf","txt","xml","ofd","png","jpg","jpeg","webp","zip","xlsx","xls","docx"].contains(&extension.as_str()) {return Err("请选择支持的文件扩展名。".into());}
  if bytes.len()>180*1024*1024{return Err("导出文件过大，请分批归档。".into());}
  let parent=target.parent().ok_or("保存路径没有父目录。")?;
  if !parent.is_dir(){return Err("保存目录不存在。".into());}
  let temp=parent.join(format!(".indiebiz-export-{}.tmp",uuid::Uuid::new_v4()));
  std::fs::write(&temp,&bytes).map_err(|e|e.to_string())?;
  let result=std::fs::rename(&temp,&target).map_err(|e|format!("保存未完成，请选择新文件名：{e}"));
  if result.is_err(){let _=std::fs::remove_file(temp);}
  result
}
