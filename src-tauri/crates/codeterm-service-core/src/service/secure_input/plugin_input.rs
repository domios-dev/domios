use codeterm_plugin::plugin_input::{
    validate_plugin_vault_name, PluginInputDeliveryOutcome, PluginInputKind, PluginInputMode,
    PluginInputRefusal, PluginInputRefusalCode, PluginInputRegistryHandle, SensitiveString,
};
use serde::{Deserialize, Serialize};

use super::{SecureInputDeliveryResult, SecureInputKind};
use crate::service::agent_runtime::login::SecretString;
use crate::service::ServiceContext;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecureInputPluginMeta {
    pub plugin_id: String,
    pub display_name: String,
    pub slot: String,
    pub mode: PluginInputMode,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_name: Option<String>,
}

pub fn kind_to_plugin_input(kind: SecureInputKind) -> PluginInputKind {
    match kind {
        SecureInputKind::Password => PluginInputKind::Password,
        SecureInputKind::Code => PluginInputKind::Code,
        SecureInputKind::Token => PluginInputKind::Token,
        SecureInputKind::Key => PluginInputKind::Key,
    }
}

pub fn is_plugin_config_disabled(svc: &ServiceContext, plugin_id: &str) -> bool {
    svc.try_ext::<crate::config::ConfigState>()
        .is_some_and(|cfg| {
            cfg.lock()
                .plugins
                .get(plugin_id)
                .and_then(|entry| entry.get("enabled"))
                .and_then(serde_json::Value::as_bool)
                == Some(false)
        })
}

pub fn resolve_local_plugin_input(
    svc: &ServiceContext,
    plugin_id: &str,
    slot: &str,
    kind: SecureInputKind,
) -> Result<SecureInputPluginMeta, PluginInputRefusal> {
    let Some(registry) = svc.try_ext::<PluginInputRegistryHandle>() else {
        return Err(PluginInputRefusal::new(
            PluginInputRefusalCode::PluginNotFound,
            format!("Plugin '{plugin_id}' is not installed or active"),
        ));
    };
    let (_, resolved) = registry.resolve_slot(
        plugin_id,
        slot,
        kind_to_plugin_input(kind),
        is_plugin_config_disabled(svc, plugin_id),
    )?;
    Ok(SecureInputPluginMeta {
        plugin_id: resolved.plugin_id,
        display_name: resolved.display_name,
        slot: resolved.slot.id,
        mode: resolved.slot.mode,
        reason: resolved.slot.reason,
        vault_name: resolved.slot.vault_name,
    })
}

pub(super) async fn deliver_plugin_input(
    svc: &ServiceContext,
    request_id: &str,
    plugin_id: &str,
    slot: &str,
    kind: SecureInputKind,
    value: SecretString,
) -> SecureInputDeliveryResult {
    let Some(registry) = svc.try_ext::<PluginInputRegistryHandle>().cloned() else {
        return SecureInputDeliveryResult::refused_with_code(
            PluginInputRefusalCode::PluginNotFound.as_str(),
            format!("Plugin '{plugin_id}' is not installed or active"),
        );
    };
    let (consumer, resolved) = match registry.resolve_slot(
        plugin_id,
        slot,
        kind_to_plugin_input(kind),
        is_plugin_config_disabled(svc, plugin_id),
    ) {
        Ok(pair) => pair,
        Err(refusal) => {
            return SecureInputDeliveryResult::refused_with_code(
                refusal.code.as_str(),
                refusal.message,
            );
        }
    };

    match resolved.slot.mode {
        PluginInputMode::OneShot => {
            if !registry.claim_one_shot(request_id) {
                return SecureInputDeliveryResult::refused_with_code(
                    PluginInputRefusalCode::PluginInputReplayRefused.as_str(),
                    "One-shot plugin input request was already delivered and cannot be replayed",
                );
            }
            let sensitive = SensitiveString::from(value.as_str());
            drop(value);
            match consumer
                .deliver_one_shot(request_id, slot, kind_to_plugin_input(kind), sensitive)
                .await
            {
                PluginInputDeliveryOutcome::Delivered => SecureInputDeliveryResult::delivered(),
                PluginInputDeliveryOutcome::Refused { code, message } => {
                    SecureInputDeliveryResult::refused_with_code(code.as_str(), message)
                }
                PluginInputDeliveryOutcome::Uncertain { code, message } => {
                    SecureInputDeliveryResult::uncertain_with_code(code.as_str(), message)
                }
            }
        }
        PluginInputMode::Persistent => {
            let Some(vault_name) = resolved.slot.vault_name.as_deref() else {
                return SecureInputDeliveryResult::refused_with_code(
                    PluginInputRefusalCode::PluginVaultNameInvalid.as_str(),
                    format!("Persistent slot '{plugin_id}:{slot}' has no declared vaultName"),
                );
            };
            if let Err(err) = validate_plugin_vault_name(plugin_id, vault_name) {
                return SecureInputDeliveryResult::refused_with_code(
                    PluginInputRefusalCode::PluginVaultNameInvalid.as_str(),
                    err,
                );
            }
            super::vault_delivery::deliver_protected_vault_slot(svc, vault_name, true, value).await
        }
    }
}
