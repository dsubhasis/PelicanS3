//! S3 destinations: credentials kept in the macOS Keychain, objects streamed from a Pelican
//! cache/origin straight into S3 (multipart for large objects). Nothing touches local disk.

use bytes::Bytes;
use object_store::aws::{AmazonS3, AmazonS3Builder};
use object_store::path::Path as ObjPath;
use object_store::{ObjectStore, ObjectStoreExt, PutPayload, WriteMultipart};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const KEYRING_SERVICE: &str = "edu.sdsc.pelican-mac.s3";
/// Objects up to this size go up in one PUT; larger ones use multipart.
const SINGLE_PUT_MAX: u64 = 16 * 1024 * 1024;
const PART_SIZE: usize = 16 * 1024 * 1024;
const PARTS_IN_FLIGHT: usize = 4;

/// Non-secret destination settings; the page keeps these, the Keychain keeps the keys.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct S3Dest {
    id: String,
    endpoint: String,
    bucket: String,
    region: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct S3Creds {
    access_key: String,
    secret_key: String,
}

/// Transfer ids whose loop should stop.
#[derive(Default)]
pub struct TransferCancel(Mutex<HashSet<String>>);

impl TransferCancel {
    /// True (once) if `id` was cancelled.
    pub fn take(&self, id: &str) -> bool {
        self.0.lock().unwrap().remove(id)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    id: &'a str,
    bytes: u64,
    total: Option<u64>,
}

fn entry(dest_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, dest_id).map_err(|e| format!("keychain: {e}"))
}

fn store(dest: &S3Dest) -> Result<AmazonS3, String> {
    if !dest.endpoint.starts_with("https://") {
        return Err("the S3 endpoint must be https".into());
    }
    let raw = entry(&dest.id)?
        .get_password()
        .map_err(|_| "no keys saved for this destination".to_string())?;
    let creds: S3Creds = serde_json::from_str(&raw).map_err(|e| format!("bad saved keys: {e}"))?;
    AmazonS3Builder::new()
        .with_endpoint(dest.endpoint.trim_end_matches('/'))
        .with_bucket_name(&dest.bucket)
        // Ceph RGW ignores the region but SigV4 needs one.
        .with_region(dest.region.clone().unwrap_or_else(|| "us-east-1".into()))
        .with_access_key_id(creds.access_key)
        .with_secret_access_key(creds.secret_key)
        // NRP Ceph uses path-style URLs (endpoint/bucket/key).
        .with_virtual_hosted_style_request(false)
        .build()
        .map_err(|e| format!("S3 config: {e}"))
}

fn obj_path(key: &str) -> Result<ObjPath, String> {
    let key = key.trim_start_matches('/');
    if key.is_empty() || key.split('/').any(|s| s == ".." || s == ".") {
        return Err(format!("invalid S3 key: {key}"));
    }
    ObjPath::parse(key).map_err(|e| format!("invalid S3 key {key}: {e}"))
}

#[tauri::command]
pub fn s3_save_keys(dest_id: String, access_key: String, secret_key: String) -> Result<(), String> {
    let json = serde_json::to_string(&S3Creds { access_key, secret_key }).map_err(|e| e.to_string())?;
    entry(&dest_id)?.set_password(&json).map_err(|e| format!("keychain: {e}"))
}

#[tauri::command]
pub fn s3_has_keys(dest_id: String) -> bool {
    entry(&dest_id).map(|e| e.get_password().is_ok()).unwrap_or(false)
}

#[tauri::command]
pub fn s3_delete_keys(dest_id: String) -> Result<(), String> {
    match entry(&dest_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("keychain: {e}")),
    }
}

/// Check the keys work by listing one level under `prefix`. Returns a short summary.
#[tauri::command]
pub async fn s3_test(dest: S3Dest, prefix: String) -> Result<String, String> {
    let s3 = store(&dest)?;
    let p = prefix.trim_matches('/');
    let path = if p.is_empty() { None } else { Some(ObjPath::from(p)) };
    let res = s3
        .list_with_delimiter(path.as_ref())
        .await
        .map_err(|e| format!("S3 list failed: {e}"))?;
    Ok(format!(
        "Connected: {} folders, {} objects under s3://{}/{}",
        res.common_prefixes.len(),
        res.objects.len(),
        dest.bucket,
        p
    ))
}

#[tauri::command]
pub fn transfer_cancel(id: String, cancel: tauri::State<'_, TransferCancel>) {
    cancel.0.lock().unwrap().insert(id);
}

/// Copy one object: GET `src_url` (a resolved Pelican cache/origin URL, with an optional
/// bearer token) and stream it to `key` in the destination bucket. Emits `transfer-progress`.
/// Returns the number of bytes copied.
#[tauri::command]
pub async fn transfer_to_s3(
    app: AppHandle,
    id: String,
    src_url: String,
    token: Option<String>,
    dest: S3Dest,
    key: String,
    cancel: tauri::State<'_, TransferCancel>,
) -> Result<u64, String> {
    if !src_url.starts_with("https://") {
        return Err(format!("refusing non-https source: {src_url}"));
    }
    let s3 = store(&dest)?;
    let path = obj_path(&key)?;

    let mut req = reqwest::Client::builder()
        .user_agent(concat!("pelican-mac/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?
        .get(&src_url);
    if let Some(t) = token.as_deref().filter(|t| !t.is_empty()) {
        req = req.bearer_auth(t);
    }
    let mut resp = req.send().await.map_err(|e| format!("read from Pelican failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("read from Pelican failed: HTTP {}", resp.status()));
    }
    let total = resp.content_length();
    let is_cancelled = || cancel.take(&id);
    let mut bytes: u64 = 0;
    let mut last_emit = Instant::now();
    let mut emit = |bytes: u64, force: bool| {
        if force || last_emit.elapsed() > Duration::from_millis(250) {
            last_emit = Instant::now();
            let _ = app.emit("transfer-progress", Progress { id: &id, bytes, total });
        }
    };

    if total.is_some_and(|t| t <= SINGLE_PUT_MAX) {
        // Small object: read it whole, one PUT.
        let mut buf = Vec::with_capacity(total.unwrap_or(0) as usize);
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("read interrupted: {e}"))? {
            buf.extend_from_slice(&chunk);
            emit(buf.len() as u64, false);
        }
        if is_cancelled() {
            return Err("cancelled".into());
        }
        bytes = buf.len() as u64;
        s3.put(&path, PutPayload::from(Bytes::from(buf)))
            .await
            .map_err(|e| format!("S3 upload failed: {e}"))?;
    } else {
        // Large or unknown size: multipart, a few parts in flight, bounded memory.
        let upload = s3
            .put_multipart(&path)
            .await
            .map_err(|e| format!("S3 multipart start failed: {e}"))?;
        let mut writer = WriteMultipart::new_with_chunk_size(upload, PART_SIZE);
        let copy: Result<(), String> = async {
            while let Some(chunk) = resp.chunk().await.map_err(|e| format!("read interrupted: {e}"))? {
                if is_cancelled() {
                    return Err("cancelled".into());
                }
                writer
                    .wait_for_capacity(PARTS_IN_FLIGHT)
                    .await
                    .map_err(|e| format!("S3 upload failed: {e}"))?;
                writer.write(&chunk);
                bytes += chunk.len() as u64;
                emit(bytes, false);
            }
            Ok(())
        }
        .await;
        if let Err(e) = copy {
            let _ = writer.abort().await; // don't leave an orphaned multipart upload
            return Err(e);
        }
        writer.finish().await.map_err(|e| format!("S3 upload failed: {e}"))?;
    }

    emit(bytes, true);
    log::info!("copied {bytes} bytes {src_url} -> s3://{}/{key}", dest.bucket);
    Ok(bytes)
}
