use codeterm_plugin::agent_runtime::RuntimeLoginMethod;

use crate::service::agent_runtime::login::{self, LoginBinding, LoginRequest, SecretString};
use crate::service::ServiceContext;

use super::{
    scrub_secret, vault_delivery::deliver_protected_vault_slot, SecureInputDeliveryResult,
};

#[allow(clippy::too_many_arguments)]
pub(super) async fn deliver_provider_login(
    svc: &ServiceContext,
    own_installation_id: &str,
    tab_id: &str,
    provider_id: Option<String>,
    account: Option<String>,
    login_id: Option<String>,
    session_id: Option<String>,
    nonce: Option<String>,
    epoch: Option<u64>,
    method_id: Option<String>,
    value: SecretString,
) -> SecureInputDeliveryResult {
    if let Some(pid) = provider_id.as_deref() {
        if let Some(provider) = svc.agent_registry.provider_arc(pid) {
            if let Some(cli_login) = provider.cli_login() {
                if !cli_login.code_input {
                    return SecureInputDeliveryResult::refused(
                        "Provider does not declare support for sign-in code submission",
                    );
                }
            }
        }
    }
    let secret_copy = value.clone().into_zeroizing();
    let binding = match (nonce, epoch) {
        (Some(nonce), Some(epoch)) => Some(LoginBinding {
            installation_id: Some(own_installation_id.to_owned()),
            tab_id: Some(tab_id.to_owned()),
            provider_id: provider_id.clone(),
            account,
            session_id,
            nonce,
            epoch,
        }),
        _ => None,
    };
    let request = LoginRequest {
        start_id: None,
        replaces_start_id: None,
        binding,
        login_id,
        action: Some("code".to_owned()),
        owner_confirmed: true,
        provider_id,
        account: None,
        code: Some(value),
        method_id,
        method: None,
        api_key: None,
    };
    match login::operate(svc, tab_id, request).await {
        Ok(val) => {
            let status = val
                .get("codeSubmission")
                .and_then(|c| c.get("status"))
                .and_then(|s| s.as_str());
            let detail = val
                .get("codeSubmission")
                .and_then(|c| c.get("reason"))
                .and_then(|s| s.as_str())
                .map(|r| scrub_secret(r, secret_copy.as_str()));
            match status {
                Some("uncertain") => {
                    SecureInputDeliveryResult::uncertain(detail.unwrap_or_else(|| {
                        "Code delivery to provider was uncertain; do not replay".into()
                    }))
                }
                Some("failed") => SecureInputDeliveryResult::refused(
                    detail.unwrap_or_else(|| "Provider refused sign-in code".into()),
                ),
                _ => SecureInputDeliveryResult::delivered(),
            }
        }
        Err(reason) => {
            let safe = scrub_secret(&reason, secret_copy.as_str());
            let lower = safe.to_ascii_lowercase();
            if lower.contains("uncertain") || lower.contains("unconfirmed") {
                SecureInputDeliveryResult::uncertain(safe)
            } else {
                SecureInputDeliveryResult::refused(safe)
            }
        }
    }
}

pub(super) async fn deliver_provider_key(
    svc: &ServiceContext,
    provider_id: &str,
    tab_id: Option<String>,
    method_id: Option<String>,
    value: SecretString,
) -> SecureInputDeliveryResult {
    let slot_name = format!("domios:provider:{provider_id}:api_key");
    svc.secure_input().mark_protected_vault_slot(&slot_name);
    if let Some(tab) = tab_id {
        let secret_copy = value.clone().into_zeroizing();
        let request = LoginRequest {
            start_id: None,
            replaces_start_id: None,
            binding: None,
            login_id: None,
            action: if method_id.is_some() {
                None
            } else {
                Some("start".to_owned())
            },
            owner_confirmed: true,
            provider_id: Some(provider_id.to_owned()),
            account: None,
            code: None,
            method_id: method_id.clone(),
            method: if method_id.is_some() {
                None
            } else {
                Some(RuntimeLoginMethod::ApiKey)
            },
            api_key: Some(value),
        };
        return match login::operate(svc, &tab, request).await {
            Ok(_) => SecureInputDeliveryResult::delivered(),
            Err(reason) => {
                let safe = scrub_secret(&reason, secret_copy.as_str());
                let lower = safe.to_ascii_lowercase();
                if lower.contains("uncertain")
                    || lower.contains("unconfirmed")
                    || lower.contains("timed out")
                    || lower.contains("was saved")
                {
                    SecureInputDeliveryResult::uncertain(safe)
                } else {
                    SecureInputDeliveryResult::refused(safe)
                }
            }
        };
    }
    deliver_protected_vault_slot(svc, &slot_name, true, value).await
}
