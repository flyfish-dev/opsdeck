use crate::db;
use rusqlite::params;
use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
use argon2::Argon2;
use rand::{rngs::OsRng, RngCore};
use serde_json::json;
use std::fs::{self, File};
use std::io::{Cursor, Read, Write};
use std::path::PathBuf;
use tauri::AppHandle;
use walkdir::WalkDir;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const ENC_MAGIC: &[u8; 8] = b"IBIZENC1";

#[tauri::command]
pub fn export_backup(app: AppHandle, target_path: String) -> Result<String, String> {
    let target = PathBuf::from(target_path);
    if let Some(parent) = target.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let bytes = create_zip_bytes(&app)?;
    fs::write(&target, bytes).map_err(|e| format!("write backup failed: {e}"))?;
    let out = target.to_string_lossy().to_string();
    let _ = log_backup_event(&app, "backup.export", &out);
    Ok(out)
}

#[tauri::command]
pub fn import_backup(app: AppHandle, source_path: String) -> Result<bool, String> {
    let bytes = fs::read(&source_path).map_err(|e| format!("open backup failed: {e}"))?;
    import_zip_bytes(&app, &bytes)?;
    let _ = log_backup_event(&app, "backup.import", &source_path);
    Ok(true)
}

#[tauri::command]
pub fn export_encrypted_backup(app: AppHandle, target_path: String, password: String) -> Result<String, String> {
    if password.len() < 8 { return Err("加密备份密码至少 8 位。".to_string()); }
    let target = PathBuf::from(target_path);
    if let Some(parent) = target.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let zip_bytes = create_zip_bytes(&app)?;
    let encrypted = encrypt_bytes(&zip_bytes, password.as_bytes())?;
    fs::write(&target, encrypted).map_err(|e| format!("write encrypted backup failed: {e}"))?;
    let out = target.to_string_lossy().to_string();
    let _ = log_backup_event(&app, "backup.export_encrypted", &out);
    Ok(out)
}

#[tauri::command]
pub fn import_encrypted_backup(app: AppHandle, source_path: String, password: String) -> Result<bool, String> {
    let encrypted = fs::read(&source_path).map_err(|e| format!("open encrypted backup failed: {e}"))?;
    let zip_bytes = decrypt_bytes(&encrypted, password.as_bytes())?;
    import_zip_bytes(&app, &zip_bytes)?;
    let _ = log_backup_event(&app, "backup.import_encrypted", &source_path);
    Ok(true)
}

fn log_backup_event(app: &AppHandle, action: &str, path: &str) -> Result<(), String> {
    let conn = db::connect(app)?;
    let detail = json!({"path": path}).to_string();
    conn.execute(
        "INSERT INTO audit_log(id,action,entity_type,entity_id,detail_json,created_at) VALUES(lower(hex(randomblob(16))),?1,'backup',NULL,?2,datetime('now'))",
        params![action, detail],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn create_zip_bytes(app: &AppHandle) -> Result<Vec<u8>, String> {
    let app_dir = db::app_data_dir(app)?;
    let db_path = db::db_path(app)?;
    let cursor = Cursor::new(Vec::new());
    let mut zip = ZipWriter::new(cursor);
    let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("manifest.json", opt).map_err(|e| e.to_string())?;
    zip.write_all(json!({"format":"indiebiz-backup","version":2,"encrypted":false}).to_string().as_bytes()).map_err(|e| e.to_string())?;
    zip.start_file("app.sqlite3", opt).map_err(|e| e.to_string())?;
    let mut db_file = File::open(db_path).map_err(|e| e.to_string())?;
    std::io::copy(&mut db_file, &mut zip).map_err(|e| e.to_string())?;
    let files_dir = app_dir.join("files");
    if files_dir.exists() {
        for entry in WalkDir::new(&files_dir).into_iter().filter_map(Result::ok).filter(|e| e.file_type().is_file()) {
            let rel = entry.path().strip_prefix(&app_dir).map_err(|e| e.to_string())?;
            zip.start_file(rel.to_string_lossy().replace('\\', "/"), opt).map_err(|e| e.to_string())?;
            let mut f = File::open(entry.path()).map_err(|e| e.to_string())?;
            std::io::copy(&mut f, &mut zip).map_err(|e| e.to_string())?;
        }
    }
    let cursor = zip.finish().map_err(|e| e.to_string())?;
    Ok(cursor.into_inner())
}

fn import_zip_bytes(app: &AppHandle, bytes: &[u8]) -> Result<(), String> {
    let app_dir = db::app_data_dir(app)?;
    let cursor = Cursor::new(bytes.to_vec());
    let mut zip = ZipArchive::new(cursor).map_err(|e| format!("read backup failed: {e}"))?;
    for i in 0..zip.len() {
        let mut item = zip.by_index(i).map_err(|e| e.to_string())?;
        let name = item.name().to_string();
        if !(name == "manifest.json" || name == "app.sqlite3" || name.starts_with("files/")) { continue; }
        if name.contains("..") || name.starts_with('/') || name.starts_with('\\') { continue; }
        let out = app_dir.join(&name);
        if name.ends_with('/') { fs::create_dir_all(out).map_err(|e| e.to_string())?; continue; }
        if let Some(parent) = out.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        let mut out_file = File::create(out).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        item.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        out_file.write_all(&buf).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn encrypt_bytes(plain: &[u8], password: &[u8]) -> Result<Vec<u8>, String> {
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce_bytes);
    let key = derive_key(password, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher.encrypt(nonce, plain).map_err(|_| "加密失败".to_string())?;
    let mut out = Vec::with_capacity(ENC_MAGIC.len() + salt.len() + nonce_bytes.len() + ciphertext.len());
    out.extend_from_slice(ENC_MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

fn decrypt_bytes(encrypted: &[u8], password: &[u8]) -> Result<Vec<u8>, String> {
    if encrypted.len() < ENC_MAGIC.len() + 16 + 12 || &encrypted[..ENC_MAGIC.len()] != ENC_MAGIC {
        return Err("不是个体管家加密备份文件。".to_string());
    }
    let salt_start = ENC_MAGIC.len();
    let nonce_start = salt_start + 16;
    let cipher_start = nonce_start + 12;
    let salt = &encrypted[salt_start..nonce_start];
    let nonce_bytes = &encrypted[nonce_start..cipher_start];
    let ciphertext = &encrypted[cipher_start..];
    let key = derive_key(password, salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(nonce_bytes);
    cipher.decrypt(nonce, ciphertext).map_err(|_| "解密失败：密码错误或文件损坏。".to_string())
}

fn derive_key(password: &[u8], salt: &[u8]) -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    Argon2::default().hash_password_into(password, salt, &mut key).map_err(|e| e.to_string())?;
    Ok(key)
}
