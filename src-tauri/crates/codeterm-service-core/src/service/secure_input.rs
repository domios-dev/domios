//! General owner-submitted secure input requests for local and Full-access mesh machines.
//!
//! Agents may create a request naming a machine, explicit consumer, kind, and reason, and may
//! poll its typed status. Only the local human Owner may submit a value, which is delivered
//! directly to the target consumer, zeroized on drop, never logged or echoed, and never
//! revealed back to agents.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::service::agent_runtime::login::SecretString;
use crate::service::ServiceContext;

mod assisted_start;
mod browser_action;
mod plugin_input;
mod protected_slots;
mod provider_delivery;
mod retry;
mod vault_delivery;
pub use browser_action::{
    redact_view_for_requester, sanitize_detail, scrub_secret, scrub_urls_from_text,
    validate_official_provider_login_url, zeroize_secure_input_json_value,
    SecureInputBrowserAction, SecureInputLoginMethodOption,
};
pub use plugin_input::{
    is_plugin_config_disabled, kind_to_plugin_input, resolve_local_plugin_input,
    SecureInputPluginMeta,
};
use protected_slots::load_protected_slots;
pub use protected_slots::{
    is_always_owner_only_vault_slot, is_reserved_vault_slot, is_system_vault_slot,
    supports_vault_slot_agent_access,
};
use retry::{CODE_OWNER_REFUSED, CODE_REQUESTER_CANCELLED};
pub use vault_delivery::{save_vault_secret, VaultSaveInput};

pub const SECURE_INPUT_CHANGED_EVENT: &str = "secure-input-requests-changed";
pub const SECRETS_CHANGED_EVENT: &str = "secrets-changed";
pub const DEFAULT_TTL_SECS: u64 = 300;
pub const MAX_TTL_SECS: u64 = 900;
pub const MAX_ACTIVE_REQUESTS: usize = 64;
pub const MAX_PENDING_PER_TAB: usize = 8;
pub const MAX_RETAINED_REQUESTS: usize = 128;
pub const MAX_TARGET_DEDUPE_IDS: usize = 512;
pub const MAX_PROTECTED_SLOTS: usize = 2048;
pub const MAX_REASON_CHARS: usize = 280;
pub const MAX_VAULT_NAME_CHARS: usize = 128;
pub const MAX_VALUE_BYTES: usize = 16_384;
pub const VAULT_SAVE_TIMEOUT_SECS: u64 = 60;
pub const PROTECTED_VAULT_NOTE_MARKER: &str = "domios:secure-input:owner-only";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecureInputKind {
    Code,
    Token,
    Password,
    Key,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecureInputStatus {
    Pending,
    Submitting,
    Delivered,
    Refused,
    Expired,
    Uncertain,
}

impl SecureInputStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Pending | Self::Submitting)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SecureInputConsumer {
    ProviderLogin {
        tab_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        login_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        nonce: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        epoch: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        method_id: Option<String>,
    },
    VaultSlot {
        name: String,
        #[serde(default)]
        overwrite: bool,
    },
    ProviderKey {
        provider_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        method_id: Option<String>,
    },
    PluginInput {
        plugin_id: String,
        slot: String,
    },
}

#[derive(Clone, Debug, Default)]
pub struct ConsumerParseOptions {
    pub overwrite: bool,
    pub provider_id: Option<String>,
    pub account: Option<String>,
    pub login_id: Option<String>,
    pub session_id: Option<String>,
    pub nonce: Option<String>,
    pub epoch: Option<u64>,
    pub tab_id: Option<String>,
    pub method_id: Option<String>,
}

impl SecureInputConsumer {
    pub fn parse_target(raw: &str, opts: ConsumerParseOptions) -> Result<Self, String> {
        let trimmed = raw.trim();
        let consumer = if let Some(tab) = trimmed.strip_prefix("provider-login:") {
            Self::ProviderLogin {
                tab_id: tab.to_owned(),
                provider_id: clean_optional(opts.provider_id),
                account: clean_optional(opts.account),
                login_id: clean_optional(opts.login_id),
                session_id: clean_optional(opts.session_id),
                nonce: clean_optional(opts.nonce),
                epoch: opts.epoch,
                method_id: clean_optional(opts.method_id),
            }
        } else if let Some(name) = trimmed.strip_prefix("vault:") {
            Self::VaultSlot {
                name: name.to_owned(),
                overwrite: opts.overwrite,
            }
        } else if let Some(provider) = trimmed.strip_prefix("provider-key:") {
            Self::ProviderKey {
                provider_id: provider.to_owned(),
                tab_id: clean_optional(opts.tab_id),
                method_id: clean_optional(opts.method_id),
            }
        } else if let Some(rest) = trimmed.strip_prefix("plugin-input:") {
            let Some((plugin_id, slot)) = rest.split_once(':') else {
                return Err(
                    "Target plugin-input:<plugin-id>:<slot> requires both plugin id and slot id"
                        .to_string(),
                );
            };
            Self::PluginInput {
                plugin_id: plugin_id.to_owned(),
                slot: slot.to_owned(),
            }
        } else {
            return Err(
                "Target must be vault:<NAME>, provider-login:<tab>, provider-key:<provider>, or plugin-input:<plugin-id>:<slot>"
                    .to_string(),
            );
        };
        consumer.validate()?;
        Ok(consumer)
    }

    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::ProviderLogin {
                tab_id,
                provider_id,
                account,
                login_id,
                session_id,
                nonce,
                method_id,
                ..
            } => {
                validate_identifier("tab id", tab_id, 128)?;
                if let Some(provider) = provider_id.as_deref() {
                    validate_provider_id(provider)?;
                }
                if let Some(acc) = account.as_deref() {
                    validate_identifier("account", acc, 128)?;
                }
                if let Some(id) = login_id.as_deref() {
                    validate_identifier("login id", id, 128)?;
                }
                if let Some(id) = session_id.as_deref() {
                    validate_identifier("session id", id, 128)?;
                }
                if let Some(n) = nonce.as_deref() {
                    validate_identifier("nonce", n, 128)?;
                }
                if let Some(m) = method_id.as_deref() {
                    validate_identifier("method id", m, 64)?;
                }
                Ok(())
            }
            Self::VaultSlot { name, .. } => validate_vault_slot_name(name),
            Self::ProviderKey {
                provider_id,
                tab_id,
                method_id,
            } => {
                validate_provider_id(provider_id)?;
                if let Some(tab) = tab_id.as_deref() {
                    validate_identifier("tab id", tab, 128)?;
                }
                if let Some(m) = method_id.as_deref() {
                    validate_identifier("method id", m, 64)?;
                }
                Ok(())
            }
            Self::PluginInput { plugin_id, slot } => {
                codeterm_plugin::plugin_id::validate(plugin_id)?;
                codeterm_plugin::plugin_input::validate_slot_id(slot)?;
                Ok(())
            }
        }
    }

    pub fn validate_remote_requirements(&self) -> Result<(), String> {
        if let Self::ProviderLogin {
            provider_id,
            login_id,
            nonce,
            epoch,
            ..
        } = self
        {
            if provider_id.is_none() || login_id.is_none() || nonce.is_none() || epoch.is_none() {
                return Err(
                    "Remote provider-login requires provider_id, login_id, nonce, and epoch"
                        .to_owned(),
                );
            }
        }
        Ok(())
    }

    pub fn target_label(&self) -> String {
        match self {
            Self::ProviderLogin { tab_id, .. } => format!("provider-login:{tab_id}"),
            Self::VaultSlot { name, .. } => format!("vault:{name}"),
            Self::ProviderKey { provider_id, .. } => format!("provider-key:{provider_id}"),
            Self::PluginInput { plugin_id, slot } => format!("plugin-input:{plugin_id}:{slot}"),
        }
    }
}

fn clean_optional(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

pub fn validate_vault_slot_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name != name.trim() {
        return Err("Vault slot name must be non-empty without leading or trailing spaces".into());
    }
    if name == "." || name == ".." {
        return Err("Vault slot name must not be '.' or '..'".into());
    }
    if name.chars().count() > MAX_VAULT_NAME_CHARS {
        return Err(format!(
            "Vault slot name must be at most {MAX_VAULT_NAME_CHARS} characters"
        ));
    }
    if name.chars().any(|c| c.is_control() || c == '\0') {
        return Err("Vault slot name must not contain control characters".into());
    }
    if is_system_vault_slot(name) && !crate::startup::is_telegram_host_secret_slot(name) {
        return Err(format!(
            "Vault slot '{name}' is reserved for host authority"
        ));
    }
    Ok(())
}

pub fn validate_provider_id(provider: &str) -> Result<(), String> {
    if provider.is_empty() || provider.len() > 64 {
        return Err("Provider id must be 1..=64 characters".into());
    }
    if provider == "." || provider == ".." {
        return Err("Provider id must not be '.' or '..'".into());
    }
    if !provider
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("Provider id contains invalid characters".into());
    }
    Ok(())
}

fn validate_identifier(label: &str, value: &str, max_len: usize) -> Result<(), String> {
    if value.is_empty() || value.len() > max_len {
        return Err(format!("{label} must be 1..={max_len} characters"));
    }
    if value == "." || value == ".." {
        return Err(format!("{label} must not be '.' or '..'"));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err(format!("{label} contains invalid characters"));
    }
    Ok(())
}

pub fn validate_reason(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Secure input request requires a non-empty reason shown to the owner".into());
    }
    if trimmed.chars().count() > MAX_REASON_CHARS {
        return Err(format!(
            "Secure input reason must be at most {MAX_REASON_CHARS} characters"
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Secure input reason must not contain control characters".into());
    }
    Ok(trimmed.to_owned())
}

/// Metadata-only view of a secure input request. Never contains any secret bytes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecureInputRequestView {
    pub request_id: String,
    pub target_installation_id: String,
    pub target_machine_name: String,
    pub is_remote: bool,
    pub consumer: SecureInputConsumer,
    pub target_label: String,
    pub kind: SecureInputKind,
    pub reason: String,
    pub status: SecureInputStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal_code: Option<String>,
    /// The request that replaced this one when the owner tried again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retried_as: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_input: Option<SecureInputPluginMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_action: Option<SecureInputBrowserAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester_peer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_profile: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaiting_owner_start: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_start_methods: Option<Vec<SecureInputLoginMethodOption>>,
    /// Host-computed: true only on non-system `vault:<NAME>` cards so the owner can choose
    /// whether local agents on the target computer may use the saved key.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_agent_access_toggle: bool,
    /// Host-computed initial position of the switch on the card: false when overwriting an
    /// already-protected local slot so protection is preserved unless the owner turns it on.
    #[serde(default)]
    pub default_agent_access: bool,
    /// Optional human-readable default org/collection destination when configured locally.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_destination: Option<String>,
    /// Set once a `vault:<NAME>` request is delivered: whether agents on the target machine can use it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_usable: Option<bool>,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

impl SecureInputRequestView {
    pub fn redacted_for_requester(&self) -> Self {
        redact_view_for_requester(self)
    }
}

#[derive(Clone, Debug)]
pub struct SecureInputCreateParams {
    pub target_installation_id: String,
    pub target_machine_name: String,
    pub is_remote: bool,
    pub consumer: SecureInputConsumer,
    pub kind: SecureInputKind,
    pub reason: String,
    pub requester_tab_id: Option<String>,
    pub requester_peer_id: Option<String>,
    pub ttl_secs: Option<u64>,
    pub plugin_input: Option<SecureInputPluginMeta>,
    pub browser_action: Option<SecureInputBrowserAction>,
    pub target_profile: Option<String>,
    pub awaiting_owner_start: bool,
    pub owner_start_methods: Option<Vec<SecureInputLoginMethodOption>>,
    pub vault_destination: Option<String>,
    pub vault_access_managed_by_backend: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SecureInputDeliveryPayload {
    pub request_id: String,
    pub target_installation_id: String,
    pub consumer: SecureInputConsumer,
    pub kind: SecureInputKind,
    pub expires_at_ms: u64,
    pub value: SecretString,
    /// Owner's choice on `vault:<NAME>`. Absent from older peers defaults to false (protected).
    #[serde(default)]
    pub allow_agent_access: bool,
}

impl std::fmt::Debug for SecureInputDeliveryPayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecureInputDeliveryPayload")
            .field("request_id", &self.request_id)
            .field("target_installation_id", &self.target_installation_id)
            .field("consumer", &self.consumer)
            .field("kind", &self.kind)
            .field("expires_at_ms", &self.expires_at_ms)
            .field("allow_agent_access", &self.allow_agent_access)
            .field("value", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecureInputDeliveryResult {
    pub status: SecureInputStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_usable: Option<bool>,
}

impl SecureInputDeliveryResult {
    pub fn delivered() -> Self {
        Self {
            status: SecureInputStatus::Delivered,
            reason: None,
            refusal_code: None,
            agent_usable: None,
        }
    }

    pub fn delivered_vault(agent_usable: bool) -> Self {
        Self {
            status: SecureInputStatus::Delivered,
            reason: None,
            refusal_code: None,
            agent_usable: Some(agent_usable),
        }
    }

    pub fn refused(reason: impl Into<String>) -> Self {
        Self {
            status: SecureInputStatus::Refused,
            reason: Some(reason.into()),
            refusal_code: None,
            agent_usable: None,
        }
    }

    pub fn refused_with_code(code: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            status: SecureInputStatus::Refused,
            reason: Some(reason.into()),
            refusal_code: Some(code.into()),
            agent_usable: None,
        }
    }

    pub fn uncertain(reason: impl Into<String>) -> Self {
        Self {
            status: SecureInputStatus::Uncertain,
            reason: Some(reason.into()),
            refusal_code: None,
            agent_usable: None,
        }
    }

    pub fn uncertain_with_code(code: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            status: SecureInputStatus::Uncertain,
            reason: Some(reason.into()),
            refusal_code: Some(code.into()),
            agent_usable: None,
        }
    }

    pub fn expired(reason: impl Into<String>) -> Self {
        Self {
            status: SecureInputStatus::Expired,
            reason: Some(reason.into()),
            refusal_code: None,
            agent_usable: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SecureInputError {
    BadRequest(String),
    NotFound(String),
    Forbidden(String),
    Conflict(String),
    Internal(String),
}

impl SecureInputError {
    pub fn message(&self) -> &str {
        match self {
            Self::BadRequest(m)
            | Self::NotFound(m)
            | Self::Forbidden(m)
            | Self::Conflict(m)
            | Self::Internal(m) => m,
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct StoredRequest {
    view: SecureInputRequestView,
    in_flight: bool,
}

#[derive(Default)]
struct RegistryInner {
    requests: HashMap<String, StoredRequest>,
    order: VecDeque<String>,
    delivered_target_ids: VecDeque<String>,
    delivered_target_set: HashSet<String>,
    protected_vault_slots: HashSet<String>,
    protected_slots_path: Option<PathBuf>,
    protected_slots_load_error: Option<String>,
    vault_org_names: HashMap<String, String>,
    vault_coll_names: HashMap<String, String>,
}

pub struct SecureInputRegistry {
    inner: Mutex<RegistryInner>,
}

impl Default for SecureInputRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SecureInputRegistry {
    pub fn new() -> Self {
        Self::new_at(None)
    }

    pub fn new_at(protected_slots_path: Option<PathBuf>) -> Self {
        let (protected_vault_slots, protected_slots_load_error) = protected_slots_path
            .as_deref()
            .map(load_protected_slots)
            .unwrap_or_else(|| (HashSet::new(), None));
        Self {
            inner: Mutex::new(RegistryInner {
                protected_vault_slots,
                protected_slots_path,
                protected_slots_load_error,
                ..RegistryInner::default()
            }),
        }
    }

    pub fn create(
        &self,
        params: SecureInputCreateParams,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        Self::create_locked(&mut self.inner.lock(), params, now)
    }

    fn create_locked(
        inner: &mut RegistryInner,
        params: SecureInputCreateParams,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        if params.target_installation_id.trim().is_empty() {
            return Err(SecureInputError::BadRequest(
                "Target machine installation id is required".into(),
            ));
        }
        params
            .consumer
            .validate()
            .map_err(SecureInputError::BadRequest)?;
        if params.awaiting_owner_start {
            if !params.is_remote
                || !matches!(
                    params.consumer,
                    SecureInputConsumer::ProviderLogin {
                        provider_id: Some(_),
                        ..
                    }
                )
            {
                return Err(SecureInputError::BadRequest(
                    "Owner-authorized start is only valid for remote provider-login requests with a provider id"
                        .into(),
                ));
            }
        } else if params.is_remote {
            params
                .consumer
                .validate_remote_requirements()
                .map_err(SecureInputError::BadRequest)?;
        }
        let reason = validate_reason(&params.reason).map_err(SecureInputError::BadRequest)?;
        let ttl_secs = params
            .ttl_secs
            .unwrap_or(DEFAULT_TTL_SECS)
            .clamp(30, MAX_TTL_SECS);
        let request_id = format!("sir_{}", uuid::Uuid::new_v4().simple());
        let target_label = params.consumer.target_label();
        let (allow_agent_access_toggle, default_agent_access) = match &params.consumer {
            SecureInputConsumer::VaultSlot { name, .. }
                if params.vault_access_managed_by_backend && !is_system_vault_slot(name) =>
            {
                (false, true)
            }
            SecureInputConsumer::VaultSlot { name, .. } if !is_system_vault_slot(name) => {
                let already_protected = !params.is_remote
                    && (inner.protected_slots_load_error.is_some()
                        || inner
                            .protected_vault_slots
                            .contains(&name.trim().to_ascii_lowercase()));
                (true, !already_protected)
            }
            _ => (false, false),
        };
        let view = SecureInputRequestView {
            request_id: request_id.clone(),
            target_installation_id: params.target_installation_id,
            target_machine_name: params.target_machine_name,
            is_remote: params.is_remote,
            consumer: params.consumer,
            target_label,
            kind: params.kind,
            reason,
            status: SecureInputStatus::Pending,
            reason_detail: None,
            refusal_code: None,
            retried_as: None,
            plugin_input: params.plugin_input,
            browser_action: params.browser_action,
            requester_tab_id: params.requester_tab_id.clone(),
            requester_peer_id: params.requester_peer_id.clone(),
            target_profile: params.target_profile,
            awaiting_owner_start: params.awaiting_owner_start,
            owner_start_methods: params.owner_start_methods,
            allow_agent_access_toggle,
            default_agent_access,
            vault_destination: params.vault_destination,
            agent_usable: None,
            created_at_ms: now,
            expires_at_ms: now.saturating_add(ttl_secs.saturating_mul(1000)),
        };

        expire_stale_locked(inner, now);
        let active_count = inner
            .requests
            .values()
            .filter(|entry| entry.in_flight || entry.view.status.is_active())
            .count();
        if active_count >= MAX_ACTIVE_REQUESTS {
            return Err(SecureInputError::Conflict(
                "Too many active secure input requests; resolve or cancel older requests first"
                    .into(),
            ));
        }
        if let Some(peer_id) = params.requester_peer_id.as_deref() {
            let peer_active = inner
                .requests
                .values()
                .filter(|entry| {
                    (entry.in_flight || entry.view.status.is_active())
                        && entry.view.requester_peer_id.as_deref() == Some(peer_id)
                })
                .count();
            if peer_active >= MAX_PENDING_PER_TAB {
                return Err(SecureInputError::Conflict(
                    "Too many active secure input requests for this peer".into(),
                ));
            }
        } else if let Some(tab_id) = params.requester_tab_id.as_deref() {
            let tab_active = inner
                .requests
                .values()
                .filter(|entry| {
                    (entry.in_flight || entry.view.status.is_active())
                        && entry.view.requester_peer_id.is_none()
                        && entry.view.requester_tab_id.as_deref() == Some(tab_id)
                })
                .count();
            if tab_active >= MAX_PENDING_PER_TAB {
                return Err(SecureInputError::Conflict(
                    "Too many active secure input requests for this tab".into(),
                ));
            }
        }
        // Evict only settled entries so an agent cannot displace Pending or in-flight owner cards.
        while inner.order.len() >= MAX_RETAINED_REQUESTS {
            let settled_idx = inner.order.iter().position(|id| {
                inner
                    .requests
                    .get(id)
                    .is_none_or(|entry| !entry.in_flight && !entry.view.status.is_active())
            });
            let Some(idx) = settled_idx else {
                return Err(SecureInputError::Conflict(
                    "Secure input request queue is full of active requests".into(),
                ));
            };
            if let Some(evicted) = inner.order.remove(idx) {
                inner.requests.remove(&evicted);
            }
        }
        inner.order.push_back(request_id.clone());
        inner.requests.insert(
            request_id,
            StoredRequest {
                view: view.clone(),
                in_flight: false,
            },
        );
        Ok(view)
    }

    pub fn list(&self, now: u64) -> Vec<SecureInputRequestView> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        inner
            .order
            .iter()
            .rev()
            .filter_map(|id| inner.requests.get(id).map(|entry| entry.view.clone()))
            .collect()
    }

    pub fn get(&self, request_id: &str, now: u64) -> Option<SecureInputRequestView> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        inner
            .requests
            .get(request_id)
            .map(|entry| entry.view.clone())
    }

    /// Updates or clears `browser_action` in place on an existing `Pending` request without
    /// recreating it. Non-pending or in-flight requests always clear `browser_action` to `None`.
    pub fn update_browser_action(
        &self,
        request_id: &str,
        browser_action: Option<SecureInputBrowserAction>,
        now: u64,
    ) -> Option<(SecureInputRequestView, bool)> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        let entry = inner.requests.get_mut(request_id)?;
        let next = if entry.view.status == SecureInputStatus::Pending && !entry.in_flight {
            browser_action
        } else {
            None
        };
        let changed = entry.view.browser_action != next;
        entry.view.browser_action = next;
        Some((entry.view.clone(), changed))
    }

    /// Lists active `Pending` `ProviderLogin` requests matching an optional remote peer
    /// installation id or optional local tab id.
    pub fn pending_provider_login_requests(
        &self,
        remote_peer_id: Option<&str>,
        local_tab_id: Option<&str>,
        now: u64,
    ) -> Vec<SecureInputRequestView> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        inner
            .order
            .iter()
            .filter_map(|id| inner.requests.get(id))
            .filter(|entry| {
                if entry.in_flight || entry.view.status != SecureInputStatus::Pending {
                    return false;
                }
                let SecureInputConsumer::ProviderLogin { tab_id, .. } = &entry.view.consumer else {
                    return false;
                };
                if let Some(peer_id) = remote_peer_id {
                    return entry.view.is_remote && entry.view.target_installation_id == peer_id;
                }
                if let Some(local_tab) = local_tab_id {
                    return !entry.view.is_remote && tab_id == local_tab;
                }
                true
            })
            .map(|entry| entry.view.clone())
            .collect()
    }

    pub fn cancel(
        &self,
        request_id: &str,
        requester_tab: Option<&str>,
        is_owner: bool,
        detail: Option<&str>,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let code = if is_owner {
            CODE_OWNER_REFUSED
        } else {
            CODE_REQUESTER_CANCELLED
        };
        self.cancel_if(request_id, code, detail, now, |view| {
            is_owner
                || (view.requester_peer_id.is_none()
                    && view.requester_tab_id.as_deref() == requester_tab)
        })
    }

    pub fn cancel_for_peer(
        &self,
        request_id: &str,
        requester_peer_id: &str,
        requester_tab: Option<&str>,
        detail: Option<&str>,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        self.cancel_if(request_id, CODE_REQUESTER_CANCELLED, detail, now, |view| {
            view.requester_peer_id.as_deref() == Some(requester_peer_id)
                && (requester_tab.is_none() || view.requester_tab_id.as_deref() == requester_tab)
        })
    }

    fn cancel_if(
        &self,
        request_id: &str,
        code: &str,
        detail: Option<&str>,
        now: u64,
        authorized: impl FnOnce(&SecureInputRequestView) -> bool,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        let entry = inner.requests.get_mut(request_id).ok_or_else(|| {
            SecureInputError::NotFound(format!("Secure input request '{request_id}' not found"))
        })?;
        if !authorized(&entry.view) {
            return Err(SecureInputError::Forbidden(
                "Only the owner or the requesting caller may cancel this secure input request"
                    .into(),
            ));
        }
        if entry.in_flight || entry.view.status == SecureInputStatus::Submitting {
            return Err(SecureInputError::Conflict(
                "Secure input submission is already in flight and cannot be cancelled".into(),
            ));
        }
        if entry.view.status != SecureInputStatus::Pending {
            return Err(SecureInputError::Conflict(
                "This secure input request is already closed".into(),
            ));
        }
        entry.view.status = SecureInputStatus::Refused;
        entry.view.refusal_code = Some(code.to_owned());
        entry.view.browser_action = None;
        entry.view.reason_detail = Some(
            detail
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Refused")
                .to_owned(),
        );
        Ok(entry.view.clone())
    }

    /// Atomically claims a pending request for single-use owner submission, transitioning it
    /// to `Submitting` (`in_flight = true`). Rejects expired, settled, uncertain, in-flight,
    /// or mismatched-target requests.
    pub fn claim_submission(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        let entry = inner.requests.get_mut(request_id).ok_or_else(|| {
            SecureInputError::NotFound(format!("Secure input request '{request_id}' not found"))
        })?;
        if let Some(expected) = expected_installation_id {
            if entry.view.target_installation_id != expected {
                return Err(SecureInputError::Conflict(
                    "Secure input request target machine mismatch".into(),
                ));
            }
        }
        if entry.in_flight || entry.view.status == SecureInputStatus::Submitting {
            return Err(SecureInputError::Conflict(
                "Secure input request is already being submitted".into(),
            ));
        }
        if entry.view.awaiting_owner_start {
            return Err(SecureInputError::Conflict(
                "Owner must authorize and start sign-in on the target machine first".into(),
            ));
        }
        if entry.view.is_remote {
            entry
                .view
                .consumer
                .validate_remote_requirements()
                .map_err(SecureInputError::Conflict)?;
        }
        match entry.view.status {
            SecureInputStatus::Pending => {
                entry.in_flight = true;
                entry.view.status = SecureInputStatus::Submitting;
                Ok(entry.view.clone())
            }
            SecureInputStatus::Submitting => Err(SecureInputError::Conflict(
                "Secure input request is already being submitted".into(),
            )),
            SecureInputStatus::Delivered => Err(SecureInputError::Conflict(
                "Secure input request was already delivered and cannot be replayed".into(),
            )),
            SecureInputStatus::Uncertain => Err(SecureInputError::Conflict(
                "Previous submission outcome was uncertain; create a new request instead of replaying"
                    .into(),
            )),
            SecureInputStatus::Expired => Err(SecureInputError::Conflict(
                "Secure input request has expired".into(),
            )),
            SecureInputStatus::Refused => Err(SecureInputError::Conflict(
                "Secure input request was already refused".into(),
            )),
        }
    }

    pub fn settle_submission(
        &self,
        request_id: &str,
        status: SecureInputStatus,
        detail: Option<String>,
    ) -> Option<SecureInputRequestView> {
        self.settle_submission_with_code(request_id, status, detail, None)
    }

    pub fn settle_submission_with_code(
        &self,
        request_id: &str,
        status: SecureInputStatus,
        detail: Option<String>,
        refusal_code: Option<String>,
    ) -> Option<SecureInputRequestView> {
        self.settle_submission_with_outcome(
            request_id,
            &SecureInputDeliveryResult {
                status,
                reason: detail,
                refusal_code,
                agent_usable: None,
            },
        )
    }

    pub fn settle_submission_with_outcome(
        &self,
        request_id: &str,
        outcome: &SecureInputDeliveryResult,
    ) -> Option<SecureInputRequestView> {
        let mut inner = self.inner.lock();
        let entry = inner.requests.get_mut(request_id)?;
        entry.in_flight = false;
        entry.view.status = outcome.status;
        entry.view.browser_action = None;
        entry.view.reason_detail = outcome
            .reason
            .as_deref()
            .map(sanitize_detail)
            .filter(|s| !s.is_empty());
        entry.view.refusal_code = outcome
            .refusal_code
            .as_deref()
            .map(sanitize_detail)
            .filter(|s| !s.is_empty());
        entry.view.agent_usable = if outcome.status == SecureInputStatus::Delivered {
            outcome.agent_usable
        } else {
            None
        };
        Some(entry.view.clone())
    }

    /// Target-side single-use replay guard: returns `true` only on the first delivery attempt
    /// for a given `request_id`.
    pub fn claim_target_delivery(&self, request_id: &str) -> bool {
        let mut inner = self.inner.lock();
        if inner.delivered_target_set.contains(request_id) {
            return false;
        }
        while inner.delivered_target_ids.len() >= MAX_TARGET_DEDUPE_IDS {
            if let Some(oldest) = inner.delivered_target_ids.pop_front() {
                inner.delivered_target_set.remove(&oldest);
            }
        }
        inner.delivered_target_ids.push_back(request_id.to_owned());
        inner.delivered_target_set.insert(request_id.to_owned());
        true
    }
}

fn expire_stale_locked(inner: &mut RegistryInner, now: u64) {
    for entry in inner.requests.values_mut() {
        if entry.view.status == SecureInputStatus::Pending
            && !entry.in_flight
            && entry.view.expires_at_ms <= now
        {
            entry.view.status = SecureInputStatus::Expired;
            entry.view.browser_action = None;
            entry.view.reason_detail = Some("Request expired before submission".into());
        }
    }
}

/// Emits a metadata-free invalidation signal so the owner UI refreshes pending requests via the
/// owner-authenticated `GET /api/secure-input/requests` route. Never carries request IDs, targets,
/// reasons, or login bindings on the shared event bus.
pub fn emit_requests_changed(svc: &ServiceContext) {
    svc.ui
        .emit(SECURE_INPUT_CHANGED_EVENT, serde_json::json!({}));
}

/// Emits a metadata-free invalidation signal so Settings > Secrets refreshes saved entries immediately.
pub fn emit_secrets_changed(svc: &ServiceContext) {
    svc.ui.emit(SECRETS_CHANGED_EVENT, serde_json::json!({}));
}

/// Target-machine consumer delivery. Validates binding, expiry, and single-use dedupe,
/// routes the value strictly to the declared consumer, and never logs or echoes the secret.
pub async fn deliver_to_consumer(
    svc: &ServiceContext,
    own_installation_id: &str,
    is_remote_delivery: bool,
    payload: SecureInputDeliveryPayload,
    now: u64,
) -> SecureInputDeliveryResult {
    if payload.request_id.trim().is_empty() {
        return SecureInputDeliveryResult::refused("Missing secure input request id");
    }
    if payload.target_installation_id != own_installation_id {
        return SecureInputDeliveryResult::refused(
            "Secure input payload belongs to a different installation",
        );
    }
    if payload.expires_at_ms <= now {
        return SecureInputDeliveryResult::expired("Secure input request has expired");
    }
    if let Err(reason) = payload.consumer.validate() {
        return SecureInputDeliveryResult::refused(reason);
    }
    if is_remote_delivery {
        if let Err(reason) = payload.consumer.validate_remote_requirements() {
            return SecureInputDeliveryResult::refused(reason);
        }
    }
    let raw_len = payload.value.as_str().len();
    if payload.value.as_str().trim().is_empty() || raw_len > MAX_VALUE_BYTES {
        return SecureInputDeliveryResult::refused(
            "Secret value must be non-empty and within size limits",
        );
    }
    if payload.value.as_str().contains('\0') {
        return SecureInputDeliveryResult::refused("Secret value must not contain NUL bytes");
    }
    if !svc
        .secure_input()
        .claim_target_delivery(&payload.request_id)
    {
        return SecureInputDeliveryResult::refused("Secure input request was already consumed");
    }

    match payload.consumer {
        SecureInputConsumer::VaultSlot { name, overwrite } => {
            vault_delivery::deliver_vault_slot(
                svc,
                &name,
                overwrite,
                payload.allow_agent_access,
                payload.value,
            )
            .await
        }
        SecureInputConsumer::ProviderLogin {
            tab_id,
            provider_id,
            account,
            login_id,
            session_id,
            nonce,
            epoch,
            method_id,
        } => {
            provider_delivery::deliver_provider_login(
                svc,
                own_installation_id,
                &tab_id,
                provider_id,
                account,
                login_id,
                session_id,
                nonce,
                epoch,
                method_id,
                payload.value,
            )
            .await
        }
        SecureInputConsumer::ProviderKey {
            provider_id,
            tab_id,
            method_id,
        } => {
            provider_delivery::deliver_provider_key(
                svc,
                &provider_id,
                tab_id,
                method_id,
                payload.value,
            )
            .await
        }
        SecureInputConsumer::PluginInput { plugin_id, slot } => {
            plugin_input::deliver_plugin_input(
                svc,
                &payload.request_id,
                &plugin_id,
                &slot,
                payload.kind,
                payload.value,
            )
            .await
        }
    }
}

impl ServiceContext {
    pub fn secure_input(&self) -> &Arc<SecureInputRegistry> {
        self.ext_or_init(|| {
            let path = self
                .agent_pad_data_dir
                .join("secrets")
                .join("protected-vault-slots.json");
            Arc::new(SecureInputRegistry::new_at(Some(path)))
        })
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod vault_delivery_tests;
