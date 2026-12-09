use crate::{db, models::ReminderItem};
use chrono::{Datelike, Duration, NaiveDate, Utc};
use rusqlite::params;
use tauri::AppHandle;
use uuid::Uuid;

#[tauri::command]
pub fn list_due_reminders(app: AppHandle, days_before: i64) -> Result<Vec<ReminderItem>, String> {
    let conn = db::connect(&app)?;
    let today = Utc::now().date_naive();
    let days = days_before.clamp(0, 365);
    let horizon = today + Duration::days(days);
    let mut items = Vec::new();

    let mut stmt = conn
        .prepare(
            "SELECT id,title,module,due_date,priority,notes FROM tasks \
             WHERE status <> 'done' AND due_date IS NOT NULL AND due_date <= ?1 \
             ORDER BY due_date, CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    for row in stmt.query_map(params![horizon.to_string()], |r| reminder_from_row(r, today)).map_err(|e| e.to_string())? {
        items.push(row.map_err(|e| e.to_string())?);
    }

    let mut stmt = conn
        .prepare(
            "SELECT id,title,module,due_date,priority,notes FROM reminders \
             WHERE COALESCE(status,'todo') <> 'done' AND due_date <= ?1 \
             ORDER BY due_date, CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    for row in stmt.query_map(params![horizon.to_string()], |r| reminder_from_row(r, today)).map_err(|e| e.to_string())? {
        items.push(row.map_err(|e| e.to_string())?);
    }

    append_contract_reminders(&conn, &mut items, today, horizon)?;
    append_ocr_reminder(&conn, &mut items, today)?;
    append_tax_calendar(&mut items, today, horizon);

    items.sort_by(|a, b| {
        let ad = a.days_left.unwrap_or(9999);
        let bd = b.days_left.unwrap_or(9999);
        ad.cmp(&bd).then(priority_rank(&a.priority).cmp(&priority_rank(&b.priority)))
    });
    items.truncate(100);
    Ok(items)
}

#[tauri::command]
pub fn add_reminder_task(app: AppHandle, title: String, module: String, due_date: String, priority: String, notes: Option<String>) -> Result<bool, String> {
    let conn = db::connect(&app)?;
    NaiveDate::parse_from_str(&due_date, "%Y-%m-%d").map_err(|_| "提醒日期格式应为 YYYY-MM-DD。".to_string())?;
    conn.execute(
        "INSERT INTO reminders(id,title,module,due_date,priority,notes,status,created_at,updated_at) \
         VALUES(?1,?2,?3,?4,?5,?6,'todo',datetime('now'),datetime('now'))",
        params![Uuid::new_v4().to_string(), title.trim(), module.trim(), due_date, priority, notes],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

fn reminder_from_row(r: &rusqlite::Row<'_>, today: NaiveDate) -> rusqlite::Result<ReminderItem> {
    let due_date: Option<String> = r.get(3)?;
    Ok(ReminderItem {
        id: r.get(0)?,
        title: r.get(1)?,
        module: r.get(2)?,
        due_date: due_date.clone(),
        priority: r.get(4)?,
        notes: r.get(5)?,
        days_left: due_date.as_deref().and_then(|d| days_left(today, d)),
    })
}

fn append_contract_reminders(conn: &rusqlite::Connection, items: &mut Vec<ReminderItem>, today: NaiveDate, horizon: NaiveDate) -> Result<(), String> {
    let mut stmt = conn
        .prepare(
            "SELECT id,title,customer_name,receivable_due_date,amount FROM contracts \
             WHERE receivable_due_date IS NOT NULL AND receivable_due_date <= ?1 AND status NOT IN ('paid','closed') \
             ORDER BY receivable_due_date LIMIT 50",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![horizon.to_string()], |r| {
        let due: String = r.get(3)?;
        let amount: f64 = r.get(4)?;
        Ok(ReminderItem {
            id: format!("contract-receivable-{}", r.get::<_, String>(0)?),
            title: format!("合同回款待跟进：{}", r.get::<_, String>(1)?),
            module: "合同/收款".to_string(),
            due_date: Some(due.clone()),
            priority: "high".to_string(),
            notes: Some(format!("客户：{}；金额：{amount:.2}", r.get::<_, String>(2)?)),
            days_left: days_left(today, &due),
        })
    }).map_err(|e| e.to_string())?;
    for row in rows { items.push(row.map_err(|e| e.to_string())?); }
    Ok(())
}

fn append_ocr_reminder(conn: &rusqlite::Connection, items: &mut Vec<ReminderItem>, today: NaiveDate) -> Result<(), String> {
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM invoice_ocr_drafts WHERE status IN ('pending','pending_review')", [], |r| r.get(0)).unwrap_or(0);
    if pending > 0 {
        items.push(ReminderItem {
            id: "invoice-ocr-pending".to_string(),
            title: format!("确认 {pending} 张发票 OCR 草稿"),
            module: "发票".to_string(),
            due_date: Some(today.to_string()),
            priority: "high".to_string(),
            notes: Some("确认后才会进入发票台账和季度申报包。".to_string()),
            days_left: Some(0),
        });
    }
    Ok(())
}

fn append_tax_calendar(items: &mut Vec<ReminderItem>, today: NaiveDate, horizon: NaiveDate) {
    let q_due = next_quarter_tax_due(today);
    if q_due <= horizon {
        items.push(ReminderItem {
            id: format!("tax-quarter-{}", q_due),
            title: "季度申报包核对并登录电子税务局申报".to_string(),
            module: "税务".to_string(),
            due_date: Some(q_due.to_string()),
            priority: "high".to_string(),
            notes: Some("本地只生成核对包，正式申报需在电子税务局完成。".to_string()),
            days_left: Some((q_due - today).num_days()),
        });
    }

    let year_due = annual_report_due(today);
    if year_due <= horizon {
        items.push(ReminderItem {
            id: format!("annual-report-{}", year_due.year()),
            title: format!("{} 年度工商年报截止", year_due.year() - 1),
            module: "年报".to_string(),
            due_date: Some(year_due.to_string()),
            priority: "high".to_string(),
            notes: Some("每年 1 月 1 日至 6 月 30 日报送上一年度年报。".to_string()),
            days_left: Some((year_due - today).num_days()),
        });
    }
}

fn next_quarter_tax_due(today: NaiveDate) -> NaiveDate {
    let y = today.year();
    let m = today.month();
    let candidates = [
        NaiveDate::from_ymd_opt(y, 4, 15).unwrap(),
        NaiveDate::from_ymd_opt(y, 7, 15).unwrap(),
        NaiveDate::from_ymd_opt(y, 10, 15).unwrap(),
        NaiveDate::from_ymd_opt(y + 1, 1, 15).unwrap(),
    ];
    for d in candidates {
        if d >= today { return d; }
    }
    // Unreachable with current candidates, but safe fallback.
    NaiveDate::from_ymd_opt(y + 1, (((m - 1) / 3) + 1) * 3 + 1, 15).unwrap_or(today)
}

fn annual_report_due(today: NaiveDate) -> NaiveDate {
    let this_year_due = NaiveDate::from_ymd_opt(today.year(), 6, 30).unwrap();
    if today <= this_year_due { this_year_due } else { NaiveDate::from_ymd_opt(today.year() + 1, 6, 30).unwrap() }
}

fn days_left(today: NaiveDate, date: &str) -> Option<i64> {
    NaiveDate::parse_from_str(date.get(0..10).unwrap_or(date), "%Y-%m-%d").ok().map(|d| (d - today).num_days())
}

fn priority_rank(p: &str) -> i64 {
    match p {
        "high" => 0,
        "medium" => 1,
        _ => 2,
    }
}
