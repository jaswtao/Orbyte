//! Open a terminal hyperlink outside the webview.
//! Author: jaswtao
//! Date: 2026-12-11

use orbyte_platform::external::{classify, open};

#[tauri::command]
pub async fn open_terminal_link(target: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = classify(&target).map_err(|_| {
            log::warn!("terminal_link_rejected");
            "无法打开该链接".to_string()
        })?;
        open(&parsed).map_err(|error| {
            log::warn!("terminal_link_open_failed kind={}", error.kind());
            "无法打开该链接".to_string()
        })
    })
    .await
    .map_err(|_| "无法打开该链接".to_string())?
}
