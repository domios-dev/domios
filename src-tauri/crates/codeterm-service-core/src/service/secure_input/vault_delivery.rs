use std::time::Duration;

use crate::secrets::{SaveRequest, SecretError, SecretString as VaultSecretString};
use crate::service::agent_runtime::login::SecretString;
use crate::service::ServiceContext;

use super::{SecureInputDeliveryResult, VAULT_SAVE_TIMEOUT_SECS};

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
            Ok(Err(SecretError::AlreadyExists)) => SecureInputDeliveryResult::refused(format!(
                "Vault slot '{name}' already exists; request with --overwrite to replace it"
            )),
            Ok(Err(SecretError::BadRequest { message })) => {
                SecureInputDeliveryResult::refused(message)
            }
            Ok(Err(other)) => SecureInputDeliveryResult::refused(format!(
                "Host secret save failed ({})",
                other.redacted().kind()
            )),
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
        Ok(Err(SecretError::WriteUncertain { .. })) => SecureInputDeliveryResult::uncertain(
            "Vault write outcome was uncertain; verify the slot before retrying",
        ),
        Ok(Err(SecretError::AlreadyExists)) => SecureInputDeliveryResult::refused(format!(
            "Vault slot '{name}' already exists; request with --overwrite to replace it"
        )),
        Ok(Err(SecretError::Locked)) => {
            SecureInputDeliveryResult::refused("Target secret vault is locked")
        }
        Ok(Err(SecretError::LoggedOut)) => {
            SecureInputDeliveryResult::refused("Target secret vault is logged out")
        }
        Ok(Err(other)) => SecureInputDeliveryResult::refused(format!(
            "Vault save failed ({})",
            other.redacted().kind()
        )),
    }
}
