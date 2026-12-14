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

/// An answer given by signing in inside Domios, until the first check names the account.
pub(super) const SIGN_IN_BINDING: &str = "sign-in";
/// An answer that keeps the sign-in and leaves this exact key unused.
const DECLINED_PREFIX: &str = "nokey:";
const UNBOUND: &str = "unbound";

/// What the owner answered, and the account and key they were asked about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BillingAnswer {
    pub method: String,
    pub binding: String,
}

impl BillingAnswer {
    /// Whether this answer is about the account and key `authority` reports.
    pub(crate) fn applies_to(&self, authority: &serde_json::Value) -> bool {
        let field = |name: &str| authority.get(name).and_then(serde_json::Value::as_str);
        // A sign-in status read outside the running agent does not say which key is set.
        if authority.get("billingSubject").is_none() {
            return true;
        }
        let key = field("declinableKey");
        if self.binding == SIGN_IN_BINDING {
            return key.is_none() || self.method == "subscription";
        }
        match self.binding.strip_prefix(DECLINED_PREFIX) {
            Some(declined) => key == Some(declined),
            None => field("billingSubject") == Some(self.binding.as_str()),
        }
    }

    /// Given by signing in, so it does not name an account yet.
    pub(crate) fn unnamed(&self) -> bool {
        self.binding == SIGN_IN_BINDING
    }

    fn stored(&self) -> String {
        format!("{}|{}", self.method, self.binding)
    }
}

/// The binding for an answer about `authority`; `keep_sign_in` leaves the key beside it unused.
pub(crate) fn binding_for(authority: &serde_json::Value, keep_sign_in: bool) -> String {
    let field = |name: &str| authority.get(name).and_then(serde_json::Value::as_str);
    let declined = field("declinableKey").map(|key| format!("{DECLINED_PREFIX}{key}"));
    match field("billingSubject") {
        Some(subject) if !keep_sign_in || declined.is_none() => subject.to_owned(),
        _ => declined.unwrap_or_else(|| SIGN_IN_BINDING.to_owned()),
    }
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
    billing_answer(svc, installation_id, provider, account, profile).map(|answer| answer.method)
}

pub(crate) fn billing_answer(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> Option<BillingAnswer> {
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
    let (method, binding) = raw
        .split_once('|')
        .map_or((raw.as_str(), None), |(method, binding)| {
            (method, Some(binding))
        });
    let method = normalize_provider_billing_method(provider_arc.as_deref(), method)?;
    // An answer saved before answers named an account may keep a subscription, never start a key.
    let binding = binding.unwrap_or(if method == "subscription" {
        SIGN_IN_BINDING
    } else {
        UNBOUND
    });
    Some(BillingAnswer {
        method: method.to_owned(),
        binding: binding.to_owned(),
    })
}

/// Names the account and key an answer is about, unless another answer replaced it meanwhile.
/// Call via `spawn_blocking` from async contexts.
pub(crate) fn bind_billing_answer(
    svc: &ServiceContext,
    installation_id: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
    given: &BillingAnswer,
    binding: String,
) -> Result<(), String> {
    let scope_key = billing_scope_key(installation_id, account, profile);
    let state = svc.ext_or_init::<super::State>(super::State::default);
    let _generations = state.billing_generations.lock();
    if billing_answer(svc, installation_id, provider, account, profile).as_ref() != Some(given) {
        return Ok(());
    }
    let bound = BillingAnswer {
        method: given.method.clone(),
        binding,
    };
    super::mutate_config(svc, |config| {
        if let Some(table) = config
            .agents
            .get_mut(provider)
            .and_then(|entry| entry.extra.get_mut(ACCOUNT_BILLING_METHODS_KEY))
            .and_then(toml::Value::as_table_mut)
        {
            table.insert(scope_key, toml::Value::String(bound.stored()));
        }
        Ok(())
    })
    .map(|_| ())
}

/// Resolves the stored billing answer for a tab's provider, account, and
/// launch profile. Scoped strictly to `(local_installation_id, provider, account, profile)`.
pub(crate) fn selected_billing_answer(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> Option<BillingAnswer> {
    let installation_id = crate::service::agent_runtime::login::local_installation_id(svc);
    billing_answer(svc, installation_id.as_deref(), provider, account, profile)
}

/// Single host-authorized confirmation operation used by both matching CLI login completion and
/// explicit authenticated-owner confirmation. Validates observed billing mode == selected method,
/// enforces exact scope generation under serialization, propagates write failures, and never
/// overwrites a newer confirmation. Call via `spawn_blocking` from async contexts.
pub(crate) fn confirm_billing_selection(
    svc: &ServiceContext,
    req: BillingConfirmationRequest<'_>,
) -> Result<String, String> {
    confirm_bound_billing_selection(svc, req, SIGN_IN_BINDING.to_owned())
}

/// Like [`confirm_billing_selection`], for an answer given about one known account and key.
pub(crate) fn confirm_bound_billing_selection(
    svc: &ServiceContext,
    req: BillingConfirmationRequest<'_>,
    binding: String,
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
        let answer = BillingAnswer {
            method: selected.to_owned(),
            binding,
        };
        table.insert(scope_key, toml::Value::String(answer.stored()));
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
