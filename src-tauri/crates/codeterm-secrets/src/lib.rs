//! Pluggable secret-store layer.
//!
//! Defines `SecretStore` — a backend-agnostic trait for save / get / search /
//! list / delete of named secrets — plus the value/error types every adapter
//! shares. Concrete adapters live in sibling modules: `mock` (in-memory, used
//! for tests and dev), and (Phase 2) `bitwarden`.
//!
//! Wiring: `ServiceContext.secrets` holds an `Arc<RwLock<Box<dyn SecretStore>>>`.
//! REST + Socket + Tauri IPC + CLI all reach the active backend through that
//! single handle. Switching backends in Settings swaps the box atomically.

mod active;
pub mod capability;
pub mod factory;
pub mod js_backend;
pub mod local;
pub mod mock;
pub mod model_provider_request;
pub mod owner;
mod readiness;
pub mod redact;
mod registry;
pub mod secret_file;

pub use capability::{
    check_persist_consent, master_password_saved, plugin_secret_bucket, StoreCapabilities,
    AUTO_UNLOCK_CREDENTIAL_KEY,
};
pub use factory::{factory as get_factory, list as list_factories, SecretBackendFactory};
pub use owner::{owner_of, SecretItem, SecretOwner};
pub use registry::SecretRegistry;

use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use zeroize::Zeroize;

/// In-process wrapper for any byte sequence that must not appear in logs,
/// `Debug` output, or panic backtraces. Always overwrites its bytes on drop.
///
/// Construct with `SecretString::from(String)`. Read with `expose_secret()` —
/// the call site is the audit point. Cloning copies the bytes; treat each
/// clone as a separate erasure responsibility.
#[derive(Clone)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn expose_secret(&self) -> &str {
        &self.0
    }

    pub fn into_inner(mut self) -> String {
        std::mem::take(&mut self.0)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }
}

impl From<String> for SecretString {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for SecretString {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SecretString(len={})", self.0.len())
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[REDACTED:{} chars]", self.0.len())
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Status of the active backend — drives the Settings UI badge and dictates
/// which CLI commands can succeed.
#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum StoreStatus {
    /// Backend selected but no creds yet (e.g. user hasn't logged into Bitwarden).
    LoggedOut {
        /// Endpoint the backend will talk to once unlocked. Lets the
        /// Bitwarden login UI confirm "you'll log in to <URL>".
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        endpoint: Option<String>,
    },
    /// Creds present but the in-process session is sealed.
    Locked {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        endpoint: Option<String>,
    },
    /// Ready to read / write.
    Unlocked {
        /// Best-effort identity (email for Bitwarden, hostname for keychain, etc.).
        user: Option<String>,
        /// Backend cannot persist creds across restarts (e.g. Linux without libsecret).
        #[serde(default)]
        transient: bool,
        /// Where the backend is connected — Bitwarden server URL,
        /// keychain service, etc. Lets the user confirm "I'm signed in to
        /// the right vault" from Settings.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        endpoint: Option<String>,
    },
    /// Backend is selected but unusable — e.g. `bw` not on PATH.
    Unavailable { reason: String },
}

impl StoreStatus {
    pub fn is_unlocked(&self) -> bool {
        matches!(self, StoreStatus::Unlocked { .. })
    }
}

/// Credentials passed to `unlock`. Concrete backends pick what they need.
#[derive(ts_rs::TS)]
#[ts(rename_all = "camelCase")]
pub struct UnlockCredentials {
    #[ts(as = "String")]
    pub master_password: SecretString,
    #[ts(as = "Option<String>")]
    pub two_factor_token: Option<SecretString>,
    pub email: Option<String>,
    /// Bitwarden API-key flow.
    #[ts(as = "Option<String>")]
    pub api_key_client_id: Option<SecretString>,
    #[ts(as = "Option<String>")]
    pub api_key_client_secret: Option<SecretString>,
    /// The caller explicitly asked the backend to remember this credential for
    /// headless unlock. Default false: an ordinary sign-in never grants it.
    pub persist_for_auto_unlock: bool,
}

impl UnlockCredentials {
    pub fn with_password(password: SecretString) -> Self {
        Self {
            master_password: password,
            two_factor_token: None,
            email: None,
            api_key_client_id: None,
            api_key_client_secret: None,
            persist_for_auto_unlock: false,
        }
    }
}

/// Inputs for `save`. The value lives in `SecretString` so it cannot leak
/// into a `Debug` log line by accident.
#[derive(ts_rs::TS)]
pub struct SaveRequest {
    pub name: String,
    #[ts(as = "String")]
    pub value: SecretString,
    pub notes: Option<String>,
    pub folder: Option<String>,
    pub organization: Option<String>,
    pub collection: Option<String>,
    /// `false` (default) returns `SecretError::AlreadyExists` if a secret with
    /// the same name is already present.
    pub overwrite: bool,
}

/// Optional filters for `list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct ListFilter {
    pub folder: Option<String>,
    pub organization: Option<String>,
    pub collection: Option<String>,
    pub limit: Option<usize>,
}

/// Metadata-only descriptor returned from `list` / `search` / `save`.
/// Crucially, this contains no value bytes — never serialize a `SecretValue`
/// to the search endpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretRef {
    pub item_id: String,
    pub name: String,
    pub folder: Option<String>,
    pub organization: Option<String>,
    pub collection: Option<String>,
    /// Unix milliseconds.
    pub last_modified: Option<i64>,
}

/// Returned from `get` — includes the actual plaintext value. Only the
/// reveal endpoint (`POST /api/secrets/items/{name}/value`) and the explicit
/// CLI `mem secret get` response should produce one of these.
#[derive(Debug)]
pub struct SecretValue {
    pub item_id: String,
    pub name: String,
    pub value: SecretString,
    pub notes: Option<String>,
}

/// Org-scope descriptor for the Settings picker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationRef {
    pub id: String,
    pub name: String,
}

/// Collection-scope descriptor for the Settings picker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollectionRef {
    pub id: String,
    pub name: String,
    pub organization_id: Option<String>,
}

/// Errors a backend can surface. Adapters map their native error vocabulary
/// to these variants so the UI / CLI behaves consistently.
#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SecretError {
    /// Backend selected but no creds (e.g. Bitwarden user not logged in).
    LoggedOut,
    /// Vault is sealed; caller should re-`unlock`.
    Locked,
    /// No item matched the name / id.
    NotFound,
    /// Multiple items matched a name lookup; backend can't choose.
    Ambiguous { candidates: Vec<String> },
    /// `save` with `overwrite: false` and the name already exists.
    AlreadyExists,
    /// Caller passed bad input (empty name, empty value when required, …).
    BadRequest { message: String },
    /// Backend itself is unavailable — bw not on PATH, network down, etc.
    Backend { message: String },
    /// A write may have mutated the remote vault, and readback could not confirm the result.
    WriteUncertain { message: String },
}

impl fmt::Display for SecretError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SecretError::LoggedOut => write!(f, "secret store: logged out"),
            SecretError::Locked => write!(f, "secret store: vault is locked"),
            SecretError::NotFound => write!(f, "secret store: not found"),
            SecretError::Ambiguous { candidates } => write!(
                f,
                "secret store: ambiguous match ({} candidates)",
                candidates.len()
            ),
            SecretError::AlreadyExists => write!(f, "secret store: already exists"),
            SecretError::BadRequest { message } => write!(f, "secret store: {}", message),
            SecretError::Backend { message } => write!(f, "secret store backend: {}", message),
            SecretError::WriteUncertain { message } => {
                write!(f, "secret store write uncertain: {}", message)
            }
        }
    }
}

impl std::error::Error for SecretError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendFallback {
    pub configured_backend: String,
    pub active_backend: String,
}

pub fn fallback_reason(
    configured_backend: &str,
    active_backend: &str,
    load_error: Option<&str>,
) -> String {
    if let Some(error) = load_error.filter(|message| !message.trim().is_empty()) {
        format!(
            "Plugin '{configured_backend}' could not load ({error}); '{active_backend}' secret storage is active until a compatible version is installed."
        )
    } else {
        format!(
            "Plugin '{configured_backend}' is not installed or unavailable; '{active_backend}' secret storage is active until a compatible version is installed."
        )
    }
}

/// Backend interface. Adapters implement this trait; everything else in
/// Domios talks to `dyn SecretStore`.
#[async_trait]
pub trait SecretStore: Send + Sync {
    /// Stable backend id — `"mock"`, `"bitwarden"`, `"keychain"`, …. An
    /// identifier for display and storage only; never branch behaviour on it.
    fn id(&self) -> &'static str;

    fn active_delegate(&self) -> Option<std::sync::Arc<dyn SecretStore>> {
        None
    }

    fn fallback(&self) -> Option<BackendFallback> {
        None
    }

    fn allows_account_credentials(&self) -> bool {
        true
    }

    /// What this backend declares it can do. Core asks this instead of asking
    /// which backend is active.
    fn capabilities(&self) -> StoreCapabilities {
        StoreCapabilities::NONE
    }

    /// Whether the credential a headless unlock needs is already present.
    /// Default: the host-owned plugin bucket for this backend's id — the same
    /// location `host.secretSet` writes from inside a plugin. Only meaningful
    /// when `capabilities().auto_unlock` is declared.
    fn auto_unlock_armed(&self) -> bool {
        capability::plugin_secret_bucket(self.id())
            .get(capability::AUTO_UNLOCK_CREDENTIAL_KEY)
            .is_ok()
    }

    async fn status(&self) -> StoreStatus;

    /// Try to unlock with the given creds. Returns `Ok` once the vault is
    /// usable; the next `status()` call should return `Unlocked`.
    async fn unlock(&self, creds: UnlockCredentials) -> Result<(), SecretError>;

    /// Drop the in-process session. Persisted creds (e.g. session token in
    /// `.secrets`) are kept so the user can `unlock` again without retyping.
    async fn lock(&self) -> Result<(), SecretError>;

    /// Drop the session AND any persisted creds. Equivalent to "sign out".
    async fn logout(&self) -> Result<(), SecretError>;

    async fn save(&self, req: SaveRequest) -> Result<SecretRef, SecretError>;
    async fn get(&self, name_or_id: &str) -> Result<SecretValue, SecretError>;
    async fn list(&self, filter: ListFilter) -> Result<Vec<SecretRef>, SecretError>;
    async fn search(&self, query: &str) -> Result<Vec<SecretRef>, SecretError>;
    async fn delete(&self, name_or_id: &str) -> Result<(), SecretError>;

    /// Metadata-only existence check. Backends should override with a path
    /// that does NOT decrypt the value — UI status polling must not trigger
    /// vault prompts, network round-trips, or "secret accessed" audit logs.
    async fn has(&self, name_or_id: &str) -> Result<bool, SecretError> {
        match self.get(name_or_id).await {
            Ok(_) => Ok(true),
            Err(SecretError::NotFound) => Ok(false),
            Err(e) => Err(e),
        }
    }

    async fn organizations(&self) -> Result<Vec<OrganizationRef>, SecretError> {
        Ok(Vec::new())
    }

    async fn collections(
        &self,
        _organization_id: Option<&str>,
    ) -> Result<Vec<CollectionRef>, SecretError> {
        Ok(Vec::new())
    }

    /// Pull the latest state from the remote vault. Useful after changes
    /// made via another client (Bitwarden web, mobile app, another
    /// Domios machine). Default: no-op for backends with no remote
    /// (Local OS-keychain, Mock).
    async fn sync(&self) -> Result<(), SecretError> {
        Ok(())
    }

    /// One-time async work after construction: e.g. Bitwarden tries to
    /// auto-unlock from a stored master password so the user does not
    /// have to re-type after every daemon restart. Default: no-op.
    /// Returning an error is non-fatal (the store stays in its current
    /// state) but the caller can surface it for UX feedback.
    async fn init(&self) -> Result<(), SecretError> {
        Ok(())
    }
}

/// Shared handle held in `ServiceContext.secrets`. The `RwLock` lets us swap
/// the active store atomically when the user changes backend in Settings. It is
/// an `Arc<dyn SecretStore>` so calls can retain the selected store during a swap.
pub type SecretStoreState = std::sync::Arc<RwLock<std::sync::Arc<dyn SecretStore>>>;

/// Select one delegate for a transaction that needs the same backend for policy and I/O.
pub async fn snapshot_store(state: &SecretStoreState) -> std::sync::Arc<dyn SecretStore> {
    let store = state.read().await.clone();
    store.active_delegate().unwrap_or(store)
}

/// Build the active backend from a full config snapshot. Registered plugins
/// resolve through the registry on each call; built-ins use the factory.
pub fn build_active_store(
    cfg: &codeterm_config::schema::SecretsConfig,
    registry: &std::sync::Arc<SecretRegistry>,
) -> std::sync::Arc<dyn SecretStore> {
    if let Some(instance) = registry.get(&cfg.backend) {
        return std::sync::Arc::new(active::RegisteredStore::new(
            registry.clone(),
            cfg.backend.clone(),
            instance.id(),
        ));
    }
    let provider_cfg = provider_config_for(cfg);
    if factory::factory(&cfg.backend).is_some() {
        return factory::build_active(&cfg.backend, &provider_cfg);
    }
    let fallback = factory::build_active(&cfg.backend, &provider_cfg);
    std::sync::Arc::new(active::FallbackStore::new(
        registry.clone(),
        cfg.backend.clone(),
        fallback,
    ))
}

fn provider_config_for(
    cfg: &codeterm_config::schema::SecretsConfig,
) -> std::collections::HashMap<String, serde_json::Value> {
    let mut map = std::collections::HashMap::new();
    map.insert(
        "bitwarden".into(),
        serde_json::to_value(&cfg.bitwarden).unwrap_or(serde_json::Value::Null),
    );
    map
}

/// Build the initial `SecretStoreState` from current config + plugin registry.
pub fn new_state(
    cfg: &codeterm_config::schema::SecretsConfig,
    registry: &std::sync::Arc<SecretRegistry>,
) -> SecretStoreState {
    std::sync::Arc::new(RwLock::new(build_active_store(cfg, registry)))
}

/// Validate an http(s) URL (host present) — secret backend server URL. Lives
/// here now that native Bitwarden is gone (Bitwarden is a plugin).
pub fn is_valid_http_url(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }
    let after_scheme = trimmed
        .splitn(2, "://")
        .nth(1)
        .unwrap_or("")
        .trim_start_matches('/');
    let host = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty()
}

/// Validate a secret name — used by every adapter to keep behaviour uniform.
/// Rules: 1..=128 chars, no leading/trailing whitespace, no NUL bytes.
pub fn validate_name(name: &str) -> Result<(), SecretError> {
    if name.is_empty() {
        return Err(SecretError::BadRequest {
            message: "name must not be empty".into(),
        });
    }
    if name.len() > 128 {
        return Err(SecretError::BadRequest {
            message: "name must be <= 128 chars".into(),
        });
    }
    if name.trim() != name {
        return Err(SecretError::BadRequest {
            message: "name must not have leading or trailing whitespace".into(),
        });
    }
    if name.contains('\0') {
        return Err(SecretError::BadRequest {
            message: "name must not contain NUL bytes".into(),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests;
