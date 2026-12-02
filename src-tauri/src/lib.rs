mod auth;
mod download;
mod s3;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .manage(auth::Cancelled::default())
        .manage(s3::TransferCancel::default())
        .invoke_handler(tauri::generate_handler![
            auth::device_start,
            auth::device_wait,
            auth::device_cancel,
            auth::refresh_login,
            auth::logout,
            download::download_object,
            s3::s3_save_keys,
            s3::s3_has_keys,
            s3::s3_delete_keys,
            s3::s3_test,
            s3::transfer_to_s3,
            s3::transfer_cancel,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pelican");
}
