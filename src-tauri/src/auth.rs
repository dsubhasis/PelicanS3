//! OAuth 2.0 device-flow login against a Pelican namespace issuer.
//!
//! Runs natively because Pelican issuers don't send `Access-Control-Allow-Origin` on their
//! device/token endpoints, so the webview can't call them. Refresh tokens go in the macOS
//! Keychain, one entry per issuer URL. Access tokens are handed back to the page, which keeps
//! them in web-client's session store.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Public PKCE client that Pelican's built-in issuer ships pre-registered.
const CLIENT_ID: &str = "pelican-public-client";
const KEYRING_SERVICE: &str = "edu.sdsc.pelican-mac";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// Device codes whose wait loop should stop (user pressed Cancel).
#[derive(Default)]
pub struct Cancelled(Mutex<HashSet<String>>);

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("pelican-mac/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .build()
            .expect("http client")
    })
}

#[derive(Deserialize)]
struct Discovery {
    device_authorization_endpoint: Option<String>,
    token_endpoint: String,
}

#[derive(Serialize, Deserialize)]
pub struct DeviceStart {
    device_code: String,
    user_code: String,
    verification_uri: String,
    verification_uri_complete: Option<String>,
    expires_in: u64,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

impl TokenResponse {
    fn error_text(&self) -> String {
        match (&self.error, &self.error_description) {
            (Some(e), Some(d)) => format!("{e}: {d}"),
            (Some(e), None) => e.clone(),
            _ => "issuer returned no access token".into(),
        }
    }
}

fn check_issuer(issuer: &str) -> Result<&str, String> {
    if !issuer.starts_with("https://") {
        return Err(format!("refusing non-https issuer: {issuer}"));
    }
    Ok(issuer.trim_end_matches('/'))
}

async fn discover(issuer: &str) -> Result<Discovery, String> {
    let url = format!("{issuer}/.well-known/openid-configuration");
    http()
        .get(&url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("issuer discovery failed ({url}): {e}"))?
        .json::<Discovery>()
        .await
        .map_err(|e| format!("bad issuer discovery document: {e}"))
}

async fn post_token(endpoint: &str, form: &[(&str, &str)]) -> Result<TokenResponse, String> {
    // Error responses (400 authorization_pending etc.) carry a JSON body we need, so don't
    // turn non-2xx into an Err here.
    http()
        .post(endpoint)
        .form(form)
        .send()
        .await
        .map_err(|e| format!("token request failed: {e}"))?
        .json::<TokenResponse>()
        .await
        .map_err(|e| format!("bad token response: {e}"))
}

fn keyring_entry(issuer: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, issuer).map_err(|e| format!("keychain: {e}"))
}

fn store_refresh(issuer: &str, refresh: Option<&str>) {
    if refresh.is_none() {
        log::info!("issuer {issuer} returned no refresh token; login will not persist across launches");
    }
    if let Some(rt) = refresh {
        match keyring_entry(issuer).and_then(|e| e.set_password(rt).map_err(|e| e.to_string())) {
            Ok(()) => log::info!("saved refresh token for {issuer} to keychain"),
            Err(e) => log::warn!("could not save refresh token to keychain: {e}"),
        }
    }
}

/// Step 1: ask the issuer for a user code. The page shows it and opens the approval URL.
#[tauri::command]
pub async fn device_start(issuer: String, scope: String) -> Result<DeviceStart, String> {
    let issuer = check_issuer(&issuer)?;
    let disco = discover(issuer).await?;
    let endpoint = disco
        .device_authorization_endpoint
        .ok_or("this issuer does not support device login")?;
    let resp = http()
        .post(&endpoint)
        .form(&[("client_id", CLIENT_ID), ("scope", scope.as_str())])
        .send()
        .await
        .map_err(|e| format!("device authorization failed: {e}"))?;
    let status = resp.status();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("device authorization failed ({status}): {body}"));
    }
    serde_json::from_str(&body).map_err(|e| format!("bad device authorization response: {e}"))
}

/// Step 2: poll the token endpoint until the user approves, denies, cancels or the code expires.
/// Returns the access token.
#[tauri::command]
pub async fn device_wait(
    issuer: String,
    device_code: String,
    interval: Option<u64>,
    expires_in: u64,
    cancelled: tauri::State<'_, Cancelled>,
) -> Result<String, String> {
    let issuer = check_issuer(&issuer)?;
    let token_endpoint = discover(issuer).await?.token_endpoint;
    let deadline = Instant::now() + Duration::from_secs(expires_in);
    let mut every = Duration::from_secs(interval.unwrap_or(5).max(1));

    loop {
        tokio::time::sleep(every).await;
        if cancelled.0.lock().unwrap().remove(&device_code) {
            return Err("cancelled".into());
        }
        if Instant::now() > deadline {
            return Err("the code expired before it was approved; try again".into());
        }
        let resp = post_token(
            &token_endpoint,
            &[
                ("grant_type", DEVICE_GRANT),
                ("device_code", device_code.as_str()),
                ("client_id", CLIENT_ID),
            ],
        )
        .await?;
        if let Some(at) = resp.access_token {
            store_refresh(issuer, resp.refresh_token.as_deref());
            return Ok(at);
        }
        match resp.error.as_deref() {
            Some("authorization_pending") => {}
            Some("slow_down") => every += Duration::from_secs(5),
            _ => return Err(resp.error_text()),
        }
    }
}

#[tauri::command]
pub fn device_cancel(device_code: String, cancelled: tauri::State<'_, Cancelled>) {
    cancelled.0.lock().unwrap().insert(device_code);
}

/// Swap the Keychain refresh token for a fresh access token. `None` means there is no
/// usable refresh token and the user has to log in again.
#[tauri::command]
pub async fn refresh_login(issuer: String) -> Result<Option<String>, String> {
    let issuer = check_issuer(&issuer)?;
    let entry = keyring_entry(issuer)?;
    let refresh = match entry.get_password() {
        Ok(rt) => rt,
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(e) => return Err(format!("keychain: {e}")),
    };
    let token_endpoint = discover(issuer).await?.token_endpoint;
    let resp = post_token(
        &token_endpoint,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.as_str()),
            ("client_id", CLIENT_ID),
        ],
    )
    .await?;
    match resp.access_token {
        Some(at) => {
            store_refresh(issuer, resp.refresh_token.as_deref());
            Ok(Some(at))
        }
        None => {
            log::info!("refresh rejected for {issuer}: {}", resp.error_text());
            let _ = entry.delete_credential();
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn logout(issuer: String) -> Result<(), String> {
    let issuer = check_issuer(&issuer)?;
    match keyring_entry(issuer)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("keychain: {e}")),
    }
}
