//! Account- and installation-scoped confirmed billing method authority.
//!
//! Only confirmed owner selections (persisted after a matching, non-expired, non-cancelled
//! login completes) grant billing authority. Provisional in-flight choices, failed/cancelled
//! attempts, and observed auth states never mutate or override confirmed account authority.

use codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT;

use crate::service::ServiceContext;

const ACCOUNT_BILLING_METHODS_KEY: &str = "account_billing_methods";

pub(crate) fn normalize_billing_method(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "subscription" | "claudeai" | "claude.ai" | "oauth" | "pro" | "max" | "team" => {
            Some("subscription")
        }
        "console" | "api" | "api_key" | "apikey" => Some("api"),
        "sso" | "enterprise_sso" => Some("sso"),
        _ => None,
    }
}

pub(crate) fn billing_scope_key(
    installation_id: Option<&str>,
    account: &str,
    profile: Option<&str>,
) -> String {
    let inst = installation_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    let acct = if account.trim().is_empty() {
        IMPLICIT_ACCOUNT
    } else {
        account.trim()
    };
    let prof = profile
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    format!("{inst}::{acct}::{prof}")
}

/// Reads the confirmed billing method for the exact `(installation_id, provider, account, profile)`.
/// Never inspects provisional login state, failed/cancelled attempts, or observed auth.
pub(crate) fn confirmed_billing_method(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> Option<String> {
    let cfg = svc.try_ext::<crate::config::ConfigState>()?;
    let key = billing_scope_key(installation_id, account, profile);
    let locked = cfg.lock();
    let raw = locked
        .agents
        .get(provider)?
        .extra
        .get(ACCOUNT_BILLING_METHODS_KEY)?
        .as_table()?
        .get(&key)?
        .as_str()?;
    normalize_billing_method(raw).map(str::to_owned)
}

/// Resolves the host-authoritative confirmed billing method for a tab's provider, account, and
/// launch profile. Scoped strictly to `(local_installation_id, provider, account, profile)`.
pub(crate) fn selected_billing_method(
    svc: &ServiceContext,
    _tab: &crate::multiplexer::types::Tab,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> Option<String> {
    let installation_id = crate::service::agent_runtime::login::local_installation_id(svc);
    confirmed_billing_method(svc, installation_id.as_deref(), provider, account, profile)
}

/// Commits a confirmed owner billing selection strictly for `(installation_id, provider, account, profile)`.
/// Propagates persistence failures so failed writes never grant silent authority.
pub(crate) fn commit_confirmed_billing_method(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
    raw_choice: &str,
) -> Result<String, String> {
    let normalized = normalize_billing_method(raw_choice)
        .ok_or_else(|| format!("Unsupported billing method '{raw_choice}'"))?;
    let key = billing_scope_key(installation_id, account, profile);
    super::mutate_config(svc, |config| {
        let entry = config.agents.entry(provider.to_owned()).or_default();
        let table = match entry.extra.get_mut(ACCOUNT_BILLING_METHODS_KEY) {
            Some(toml::Value::Table(map)) => map,
            _ => {
                entry.extra.insert(
                    ACCOUNT_BILLING_METHODS_KEY.into(),
                    toml::Value::Table(toml::map::Map::new()),
                );
                entry
                    .extra
                    .get_mut(ACCOUNT_BILLING_METHODS_KEY)
                    .and_then(toml::Value::as_table_mut)
                    .expect("inserted billing table")
            }
        };
        table.insert(key, toml::Value::String(normalized.to_owned()));
        Ok(())
    })?;
    Ok(normalized.to_owned())
}

/// Restores a prior confirmed billing method (or removes the entry if none existed) when a
/// concurrent cancellation/supersede races with persistence.
pub(crate) fn restore_confirmed_billing_method(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
    previous: Option<&str>,
) -> Result<(), String> {
    match previous {
        Some(method) => commit_confirmed_billing_method(
            svc,
            installation_id,
            provider,
            account,
            profile,
            method,
        )
        .map(|_| ()),
        None => clear_confirmed_billing_method(svc, installation_id, provider, account, profile),
    }
}

/// Clears ONLY the confirmed billing selection for `(installation_id, provider, account, profile)`
/// on logout, preserving all other accounts, profiles, and installations.
pub(crate) fn clear_confirmed_billing_method(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> Result<(), String> {
    let key = billing_scope_key(installation_id, account, profile);
    super::mutate_config(svc, |config| {
        if let Some(entry) = config.agents.get_mut(provider) {
            if let Some(table) = entry
                .extra
                .get_mut(ACCOUNT_BILLING_METHODS_KEY)
                .and_then(toml::Value::as_table_mut)
            {
                table.remove(&key);
            }
        }
        Ok(())
    })?;
    Ok(())
}

/// Commits a provisional choice for a matching successful login, returning the committed method
/// alongside the prior confirmed method so a concurrent cancel/supersede can roll back cleanly.
pub(crate) fn commit_provisional_login_choice(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
    provisional_choice: Option<&str>,
) -> Result<(Option<String>, Option<String>), String> {
    let previous = confirmed_billing_method(svc, installation_id, provider, account, profile);
    let Some(choice) = provisional_choice else {
        return Ok((None, previous));
    };
    let committed = commit_confirmed_billing_method(
        svc,
        installation_id,
        provider,
        account,
        profile,
        choice,
    )
    .map_err(|err| format!("Sign-in completed but billing selection could not be persisted: {err}"))?;
    Ok((Some(committed), previous))
}

#[cfg(test)]
mod tests;
