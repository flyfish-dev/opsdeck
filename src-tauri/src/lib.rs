mod accounting;
mod attachments;
mod backup;
mod bank_import;
mod commands;
mod db;
mod matching;
mod models;
mod professional;
mod reminders;
mod reports;
mod tax_engine;
mod tax_integration;
mod platform;
mod platform_store;
mod export_file;
mod startup;
mod update_engine;
mod updater;
mod cloud_crypto;
mod cloud_store;
mod cloud_engine;
mod cloud_sync;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .on_window_event(cloud_sync::intercept_close)
        .setup(|app| {
            if let Err(err) = db::init(&app.handle()) {
                return Err(Box::new(std::io::Error::new(std::io::ErrorKind::Other, err)));
            }
            updater::initialize(&app.handle());
            cloud_sync::initialize(&app.handle());
            startup::record_native_ready(&app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup::report_frontend_ready,
            updater::updater_status,
            updater::updater_check,
            updater::updater_configure,
            updater::updater_download,
            updater::updater_cancel,
            updater::updater_skip,
            updater::updater_install,
            updater::updater_reveal,
            cloud_sync::cloud_status,
            cloud_sync::cloud_generate_recovery,
            cloud_sync::cloud_connect,
            cloud_sync::cloud_unlock,
            cloud_sync::cloud_pause,
            cloud_sync::cloud_sync,
            cloud_sync::cloud_history,
            cloud_sync::cloud_prepare_restore,
            cloud_sync::cloud_cancel_restore,
            cloud_sync::cloud_validate_restore,
            cloud_sync::cloud_finish_restore,
            cloud_sync::cloud_keep_local,
            cloud_sync::cloud_exit,
            platform::platform_load,
            platform::platform_load_recovery,
            platform::platform_recovery_revision,
            platform::platform_save,
            platform::platform_put_blob,
            platform::platform_get_blob,
            platform::platform_legacy_export,
            platform::platform_legacy_file,
            platform::platform_write_export,
            commands::get_profile,
            commands::save_profile,
            commands::get_dashboard,
            commands::list_tasks,
            commands::complete_task,
            commands::list_transactions,
            commands::add_transaction,
            commands::list_contracts,
            commands::save_contract,
            commands::list_invoices,
            commands::save_invoice,
            attachments::upload_attachment,
            attachments::list_attachments,
            attachments::create_invoice_ocr_draft,
            attachments::list_invoice_ocr_drafts,
            attachments::confirm_invoice_ocr_draft,
            bank_import::import_bank_statement,
            bank_import::commit_bank_import,
            bank_import::list_bank_import_rows,
            matching::run_auto_match,
            matching::list_match_suggestions,
            reports::generate_quarterly_tax_package,
            reports::generate_annual_report,
            reminders::list_due_reminders,
            reminders::add_reminder_task,
            backup::export_backup,
            backup::import_backup,
            backup::export_encrypted_backup,
            backup::import_encrypted_backup,
            accounting::ensure_default_accounts,
            accounting::list_accounts,
            accounting::generate_vouchers_from_sources,
            accounting::list_vouchers,
            accounting::post_voucher,
            accounting::run_month_end_checks,
            accounting::close_period,
            accounting::generate_financial_report,
            accounting::generate_reconciliation_summary,
            tax_engine::build_tax_calendar,
            tax_engine::list_tax_calendar,
            tax_engine::run_tax_risk_checks,
            professional::get_professional_health,
            tax_integration::list_tax_integration_options,
            tax_integration::evaluate_tax_integration_readiness,
            tax_integration::build_tax_submission_bundle
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
