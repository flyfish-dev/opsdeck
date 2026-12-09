use crate::{commands, db, models::*};
use chrono::{Datelike, Utc};
use encoding_rs::{GBK, UTF_8};
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use uuid::Uuid;
use zip::ZipArchive;

#[derive(Debug, Default)]
struct ParsedInvoice {
    invoice_type: Option<String>,
    invoice_no: Option<String>,
    invoice_code: Option<String>,
    invoice_date: Option<String>,
    buyer_name: Option<String>,
    buyer_tax_no: Option<String>,
    seller_name: Option<String>,
    seller_tax_no: Option<String>,
    amount_excl_tax: Option<f64>,
    tax_amount: Option<f64>,
    total_amount: Option<f64>,
    confidence: f64,
}

#[tauri::command]
pub fn upload_attachment(
    app: AppHandle,
    source_path: String,
    document_type: String,
    linked_entity_type: Option<String>,
    linked_entity_id: Option<String>,
) -> Result<UploadAttachmentResult, String> {
    let source = PathBuf::from(&source_path);
    if !source.exists() || !source.is_file() {
        return Err("文件不存在或不是普通文件。".to_string());
    }

    let app_dir = db::app_data_dir(&app)?;
    let mut bytes = Vec::new();
    File::open(&source)
        .map_err(|e| format!("打开文件失败：{e}"))?
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let sha = format!("{:x}", hasher.finalize());
    let ext = source
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_lowercase();
    let original_name = source
        .file_name()
        .and_then(|x| x.to_str())
        .unwrap_or("attachment")
        .to_string();
    let subdir = sha.get(0..2).unwrap_or("00").to_string();
    let stored_name = if ext.is_empty() { sha.clone() } else { format!("{sha}.{ext}") };
    let storage_rel = PathBuf::from("files").join(subdir).join(stored_name);
    let target = app_dir.join(&storage_rel);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if !target.exists() {
        fs::write(&target, &bytes).map_err(|e| format!("写入附件库失败：{e}"))?;
    }

    let conn = db::connect(&app)?;
    let existing_id: Option<String> = conn
        .query_row("SELECT id FROM files WHERE sha256=?1", params![sha.clone()], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let id = existing_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let mime_type = mime_from_ext(&ext).map(|s| s.to_string());
    let storage_str = storage_rel.to_string_lossy().replace('\\', "/");
    let parsed_text = if document_type.starts_with("invoice_") || ext == "xml" || ext == "ofd" {
        extract_text_from_file(&target, &ext).ok()
    } else {
        None
    };

    conn.execute(
        "INSERT INTO files(id,sha256,original_name,mime_type,size_bytes,storage_path,document_type,extension,linked_entity_type,linked_entity_id,parsed_text,status,created_at,updated_at) \
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'active',datetime('now'),datetime('now')) \
         ON CONFLICT(sha256) DO UPDATE SET document_type=excluded.document_type, linked_entity_type=excluded.linked_entity_type, linked_entity_id=excluded.linked_entity_id, parsed_text=COALESCE(excluded.parsed_text, files.parsed_text), updated_at=datetime('now')",
        params![
            id,
            sha,
            original_name,
            mime_type,
            bytes.len() as i64,
            storage_str,
            document_type,
            if ext.is_empty() { None::<String> } else { Some(ext.clone()) },
            linked_entity_type,
            linked_entity_id,
            parsed_text
        ],
    )
    .map_err(|e| e.to_string())?;

    let file = get_attachment(&conn, &id)?;
    let ocr_draft = if file.document_type.starts_with("invoice_") {
        Some(create_invoice_ocr_draft_inner(&app, &file.id)?)
    } else {
        None
    };
    Ok(UploadAttachmentResult { file, ocr_draft })
}

#[tauri::command]
pub fn list_attachments(app: AppHandle, document_type: Option<String>) -> Result<Vec<FileAttachment>, String> {
    let conn = db::connect(&app)?;
    let sql_all = "SELECT id,original_name,mime_type,size_bytes,storage_path,document_type,extension,linked_entity_type,linked_entity_id,status,created_at FROM files ORDER BY created_at DESC";
    let sql_by_type = "SELECT id,original_name,mime_type,size_bytes,storage_path,document_type,extension,linked_entity_type,linked_entity_id,status,created_at FROM files WHERE document_type=?1 ORDER BY created_at DESC";
    let mut rows = Vec::new();
    if let Some(dt) = document_type.filter(|x| !x.trim().is_empty()) {
        let mut stmt = conn.prepare(sql_by_type).map_err(|e| e.to_string())?;
        for item in stmt.query_map(params![dt], row_to_attachment).map_err(|e| e.to_string())? {
            rows.push(item.map_err(|e| e.to_string())?);
        }
    } else {
        let mut stmt = conn.prepare(sql_all).map_err(|e| e.to_string())?;
        for item in stmt.query_map([], row_to_attachment).map_err(|e| e.to_string())? {
            rows.push(item.map_err(|e| e.to_string())?);
        }
    }
    Ok(rows)
}

#[tauri::command]
pub fn create_invoice_ocr_draft(app: AppHandle, file_id: String) -> Result<InvoiceOcrDraft, String> {
    create_invoice_ocr_draft_inner(&app, &file_id)
}

fn create_invoice_ocr_draft_inner(app: &AppHandle, file_id: &str) -> Result<InvoiceOcrDraft, String> {
    let conn = db::connect(app)?;
    let (original_name, storage_path, ext, existing_text): (String, String, Option<String>, Option<String>) = conn
        .query_row(
            "SELECT original_name,storage_path,extension,parsed_text FROM files WHERE id=?1",
            params![file_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|e| e.to_string())?;
    let actual = db::app_data_dir(app)?.join(&storage_path);
    let raw_text = existing_text.unwrap_or_else(|| {
        extract_text_from_file(&actual, ext.as_deref().unwrap_or(""))
            .unwrap_or_else(|e| format!("自动读取失败：{e}"))
    });
    let parsed = extract_invoice_fields(&raw_text, ext.as_deref().unwrap_or(""));
    let parsed_json = json!({
        "invoiceType": parsed.invoice_type,
        "invoiceNo": parsed.invoice_no,
        "invoiceCode": parsed.invoice_code,
        "invoiceDate": parsed.invoice_date,
        "buyerName": parsed.buyer_name,
        "buyerTaxNo": parsed.buyer_tax_no,
        "sellerName": parsed.seller_name,
        "sellerTaxNo": parsed.seller_tax_no,
        "amountExclTax": parsed.amount_excl_tax,
        "taxAmount": parsed.tax_amount,
        "totalAmount": parsed.total_amount
    })
    .to_string();
    let draft_id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO invoice_ocr_drafts(id,file_id,status,parsed_json,raw_text,confidence,created_at,updated_at) VALUES(?1,?2,'pending_review',?3,?4,?5,datetime('now'),datetime('now'))",
        params![draft_id, file_id, parsed_json, limit_text(&raw_text, 60_000), parsed.confidence],
    )
    .map_err(|e| e.to_string())?;
    conn.execute("UPDATE files SET status='ocr_pending', parsed_text=?1, updated_at=datetime('now') WHERE id=?2", params![limit_text(&raw_text, 80_000), file_id]).map_err(|e| e.to_string())?;
    get_ocr_draft(&conn, &draft_id, Some(original_name))
}

#[tauri::command]
pub fn list_invoice_ocr_drafts(app: AppHandle) -> Result<Vec<InvoiceOcrDraft>, String> {
    let conn = db::connect(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT d.id,d.file_id,f.original_name,d.status,d.parsed_json,d.raw_text,d.confidence,d.created_at \
             FROM invoice_ocr_drafts d JOIN files f ON f.id=d.file_id \
             WHERE d.status IN ('pending','pending_review') ORDER BY d.created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        let parsed_json: String = r.get(4)?;
        let v: Value = serde_json::from_str(&parsed_json).unwrap_or(Value::Null);
        Ok(InvoiceOcrDraft {
            id: r.get(0)?,
            file_id: r.get(1)?,
            original_name: r.get(2)?,
            status: r.get(3)?,
            invoice_type: json_str(&v, "invoiceType"),
            invoice_no: json_str(&v, "invoiceNo"),
            invoice_code: json_str(&v, "invoiceCode"),
            invoice_date: json_str(&v, "invoiceDate"),
            buyer_name: json_str(&v, "buyerName"),
            buyer_tax_no: json_str(&v, "buyerTaxNo"),
            seller_name: json_str(&v, "sellerName"),
            seller_tax_no: json_str(&v, "sellerTaxNo"),
            amount_excl_tax: json_f64(&v, "amountExclTax"),
            tax_amount: json_f64(&v, "taxAmount"),
            total_amount: json_f64(&v, "totalAmount"),
            confidence: r.get(6)?,
            raw_text: r.get(5)?,
            created_at: r.get(7)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[tauri::command]
pub fn confirm_invoice_ocr_draft(app: AppHandle, ocr_draft_id: String, invoice: InvoiceDraft) -> Result<bool, String> {
    let conn = db::connect(&app)?;
    commands::insert_invoice(&conn, invoice)?;
    conn.execute(
        "UPDATE invoice_ocr_drafts SET status='confirmed',updated_at=datetime('now') WHERE id=?1",
        params![ocr_draft_id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE files SET status='active',updated_at=datetime('now') WHERE id IN (SELECT file_id FROM invoice_ocr_drafts WHERE id=?1)",
        params![ocr_draft_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

fn get_attachment(conn: &rusqlite::Connection, id: &str) -> Result<FileAttachment, String> {
    conn.query_row(
        "SELECT id,original_name,mime_type,size_bytes,storage_path,document_type,extension,linked_entity_type,linked_entity_id,status,created_at FROM files WHERE id=?1",
        params![id],
        row_to_attachment,
    )
    .map_err(|e| e.to_string())
}

fn row_to_attachment(r: &rusqlite::Row<'_>) -> rusqlite::Result<FileAttachment> {
    Ok(FileAttachment {
        id: r.get(0)?,
        original_name: r.get(1)?,
        mime_type: r.get(2)?,
        size_bytes: r.get(3)?,
        storage_path: r.get(4)?,
        document_type: r.get(5)?,
        extension: r.get(6)?,
        linked_entity_type: r.get(7)?,
        linked_entity_id: r.get(8)?,
        status: r.get(9)?,
        created_at: r.get(10)?,
    })
}

fn get_ocr_draft(conn: &rusqlite::Connection, id: &str, fallback_name: Option<String>) -> Result<InvoiceOcrDraft, String> {
    conn.query_row(
        "SELECT d.id,d.file_id,f.original_name,d.status,d.parsed_json,d.raw_text,d.confidence,d.created_at FROM invoice_ocr_drafts d LEFT JOIN files f ON f.id=d.file_id WHERE d.id=?1",
        params![id],
        |r| {
            let parsed_json: String = r.get(4)?;
            let v: Value = serde_json::from_str(&parsed_json).unwrap_or(Value::Null);
            Ok(InvoiceOcrDraft {
                id: r.get(0)?,
                file_id: r.get(1)?,
                original_name: r.get::<_, Option<String>>(2)?.or_else(|| fallback_name.clone()),
                status: r.get(3)?,
                invoice_type: json_str(&v, "invoiceType"),
                invoice_no: json_str(&v, "invoiceNo"),
                invoice_code: json_str(&v, "invoiceCode"),
                invoice_date: json_str(&v, "invoiceDate"),
                buyer_name: json_str(&v, "buyerName"),
                buyer_tax_no: json_str(&v, "buyerTaxNo"),
                seller_name: json_str(&v, "sellerName"),
                seller_tax_no: json_str(&v, "sellerTaxNo"),
                amount_excl_tax: json_f64(&v, "amountExclTax"),
                tax_amount: json_f64(&v, "taxAmount"),
                total_amount: json_f64(&v, "totalAmount"),
                confidence: r.get(6)?,
                raw_text: r.get(5)?,
                created_at: r.get(7)?,
            })
        },
    )
    .map_err(|e| e.to_string())
}

fn extract_text_from_file(path: &Path, ext: &str) -> Result<String, String> {
    match ext.to_ascii_lowercase().as_str() {
        "pdf" => pdf_extract::extract_text(path).map_err(|e| format!("PDF 文本提取失败：{e}")),
        "ofd" => extract_ofd_text(path),
        "xml" => decode_text_file(path).map(|s| strip_xml_tags(&s)),
        "txt" | "csv" => decode_text_file(path),
        _ => decode_text_file(path).or_else(|_| Ok(String::new())),
    }
}

fn decode_text_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let (utf, _, had_errors) = UTF_8.decode(&bytes);
    if !had_errors {
        return Ok(utf.to_string());
    }
    let (gbk, _, _) = GBK.decode(&bytes);
    Ok(gbk.to_string())
}

fn extract_ofd_text(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut zip = ZipArchive::new(file).map_err(|e| format!("OFD 读取失败：{e}"))?;
    let mut out = String::new();
    for i in 0..zip.len() {
        let mut item = zip.by_index(i).map_err(|e| e.to_string())?;
        if !item.name().to_lowercase().ends_with(".xml") {
            continue;
        }
        let mut bytes = Vec::new();
        item.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        let (text, _, _) = UTF_8.decode(&bytes);
        out.push_str(&strip_xml_tags(&text));
        out.push('\n');
    }
    Ok(out)
}

fn strip_xml_tags(s: &str) -> String {
    let re = Regex::new(r"<[^>]+>").unwrap();
    re.replace_all(s, " ").to_string().replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
}

fn extract_invoice_fields(raw_text: &str, ext: &str) -> ParsedInvoice {
    let text = raw_text.replace('\r', "\n").replace('\t', " ");
    let mut p = ParsedInvoice::default();
    p.invoice_type = if ext.eq_ignore_ascii_case("ofd") {
        Some("电子发票(OFD)".to_string())
    } else if ext.eq_ignore_ascii_case("xml") {
        Some("电子发票(XML)".to_string())
    } else if text.contains("数电") || text.contains("电子发票") {
        Some("电子发票".to_string())
    } else {
        Some("发票".to_string())
    };
    p.invoice_no = first_capture(&text, &[r"发票号码[:：\s]*([A-Za-z0-9]{6,30})", r"号码[:：\s]*([A-Za-z0-9]{6,30})", r"Invoice\s*No\.?[:：\s]*([A-Za-z0-9]{6,30})"]);
    p.invoice_code = first_capture(&text, &[r"发票代码[:：\s]*([A-Za-z0-9]{8,20})", r"代码[:：\s]*([A-Za-z0-9]{8,20})"]);
    p.invoice_date = first_capture(&text, &[r"开票日期[:：\s]*([0-9]{4}[-年/.][0-9]{1,2}[-月/.][0-9]{1,2})", r"([0-9]{4}[-年/.][0-9]{1,2}[-月/.][0-9]{1,2})"])
        .map(|d| normalize_date(&d));
    p.buyer_name = capture_after_label(&text, &["购买方名称", "购方名称", "购买方", "买方名称"]);
    p.seller_name = capture_after_label(&text, &["销售方名称", "销方名称", "销售方", "卖方名称"]);
    p.buyer_tax_no = first_capture(&text, &[r"购买方.*?(?:纳税人识别号|税号)[:：\s]*([0-9A-Z]{12,24})", r"购方.*?(?:纳税人识别号|税号)[:：\s]*([0-9A-Z]{12,24})"]);
    p.seller_tax_no = first_capture(&text, &[r"销售方.*?(?:纳税人识别号|税号)[:：\s]*([0-9A-Z]{12,24})", r"销方.*?(?:纳税人识别号|税号)[:：\s]*([0-9A-Z]{12,24})"]);
    p.total_amount = amount_after_keywords(&text, &["价税合计", "小写", "总金额", "合计金额"]);
    p.tax_amount = amount_after_keywords(&text, &["税额", "税 金", "合计税额"]);
    p.amount_excl_tax = amount_after_keywords(&text, &["金额", "不含税", "合计"]);
    if p.total_amount.is_none() {
        p.total_amount = best_amount_candidate(&text);
    }
    let filled = [
        p.invoice_type.is_some(), p.invoice_no.is_some(), p.invoice_date.is_some(), p.buyer_name.is_some(),
        p.seller_name.is_some(), p.amount_excl_tax.is_some(), p.tax_amount.is_some(), p.total_amount.is_some(),
    ]
    .iter()
    .filter(|x| **x)
    .count() as f64;
    p.confidence = (filled / 8.0).min(0.92);
    p
}

fn first_capture(text: &str, patterns: &[&str]) -> Option<String> {
    for pat in patterns {
        if let Ok(re) = Regex::new(pat) {
            if let Some(cap) = re.captures(text) {
                if let Some(m) = cap.get(1) {
                    let v = m.as_str().trim().trim_matches('￥').trim_matches('¥').to_string();
                    if !v.is_empty() {
                        return Some(v);
                    }
                }
            }
        }
    }
    None
}

fn capture_after_label(text: &str, labels: &[&str]) -> Option<String> {
    for label in labels {
        let pat = format!(r"{}[:：\s]*([^\n\r]{{2,60}})", regex::escape(label));
        if let Ok(re) = Regex::new(&pat) {
            if let Some(cap) = re.captures(text) {
                let mut v = cap.get(1)?.as_str().trim().to_string();
                v = v.split_whitespace().take(4).collect::<Vec<_>>().join(" ");
                if !v.is_empty() && !v.contains("纳税人") {
                    return Some(v);
                }
            }
        }
    }
    None
}

fn amount_after_keywords(text: &str, keys: &[&str]) -> Option<f64> {
    for key in keys {
        let pat = format!(r"{}[^0-9￥¥-]{{0,60}}[￥¥]?\s*(-?[0-9]+(?:\.[0-9]{{1,2}})?)", regex::escape(key));
        if let Ok(re) = Regex::new(&pat) {
            if let Some(cap) = re.captures(text) {
                if let Some(v) = cap.get(1).and_then(|m| m.as_str().parse::<f64>().ok()) {
                    if v.abs() < 100_000_000.0 { return Some(v.abs()); }
                }
            }
        }
    }
    None
}

fn best_amount_candidate(text: &str) -> Option<f64> {
    let re = Regex::new(r"[￥¥]?\s*([0-9]{1,8}\.[0-9]{2})").unwrap();
    let mut values = Vec::new();
    for cap in re.captures_iter(text) {
        if let Some(v) = cap.get(1).and_then(|m| m.as_str().parse::<f64>().ok()) {
            if v > 0.0 && v < 100_000_000.0 { values.push(v); }
        }
    }
    values.into_iter().max_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
}

fn normalize_date(input: &str) -> String {
    let parts = input
        .replace('年', "-")
        .replace('月', "-")
        .replace('日', "")
        .replace('/', "-")
        .replace('.', "-");
    let p: Vec<_> = parts.split('-').filter(|x| !x.is_empty()).collect();
    if p.len() >= 3 {
        let y = p[0].parse::<i32>().unwrap_or_else(|_| Utc::now().date_naive().year());
        let m = p[1].parse::<u32>().unwrap_or(1);
        let d = p[2].parse::<u32>().unwrap_or(1);
        format!("{y:04}-{m:02}-{d:02}")
    } else {
        input.to_string()
    }
}

fn limit_text(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn json_str(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).filter(|s| !s.trim().is_empty()).map(|s| s.to_string())
}

fn json_f64(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(|x| x.as_f64())
}

fn mime_from_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "pdf" => Some("application/pdf"),
        "ofd" => Some("application/ofd"),
        "xml" => Some("application/xml"),
        "csv" => Some("text/csv"),
        "xls" => Some("application/vnd.ms-excel"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        _ => None,
    }
}
