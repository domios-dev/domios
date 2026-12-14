use std::collections::BTreeMap;
use std::sync::Arc;

use codeterm_plugin::provider::AgentProvider;
use codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT;

use crate::mem::rerank::SdkRerankTarget;
use crate::service::ServiceContext;

const RERANK_SCRIPT_REL: &str = "sdk-host/rerank.mjs";

pub(super) enum SdkRerankResolution {
    /// Configured rerank provider is not a registered SDK-runtime provider (e.g. explicit API/auto).
    NotSdkProvider,
    /// Provider declares an SDK runtime, but confirmed account/billing/overlay/runtime scope is
    /// absent or mismatched — preserve local order without spawning or retrying.
    Unavailable,
    /// Exact confirmed account, billing method, runtime binary, and credential overlay resolved.
    Ready(SdkRerankTarget),
}

fn find_sdk_provider(svc: &ServiceContext, configured: &str) -> Option<Arc<dyn AgentProvider>> {
    let trimmed = configured.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidates = [
        Some(trimmed),
        trimmed.strip_suffix("-sdk"),
        trimmed.strip_suffix("-cli"),
    ];
    for candidate in candidates.into_iter().flatten() {
        if let Some(provider) = svc.agent_registry.provider_arc(candidate) {
            if provider
                .agent_runtime()
                .and_then(|runtime| runtime.sdk_runtime)
                .is_some()
            {
                return Some(provider);
            }
        }
    }
    None
}

fn env_key_matches(left: &str, right: &str) -> bool {
    left == right || (cfg!(windows) && left.eq_ignore_ascii_case(right))
}

fn set_scoped_env(map: &mut BTreeMap<String, Option<String>>, key: &str, value: Option<String>) {
    let existing = map
        .keys()
        .find(|existing| env_key_matches(existing, key))
        .cloned();
    if let Some(old) = existing {
        map.remove(&old);
    }
    map.insert(key.to_owned(), value);
}

fn get_scoped_env<'a>(map: &'a BTreeMap<String, Option<String>>, key: &str) -> Option<&'a str> {
    map.iter()
        .find(|(existing, _)| env_key_matches(existing, key))
        .and_then(|(_, val)| val.as_deref())
        .filter(|val| !val.trim().is_empty())
}

fn declared_secret_keys<'a>(
    runtime: &'a codeterm_plugin::agent_runtime::AgentRuntimeCapability,
    account_cap: Option<&'a codeterm_plugin::provider_account::storage::AccountCapability>,
) -> Vec<&'a str> {
    let mut keys: Vec<&str> = Vec::new();
    if let Some(cap) = account_cap {
        keys.extend(cap.secret_environment.iter().map(String::as_str));
    }
    for profile in runtime
        .launch_profiles
        .iter()
        .flat_map(|profiles| profiles.values())
    {
        keys.extend(
            profile
                .auth_env
                .keys()
                .chain(profile.secret_env.keys())
                .map(String::as_str),
        );
    }
    keys
}

pub(super) fn compose_scoped_env(
    runtime: &codeterm_plugin::agent_runtime::AgentRuntimeCapability,
    account_cap: Option<&codeterm_plugin::provider_account::storage::AccountCapability>,
    billing_method: &str,
    default_overlay: Option<&BTreeMap<String, Option<String>>>,
    invocation: Option<&codeterm_plugin::provider_account::InvocationContext>,
    verified_secrets: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, Option<String>> {
    // Clear every declared store, exclusion, home, and secret env var before applying verified scope.
    let mut scoped_env: BTreeMap<String, Option<String>> = BTreeMap::new();
    let secret_keys = declared_secret_keys(runtime, account_cap);
    for entry in &runtime.store_environment {
        set_scoped_env(&mut scoped_env, &entry.variable, None);
    }
    for key in &runtime.inherited_environment_exclusions {
        set_scoped_env(&mut scoped_env, key, None);
    }
    if let Some(cap) = account_cap {
        set_scoped_env(&mut scoped_env, &cap.home_environment, None);
        for key in &cap.excluded_environment {
            set_scoped_env(&mut scoped_env, key, None);
        }
    }
    for key in &secret_keys {
        set_scoped_env(&mut scoped_env, key, None);
    }
    if let Some(overlay) = default_overlay {
        for (key, value) in overlay.iter() {
            let owned_by_invocation = invocation.is_some_and(|inv| {
                inv.environment_entries()
                    .any(|(inv_key, _)| env_key_matches(inv_key, key))
            });
            let is_secret = secret_keys
                .iter()
                .any(|secret| env_key_matches(secret, key));
            if !owned_by_invocation && !is_secret {
                set_scoped_env(&mut scoped_env, key, value.clone());
            }
        }
    }
    if let Some(inv) = invocation {
        for (key, value) in inv.environment_entries() {
            set_scoped_env(&mut scoped_env, key, value.map(str::to_owned));
        }
    }
    // Re-strip all declared secrets before injecting only verified billing-compatible credentials.
    for key in &secret_keys {
        set_scoped_env(&mut scoped_env, key, None);
    }
    if billing_method == "api" {
        if let Some(secrets) = verified_secrets {
            for (key, value) in secrets {
                let declared = secret_keys
                    .iter()
                    .any(|secret| env_key_matches(secret, key));
                let is_oauth = key.to_ascii_uppercase().contains("OAUTH");
                if declared && !is_oauth && !value.trim().is_empty() {
                    set_scoped_env(&mut scoped_env, key, Some(value.clone()));
                }
            }
        }
    }
    scoped_env
}

pub(super) fn resolve_sdk_rerank(
    svc: &ServiceContext,
    configured_provider: &str,
) -> SdkRerankResolution {
    let Some(provider) = find_sdk_provider(svc, configured_provider) else {
        return SdkRerankResolution::NotSdkProvider;
    };
    let Some(runtime) = provider.agent_runtime() else {
        return SdkRerankResolution::NotSdkProvider;
    };
    let Some(sdk) = runtime.sdk_runtime.clone() else {
        return SdkRerankResolution::NotSdkProvider;
    };

    // Never collapse account resolution errors to a default account.
    let account_id = match crate::service::provider_accounts::starting_account(
        svc,
        provider.id(),
        None,
        None,
        crate::service::provider_accounts::WhenSignedOut::RefuseWithoutWaiting,
    ) {
        Ok(Some(account)) if !account.trim().is_empty() => account,
        Ok(None) => IMPLICIT_ACCOUNT.to_owned(),
        Ok(Some(_)) => return SdkRerankResolution::Unavailable,
        Err(err) => {
            log::warn!(
                "[mem.rerank] account resolution failed for provider '{}': {err} — preserving local order",
                provider.id()
            );
            return SdkRerankResolution::Unavailable;
        }
    };

    let installation_id = crate::service::agent_runtime::login::local_installation_id(svc);
    let Some(billing) = crate::service::provider_accounts::billing_answer(
        svc,
        installation_id.as_deref(),
        provider.id(),
        &account_id,
        None,
    ) else {
        log::debug!(
            "[mem.rerank] confirmed billing method absent for provider='{}' account='{}' — preserving local order",
            provider.id(),
            account_id
        );
        return SdkRerankResolution::Unavailable;
    };

    let invocation = match crate::service::provider_accounts::invocation(
        svc,
        provider.id(),
        Some(&account_id),
    ) {
        Ok(inv) => inv,
        Err(err) => {
            log::warn!(
                "[mem.rerank] credential invocation unavailable for provider='{}' account='{}': {err} — preserving local order",
                provider.id(),
                account_id
            );
            return SdkRerankResolution::Unavailable;
        }
    };
    if account_id != IMPLICIT_ACCOUNT && invocation.is_none() {
        return SdkRerankResolution::Unavailable;
    }

    let account_cap = provider.account_capability();
    let default_overlay =
        crate::service::agent_runtime::session_store::default_overlay_for_provider(
            svc,
            provider.id(),
        );
    let scoped_env = compose_scoped_env(
        &runtime,
        account_cap.as_ref(),
        &billing.method,
        default_overlay.as_deref(),
        invocation.as_deref(),
        None,
    );
    if account_id != IMPLICIT_ACCOUNT {
        let Some(cap) = account_cap.as_ref() else {
            return SdkRerankResolution::Unavailable;
        };
        if get_scoped_env(&scoped_env, &cap.home_environment).is_none() {
            return SdkRerankResolution::Unavailable;
        }
    }
    for entry in &runtime.store_environment {
        if entry.required
            && get_scoped_env(&scoped_env, &entry.variable).is_none()
            && entry
                .default_path
                .as_deref()
                .map(str::trim)
                .is_none_or(str::is_empty)
        {
            return SdkRerankResolution::Unavailable;
        }
    }

    if let Err(err) =
        crate::service::agent_runtime::sdk_runtime_preflight::verify_plugin_trust(provider.as_ref())
    {
        log::warn!("[mem.rerank] {err} — preserving local order");
        return SdkRerankResolution::Unavailable;
    }

    let Some(bundle_dir) = provider.bundle_dir() else {
        log::warn!(
            "[mem.rerank] {} SDK runtime bundle directory unavailable — preserving local order",
            provider.display_name()
        );
        return SdkRerankResolution::Unavailable;
    };
    let Ok(canonical_root) = std::fs::canonicalize(&bundle_dir) else {
        return SdkRerankResolution::Unavailable;
    };
    let candidate_script = canonical_root.join(RERANK_SCRIPT_REL);
    let Ok(script_meta) = std::fs::symlink_metadata(&candidate_script) else {
        log::warn!(
            "[mem.rerank] {} SDK rerank script missing at {} — preserving local order",
            provider.display_name(),
            candidate_script.display()
        );
        return SdkRerankResolution::Unavailable;
    };
    if script_meta.file_type().is_symlink() || !script_meta.is_file() {
        log::warn!(
            "[mem.rerank] {} SDK rerank script at {} is not a regular non-symlink file — preserving local order",
            provider.display_name(),
            candidate_script.display()
        );
        return SdkRerankResolution::Unavailable;
    }
    let Ok(rerank_script) = std::fs::canonicalize(&candidate_script) else {
        return SdkRerankResolution::Unavailable;
    };
    if !rerank_script.starts_with(&canonical_root) || !rerank_script.is_file() {
        return SdkRerankResolution::Unavailable;
    }
    let vendor =
        match crate::service::agent_runtime::sdk_runtime_preflight::verify_packaged_sdk_vendor(
            provider.as_ref(),
            &rerank_script,
            &bundle_dir,
            &sdk,
        ) {
            Ok(vendor) => vendor,
            Err(err) => {
                log::warn!("[mem.rerank] {err} — preserving local order");
                return SdkRerankResolution::Unavailable;
            }
        };

    let node_probe = provider.probe_cli_binary(&runtime.command.binary);
    let node_binary = match node_probe.resolution {
        codeterm_plugin::js_runtime::BinResolution::Found(path) => path,
        _ => {
            log::warn!(
                "[mem.rerank] {} — preserving local order",
                crate::service::agent_runtime::sdk_runtime_preflight::missing_host_runtime_diagnostic(
                    provider.as_ref(),
                    &runtime.command.binary,
                    &sdk.min_host_runtime_version,
                    &node_probe.searched,
                )
            );
            return SdkRerankResolution::Unavailable;
        }
    };
    if let Err(err) = crate::service::agent_runtime::sdk_runtime_preflight::verify_executable_binary(
        &node_binary,
        "Host runtime",
    ) {
        log::warn!("[mem.rerank] {err} — preserving local order");
        return SdkRerankResolution::Unavailable;
    }
    let host_runtime_version =
        match crate::service::agent_runtime::sdk_runtime_preflight::probe_host_runtime_version(
            &node_binary,
            &sdk.min_host_runtime_version,
        ) {
            Ok(version) => version,
            Err(err) => {
                log::warn!("[mem.rerank] {err} — preserving local order");
                return SdkRerankResolution::Unavailable;
            }
        };

    let Some(cli_name) = sdk
        .required_cli_binary
        .as_deref()
        .or_else(|| provider.cli_binary())
    else {
        return SdkRerankResolution::Unavailable;
    };
    let cli_probe = provider.probe_cli_binary(cli_name);
    let executable_path = match cli_probe.resolution {
        codeterm_plugin::js_runtime::BinResolution::Found(path) => path,
        _ => {
            log::warn!(
                "[mem.rerank] {} CLI binary '{cli_name}' not found — preserving local order",
                provider.display_name()
            );
            return SdkRerankResolution::Unavailable;
        }
    };
    if let Err(err) = crate::service::agent_runtime::sdk_runtime_preflight::verify_executable_binary(
        &executable_path,
        provider.display_name(),
    ) {
        log::warn!("[mem.rerank] {err} — preserving local order");
        return SdkRerankResolution::Unavailable;
    }

    let rerank_script = std::path::PathBuf::from(codeterm_paths::strip_verbatim_prefix(
        &rerank_script.to_string_lossy(),
    ));
    let executable_path = std::path::PathBuf::from(codeterm_paths::strip_verbatim_prefix(
        &executable_path.to_string_lossy(),
    ));

    SdkRerankResolution::Ready(SdkRerankTarget {
        node_binary,
        rerank_script,
        executable_path,
        executable_env: sdk.executable_env,
        sdk_package: sdk.sdk_package,
        sdk_version: sdk.sdk_version,
        host_runtime_version: Some(host_runtime_version),
        vendor_sha256: Some(vendor.sha256),
        scoped_env,
        account_id: Some(account_id),
        installation_id,
        billing_method: Some(billing.method),
        billing_binding: Some(billing.binding),
        subscription_scope: sdk
            .native_local_owner_subscription
            .then(|| crate::service::agent_runtime::login::OWNER_SUBSCRIPTION_SCOPE.into()),
        timeout_ms: 20_000,
    })
}

#[cfg(test)]
mod tests;
