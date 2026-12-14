use std::time::Duration;

use crate::secrets::{SaveRequest, SecretError, SecretString as VaultSecretString};
use crate::service::agent_runtime::login::SecretString;
use crate::service::ServiceContext;

use super::retry::CODE_ALREADY_EXISTS;
use super::{scrub_secret, SecureInputDeliveryResult, VAULT_SAVE_TIMEOUT_SECS};

pub(super) async fn deliver_vault_slot(
    svc: &ServiceContext,
    name: &str,
    overwrite: bool,
    value: SecretString,
) -> SecureInputDeliveryResult {
    // Persist protection in host-owned state before saving so even an uncertain write
    // can never be revealed, overwritten, or deleted by agents.
    svc.secure_input().mark_protected_vault_slot(name);
    if crate::startup::is_telegram_host_secret_slot(name) {
        let data_dir = svc.data_dir().to_path_buf();
        let outcome = tokio::task::spawn_blocking(move || {
            crate::startup::save_telegram_host_token_at(&data_dir, value.as_str(), overwrite)
        })
        .await;
        return match outcome {
            Err(_) => SecureInputDeliveryResult::refused("Host secret save task failed"),
            Ok(Ok(_)) => {
                if svc.configuration().integrations.telegram_enabled {
                    crate::startup::spawn_telegram_bridge(std::sync::Arc::new(svc.clone()));
                }
                SecureInputDeliveryResult::delivered()
            }
            Ok(Err(SecretError::AlreadyExists)) => already_exists(name),
            Ok(Err(SecretError::BadRequest { message })) => {
                SecureInputDeliveryResult::refused(message)
            }
            Ok(Err(other)) => {
                log::warn!("secure input host save failed: {}", other.redacted().kind());
                SecureInputDeliveryResult::refused("Domios could not write it to this computer.")
            }
        };
    }
    let store = svc.secrets.read().await.clone();
    let save_req = SaveRequest {
        name: name.to_owned(),
        value: VaultSecretString::from(value.as_str().to_owned()),
        notes: None,
        folder: None,
        organization: None,
        collection: None,
        overwrite,
    };
    let save_outcome = tokio::time::timeout(
        Duration::from_secs(VAULT_SAVE_TIMEOUT_SECS),
        store.save(save_req),
    )
    .await;
    match save_outcome {
        Err(_) => SecureInputDeliveryResult::uncertain(
            "Vault write timed out; outcome is uncertain — verify the slot before retrying",
        ),
        Ok(Ok(_)) => SecureInputDeliveryResult::delivered(),
        Ok(Err(error)) => save_failed(name, error, value.as_str()),
    }
}

/// `submitted` is only used to strip the value from a store's own message.
pub(super) fn save_failed(
    name: &str,
    error: SecretError,
    submitted: &str,
) -> SecureInputDeliveryResult {
    match error {
        SecretError::WriteUncertain { .. } => SecureInputDeliveryResult::uncertain(
            "Vault write outcome was uncertain; verify the slot before retrying",
        ),
        SecretError::AlreadyExists => already_exists(name),
        SecretError::Locked => SecureInputDeliveryResult::refused(
            "The secret store is locked. Unlock it in Settings > Secrets, then try again.",
        ),
        SecretError::LoggedOut => SecureInputDeliveryResult::refused(
            "The secret store is signed out. Sign in to it in Settings > Secrets, then try again.",
        ),
        SecretError::BadRequest { message } => {
            SecureInputDeliveryResult::refused(scrub_secret(&message, submitted))
        }
        other => {
            log::warn!(
                "secure input vault save failed: {}",
                other.redacted().kind()
            );
            SecureInputDeliveryResult::refused(
                "The secret store could not save it. Check it in Settings > Secrets, then try again.",
            )
        }
    }
}

fn already_exists(name: &str) -> SecureInputDeliveryResult {
    SecureInputDeliveryResult::refused_with_code(
        CODE_ALREADY_EXISTS,
        format!("A secret named {name} is already saved. Ask the agent to request a replacement (--overwrite)."),
    )
}
