use std::time::Duration;

use crate::secrets::{
    snapshot_store, SaveRequest, SecretError, SecretRef, SecretStore,
    SecretString as VaultSecretString, SecretValue,
};
use crate::service::agent_runtime::login::SecretString;
use crate::service::ServiceContext;

use super::protected_slots::{
    is_always_owner_only_vault_slot, is_system_vault_slot, supports_vault_slot_agent_access,
};
use super::retry::CODE_ALREADY_EXISTS;
use super::{
    emit_secrets_changed, scrub_secret, SecureInputDeliveryResult, SecureInputStatus,
    VAULT_SAVE_TIMEOUT_SECS,
};

/// Shared save parameters for both `/api/secrets/items` and secure-input `vault:<NAME>` delivery.
pub struct VaultSaveInput {
    pub name: String,
    pub value: VaultSecretString,
    pub notes: Option<String>,
    pub folder: Option<String>,
    pub organization: Option<String>,
    pub collection: Option<String>,
    pub overwrite: bool,
}

fn some_if_nonempty(s: &str) -> Option<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// One shared vault save path applying configured default organization and collection whenever
/// omitted, and notifying Settings > Secrets immediately on success.
pub async fn save_vault_secret(
    svc: &ServiceContext,
    store: &dyn SecretStore,
    input: VaultSaveInput,
) -> Result<SecretRef, SecretError> {
    if crate::startup::is_telegram_host_secret_slot(&input.name) {
        let data_dir = svc.data_dir().to_path_buf();
        let value = input.value;
        let overwrite = input.overwrite;
        let saved = tokio::task::spawn_blocking(move || {
            crate::startup::save_telegram_host_token_at(&data_dir, value.expose_secret(), overwrite)
        })
        .await
        .map_err(|error| SecretError::Backend {
            message: format!("host secret save task: {error}"),
        })??;
        emit_secrets_changed(svc);
        return Ok(saved);
    }

    let secrets_cfg = svc.configuration().integrations.secrets;
    let default_org = some_if_nonempty(&secrets_cfg.default_organization);
    let default_coll = some_if_nonempty(&secrets_cfg.default_collection);
    let organization = input.organization.or(default_org);
    let collection = input.collection.or(default_coll);

    let req = SaveRequest {
        name: input.name,
        value: input.value,
        notes: input.notes,
        folder: input.folder,
        organization,
        collection,
        overwrite: input.overwrite,
    };
    let saved = store.save(req).await?;
    emit_secrets_changed(svc);
    Ok(saved)
}

enum ReadbackCheck {
    Confirmed,
    Empty,
    Unconfirmed,
}

async fn fetch_saved_secret(
    store: &dyn SecretStore,
    saved_id: &str,
    name: &str,
) -> Result<SecretValue, SecretError> {
    if !saved_id.trim().is_empty() {
        match store.get(saved_id).await {
            Err(SecretError::NotFound) => store.get(name).await,
            other => other,
        }
    } else {
        store.get(name).await
    }
}

async fn verify_vault_readback(
    store: &dyn SecretStore,
    saved_id: &str,
    name: &str,
    expected: &str,
) -> ReadbackCheck {
    let mut read = fetch_saved_secret(store, saved_id, name).await;
    if matches!(read, Err(SecretError::NotFound)) && store.sync().await.is_ok() {
        read = fetch_saved_secret(store, saved_id, name).await;
    }
    match read {
        Ok(found) => {
            let stored = found.value.expose_secret();
            if stored.trim().is_empty() {
                ReadbackCheck::Empty
            } else if stored == expected {
                ReadbackCheck::Confirmed
            } else {
                ReadbackCheck::Unconfirmed
            }
        }
        Err(_) => ReadbackCheck::Unconfirmed,
    }
}

fn is_definite_prewrite_failure(error: &SecretError) -> bool {
    matches!(
        error,
        SecretError::AlreadyExists
            | SecretError::Locked
            | SecretError::LoggedOut
            | SecretError::BadRequest { .. }
    )
}

/// Saves a host-owned protected slot (`provider-key` / persistent `plugin-input`). Never opens
/// agent access and never sets `agent_usable` on non-vault delivery results.
pub(super) async fn deliver_protected_vault_slot(
    svc: &ServiceContext,
    name: &str,
    overwrite: bool,
    value: SecretString,
) -> SecureInputDeliveryResult {
    let mut result = deliver_vault_slot(svc, name, overwrite, false, value).await;
    result.agent_usable = None;
    result
}

pub(super) async fn deliver_vault_slot(
    svc: &ServiceContext,
    name: &str,
    overwrite: bool,
    allow_agent_access: bool,
    value: SecretString,
) -> SecureInputDeliveryResult {
    let store = snapshot_store(&svc.secrets).await;
    let manage_access = supports_vault_slot_agent_access(store.id());
    let system_slot = is_system_vault_slot(name);
    if !manage_access && !system_slot && !allow_agent_access {
        return SecureInputDeliveryResult::refused(
            "Bitwarden entries are available to agents. Request a new secure input to save this key.",
        );
    }
    let effective_allow = allow_agent_access && !system_slot;
    let protect_on_save = manage_access && !effective_allow;
    let was_protected = manage_access && svc.secure_input().is_protected_vault_slot(name);
    // Persist protection before saving whenever the owner chose protected (or the slot is reserved)
    // so even an uncertain write cannot be revealed, overwritten, or deleted by agents.
    // Fail closed if protection cannot be recorded: refuse before writing anything to the vault.
    if protect_on_save && !is_always_owner_only_vault_slot(name) {
        if let Err(err) = svc.secure_input().try_mark_protected_vault_slot(name) {
            return SecureInputDeliveryResult::refused(format!(
                "Domios could not record protection for this secret, so nothing was saved ({err})."
            ));
        }
    }

    if crate::startup::is_telegram_host_secret_slot(name) {
        let expected = value.as_str().trim().to_owned();
        let save_outcome = save_vault_secret(
            svc,
            &*store,
            VaultSaveInput {
                name: name.to_owned(),
                value: VaultSecretString::from(value.as_str().to_owned()),
                notes: None,
                folder: None,
                organization: None,
                collection: None,
                overwrite,
            },
        )
        .await;
        return match save_outcome {
            Ok(_) => {
                let data_dir = svc.data_dir().to_path_buf();
                let readback = tokio::task::spawn_blocking(move || {
                    crate::startup::read_telegram_host_token_at(&data_dir)
                })
                .await;
                let confirmed = matches!(
                    readback,
                    Ok(Ok(Some(ref stored))) if !stored.trim().is_empty() && stored == &expected
                );
                if !confirmed {
                    return SecureInputDeliveryResult::uncertain(
                        "Domios wrote the secret, but could not confirm a non-empty value on readback. Check Settings > Secrets before retrying.",
                    );
                }
                if svc.configuration().integrations.telegram_enabled {
                    crate::startup::spawn_telegram_bridge(std::sync::Arc::new(svc.clone()));
                }
                SecureInputDeliveryResult::delivered_vault(false)
            }
            Err(SecretError::AlreadyExists) => already_exists(name),
            Err(SecretError::BadRequest { message }) => {
                SecureInputDeliveryResult::refused(scrub_secret(&message, value.as_str()))
            }
            Err(other) => {
                log::warn!("secure input host save failed: {}", other.redacted().kind());
                SecureInputDeliveryResult::refused("Domios could not write it to this computer.")
            }
        };
    }

    let save_input = VaultSaveInput {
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
        save_vault_secret(svc, &*store, save_input),
    )
    .await;
    let saved_ref = match save_outcome {
        Err(_) => {
            return SecureInputDeliveryResult::uncertain(
                "Vault write timed out; outcome is uncertain — verify the slot before retrying",
            );
        }
        Ok(Err(error)) => {
            if protect_on_save && !was_protected && is_definite_prewrite_failure(&error) {
                svc.secure_input().unmark_protected_vault_slot(name);
            }
            return save_failed(name, error, value.as_str());
        }
        Ok(Ok(saved_ref)) => saved_ref,
    };

    let check = tokio::time::timeout(
        Duration::from_secs(VAULT_SAVE_TIMEOUT_SECS),
        verify_vault_readback(&*store, &saved_ref.item_id, name, value.as_str()),
    )
    .await;
    match check {
        Ok(ReadbackCheck::Confirmed) => {
            if effective_allow && was_protected {
                if let Err(err) = svc.secure_input().try_unmark_protected_vault_slot(name) {
                    return SecureInputDeliveryResult {
                        status: SecureInputStatus::Delivered,
                        reason: Some(format!(
                            "Saved, but Domios could not update the local protection list so the key stayed protected ({err})."
                        )),
                        refusal_code: None,
                        agent_usable: Some(false),
                    };
                }
                emit_secrets_changed(svc);
            }
            SecureInputDeliveryResult::delivered_vault(effective_allow)
        }
        Ok(ReadbackCheck::Empty) => {
            if protect_on_save && !was_protected {
                svc.secure_input().unmark_protected_vault_slot(name);
            }
            SecureInputDeliveryResult::refused(
                "The secret store saved an empty value. Check Settings > Secrets and try again.",
            )
        }
        Ok(ReadbackCheck::Unconfirmed) | Err(_) => SecureInputDeliveryResult::uncertain(
            "The secret store accepted the save, but Domios could not confirm a non-empty value on readback. Check Settings > Secrets before retrying.",
        ),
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
