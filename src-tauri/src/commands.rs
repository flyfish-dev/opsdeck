use crate::{db, models::*};
use chrono::Utc;
use rusqlite::params;
use tauri::AppHandle;


#[tauri::command]
pub fn get_profile(app: AppHandle) -> Result<BusinessProfile, String> {
    let conn = db::connect(&app)?;
    conn.execute("INSERT OR IGNORE INTO profiles(id) VALUES('main')", []).map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT id,name,credit_code,operator_name,phone,address,register_date,taxpayer_type,tax_period,tax_office,bank_name,bank_account_no FROM profiles WHERE id='main'",
        [],
        |r| Ok(BusinessProfile {
            id: r.get(0)?,
            name: r.get(1)?,
            credit_code: r.get(2)?,
            operator_name: r.get(3)?,
            phone: r.get(4)?,
            address: r.get(5)?,
            register_date: r.get(6)?,
            taxpayer_type: r.get(7)?,
            tax_period: r.get(8)?,
            tax_office: r.get(9)?,
            bank_name: r.get(10)?,
            bank_account_no: r.get(11)?,
        })
    ).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_profile(app: AppHandle, draft: BusinessProfileDraft) -> Result<bool, String> {
    let conn = db::connect(&app)?;
    conn.execute(
        "INSERT INTO profiles(id,name,credit_code,operator_name,phone,address,register_date,taxpayer_type,tax_period,tax_office,bank_name,bank_account_no,created_at,updated_at)
         VALUES('main',?1,?2,?3,?4,?5,?6,COALESCE(?7,'small_scale'),COALESCE(?8,'quarterly'),?9,?10,?11,datetime('now'),datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, credit_code=excluded.credit_code, operator_name=excluded.operator_name, phone=excluded.phone,
           address=excluded.address, register_date=excluded.register_date, taxpayer_type=excluded.taxpayer_type, tax_period=excluded.tax_period,
           tax_office=excluded.tax_office, bank_name=excluded.bank_name, bank_account_no=excluded.bank_account_no, updated_at=datetime('now')",
        params![
            draft.name,
            draft.credit_code,
            draft.operator_name,
            draft.phone,
            draft.address,
            draft.register_date,
            draft.taxpayer_type,
            draft.tax_period,
            draft.tax_office,
            draft.bank_name,
            draft.bank_account_no
        ],
    ).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO audit_log(id,action,entity_type,entity_id,detail_json,created_at) VALUES(lower(hex(randomblob(16))),'profile.save','profile','main','{}',datetime('now'))",
        []
    ).map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn get_dashboard(app: AppHandle) -> Result<DashboardSummary, String> {
    let conn = db::connect(&app)?;
    let month = Utc::now().format("%Y-%m").to_string();
    let todo_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM tasks WHERE status <> 'done'", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let monthly_income: f64 = conn
        .query_row(
            "SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND substr(txn_date,1,7)=?1",
            params![month.clone()],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let monthly_expense: f64 = conn
        .query_row(
            "SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='expense' AND substr(txn_date,1,7)=?1",
            params![month],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let open_contracts: i64 = conn
        .query_row("SELECT COUNT(*) FROM contracts WHERE status NOT IN ('paid','closed')", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let pending_invoices: i64 = conn
        .query_row("SELECT COUNT(*) FROM invoices WHERE verify_status='unverified' OR contract_id IS NULL", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let unmatched_transactions: i64 = conn
        .query_row("SELECT COUNT(*) FROM transactions WHERE COALESCE(match_status,'unmatched') <> 'matched'", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let pending_ocr_drafts: i64 = conn
        .query_row("SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;

    Ok(DashboardSummary {
        due_tasks: query_tasks(&conn, Some(6))?,
        todo_count,
        monthly_income,
        monthly_expense,
        open_contracts,
        pending_invoices,
        unmatched_transactions,
        pending_ocr_drafts,
    })
}

#[tauri::command]
pub fn list_tasks(app: AppHandle) -> Result<Vec<Task>, String> {
    query_tasks(&db::connect(&app)?, None)
}

fn query_tasks(conn: &rusqlite::Connection, limit: Option<i64>) -> Result<Vec<Task>, String> {
    let sql = if limit.is_some() {
        "SELECT id,title,module,due_date,status,priority,notes,legal_basis,source_url FROM tasks \
         WHERE status <> 'done' \
         ORDER BY CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, due_date IS NULL, due_date \
         LIMIT ?1"
            .to_string()
    } else {
        "SELECT id,title,module,due_date,status,priority,notes,legal_basis,source_url FROM tasks \
         ORDER BY status='done', CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, due_date IS NULL, due_date, created_at"
            .to_string()
    };
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let map = |r: &rusqlite::Row<'_>| {
        Ok(Task {
            id: r.get(0)?,
            title: r.get(1)?,
            module: r.get(2)?,
            due_date: r.get(3)?,
            status: r.get(4)?,
            priority: r.get(5)?,
            notes: r.get(6)?,
            legal_basis: r.get(7)?,
            source_url: r.get(8)?,
        })
    };
    let rows = if let Some(n) = limit {
        stmt.query_map(params![n], map)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        stmt.query_map([], map)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    Ok(rows)
}


#[tauri::command]
pub fn complete_task(app: AppHandle, id: String) -> Result<bool, String> {
    db::connect(&app)?
        .execute(
            "UPDATE tasks SET status='done',updated_at=datetime('now') WHERE id=?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn list_transactions(app: AppHandle) -> Result<Vec<TransactionRow>, String> {
    let conn = db::connect(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT id,txn_date,type,category,amount,account_id,counterparty,contract_id,invoice_id,description,attachment_id,match_status \
             FROM transactions ORDER BY txn_date DESC,created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(TransactionRow {
            id: r.get(0)?,
            txn_date: r.get(1)?,
            r#type: r.get(2)?,
            category: r.get(3)?,
            amount: r.get(4)?,
            account_id: r.get(5)?,
            counterparty: r.get(6)?,
            contract_id: r.get(7)?,
            invoice_id: r.get(8)?,
            description: r.get(9)?,
            attachment_id: r.get(10)?,
            match_status: r.get(11)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[tauri::command]
pub fn add_transaction(app: AppHandle, draft: TransactionDraft) -> Result<bool, String> {
    db::connect(&app)?
        .execute(
            "INSERT INTO transactions(id,txn_date,type,category,amount,account_id,counterparty,contract_id,invoice_id,description,attachment_id,match_status,created_at,updated_at) \
             VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,COALESCE(?11,'unmatched'),datetime('now'),datetime('now'))",
            params![
                draft.txn_date,
                draft.r#type,
                draft.category,
                draft.amount,
                draft.account_id,
                draft.counterparty,
                draft.contract_id,
                draft.invoice_id,
                draft.description,
                draft.attachment_id,
                draft.match_status
            ],
        )
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn list_contracts(app: AppHandle) -> Result<Vec<ContractRow>, String> {
    let conn = db::connect(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT id,customer_name,title,contract_no,amount,status,sign_date,receivable_due_date,notes,file_id \
             FROM contracts ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(ContractRow {
            id: r.get(0)?,
            customer_name: r.get(1)?,
            title: r.get(2)?,
            contract_no: r.get(3)?,
            amount: r.get(4)?,
            status: r.get(5)?,
            sign_date: r.get(6)?,
            receivable_due_date: r.get(7)?,
            notes: r.get(8)?,
            file_id: r.get(9)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[tauri::command]
pub fn save_contract(app: AppHandle, draft: ContractDraft) -> Result<bool, String> {
    db::connect(&app)?
        .execute(
            "INSERT INTO contracts(id,customer_name,title,contract_no,amount,status,sign_date,receivable_due_date,notes,file_id,created_at,updated_at) \
             VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7,?8,?9,datetime('now'),datetime('now'))",
            params![
                draft.customer_name,
                draft.title,
                draft.contract_no,
                draft.amount,
                draft.status,
                draft.sign_date,
                draft.receivable_due_date,
                draft.notes,
                draft.file_id
            ],
        )
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn list_invoices(app: AppHandle) -> Result<Vec<InvoiceRow>, String> {
    let conn = db::connect(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT id,direction,invoice_type,invoice_no,invoice_code,invoice_date,buyer_name,buyer_tax_no,seller_name,seller_tax_no,amount_excl_tax,total_amount,tax_amount,status,verify_status,contract_id,file_id,ocr_text \
             FROM invoices ORDER BY invoice_date DESC,created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(InvoiceRow {
            id: r.get(0)?,
            direction: r.get(1)?,
            invoice_type: r.get(2)?,
            invoice_no: r.get(3)?,
            invoice_code: r.get(4)?,
            invoice_date: r.get(5)?,
            buyer_name: r.get(6)?,
            buyer_tax_no: r.get(7)?,
            seller_name: r.get(8)?,
            seller_tax_no: r.get(9)?,
            amount_excl_tax: r.get(10)?,
            total_amount: r.get(11)?,
            tax_amount: r.get(12)?,
            status: r.get(13)?,
            verify_status: r.get(14)?,
            contract_id: r.get(15)?,
            file_id: r.get(16)?,
            ocr_text: r.get(17)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[tauri::command]
pub fn save_invoice(app: AppHandle, draft: InvoiceDraft) -> Result<bool, String> {
    insert_invoice(&db::connect(&app)?, draft)
}

pub fn insert_invoice(conn: &rusqlite::Connection, draft: InvoiceDraft) -> Result<bool, String> {
    conn.execute(
        "INSERT INTO invoices(id,direction,invoice_type,invoice_no,invoice_code,invoice_date,buyer_name,buyer_tax_no,seller_name,seller_tax_no,amount_excl_tax,total_amount,tax_amount,status,verify_status,contract_id,file_id,ocr_text,created_at,updated_at) \
         VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,datetime('now'),datetime('now'))",
        params![
            draft.direction,
            draft.invoice_type,
            draft.invoice_no,
            draft.invoice_code,
            draft.invoice_date,
            draft.buyer_name,
            draft.buyer_tax_no,
            draft.seller_name,
            draft.seller_tax_no,
            draft.amount_excl_tax,
            draft.total_amount,
            draft.tax_amount,
            draft.status,
            draft.verify_status,
            draft.contract_id,
            draft.file_id,
            draft.ocr_text
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}
