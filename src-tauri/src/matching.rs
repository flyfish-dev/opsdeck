use crate::{db, models::MatchSuggestionRow};
use chrono::NaiveDate;
use rusqlite::params;
use tauri::AppHandle;
use uuid::Uuid;

#[derive(Clone, Debug)]
struct TxnLite {
    id: String,
    txn_date: String,
    txn_type: String,
    amount: f64,
    counterparty: Option<String>,
    description: Option<String>,
}

#[derive(Clone, Debug)]
struct InvoiceLite {
    id: String,
    direction: String,
    invoice_date: String,
    total_amount: f64,
    buyer_name: Option<String>,
    seller_name: Option<String>,
    contract_id: Option<String>,
}

#[derive(Clone, Debug)]
struct ContractLite {
    id: String,
    customer_name: String,
    title: String,
    amount: f64,
    sign_date: Option<String>,
    receivable_due_date: Option<String>,
    status: String,
}

#[tauri::command]
pub fn run_auto_match(app: AppHandle) -> Result<Vec<MatchSuggestionRow>, String> {
    run_auto_match_internal(&app)
}

pub fn run_auto_match_internal(app: &AppHandle) -> Result<Vec<MatchSuggestionRow>, String> {
    let conn = db::connect(app)?;
    conn.execute("DELETE FROM auto_match_suggestions", [])
        .map_err(|e| e.to_string())?;

    let transactions = load_transactions(&conn)?;
    let invoices = load_invoices(&conn)?;
    let contracts = load_contracts(&conn)?;
    let mut suggestions = Vec::new();

    for txn in transactions.iter() {
        if let Some((invoice, score, reason)) = best_invoice_match(txn, &invoices) {
            let applied = score >= 0.86;
            let id = insert_suggestion(
                &conn,
                "transaction_invoice",
                Some(&txn.id),
                Some(&invoice.id),
                invoice.contract_id.as_deref(),
                score,
                &reason,
                applied,
            )?;
            if applied {
                conn.execute(
                    "UPDATE transactions SET invoice_id=?1, contract_id=COALESCE(contract_id,?2), match_status='matched', updated_at=datetime('now') WHERE id=?3",
                    params![&invoice.id, invoice.contract_id.as_deref(), &txn.id],
                )
                .map_err(|e| e.to_string())?;
            }
            suggestions.push(MatchSuggestionRow {
                id,
                match_type: "transaction_invoice".to_string(),
                transaction_id: Some(txn.id.clone()),
                invoice_id: Some(invoice.id.clone()),
                contract_id: invoice.contract_id.clone(),
                score,
                reason: Some(reason),
                applied,
            });
        }

        if let Some((contract, score, reason)) = best_contract_match(txn, &contracts) {
            let applied = score >= 0.86;
            let id = insert_suggestion(
                &conn,
                "transaction_contract",
                Some(&txn.id),
                None,
                Some(&contract.id),
                score,
                &reason,
                applied,
            )?;
            if applied {
                conn.execute(
                    "UPDATE transactions SET contract_id=?1, match_status='matched', updated_at=datetime('now') WHERE id=?2",
                    params![&contract.id, &txn.id],
                )
                .map_err(|e| e.to_string())?;
                if txn.txn_type == "income" {
                    conn.execute(
                        "UPDATE contracts SET status=CASE WHEN status IN ('draft','signed','in_progress','accepted') THEN 'paid' ELSE status END, updated_at=datetime('now') WHERE id=?1",
                        params![&contract.id],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
            suggestions.push(MatchSuggestionRow {
                id,
                match_type: "transaction_contract".to_string(),
                transaction_id: Some(txn.id.clone()),
                invoice_id: None,
                contract_id: Some(contract.id.clone()),
                score,
                reason: Some(reason),
                applied,
            });
        }
    }

    Ok(suggestions)
}

#[tauri::command]
pub fn list_match_suggestions(app: AppHandle) -> Result<Vec<MatchSuggestionRow>, String> {
    let conn = db::connect(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT id,match_type,transaction_id,invoice_id,contract_id,score,reason,applied \
             FROM auto_match_suggestions ORDER BY applied DESC, score DESC, created_at DESC LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        let applied: i64 = r.get(7)?;
        Ok(MatchSuggestionRow {
            id: r.get(0)?,
            match_type: r.get(1)?,
            transaction_id: r.get(2)?,
            invoice_id: r.get(3)?,
            contract_id: r.get(4)?,
            score: r.get(5)?,
            reason: r.get(6)?,
            applied: applied != 0,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn load_transactions(conn: &rusqlite::Connection) -> Result<Vec<TxnLite>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id,txn_date,type,amount,counterparty,description FROM transactions \
             WHERE COALESCE(match_status,'unmatched') <> 'matched' OR invoice_id IS NULL OR contract_id IS NULL \
             ORDER BY txn_date DESC, created_at DESC LIMIT 1000",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(TxnLite {
            id: r.get(0)?,
            txn_date: r.get(1)?,
            txn_type: r.get(2)?,
            amount: r.get(3)?,
            counterparty: r.get(4)?,
            description: r.get(5)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn load_invoices(conn: &rusqlite::Connection) -> Result<Vec<InvoiceLite>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id,direction,invoice_date,total_amount,buyer_name,seller_name,contract_id \
             FROM invoices WHERE status NOT IN ('voided','red') ORDER BY invoice_date DESC LIMIT 2000",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(InvoiceLite {
            id: r.get(0)?,
            direction: r.get(1)?,
            invoice_date: r.get(2)?,
            total_amount: r.get(3)?,
            buyer_name: r.get(4)?,
            seller_name: r.get(5)?,
            contract_id: r.get(6)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn load_contracts(conn: &rusqlite::Connection) -> Result<Vec<ContractLite>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id,customer_name,title,amount,sign_date,receivable_due_date,status \
             FROM contracts WHERE status NOT IN ('closed') ORDER BY created_at DESC LIMIT 2000",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(ContractLite {
            id: r.get(0)?,
            customer_name: r.get(1)?,
            title: r.get(2)?,
            amount: r.get(3)?,
            sign_date: r.get(4)?,
            receivable_due_date: r.get(5)?,
            status: r.get(6)?,
        })
    })
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn best_invoice_match<'a>(txn: &TxnLite, invoices: &'a [InvoiceLite]) -> Option<(&'a InvoiceLite, f64, String)> {
    let wanted_direction = if txn.txn_type == "income" { "sales" } else if txn.txn_type == "expense" { "purchase" } else { "" };
    let mut best: Option<(&InvoiceLite, f64, String)> = None;
    for inv in invoices.iter() {
        if !wanted_direction.is_empty() && inv.direction != wanted_direction {
            continue;
        }
        let amount = amount_score(txn.amount, inv.total_amount);
        let date = date_nearness(&txn.txn_date, &inv.invoice_date);
        let name = text_overlap_score(
            txn.counterparty.as_deref().unwrap_or(""),
            &[inv.buyer_name.as_deref().unwrap_or(""), inv.seller_name.as_deref().unwrap_or("")],
        );
        let keyword = keyword_score(
            txn.description.as_deref().unwrap_or(""),
            &["发票", "票款", "服务费", "软件", "开发", "技术服务", "咨询", "验收", "合同"],
        );
        let direction_bonus = if wanted_direction.is_empty() { 0.0 } else { 0.03 };
        let mut score = amount + date + name + keyword + direction_bonus;
        score = score.min(0.99);
        if score >= 0.55 {
            let reason = format!(
                "方向一致，金额 {:.0}%，日期 {:.0}%，名称 {:.0}%，摘要关键词 {:.0}%",
                amount * 100.0,
                date * 100.0,
                name * 100.0,
                keyword * 100.0,
            );
            if best.as_ref().map(|(_, s, _)| score > *s).unwrap_or(true) {
                best = Some((inv, score, reason));
            }
        }
    }
    best
}

fn best_contract_match<'a>(txn: &TxnLite, contracts: &'a [ContractLite]) -> Option<(&'a ContractLite, f64, String)> {
    if txn.txn_type != "income" {
        return None;
    }
    let mut best: Option<(&ContractLite, f64, String)> = None;
    for c in contracts.iter() {
        let amount = amount_score(txn.amount, c.amount);
        let name = text_overlap_score(txn.counterparty.as_deref().unwrap_or(""), &[&c.customer_name, &c.title]);
        let title_keyword = keyword_score(txn.description.as_deref().unwrap_or(""), &[&c.customer_name, &c.title, "合同", "项目", "尾款", "首款", "预付款", "验收"]);
        let date = c
            .receivable_due_date
            .as_deref()
            .or(c.sign_date.as_deref())
            .map(|d| date_nearness(&txn.txn_date, d) * 0.8)
            .unwrap_or(0.0);
        let status_bonus = if ["accepted", "in_progress", "signed"].contains(&c.status.as_str()) { 0.05 } else { 0.0 };
        let mut score = amount + name + date + title_keyword + status_bonus;
        score = score.min(0.99);
        if score >= 0.55 {
            let reason = format!(
                "合同匹配：金额 {:.0}%，客户/标题 {:.0}%，日期 {:.0}%，摘要关键词 {:.0}%",
                amount * 100.0,
                name * 100.0,
                date * 100.0,
                title_keyword * 100.0,
            );
            if best.as_ref().map(|(_, s, _)| score > *s).unwrap_or(true) {
                best = Some((c, score, reason));
            }
        }
    }
    best
}

fn insert_suggestion(
    conn: &rusqlite::Connection,
    match_type: &str,
    transaction_id: Option<&str>,
    invoice_id: Option<&str>,
    contract_id: Option<&str>,
    score: f64,
    reason: &str,
    applied: bool,
) -> Result<String, String> {
    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO auto_match_suggestions(id,match_type,transaction_id,invoice_id,contract_id,score,reason,applied,created_at) \
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,datetime('now'))",
        params![id, match_type, transaction_id, invoice_id, contract_id, score, reason, if applied { 1 } else { 0 }],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

fn amount_score(a: f64, b: f64) -> f64 {
    let a_abs = a.abs();
    let b_abs = b.abs();
    let diff = (a_abs - b_abs).abs();
    if diff <= 0.01 { 0.50 }
    else if diff <= 1.0 { 0.46 }
    else if diff <= 10.0 { 0.38 }
    else if b_abs > 0.0 && diff / b_abs <= 0.02 { 0.34 }
    else if b_abs > 0.0 && diff / b_abs <= 0.05 { 0.25 }
    else if b_abs > 0.0 && a_abs < b_abs && a_abs / b_abs >= 0.20 { 0.18 } // 阶段款、预付款、尾款等部分回款。
    else { 0.0 }
}

fn date_nearness(left: &str, right: &str) -> f64 {
    let Ok(l) = NaiveDate::parse_from_str(left.get(0..10).unwrap_or(left), "%Y-%m-%d") else { return 0.0; };
    let Ok(r) = NaiveDate::parse_from_str(right.get(0..10).unwrap_or(right), "%Y-%m-%d") else { return 0.0; };
    let days = (l - r).num_days().abs();
    if days <= 3 { 0.20 }
    else if days <= 10 { 0.16 }
    else if days <= 30 { 0.10 }
    else if days <= 60 { 0.05 }
    else { 0.0 }
}

fn text_overlap_score(source: &str, candidates: &[&str]) -> f64 {
    let s = normalize_text(source);
    if s.len() < 2 { return 0.0; }
    for candidate in candidates {
        let c = normalize_text(candidate);
        if c.len() < 2 { continue; }
        if c.contains(&s) || s.contains(&c) { return 0.22; }
        let mut hits = 0;
        for token in split_tokens(&s) {
            if token.len() >= 2 && c.contains(&token) { hits += 1; }
        }
        if hits >= 2 { return 0.18; }
        if hits == 1 { return 0.10; }
    }
    0.0
}

fn keyword_score(source: &str, candidates: &[&str]) -> f64 {
    let source_norm = normalize_text(source);
    if source_norm.len() < 2 { return 0.0; }
    let mut hits = 0;
    for c in candidates {
        let candidate = normalize_text(c);
        if candidate.len() >= 2 && (source_norm.contains(&candidate) || candidate.contains(&source_norm)) {
            hits += 1;
        }
    }
    if hits >= 3 { 0.08 }
    else if hits == 2 { 0.06 }
    else if hits == 1 { 0.04 }
    else { 0.0 }
}

fn normalize_text(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && !"（）()【】[]-—_·.,，。:：;；".contains(*c))
        .collect::<String>()
        .to_lowercase()
}

fn split_tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    if s.chars().count() <= 6 { out.push(s.to_string()); return out; }
    let chars = s.chars().collect::<Vec<_>>();
    for win in 2..=4 {
        for chunk in chars.windows(win) {
            out.push(chunk.iter().collect());
        }
    }
    out
}
