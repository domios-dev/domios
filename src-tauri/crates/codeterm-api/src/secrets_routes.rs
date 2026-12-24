//! REST handlers for `/api/secrets/*`.
//!
//! Adapter pattern: each handler deserializes the body, calls
//! `SecretStore` on the active backend, and serializes the result. No
//! business logic. The reveal endpoint (`POST .../value`) is the only path
//! that emits plaintext; all others return metadata-only payloads.
//!
//! Logging discipline:
//! - The `value` field never gets `.into()`'d into a `tracing` field.
//! - On error we log only the variant kind, never the message of a
//!   `BadRequest` (which could echo back attacker-controlled input).

use axum::{
    extract::{Path, Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::routes::AppState;
use codeterm_service_core::secrets::{
    redact::bounded_reason, snapshot_store, ListFilter, SecretError, SecretItem, SecretRef,
    SecretString, UnlockCredentials,
};
use codeterm_service_core::service::secure_input::{
    emit_secrets_changed, is_always_owner_only_vault_slot, is_system_vault_slot, save_vault_secret,
    supports_vault_slot_agent_access, SecureInputError, VaultSaveInput,
};

// ── Error mapping ───────────────────────────────────────────────────

/// Strip C0 control characters (0x00..0x1F) and DEL (0x7F) so an attacker
/// who controls config/CLI input can't inject ANSI/OSC escapes that would
/// rewrite the user's terminal title or move the cursor when the CLI
/// prints the error message verbatim.
fn sanitize_echoed(s: &str) -> String {
    s.chars()
        .filter(|c| {
            let v = *c as u32;
            !(v < 0x20 || v == 0x7f)
        })
        .collect()
}

fn map_error(e: SecretError) -> (StatusCode, Json<serde_json::Value>) {
    let e = e.redacted();
    let status = match &e {
        SecretError::LoggedOut => StatusCode::UNAUTHORIZED,
        SecretError::Locked => StatusCode::LOCKED,
        SecretError::NotFound => StatusCode::NOT_FOUND,
        SecretError::Ambiguous { .. } => StatusCode::CONFLICT,
        SecretError::AlreadyExists => StatusCode::CONFLICT,
        SecretError::BadRequest { .. } => StatusCode::BAD_REQUEST,
        SecretError::Backend { .. } => StatusCode::SERVICE_UNAVAILABLE,
        SecretError::WriteUncertain { .. } => StatusCode::SERVICE_UNAVAILABLE,
    };
    // `message` may interpolate user-controlled strings (server URL, bw stderr); scrub control chars before the CLI prints them.
    let message = match &e {
        SecretError::LoggedOut => "logged out — sign in again".to_string(),
        SecretError::Locked => "vault is locked".to_string(),
        SecretError::NotFound => "not found".to_string(),
        SecretError::Ambiguous { candidates } => {
            format!("ambiguous match ({} candidates)", candidates.len())
        }
        SecretError::AlreadyExists => "already exists".to_string(),
        SecretError::BadRequest { message } => sanitize_echoed(message),
        SecretError::Backend { message } => sanitize_echoed(message),
        SecretError::WriteUncertain { message } => sanitize_echoed(message),
    };
    let body = serde_json::json!({
        "error": {
            "kind": e.kind(),
            "message": message,
        }
    });
    (status, Json(body))
}

// ── Status / lifecycle ──────────────────────────────────────────────

pub(crate) fn status_payload(
    store: &dyn codeterm_service_core::secrets::SecretStore,
    st: codeterm_service_core::secrets::StoreStatus,
    load_errors: &[codeterm_service_core::plugin::js_runtime::PluginLoadError],
) -> serde_json::Value {
    let auto_unlock_capable = store.capabilities().auto_unlock;
    let fallback = store.fallback();
    let configured_backend = fallback
        .as_ref()
        .map(|entry| entry.configured_backend.clone())
        .unwrap_or_else(|| store.id().to_string());
    let fallback_reason = fallback.as_ref().map(|entry| {
        let error = load_errors
            .iter()
            .find(|load_error| load_error.id == entry.configured_backend)
            .map(|load_error| load_error.message.as_str());
        codeterm_service_core::secrets::fallback_reason(
            &entry.configured_backend,
            &entry.active_backend,
            error,
        )
    });
    serde_json::json!({
        "backend": store.id(),
        "configured_backend": configured_backend,
        "fallback_active": fallback.is_some(),
        "fallback_reason": fallback_reason,
        "status": st,
        "auto_unlock_capable": auto_unlock_capable,
        "master_password_saved": codeterm_service_core::secrets::master_password_saved(store),
    })
}

pub async fn status(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let store = state.svc.secrets.read().await;
    let st = store.status().await;
    let load_errors = codeterm_service_core::plugin::js_runtime::plugin_load_errors();
    Ok(Json(status_payload(&**store, st, &load_errors)))
}

#[derive(Deserialize)]
pub struct UnlockBody {
    /// Master password / vault key.
    pub master_password: String,
    #[serde(default)]
    pub two_factor_token: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub api_key_client_id: Option<String>,
    #[serde(default)]
    pub api_key_client_secret: Option<String>,
    /// Explicit "remember this for headless unlock" intent. Absent ⇒ false, so
    /// an ordinary sign-in can never arm auto-unlock by omission.
    #[serde(default)]
    pub persist_for_auto_unlock: bool,
}

impl UnlockBody {
    pub fn into_credentials(self) -> UnlockCredentials {
        UnlockCredentials {
            master_password: SecretString::from(self.master_password),
            two_factor_token: self.two_factor_token.map(SecretString::from),
            email: self.email,
            api_key_client_id: self.api_key_client_id.map(SecretString::from),
            api_key_client_secret: self.api_key_client_secret.map(SecretString::from),
            persist_for_auto_unlock: self.persist_for_auto_unlock,
        }
    }
}

pub async fn unlock(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<UnlockBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let creds = body.into_credentials();
    let store = state.svc.secrets.read().await;
    codeterm_service_core::secrets::check_persist_consent(&**store, creds.persist_for_auto_unlock)
        .map_err(map_error)?;
    store.unlock(creds).await.map_err(map_error)?;
    let st = store.status().await;
    Ok(Json(serde_json::json!({"ok": true, "status": st})))
}

pub async fn lock(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let store = state.svc.secrets.read().await;
    store.lock().await.map_err(map_error)?;
    Ok(Json(serde_json::json!({"ok": true})))
}

pub async fn logout(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let store = state.svc.secrets.read().await;
    store.logout().await.map_err(map_error)?;
    Ok(Json(serde_json::json!({"ok": true})))
}

/// Re-run the active backend's `init` — for Bitwarden this attempts an
/// auto-unlock using the master password persisted in the local `.secrets`
/// store on the previous successful login. No-op for backends without
/// persisted creds. Used by the CLI `mem secret unlock` (no-password form)
/// and by the UI when it wants to re-sync session state without prompting.
pub async fn auto_unlock(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let store = state.svc.secrets.read().await;
    if let Err(e) = store.init().await {
        return Err(map_error(e));
    }
    let st = store.status().await;
    let unlocked = matches!(
        st,
        codeterm_service_core::secrets::StoreStatus::Unlocked { .. }
    );
    Ok(Json(serde_json::json!({
        "ok": unlocked,
        "backend": store.id(),
        "status": st,
    })))
}

/// Pull latest from the remote vault. No-op for backends with no remote
/// (Local file store, Mock). Bitwarden runs `bw sync`.
pub async fn sync(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let store = state.svc.secrets.read().await;
    store.sync().await.map_err(map_error)?;
    Ok(Json(serde_json::json!({"ok": true, "backend": store.id()})))
}

// ── CRUD ────────────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub organization: Option<String>,
    #[serde(default)]
    pub collection: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional ordering: `"recent"` sorts most-recently-modified entries first.
    #[serde(default)]
    pub sort: Option<String>,
}

/// Vault listing entry with owner classification and whether local agents may read it.
#[derive(Serialize)]
pub struct ListedSecretItem {
    #[serde(flatten)]
    pub item: SecretItem,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_usable: Option<bool>,
    pub always_owner_only: bool,
}

/// Every entry names its owner, so binding pickers offer only the owner's own entries.
#[derive(Serialize)]
pub struct ItemsResponse {
    pub items: Vec<ListedSecretItem>,
}

pub async fn list_items(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<ItemsResponse>, (StatusCode, Json<serde_json::Value>)> {
    let store = snapshot_store(&state.svc.secrets).await;
    let manage_access = supports_vault_slot_agent_access(store.id());
    let sort_recent = q.sort.as_deref() == Some("recent");
    let mut items = if let Some(query) = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        store.search(query).await.map_err(map_error)?
    } else {
        store
            .list(ListFilter {
                folder: q.folder,
                organization: q.organization,
                collection: q.collection,
                limit: if sort_recent { None } else { q.limit },
            })
            .await
            .map_err(map_error)?
    };
    if sort_recent {
        items.sort_by(|a, b| {
            b.last_modified
                .cmp(&a.last_modified)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        if let Some(limit) = q.limit {
            items.truncate(limit);
        }
    }
    let secure_input = state.svc.secure_input();
    Ok(Json(ItemsResponse {
        items: items
            .into_iter()
            .map(|entry| {
                let item = SecretItem::from(entry);
                let always_owner_only = is_always_owner_only_vault_slot(&item.name);
                let agent_usable =
                    manage_access.then(|| !secure_input.is_protected_vault_slot(&item.name));
                ListedSecretItem {
                    item,
                    agent_usable,
                    always_owner_only,
                }
            })
            .collect(),
    }))
}

pub async fn get_item_metadata(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<SecretRef>, (StatusCode, Json<serde_json::Value>)> {
    if codeterm_service_core::startup::is_telegram_host_secret_slot(&name) {
        let data_dir = state.svc.data_dir().to_path_buf();
        let r = tokio::task::spawn_blocking(move || {
            codeterm_service_core::startup::get_telegram_host_secret_ref_at(&data_dir)
        })
        .await
        .map_err(|error| {
            map_error(SecretError::Backend {
                message: format!("host secret read task: {error}"),
            })
        })?
        .map_err(map_error)?;
        return Ok(Json(r));
    }
    let store = state.svc.secrets.read().await;
    let v = store.get(&name).await.map_err(map_error)?;
    Ok(Json(SecretRef {
        item_id: v.item_id,
        name: v.name,
        folder: None,
        organization: None,
        collection: None,
        last_modified: None,
    }))
}

#[derive(Serialize)]
pub struct ValueResponse {
    pub item_id: String,
    pub name: String,
    pub value: String,
    pub notes: Option<String>,
}

fn is_local_owner(state: &AppState, headers: &HeaderMap) -> bool {
    matches!(
        crate::auth::authenticated_request(state, headers),
        Ok((
            crate::auth::CallerIdentity::Local,
            crate::auth::AuthenticatedOrigin::Owner
        ))
    )
}

/// Reveal the secret value. POST (not GET) so the name stays out of URL
/// access logs and so we can require a body in the future without breaking
/// clients. Protected/reserved vault slots use a strict `(Local, Owner)` allowlist.
pub async fn reveal_value(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<ValueResponse>, (StatusCode, Json<serde_json::Value>)> {
    let owner = is_local_owner(&state, &headers);
    let store = snapshot_store(&state.svc.secrets).await;
    let secure_input = state.svc.secure_input();
    if !owner && secure_input.is_protected_vault_slot_in(store.id(), &name) {
        return Err(protected_secret_forbidden(&state, &name));
    }
    if codeterm_service_core::startup::is_telegram_host_secret_slot(&name) {
        let data_dir = state.svc.data_dir().to_path_buf();
        let v = tokio::task::spawn_blocking(move || {
            codeterm_service_core::startup::get_telegram_host_secret_value_at(&data_dir)
        })
        .await
        .map_err(|error| {
            map_error(SecretError::Backend {
                message: format!("host secret read task: {error}"),
            })
        })?
        .map_err(map_error)?;
        return Ok(Json(ValueResponse {
            item_id: v.item_id,
            name: v.name,
            value: v.value.expose_secret().to_string(),
            notes: v.notes,
        }));
    }
    let v = store.get(&name).await.map_err(|error| {
        if let SecretError::Ambiguous { candidates } = &error {
            if !supports_vault_slot_agent_access(store.id()) && !candidates.is_empty() {
                let short_name: String = name.chars().take(64).collect();
                let short_name = bounded_reason(&short_name);
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "error": {
                            "kind": "ambiguous",
                            "message": format!(
                                "Bitwarden items named {short_name}: {} candidates shown. Use an item ID.",
                                candidates.len()
                            ),
                        }
                    })),
                );
            }
        }
        map_error(error)
    })?;
    if !owner && secure_input.is_protected_vault_slot_in(store.id(), &v.name) {
        return Err(protected_secret_forbidden(&state, &v.name));
    }
    Ok(Json(ValueResponse {
        item_id: v.item_id,
        name: v.name,
        value: v.value.expose_secret().to_string(),
        notes: v.notes,
    }))
}

fn protected_secret_forbidden(
    state: &AppState,
    name: &str,
) -> (StatusCode, Json<serde_json::Value>) {
    let (reason, message) = if is_always_owner_only_vault_slot(name) {
        (
            "reserved_slot",
            "This secret is reserved for Domios and cannot be read by agents.".to_string(),
        )
    } else if let Some(load_err) = state.svc.secure_input().protected_slots_load_error() {
        (
            "protected_list_unreadable",
            format!(
                "All vault secrets are protected from agents because the protected-secrets list could not be loaded ({load_err}). Repair or remove that file and restart Domios."
            ),
        )
    } else {
        (
            "owner_protected",
            "This secret is protected from agents. To let agents on this computer use it, open Settings > Secrets and turn on \"Agents on this computer can use this key\" for this entry.".to_string(),
        )
    };
    (
        StatusCode::FORBIDDEN,
        Json(serde_json::json!({
            "error": {
                "kind": "forbidden",
                "reason": reason,
                "message": message,
            }
        })),
    )
}

fn system_secret_switch_forbidden() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::FORBIDDEN,
        Json(serde_json::json!({
            "error": {
                "kind": "forbidden",
                "message": "This secret is reserved for Domios and cannot be changed with this switch.",
            }
        })),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetAgentAccessBody {
    pub agent_usable: bool,
}

/// Local owner-only toggle for whether local agents may read a non-system vault secret.
pub async fn set_item_agent_access(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(body): Json<SetAgentAccessBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !is_local_owner(&state, &headers) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": {
                    "kind": "forbidden",
                    "message": "Only the local human owner can change whether agents may use a secret.",
                }
            })),
        ));
    }
    if is_system_vault_slot(&name) {
        return Err(system_secret_switch_forbidden());
    }
    let store = snapshot_store(&state.svc.secrets).await;
    if !supports_vault_slot_agent_access(store.id()) {
        return Err(map_error(SecretError::BadRequest {
            message: "Bitwarden entries do not have a per-key agent access setting.".into(),
        }));
    }
    let existing = store.get(&name).await.map_err(map_error)?;
    if is_system_vault_slot(&existing.name) {
        return Err(system_secret_switch_forbidden());
    }
    let canonical_name = existing.name;
    let agent_usable = state
        .svc
        .secure_input()
        .set_vault_slot_agent_access(&canonical_name, body.agent_usable)
        .map_err(|err| {
            let (status, kind) = match err {
                SecureInputError::Forbidden(_) => (StatusCode::FORBIDDEN, "forbidden"),
                SecureInputError::Internal(_) => (StatusCode::INTERNAL_SERVER_ERROR, "internal"),
                _ => (StatusCode::BAD_REQUEST, "bad_request"),
            };
            (
                status,
                Json(serde_json::json!({
                    "error": {
                        "kind": kind,
                        "message": err.message(),
                    }
                })),
            )
        })?;
    emit_secrets_changed(&state.svc);
    Ok(Json(serde_json::json!({
        "ok": true,
        "name": canonical_name,
        "agent_usable": agent_usable,
        "always_owner_only": false,
    })))
}

#[derive(Deserialize)]
pub struct SaveBody {
    pub name: String,
    pub value: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub organization: Option<String>,
    #[serde(default)]
    pub collection: Option<String>,
    #[serde(default)]
    pub overwrite: bool,
}

pub async fn save_item(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(body): Json<SaveBody>,
) -> Result<Json<SecretRef>, (StatusCode, Json<serde_json::Value>)> {
    let owner = is_local_owner(&state, &headers);
    let store = snapshot_store(&state.svc.secrets).await;
    if !owner
        && state
            .svc
            .secure_input()
            .is_protected_vault_slot_in(store.id(), &body.name)
    {
        return Err(protected_secret_forbidden(&state, &body.name));
    }
    let notes = if owner {
        body.notes
    } else {
        body.notes.map(|n| {
            n.replace(
                codeterm_service_core::service::secure_input::PROTECTED_VAULT_NOTE_MARKER,
                "",
            )
        })
    };
    let r = save_vault_secret(
        &state.svc,
        &*store,
        VaultSaveInput {
            name: body.name,
            value: SecretString::from(body.value),
            notes,
            folder: body.folder,
            organization: body.organization,
            collection: body.collection,
            overwrite: body.overwrite,
        },
    )
    .await
    .map_err(map_error)?;
    Ok(Json(r))
}

pub async fn delete_item(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let owner = is_local_owner(&state, &headers);
    let store = snapshot_store(&state.svc.secrets).await;
    let secure_input = state.svc.secure_input();
    if !owner && secure_input.is_protected_vault_slot_in(store.id(), &name) {
        return Err(protected_secret_forbidden(&state, &name));
    }
    if codeterm_service_core::startup::is_telegram_host_secret_slot(&name) {
        let data_dir = state.svc.data_dir().to_path_buf();
        tokio::task::spawn_blocking(move || {
            codeterm_service_core::startup::delete_telegram_host_token_at(&data_dir)
        })
        .await
        .map_err(|error| {
            map_error(SecretError::Backend {
                message: format!("host secret delete task: {error}"),
            })
        })?
        .map_err(map_error)?;
        emit_secrets_changed(&state.svc);
        return Ok(Json(serde_json::json!({"ok": true, "name": name})));
    }
    let manage_access = supports_vault_slot_agent_access(store.id());
    let resolved_name = match store.get(&name).await {
        Ok(existing) => {
            if !owner && secure_input.is_protected_vault_slot_in(store.id(), &existing.name) {
                return Err(protected_secret_forbidden(&state, &existing.name));
            }
            existing.name
        }
        Err(error) if !owner && !manage_access => return Err(map_error(error)),
        Err(_) => name.clone(),
    };
    store.delete(&name).await.map_err(map_error)?;
    if manage_access {
        secure_input.unmark_protected_vault_slot(&resolved_name);
    }
    emit_secrets_changed(&state.svc);
    Ok(Json(serde_json::json!({"ok": true, "name": name})))
}

pub async fn organizations(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let store = state.svc.secrets.read().await;
    let orgs = store.organizations().await.map_err(map_error)?;
    drop(store);
    let pairs: Vec<(String, String)> = orgs
        .iter()
        .map(|o| (o.id.clone(), o.name.clone()))
        .collect();
    state
        .svc
        .secure_input()
        .cache_vault_scope_names(Some(&pairs), None);
    Ok(Json(serde_json::json!({"organizations": orgs})))
}

#[derive(Deserialize)]
pub struct CollectionsQuery {
    #[serde(default)]
    pub organization: Option<String>,
}

pub async fn collections(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<CollectionsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let store = state.svc.secrets.read().await;
    let colls = store
        .collections(q.organization.as_deref())
        .await
        .map_err(map_error)?;
    drop(store);
    let pairs: Vec<(String, String)> = colls
        .iter()
        .map(|c| (c.id.clone(), c.name.clone()))
        .collect();
    state
        .svc
        .secure_input()
        .cache_vault_scope_names(None, Some(&pairs));
    Ok(Json(serde_json::json!({"collections": colls})))
}

#[derive(Deserialize)]
pub struct SwitchBackendBody {
    pub backend: String,
    /// Optional Bitwarden / Vaultwarden server URL — only honored when
    /// `backend == "bitwarden"`.
    #[serde(default)]
    pub bitwarden_server_url: Option<String>,
}

/// Atomic backend swap. Persists the choice to config IMMEDIATELY (no
/// "Save" step) and reconstructs the active store. The previous backend's
/// in-process state is dropped, but persisted creds (e.g. Bitwarden session
/// in `.secrets`) are kept so switching back is seamless.
pub async fn switch_backend(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<SwitchBackendBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    // registered into the secret registry (e.g. the Bitwarden plugin).
    if codeterm_service_core::secrets::get_factory(&body.backend).is_none()
        && !state
            .svc
            .ext::<std::sync::Arc<codeterm_service_core::secrets::SecretRegistry>>()
            .contains(&body.backend)
    {
        return Err(map_error(SecretError::BadRequest {
            message: format!("unknown backend: {}", body.backend),
        }));
    }

    if let Some(url) = body.bitwarden_server_url.as_deref() {
        if !codeterm_service_core::secrets::is_valid_http_url(url) {
            return Err(map_error(SecretError::BadRequest {
                message: format!("invalid server URL: {}", url),
            }));
        }
    }

    let config_state = state.config.clone();
    let backend = body.backend.clone();
    let server_url = body.bitwarden_server_url.clone();
    let cfg = tokio::task::spawn_blocking(move || {
        let mut cfg = config_state.lock().clone();
        cfg.integrations.secrets.backend = backend;
        if let Some(url) = server_url {
            let entry = cfg
                .plugins
                .entry("bitwarden".to_string())
                .or_insert_with(|| serde_json::json!({}));
            if let Some(object) = entry.as_object_mut() {
                object.insert("serverUrl".into(), serde_json::json!(url));
            }
        }
        codeterm_service_core::config::save_config_and_apply(&config_state, cfg)
    })
    .await
    .map_err(|error| {
        map_error(SecretError::Backend {
            message: format!("save config task: {error}"),
        })
    })?
    .map_err(|error| {
        map_error(SecretError::Backend {
            message: format!("save config: {error}"),
        })
    })?;
    let new_store = codeterm_service_core::secrets::build_active_store(
        &cfg.integrations.secrets,
        state
            .svc
            .ext::<std::sync::Arc<codeterm_service_core::secrets::SecretRegistry>>(),
    );
    if let Err(e) = new_store.init().await {
        log::warn!("[secrets] init on swap to '{}' failed: {}", body.backend, e);
    }
    {
        let mut guard = state.svc.secrets.write().await;
        *guard = new_store;
    }

    // Read the new status so the caller can update its UI in one round-trip.
    let store = state.svc.secrets.read().await;
    let st = store.status().await;
    let fallback = store.fallback();
    let configured_backend = fallback
        .as_ref()
        .map(|entry| entry.configured_backend.clone())
        .unwrap_or_else(|| store.id().to_string());
    Ok(Json(serde_json::json!({
        "ok": true,
        "backend": store.id(),
        "configured_backend": configured_backend,
        "fallback_active": fallback.is_some(),
        "status": st,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use codeterm_service_core::secrets::StoreStatus;

    use async_trait::async_trait;
    use codeterm_service_core::secrets::{
        ListFilter, SaveRequest, SecretRef, SecretStore, SecretValue, StoreCapabilities,
        UnlockCredentials,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Records the consent bit exactly as the backend receives it.
    struct ConsentRecordingStore {
        caps: StoreCapabilities,
        saw_consent: AtomicBool,
    }

    #[async_trait]
    impl SecretStore for ConsentRecordingStore {
        fn id(&self) -> &'static str {
            "consent-recording"
        }
        fn capabilities(&self) -> StoreCapabilities {
            self.caps
        }
        fn auto_unlock_armed(&self) -> bool {
            false
        }
        async fn status(&self) -> StoreStatus {
            StoreStatus::Locked { endpoint: None }
        }
        async fn unlock(&self, creds: UnlockCredentials) -> Result<(), SecretError> {
            self.saw_consent
                .store(creds.persist_for_auto_unlock, Ordering::SeqCst);
            Ok(())
        }
        async fn lock(&self) -> Result<(), SecretError> {
            Ok(())
        }
        async fn logout(&self) -> Result<(), SecretError> {
            Ok(())
        }
        async fn save(&self, _: SaveRequest) -> Result<SecretRef, SecretError> {
            Err(SecretError::Locked)
        }
        async fn get(&self, _: &str) -> Result<SecretValue, SecretError> {
            Err(SecretError::Locked)
        }
        async fn list(&self, _: ListFilter) -> Result<Vec<SecretRef>, SecretError> {
            Err(SecretError::Locked)
        }
        async fn search(&self, _: &str) -> Result<Vec<SecretRef>, SecretError> {
            Err(SecretError::Locked)
        }
        async fn delete(&self, _: &str) -> Result<(), SecretError> {
            Err(SecretError::Locked)
        }
    }

    fn recording(caps: StoreCapabilities) -> ConsentRecordingStore {
        ConsentRecordingStore {
            caps,
            saw_consent: AtomicBool::new(false),
        }
    }

    /// Drives the real wire shape the CLI and UI send, through the real
    /// conversion, into a backend that records what arrived.
    async fn consent_seen_by_backend(wire: &str, caps: StoreCapabilities) -> bool {
        let body: UnlockBody = serde_json::from_str(wire).expect("parse unlock body");
        let creds = body.into_credentials();
        let store = recording(caps);
        codeterm_service_core::secrets::check_persist_consent(
            &store,
            creds.persist_for_auto_unlock,
        )
        .expect("consent allowed");
        store.unlock(creds).await.expect("unlock");
        store.saw_consent.load(Ordering::SeqCst)
    }

    #[tokio::test]
    async fn explicit_arm_request_reaches_the_backend_as_consent() {
        let wire = r#"{"master_password":"synthetic-not-a-credential-0000","persist_for_auto_unlock":true}"#;
        assert!(consent_seen_by_backend(wire, StoreCapabilities::AUTO_UNLOCK).await);
    }

    #[tokio::test]
    async fn ordinary_unlock_reaches_the_backend_without_consent() {
        // Password login, API-key login, and a bare arm-less body all omit the
        // field; omission must arrive as false, never as "unspecified".
        let wires = [
            r#"{"master_password":"synthetic-not-a-credential-0000","email":"user@example.test"}"#,
            r#"{"master_password":"synthetic-not-a-credential-0000","api_key_client_id":"cid","api_key_client_secret":"csec"}"#,
            r#"{"master_password":"synthetic-not-a-credential-0000","persist_for_auto_unlock":false}"#,
        ];
        for wire in wires {
            assert!(
                !consent_seen_by_backend(wire, StoreCapabilities::AUTO_UNLOCK).await,
                "wire must not arm: {wire}"
            );
        }
    }

    #[tokio::test]
    async fn a_non_declaring_backend_refuses_the_consent_bit() {
        let wire = r#"{"master_password":"synthetic-not-a-credential-0000","persist_for_auto_unlock":true}"#;
        let body: UnlockBody = serde_json::from_str(wire).expect("parse unlock body");
        let creds = body.into_credentials();
        let store = recording(StoreCapabilities::NONE);
        let refused = codeterm_service_core::secrets::check_persist_consent(
            &store,
            creds.persist_for_auto_unlock,
        );
        assert!(matches!(refused, Err(SecretError::BadRequest { .. })));
        assert_eq!(map_error(refused.unwrap_err()).0, StatusCode::BAD_REQUEST);
        assert!(!store.saw_consent.load(Ordering::SeqCst));
    }

    /// The full chain a real caller drives: wire JSON, into credentials, into the
    /// argument the JS backend receives.
    fn consent_across_the_js_boundary(wire: &str) -> serde_json::Value {
        let body: UnlockBody = serde_json::from_str(wire).expect("parse unlock body");
        codeterm_service_core::secrets::js_backend::unlock_args(&body.into_credentials())
    }

    #[test]
    fn ordinary_unlock_serializes_an_explicit_false_to_the_plugin() {
        // Omission must not reach the plugin as an absent field to guess at.
        let wires = [
            r#"{"master_password":"synthetic-not-a-credential-0000","email":"user@example.test"}"#,
            r#"{"master_password":"synthetic-not-a-credential-0000","api_key_client_id":"cid","api_key_client_secret":"csec"}"#,
        ];
        for wire in wires {
            let args = consent_across_the_js_boundary(wire);
            let field = args
                .get("persistForAutoUnlock")
                .unwrap_or_else(|| panic!("field must be present for {wire}"));
            assert!(field.is_boolean(), "must be a bool, got {field} for {wire}");
            assert_eq!(*field, serde_json::json!(false), "wire: {wire}");
            assert!(args.to_string().contains("\"persistForAutoUnlock\":false"));
        }
    }

    #[test]
    fn explicit_arm_serializes_true_to_the_plugin() {
        let wire = r#"{"master_password":"synthetic-not-a-credential-0000","persist_for_auto_unlock":true}"#;
        let args = consent_across_the_js_boundary(wire);
        assert_eq!(args["persistForAutoUnlock"], serde_json::json!(true));
        assert!(args.to_string().contains("\"persistForAutoUnlock\":true"));
    }

    /// Smoke test for the error→HTTP mapping. Each variant must land on a
    /// stable status code so CLI exit codes stay consistent across releases.
    #[test]
    fn error_status_mapping() {
        let cases = [
            (SecretError::LoggedOut, StatusCode::UNAUTHORIZED),
            (SecretError::Locked, StatusCode::LOCKED),
            (SecretError::NotFound, StatusCode::NOT_FOUND),
            (
                SecretError::Ambiguous {
                    candidates: vec!["a".into()],
                },
                StatusCode::CONFLICT,
            ),
            (SecretError::AlreadyExists, StatusCode::CONFLICT),
            (
                SecretError::BadRequest {
                    message: "bad".into(),
                },
                StatusCode::BAD_REQUEST,
            ),
            (
                SecretError::Backend {
                    message: "down".into(),
                },
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (
                SecretError::WriteUncertain {
                    message: "remote save outcome is uncertain".into(),
                },
                StatusCode::SERVICE_UNAVAILABLE,
            ),
        ];
        for (e, expected) in cases {
            let (got, _) = map_error(e);
            assert_eq!(got, expected);
        }
        let (status, Json(body)) = map_error(SecretError::WriteUncertain {
            message: "remote save outcome is uncertain".into(),
        });
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["error"]["kind"], "write_uncertain");
    }

    #[test]
    fn sanitize_echoed_strips_control_chars() {
        // ANSI title-set: "\x1b]0;NEW TITLE\x07"
        let evil = "url \x1b]0;PWNED\x07 here";
        let cleaned = sanitize_echoed(evil);
        assert!(!cleaned.contains('\x1b'));
        assert!(!cleaned.contains('\x07'));
        assert!(cleaned.contains("url "));
        assert!(cleaned.contains(" here"));
    }

    #[test]
    fn sanitize_echoed_drops_del_byte() {
        assert_eq!(sanitize_echoed("a\x7fb"), "ab");
    }

    #[test]
    fn store_status_serialization_uses_snake_case_tag() {
        let s = StoreStatus::Unlocked {
            user: Some("a@b.com".into()),
            transient: false,
            endpoint: Some("https://vault.bitwarden.com".into()),
        };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["status"], "unlocked");
        assert_eq!(v["user"], "a@b.com");
        assert_eq!(v["endpoint"], "https://vault.bitwarden.com");
    }

    #[test]
    fn a_backend_error_body_never_carries_the_backend_payload() {
        let sentinel = "SENTINEL-VALUE-7f3a";
        let payload = serde_json::json!({ "success": true, "data": { "object": "list", "data": [{
            "id": "i1", "name": "token", "revisionDate": "2026-01-01T00:00:00.000Z",
            "login": { "username": "u", "password": sentinel },
            "notes": sentinel, "fields": [{ "value": sentinel }],
        }]}})
        .to_string();
        let (status, Json(body)) = map_error(SecretError::Backend { message: payload });
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["error"]["kind"], "backend");
        assert!(!body.to_string().contains(sentinel));
    }

    #[tokio::test]
    async fn status_payload_surfaces_fallback_and_load_error_until_backend_activates() {
        let registry = std::sync::Arc::new(codeterm_service_core::secrets::SecretRegistry::new());
        let cfg = codeterm_service_core::config::schema::SecretsConfig {
            backend: "bitwarden".into(),
            ..Default::default()
        };
        let store = codeterm_service_core::secrets::build_active_store(&cfg, &registry);
        let load_errors = vec![codeterm_service_core::plugin::js_runtime::PluginLoadError {
            id: "bitwarden".into(),
            path: std::path::PathBuf::from("/plugins/bitwarden/plugin.json"),
            message: "load failed: incompatible: hostApi Some(2) requires hostIoJobs=true".into(),
            at_ms: 1,
            kept_previous: false,
        }];

        let before = status_payload(&*store, store.status().await, &load_errors);
        assert_eq!(before["backend"], "local");
        assert_eq!(before["configured_backend"], "bitwarden");
        assert_eq!(before["fallback_active"], true);
        let reason = before["fallback_reason"].as_str().unwrap();
        assert!(reason.contains("bitwarden"), "{reason}");
        assert!(reason.contains("hostIoJobs"), "{reason}");
        assert!(reason.contains("local"), "{reason}");

        registry.register(
            "bitwarden",
            std::sync::Arc::new(recording(StoreCapabilities::AUTO_UNLOCK)),
        );
        let after = status_payload(&*store, store.status().await, &[]);
        assert_eq!(after["backend"], "consent-recording");
        assert_eq!(after["configured_backend"], "consent-recording");
        assert_eq!(after["fallback_active"], false);
        assert!(after["fallback_reason"].is_null());
    }
}
