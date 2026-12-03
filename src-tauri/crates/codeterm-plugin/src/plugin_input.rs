use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use async_trait::async_trait;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

pub const MAX_PLUGIN_INPUT_SLOTS: usize = 32;
pub const MAX_PLUGIN_INPUT_REASON_CHARS: usize = 280;
pub const MAX_PLUGIN_INPUT_VAULT_NAME_CHARS: usize = 128;
pub const MAX_ONE_SHOT_REPLAY_IDS: usize = 512;
pub const PLUGIN_VAULT_PREFIX: &str = "domios:plugin:";

pub fn zeroize_string(s: &mut String) {
    // SAFETY: writing zeroes over UTF-8 bytes produces valid NUL UTF-8 before clearing.
    unsafe {
        for byte in s.as_bytes_mut() {
            std::ptr::write_volatile(byte, 0);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    s.clear();
}

pub fn zeroize_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::String(s) => zeroize_string(s),
        serde_json::Value::Array(items) => {
            for item in items.iter_mut() {
                zeroize_json_value(item);
            }
        }
        serde_json::Value::Object(map) => {
            for val in map.values_mut() {
                zeroize_json_value(val);
            }
        }
        _ => {}
    }
}

#[derive(Clone, Default)]
pub struct SensitiveString(String);

impl SensitiveString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<String> for SensitiveString {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for SensitiveString {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl std::fmt::Debug for SensitiveString {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SensitiveString(<redacted>)")
    }
}

impl Drop for SensitiveString {
    fn drop(&mut self) {
        zeroize_string(&mut self.0);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginInputKind {
    Password,
    Code,
    Token,
    Key,
}

impl PluginInputKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::Code => "code",
            Self::Token => "token",
            Self::Key => "key",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginInputMode {
    OneShot,
    Persistent,
}

impl PluginInputMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OneShot => "one_shot",
            Self::Persistent => "persistent",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PluginInputSlotDecl {
    pub id: String,
    pub kind: PluginInputKind,
    pub mode: PluginInputMode,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginInputTrust {
    Core,
    Official,
    Untrusted,
}

impl PluginInputTrust {
    pub fn is_trusted(self) -> bool {
        matches!(self, Self::Core | Self::Official)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginInputRefusalCode {
    PluginTargetInvalid,
    PluginNotFound,
    PluginDisabled,
    PluginUntrusted,
    PluginSlotNotDeclared,
    PluginSlotKindMismatch,
    PluginSecretsGrantMissing,
    PluginVaultNameInvalid,
    PluginInputHandlerMissing,
    PluginInputReplayRefused,
    PluginInputDeliveryFailed,
    PluginInputDeliveryUncertain,
}

impl PluginInputRefusalCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PluginTargetInvalid => "plugin_target_invalid",
            Self::PluginNotFound => "plugin_not_found",
            Self::PluginDisabled => "plugin_disabled",
            Self::PluginUntrusted => "plugin_untrusted",
            Self::PluginSlotNotDeclared => "plugin_slot_not_declared",
            Self::PluginSlotKindMismatch => "plugin_slot_kind_mismatch",
            Self::PluginSecretsGrantMissing => "plugin_secrets_grant_missing",
            Self::PluginVaultNameInvalid => "plugin_vault_name_invalid",
            Self::PluginInputHandlerMissing => "plugin_input_handler_missing",
            Self::PluginInputReplayRefused => "plugin_input_replay_refused",
            Self::PluginInputDeliveryFailed => "plugin_input_delivery_failed",
            Self::PluginInputDeliveryUncertain => "plugin_input_delivery_uncertain",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginInputRefusal {
    pub code: PluginInputRefusalCode,
    pub message: String,
}

impl PluginInputRefusal {
    pub fn new(code: PluginInputRefusalCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PluginInputDeliveryOutcome {
    Delivered,
    Refused {
        code: PluginInputRefusalCode,
        message: String,
    },
    Uncertain {
        code: PluginInputRefusalCode,
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedPluginInputSlot {
    pub plugin_id: String,
    pub display_name: String,
    pub slot: PluginInputSlotDecl,
}

pub fn validate_slot_id(slot: &str) -> Result<(), String> {
    let bytes = slot.as_bytes();
    if slot.is_empty() || bytes.len() > 64 {
        return Err("plugin input slot id must be 1..=64 ASCII characters".into());
    }
    if slot == "." || slot == ".." {
        return Err("plugin input slot id must not be '.' or '..'".into());
    }
    let valid_head = bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit();
    let valid_tail = bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'.' | b'_' | b'-'));
    if !valid_head || !valid_tail {
        return Err(
            "plugin input slot id must match [a-z0-9][a-z0-9._-]{0,63} without colons or separators"
                .into(),
        );
    }
    Ok(())
}

pub fn validate_slot_reason(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("plugin input slot reason must be non-empty".into());
    }
    if trimmed.chars().count() > MAX_PLUGIN_INPUT_REASON_CHARS {
        return Err(format!(
            "plugin input slot reason must be at most {MAX_PLUGIN_INPUT_REASON_CHARS} characters"
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("plugin input slot reason must not contain control characters".into());
    }
    Ok(trimmed.to_owned())
}

pub fn plugin_vault_prefix(plugin_id: &str) -> String {
    format!("{PLUGIN_VAULT_PREFIX}{plugin_id}:")
}

pub fn validate_plugin_vault_name(plugin_id: &str, vault_name: &str) -> Result<(), String> {
    crate::plugin_id::validate(plugin_id)?;
    if vault_name.is_empty() || vault_name != vault_name.trim() {
        return Err(
            "plugin vault name must be non-empty without leading or trailing spaces".into(),
        );
    }
    if vault_name.chars().count() > MAX_PLUGIN_INPUT_VAULT_NAME_CHARS {
        return Err(format!(
            "plugin vault name must be at most {MAX_PLUGIN_INPUT_VAULT_NAME_CHARS} characters"
        ));
    }
    if vault_name.chars().any(|c| c.is_control() || c == '\0') {
        return Err("plugin vault name must not contain control characters".into());
    }
    let prefix = plugin_vault_prefix(plugin_id);
    let Some(suffix) = vault_name.strip_prefix(&prefix) else {
        return Err(format!(
            "plugin vault name '{vault_name}' must start with '{prefix}'"
        ));
    };
    validate_slot_id(suffix).map_err(|_| {
        format!("plugin vault name '{vault_name}' suffix must match [a-z0-9][a-z0-9._-]{{0,63}}")
    })
}

pub fn validate_manifest_slots(
    plugin_id: &str,
    slots: &mut [PluginInputSlotDecl],
) -> Result<(), String> {
    if slots.len() > MAX_PLUGIN_INPUT_SLOTS {
        return Err(format!(
            "plugin '{plugin_id}' declares more than {MAX_PLUGIN_INPUT_SLOTS} inputSlots"
        ));
    }
    let mut seen_ids = HashSet::new();
    let mut seen_vaults = HashSet::new();
    for slot in slots.iter_mut() {
        validate_slot_id(&slot.id)?;
        if !seen_ids.insert(slot.id.clone()) {
            return Err(format!(
                "plugin '{plugin_id}' declares duplicate input slot '{}'",
                slot.id
            ));
        }
        slot.reason = validate_slot_reason(&slot.reason)?;
        match slot.mode {
            PluginInputMode::OneShot => {
                if slot.vault_name.is_some() {
                    return Err(format!(
                        "one_shot input slot '{}' must not declare vaultName",
                        slot.id
                    ));
                }
            }
            PluginInputMode::Persistent => {
                let Some(vault_name) = slot.vault_name.as_deref() else {
                    return Err(format!(
                        "persistent input slot '{}' must declare vaultName",
                        slot.id
                    ));
                };
                validate_plugin_vault_name(plugin_id, vault_name)?;
                let key = vault_name.to_ascii_lowercase();
                if !seen_vaults.insert(key) {
                    return Err(format!(
                        "plugin '{plugin_id}' declares duplicate persistent vaultName '{vault_name}'"
                    ));
                }
            }
        }
    }
    Ok(())
}

pub fn scrub_sensitive(message: &str, secret: &str) -> String {
    let mut scrubbed = if secret.is_empty() {
        message.to_owned()
    } else {
        message.replace(secret, "<redacted>")
    };
    let trimmed = secret.trim();
    if !trimmed.is_empty() && trimmed != secret {
        scrubbed = scrubbed.replace(trimmed, "<redacted>");
    }
    let cleaned: String = scrubbed
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 240 {
        collapsed.chars().take(239).chain(['…']).collect()
    } else {
        collapsed
    }
}

#[allow(clippy::too_many_arguments)]
pub fn check_slot_eligibility(
    plugin_id: &str,
    display_name: &str,
    trust: PluginInputTrust,
    enabled: bool,
    config_disabled: bool,
    secrets_granted: bool,
    has_one_shot_handler: bool,
    slots: &[PluginInputSlotDecl],
    requested_slot: &str,
    requested_kind: PluginInputKind,
) -> Result<ResolvedPluginInputSlot, PluginInputRefusal> {
    if !enabled || config_disabled {
        return Err(PluginInputRefusal::new(
            PluginInputRefusalCode::PluginDisabled,
            format!("Plugin '{plugin_id}' is disabled"),
        ));
    }
    if !trust.is_trusted() {
        return Err(PluginInputRefusal::new(
            PluginInputRefusalCode::PluginUntrusted,
            format!("Plugin '{plugin_id}' is not a trusted core or official plugin"),
        ));
    }
    let Some(slot) = slots.iter().find(|entry| entry.id == requested_slot) else {
        return Err(PluginInputRefusal::new(
            PluginInputRefusalCode::PluginSlotNotDeclared,
            format!("Plugin '{plugin_id}' does not declare input slot '{requested_slot}'"),
        ));
    };
    if slot.kind != requested_kind {
        return Err(PluginInputRefusal::new(
            PluginInputRefusalCode::PluginSlotKindMismatch,
            format!(
                "Input slot '{plugin_id}:{requested_slot}' expects kind '{}', not '{}'",
                slot.kind.as_str(),
                requested_kind.as_str()
            ),
        ));
    }
    match slot.mode {
        PluginInputMode::OneShot => {
            if !has_one_shot_handler {
                return Err(PluginInputRefusal::new(
                    PluginInputRefusalCode::PluginInputHandlerMissing,
                    format!("Plugin '{plugin_id}' does not export onPluginInput"),
                ));
            }
        }
        PluginInputMode::Persistent => {
            if !secrets_granted {
                return Err(PluginInputRefusal::new(
                    PluginInputRefusalCode::PluginSecretsGrantMissing,
                    format!(
                        "Plugin '{plugin_id}' does not hold the secrets permission required for persistent slot '{requested_slot}'"
                    ),
                ));
            }
            let Some(vault_name) = slot.vault_name.as_deref() else {
                return Err(PluginInputRefusal::new(
                    PluginInputRefusalCode::PluginVaultNameInvalid,
                    format!(
                        "Persistent slot '{plugin_id}:{requested_slot}' is missing a plugin-owned vaultName"
                    ),
                ));
            };
            if let Err(err) = validate_plugin_vault_name(plugin_id, vault_name) {
                return Err(PluginInputRefusal::new(
                    PluginInputRefusalCode::PluginVaultNameInvalid,
                    err,
                ));
            }
        }
    }
    Ok(ResolvedPluginInputSlot {
        plugin_id: plugin_id.to_owned(),
        display_name: display_name.to_owned(),
        slot: slot.clone(),
    })
}

#[derive(Default)]
struct GateInner {
    order: VecDeque<String>,
    seen: HashSet<String>,
}

#[derive(Default)]
pub struct OneShotDeliveryGate {
    inner: Mutex<GateInner>,
}

impl OneShotDeliveryGate {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn claim(&self, request_id: &str) -> bool {
        let trimmed = request_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        let mut inner = self.inner.lock();
        if inner.seen.contains(trimmed) {
            return false;
        }
        while inner.order.len() >= MAX_ONE_SHOT_REPLAY_IDS {
            if let Some(oldest) = inner.order.pop_front() {
                inner.seen.remove(&oldest);
            }
        }
        inner.order.push_back(trimmed.to_owned());
        inner.seen.insert(trimmed.to_owned());
        true
    }
}

#[async_trait]
pub trait PluginInputConsumer: Send + Sync {
    fn id(&self) -> &str;
    fn display_name(&self) -> &str;
    fn trust(&self) -> PluginInputTrust;
    fn enabled(&self) -> bool;
    fn secrets_granted(&self) -> bool;
    fn has_one_shot_handler(&self) -> bool;
    fn slots(&self) -> &[PluginInputSlotDecl];
    async fn deliver_one_shot(
        &self,
        request_id: &str,
        slot: &str,
        kind: PluginInputKind,
        value: SensitiveString,
    ) -> PluginInputDeliveryOutcome;
}

pub type PluginInputRegistryHandle = Arc<PluginInputRegistry>;

#[derive(Default)]
pub struct PluginInputRegistry {
    consumers: RwLock<HashMap<String, Arc<dyn PluginInputConsumer>>>,
    one_shot_gate: OneShotDeliveryGate,
}

impl PluginInputRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, id: String, consumer: Arc<dyn PluginInputConsumer>) {
        self.consumers.write().insert(id, consumer);
    }

    pub fn unregister(&self, id: &str) {
        self.consumers.write().remove(id);
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn PluginInputConsumer>> {
        self.consumers.read().get(id).cloned()
    }

    pub fn resolve_slot(
        &self,
        plugin_id: &str,
        slot_id: &str,
        kind: PluginInputKind,
        config_disabled: bool,
    ) -> Result<(Arc<dyn PluginInputConsumer>, ResolvedPluginInputSlot), PluginInputRefusal> {
        let Some(consumer) = self.get(plugin_id) else {
            return Err(PluginInputRefusal::new(
                PluginInputRefusalCode::PluginNotFound,
                format!("Plugin '{plugin_id}' is not installed or active"),
            ));
        };
        let resolved = check_slot_eligibility(
            consumer.id(),
            consumer.display_name(),
            consumer.trust(),
            consumer.enabled(),
            config_disabled,
            consumer.secrets_granted(),
            consumer.has_one_shot_handler(),
            consumer.slots(),
            slot_id,
            kind,
        )?;
        Ok((consumer, resolved))
    }

    pub fn claim_one_shot(&self, request_id: &str) -> bool {
        self.one_shot_gate.claim(request_id)
    }

    pub fn owns_persistent_vault_slot(
        &self,
        plugin_id: &str,
        vault_name: &str,
        config_disabled: bool,
    ) -> bool {
        if validate_plugin_vault_name(plugin_id, vault_name).is_err() {
            return false;
        }
        let Some(consumer) = self.get(plugin_id) else {
            return false;
        };
        if !consumer.enabled()
            || config_disabled
            || !consumer.trust().is_trusted()
            || !consumer.secrets_granted()
        {
            return false;
        }
        consumer.slots().iter().any(|slot| {
            slot.mode == PluginInputMode::Persistent
                && slot.vault_name.as_deref() == Some(vault_name)
        })
    }
}

#[cfg(test)]
mod tests;
