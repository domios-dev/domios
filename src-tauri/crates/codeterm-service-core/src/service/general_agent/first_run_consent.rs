//! Host-issued first-run onboarding context and verified downstream consent effects.
//!
//! Core never branches on provider IDs: it reads `AgentProvider::first_run_onboarding()`,
//! computes only the steps still needed for the real host/workspace state, binds them to
//! a host-issued `{ tabId, nonce, workspaceCwd, epoch }`, and applies real downstream
//! effects (`pre_trust_directory`, onboarding record, consented integration install).

use std::sync::{
    atomic::{AtomicU64, Ordering},
    LazyLock,
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunConsentBinding {
    pub tab_id: String,
    pub nonce: String,
    pub workspace_cwd: String,
    pub epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunConsentContext {
    pub provider_id: String,
    pub binding: FirstRunConsentBinding,
    pub required_steps: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunConsentDecision {
    pub binding: FirstRunConsentBinding,
    #[serde(default)]
    pub security_acknowledged: bool,
    #[serde(default)]
    pub environment_choice: Option<String>,
    #[serde(default)]
    pub bypass_acknowledged: bool,
}

#[derive(Debug, Clone)]
struct ActiveChallenge {
    provider_id: String,
    binding: FirstRunConsentBinding,
    required_steps: Vec<String>,
}

static EPOCH_COUNTER: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CHALLENGE: LazyLock<Mutex<Option<ActiveChallenge>>> =
    LazyLock::new(|| Mutex::new(None));

fn resolve_first_run_tab_id(svc: &crate::ServiceState) -> Result<String, String> {
    let mux = svc.mux.read();
    for ws in mux.list_workspaces() {
        for pid in &ws.tab_ids {
            if mux.get_tab(pid).and_then(|p| p.description.as_deref())
                == Some(super::FIRST_RUN_TAB_MARKER)
            {
                return Ok(pid.clone());
            }
        }
    }
    Err("No active first-run picker tab; cannot issue or verify first-run consent".into())
}

fn bypass_warning_applicable(
    svc: &crate::ServiceState,
    config: &crate::config::ConfigState,
    provider_id: &str,
    provider: &dyn crate::agent::provider::AgentProvider,
) -> bool {
    let configured_bypass = {
        let cfg = config.lock();
        cfg.agents.get(provider_id).is_some_and(|entry| {
            entry
                .extra
                .get("runtime_mode")
                .or_else(|| entry.extra.get("permission_mode"))
                .and_then(|v| v.as_str())
                == Some("bypassPermissions")
                || entry
                    .extra
                    .get("dangerously_skip_permissions")
                    .and_then(|v| v.as_bool())
                    == Some(true)
        })
    };
    if configured_bypass {
        return true;
    }
    // SDK/chat-backend runtimes start in host-approved default mode rather than CLI bypass flags.
    let uses_agent_runtime = crate::service::agent_runtime::engine::requested(svc, provider_id);
    if uses_agent_runtime {
        return false;
    }
    !provider.auto_approve_flags().is_empty()
}

fn integration_already_configured(provider: &dyn crate::agent::provider::AgentProvider) -> bool {
    if !provider.has_installable_integration() {
        return true;
    }
    let status = provider.check_integration();
    status
        .get("hooks_installed")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or_else(|| status.get("status").and_then(serde_json::Value::as_str) == Some("ok"))
}

fn compute_required_steps(
    svc: &crate::ServiceState,
    config: &crate::config::ConfigState,
    provider_id: &str,
    provider: &dyn crate::agent::provider::AgentProvider,
) -> Vec<String> {
    let Some(cap) = provider.first_run_onboarding() else {
        return Vec::new();
    };
    let mut steps = Vec::new();
    let onboarding_done = provider
        .account_capability()
        .is_some_and(|acc| acc.is_default_onboarding_completed());
    if cap.security_acknowledgement && !onboarding_done {
        steps.push("security_acknowledgement".to_owned());
    }
    if cap.environment_setup && !integration_already_configured(provider) {
        steps.push("environment_setup".to_owned());
    }
    if cap.bypass_warning && bypass_warning_applicable(svc, config, provider_id, provider) {
        steps.push("bypass_warning".to_owned());
    }
    steps
}

pub fn prepare_first_run_consent(
    svc: &crate::ServiceState,
    config: &crate::config::ConfigState,
    provider_id: &str,
) -> Result<FirstRunConsentContext, String> {
    super::validate_general_agent_provider(&svc.agent_registry, provider_id, None)?;
    let tab_id = resolve_first_run_tab_id(svc)?;
    super::ensure_directories();
    let workspace_cwd = super::general_dir().to_string_lossy().to_string();
    let required_steps = svc
        .agent_registry
        .with_provider(provider_id, |provider| {
            compute_required_steps(svc, config, provider_id, provider)
        })
        .ok_or_else(|| format!("Unknown provider: {provider_id}"))?;
    let binding = FirstRunConsentBinding {
        tab_id,
        nonce: uuid::Uuid::new_v4().to_string(),
        workspace_cwd,
        epoch: EPOCH_COUNTER.fetch_add(1, Ordering::Relaxed),
    };
    let mut active = ACTIVE_CHALLENGE.lock();
    if required_steps.is_empty() {
        *active = None;
    } else {
        *active = Some(ActiveChallenge {
            provider_id: provider_id.to_owned(),
            binding: binding.clone(),
            required_steps: required_steps.clone(),
        });
    }
    Ok(FirstRunConsentContext {
        provider_id: provider_id.to_owned(),
        binding,
        required_steps,
    })
}

fn validate_consent_decision(
    challenge: &ActiveChallenge,
    provider_id: &str,
    expected_tab_id: &str,
    expected_workspace_cwd: &str,
    current_required: &[String],
    decision: &FirstRunConsentDecision,
) -> Result<(), String> {
    if challenge.provider_id != provider_id
        || challenge.binding != decision.binding
        || decision.binding.tab_id != expected_tab_id
        || decision.binding.workspace_cwd != expected_workspace_cwd
    {
        return Err(
            "Stale or mismatched first-run consent binding rejected; restart setup to confirm"
                .into(),
        );
    }
    if challenge.required_steps != current_required {
        return Err(
            "First-run onboarding requirements changed since setup began; reload and confirm again"
                .into(),
        );
    }
    for step in current_required {
        match step.as_str() {
            "security_acknowledgement" if !decision.security_acknowledged => {
                return Err("Security notice acknowledgement is required before launch".into());
            }
            "environment_setup" => match decision.environment_choice.as_deref() {
                Some("configure" | "not_now") => {}
                _ => {
                    return Err(
                        "Explicit environment setup choice ('configure' or 'not_now') is required"
                            .into(),
                    );
                }
            },
            "bypass_warning" if !decision.bypass_acknowledged => {
                return Err("Permission bypass warning acknowledgement is required".into());
            }
            _ => {}
        }
    }
    Ok(())
}

/// Domios made this folder, so the person is not asked about it. A refusal never blocks the start.
fn trust_own_folder(svc: &crate::ServiceState, provider_id: &str, cwd: &str) {
    let outcome = svc.agent_registry.with_provider(provider_id, |provider| {
        let asks = provider
            .first_run_onboarding()
            .is_some_and(|capability| capability.directory_trust);
        (asks && !provider.is_directory_trusted(cwd).unwrap_or(false))
            .then(|| provider.pre_trust_directory(cwd))
    });
    if let Some(Some(outcome)) = outcome {
        log::info!("[first-run] provider={provider_id} own folder trust: {outcome:?}");
    }
}

pub fn apply_first_run_consent(
    svc: &crate::ServiceState,
    config: &crate::config::ConfigState,
    provider_id: &str,
    api_port: Option<u16>,
    consent: Option<&FirstRunConsentDecision>,
) -> Result<(), String> {
    let has_onboarding_cap = svc
        .agent_registry
        .with_provider(provider_id, |provider| {
            provider.first_run_onboarding().is_some()
        })
        .ok_or_else(|| format!("Unknown provider: {provider_id}"))?;
    if !has_onboarding_cap {
        if consent.is_some() {
            return Err("Unexpected first-run consent decision for a provider without onboarding requirements".into());
        }
        return Ok(());
    }

    let expected_tab_id = resolve_first_run_tab_id(svc)?;
    super::ensure_directories();
    let workspace_cwd = super::general_dir().to_string_lossy().to_string();
    let current_required = svc
        .agent_registry
        .with_provider(provider_id, |provider| {
            compute_required_steps(svc, config, provider_id, provider)
        })
        .ok_or_else(|| format!("Unknown provider: {provider_id}"))?;
    if current_required.is_empty() {
        *ACTIVE_CHALLENGE.lock() = None;
        if consent.is_some() {
            return Err(
                "Stale first-run consent decision rejected; onboarding requirements changed".into(),
            );
        }
        trust_own_folder(svc, provider_id, &workspace_cwd);
        return Ok(());
    }

    let decision = consent.ok_or_else(|| {
        "First-run onboarding consent is required for this provider before launch".to_owned()
    })?;
    let consumed_challenge = {
        let mut guard = ACTIVE_CHALLENGE.lock();
        let active = guard.as_ref().ok_or_else(|| {
            "No active host-issued first-run consent binding; reload setup and confirm again"
                .to_owned()
        })?;
        if let Err(err) = validate_consent_decision(
            active,
            provider_id,
            &expected_tab_id,
            &workspace_cwd,
            &current_required,
            decision,
        ) {
            if active.required_steps != current_required {
                *guard = None;
            }
            return Err(err);
        }
        guard.take().expect("checked active challenge")
    };

    if consumed_challenge
        .required_steps
        .iter()
        .any(|s| s == "security_acknowledgement")
    {
        let account_cap = svc
            .agent_registry
            .with_provider(provider_id, |provider| provider.account_capability())
            .flatten();
        if let Some(cap) = account_cap {
            if let Err(error) = cap.record_default_onboarding() {
                log::warn!("[first-run] provider={provider_id} onboarding not recorded: {error}");
            }
        }
    }
    // Last, because on a new install the record above creates the file that holds this trust.
    trust_own_folder(svc, provider_id, &workspace_cwd);

    if consumed_challenge
        .required_steps
        .iter()
        .any(|s| s == "environment_setup")
        && decision.environment_choice.as_deref() == Some("configure")
    {
        let port = api_port
            .or_else(|| {
                std::env::var("CODETERM_API_PORT")
                    .ok()
                    .and_then(|v| v.parse().ok())
            })
            .unwrap_or(0);
        add_consented_hooks(svc, config, provider_id, port);
    }
    Ok(())
}

/// Chat needs no hooks, so a failed install is told to the person instead of stopping the start.
fn add_consented_hooks(
    svc: &crate::service::ServiceContext,
    config: &crate::config::ConfigState,
    provider_id: &str,
    port: u16,
) {
    let Err(error) = crate::service::provider_hooks::install_provider_integration_with_consent(
        &svc.agent_registry,
        config,
        provider_id.to_owned(),
        port,
    ) else {
        return;
    };
    log::warn!("[first-run] provider={provider_id} hooks not installed: {error}");
    let name = svc
        .agent_registry
        .with_provider(provider_id, |provider| provider.display_name().to_owned())
        .unwrap_or_else(|| provider_id.to_owned());
    svc.create_local_warning_notice(
        format!("The hooks were not added to {name}"),
        Some(format!(
            "Chat works without them. To try again, open Settings, Agents, {name}, Harness integration."
        )),
    );
}

#[cfg(test)]
mod tests;
