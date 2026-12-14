//! Account-, profile-, and installation-scoped confirmed billing method authority.
//!
//! One host-authorized, generation-guarded confirmation operation (`confirm_billing_selection`)
//! serves both matching successful CLI login completion and explicit authenticated-owner
//! confirmation without reauthentication. Stale, cancelled, superseded, mismatched, or
//! unverified attempts are rejected before writing; unconditional rollback is never used.

use codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT;

use crate::service::ServiceContext;

const ACCOUNT_BILLING_METHODS_KEY: &str = "account_billing_methods";

pub(crate) struct BillingConfirmationRequest<'a> {
    pub installation_id: Option<&'a str>,
    pub provider: &'a str,
    pub account: &'a str,
    pub profile: Option<&'a str>,
    pub selected_method: &'a str,
    pub observed_mode: &'a str,
    pub expected_generation: u64,
}

pub(crate) fn normalize_billing_method(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "subscription" | "oauth" | "pro" | "max" | "team" => Some("subscription"),
        "console" | "api" | "api_key" | "apikey" => Some("api"),
        "sso" | "enterprise_sso" => Some("sso"),
        _ => None,
    }
}

pub(crate) fn normalize_provider_billing_method(
    provider: Option<&dyn codeterm_plugin::provider::AgentProvider>,
    raw: &str,
) -> Option<&'static str> {
    if let Some(canonical) = normalize_billing_method(raw) {
        return Some(canonical);
    }
    let resolved = provider
        .and_then(|p| p.cli_login())
        .and_then(|cap| cap.resolve_method_id(raw).map(str::to_owned))?;
    // Provider aliases may never authorize paid API billing; paid selection must be explicit.
    match normalize_billing_method(&resolved) {
        Some("api") | None => None,
        Some(canonical) => Some(canonical),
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

fn generation_map_key(
    provider: &str,
    installation_id: Option<&str>,
    account: &str,
    profile: Option<&str>,
) -> String {
    format!(
        "{provider}::{}",
        billing_scope_key(installation_id, account, profile)
    )
}

/// Returns the current monotonic generation for `(installation, provider, account, profile)`.
pub(crate) fn current_scope_generation(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> u64 {
    let state = svc.ext_or_init::<super::State>(super::State::default);
    let key = generation_map_key(provider, installation_id, account, profile);
    *state.billing_generations.lock().get(&key).unwrap_or(&0)
}

/// Advances the monotonic generation for `(installation, provider, account, profile)` so any
/// older in-flight attempt is invalidated without modifying or rolling back newer confirmed state.
pub(crate) fn advance_scope_generation(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> u64 {
    let state = svc.ext_or_init::<super::State>(super::State::default);
    let key = generation_map_key(provider, installation_id, account, profile);
    let mut map = state.billing_generations.lock();
    let entry = map.entry(key).or_insert(0);
    *entry = entry.saturating_add(1);
    *entry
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
    let raw = {
        let locked = cfg.lock();
        locked
            .agents
            .get(provider)?
            .extra
            .get(ACCOUNT_BILLING_METHODS_KEY)?
            .as_table()?
            .get(&key)?
            .as_str()?
            .to_owned()
    };
    let provider_arc = svc.agent_registry.provider_arc(provider);
    normalize_provider_billing_method(provider_arc.as_deref(), &raw).map(str::to_owned)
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

/// Single host-authorized confirmation operation used by both matching CLI login completion and
/// explicit authenticated-owner confirmation. Validates observed billing mode == selected method,
/// enforces exact scope generation under serialization, propagates write failures, and never
/// overwrites a newer confirmation. Call via `spawn_blocking` from async contexts.
pub(crate) fn confirm_billing_selection(
    svc: &ServiceContext,
    req: BillingConfirmationRequest<'_>,
) -> Result<String, String> {
    let provider_arc = svc.agent_registry.provider_arc(req.provider);
    let selected = normalize_provider_billing_method(provider_arc.as_deref(), req.selected_method)
        .ok_or_else(|| format!("Unsupported billing method '{}'", req.selected_method))?;
    let observed = normalize_provider_billing_method(provider_arc.as_deref(), req.observed_mode)
        .ok_or_else(|| {
            "Observed account billing mode is missing or unrecognized; refusing billing confirmation"
                .to_owned()
        })?;
    if selected != observed {
        return Err(format!(
            "Observed account billing mode '{observed}' does not match requested confirmation '{selected}'"
        ));
    }
    let scope_key = billing_scope_key(req.installation_id, req.account, req.profile);
    let gen_key = generation_map_key(req.provider, req.installation_id, req.account, req.profile);
    let state = svc.ext_or_init::<super::State>(super::State::default);
    let mut generations = state.billing_generations.lock();
    let current = *generations.get(&gen_key).unwrap_or(&0);
    if current != req.expected_generation {
        return Err(
            "Billing confirmation was superseded by a newer login, confirmation, cancellation, or sign-out"
                .into(),
        );
    }
    super::mutate_config(svc, |config| {
        let entry = config.agents.entry(req.provider.to_owned()).or_default();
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
        table.insert(scope_key, toml::Value::String(selected.to_owned()));
        Ok(())
    })?;
    generations.insert(gen_key, current.saturating_add(1));
    Ok(selected.to_owned())
}

/// Clears ONLY the confirmed billing selection for `(installation_id, provider, account, profile)`
/// on logout and advances its generation so stale in-flight attempts cannot reinstate it.
/// Call via `spawn_blocking` from async contexts.
pub(crate) fn clear_confirmed_billing_method(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> Result<(), String> {
    let scope_key = billing_scope_key(installation_id, account, profile);
    let gen_key = generation_map_key(provider, installation_id, account, profile);
    let state = svc.ext_or_init::<super::State>(super::State::default);
    let mut generations = state.billing_generations.lock();
    let current = *generations.get(&gen_key).unwrap_or(&0);
    super::mutate_config(svc, |config| {
        if let Some(entry) = config.agents.get_mut(provider) {
            if let Some(table) = entry
                .extra
                .get_mut(ACCOUNT_BILLING_METHODS_KEY)
                .and_then(toml::Value::as_table_mut)
            {
                table.remove(&scope_key);
            }
        }
        Ok(())
    })?;
    generations.insert(gen_key, current.saturating_add(1));
    Ok(())
}

#[cfg(test)]
mod tests;
