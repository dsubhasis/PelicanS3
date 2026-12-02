//! Native downloads: stream an object straight to ~/Downloads.
//!
//! Replaces web-client's WebKit download path, which buffers the whole object in memory and
//! then saves a `blob:` URL that WKWebView can't hand to its download delegate.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::io::AsyncWriteExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    id: &'a str,
    bytes: u64,
    total: Option<u64>,
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("pelican-mac/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(30))
        .build()
        .expect("http client")
}

/// `dir/name`, or `name (1)`, `name (2)`, ... if taken.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy()).unwrap_or(name.into());
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (1..)
        .map(|i| dir.join(format!("{stem} ({i}){ext}")))
        .find(|c| !c.exists())
        .unwrap()
}

/// Download `url` (a resolved cache/origin URL) to ~/Downloads/`filename`, sending
/// `download-progress` events tagged with `id`. Returns the saved path.
#[tauri::command]
pub async fn download_object(
    app: AppHandle,
    id: String,
    url: String,
    filename: String,
    token: Option<String>,
) -> Result<String, String> {
    if !url.starts_with("https://") {
        return Err(format!("refusing non-https download URL: {url}"));
    }
    // Keep only the last path component, so a crafted name can't escape ~/Downloads.
    let name = Path::new(&filename)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .unwrap_or_else(|| "download".into());

    let mut req = client().get(&url);
    if let Some(t) = token.as_deref().filter(|t| !t.is_empty()) {
        req = req.bearer_auth(t);
    }
    let mut resp = req.send().await.map_err(|e| format!("download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download failed: HTTP {}", resp.status()));
    }
    let total = resp.content_length();

    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let dest = unique_path(&dir, &name);
    // Write to a hidden partial file, then rename, so a failed transfer leaves no half file.
    let part = dir.join(format!(".{}.part", dest.file_name().unwrap().to_string_lossy()));
    let mut file = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;

    let mut bytes: u64 = 0;
    let mut last_emit = Instant::now();
    let result: Result<(), String> = async {
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("download interrupted: {e}"))? {
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
            bytes += chunk.len() as u64;
            if last_emit.elapsed() > Duration::from_millis(200) {
                last_emit = Instant::now();
                let _ = app.emit("download-progress", Progress { id: &id, bytes, total });
            }
        }
        file.flush().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;

    if let Err(e) = result {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(e);
    }
    tokio::fs::rename(&part, &dest).await.map_err(|e| e.to_string())?;
    let _ = app.emit("download-progress", Progress { id: &id, bytes, total: Some(bytes) });
    log::info!("downloaded {bytes} bytes -> {}", dest.display());
    let _ = app.opener().reveal_item_in_dir(&dest);
    Ok(dest.to_string_lossy().into_owned())
}
