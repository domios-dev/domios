use super::*;
use crate::service::provider_accounts::refusal::{AccountRefusal, RefusalReason};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetRoute {
    Pty,
    Runtime,
}

#[derive(Debug, PartialEq, Eq)]
pub struct HandoffRoute {
    pub source: TargetRoute,
    pub target: TargetRoute,
}

#[derive(Clone, Copy)]
pub struct ReturnContext<'a> {
    pub tab_id: &'a str,
    pub provider: &'a str,
    pub cwd: &'a str,
    pub account: Option<&'a str>,
    pub namespace: Option<&'a str>,
    pub profile: Option<&'a str>,
    pub transport: ContextEpochTransport,
    pub requested_session: Option<&'a str>,
}

pub(super) struct ResolvedReturn {
    pub account: Option<String>,
    pub namespace: Option<String>,
    pub transport: ContextEpochTransport,
}

impl ResolvedReturn {
    pub fn context<'a>(
        &'a self,
        tab: &'a Tab,
        provider: &'a str,
        profile: Option<&'a str>,
        requested_session: Option<&'a str>,
    ) -> ReturnContext<'a> {
        ReturnContext {
            tab_id: &tab.id,
            provider,
            cwd: tab.cwd.as_deref().unwrap_or_default(),
            account: self.account.as_deref().filter(|id| *id != "default"),
            namespace: self.namespace.as_deref(),
            profile,
            transport: self.transport,
            requested_session,
        }
    }
}

pub(super) fn resolve_return(
    svc: &ServiceContext,
    tab: &Tab,
    target: &str,
    profile: Option<&str>,
) -> Result<ResolvedReturn, String> {
    let source = tab
        .agent_type
        .as_deref()
        .ok_or("provider_switch_no_agent: tab has no provider")?;
    let route = svc.provider_switch_route(source, target, tab)?;
    svc.validate_launch_profile(target, profile)
        .map_err(|error| error.to_string())?;
    let workspace = svc.mux.read().find_workspace_for_tab(&tab.id);
    let account = crate::service::provider_accounts::starting_account(
        svc,
        target,
        workspace.as_deref(),
        None,
        crate::service::provider_accounts::WhenSignedOut::Refuse,
    )
    .map_err(|error| match AccountRefusal::from_error_message(&error) {
        Some((refusal, text)) if refusal.reason == RefusalReason::SignedOut => {
            format!("provider_switch_auth_required: {text}")
        }
        _ => error,
    })?;
    let namespace = account
        .as_deref()
        .filter(|id| *id != "default")
        .map(|id| {
            svc.configuration()
                .agents
                .get(target)
                .and_then(|agent| agent.accounts.as_ref())
                .and_then(|accounts| accounts.profiles.get(id))
                .map(|profile| {
                    profile
                        .credential_namespace
                        .clone()
                        .unwrap_or_else(|| id.to_owned())
                })
                .ok_or("provider_switch_resume_unverified: account namespace unavailable")
        })
        .transpose()?;
    let transport = match route.target {
        TargetRoute::Pty => ContextEpochTransport::AgentProvider,
        TargetRoute::Runtime => ContextEpochTransport::ChatBackend,
    };
    Ok(ResolvedReturn {
        account,
        namespace,
        transport,
    })
}

pub struct ReturnCandidate {
    pub session_id: String,
    pub model: Option<String>,
    pub session_name: Option<String>,
    pub last_used_ms: u64,
}

fn matches_return(
    archive: &crate::multiplexer::types::ContextEpochArchive,
    visit: &crate::multiplexer::types::ProviderSessionVisit,
    context: &ReturnContext<'_>,
) -> bool {
    archive.provider == context.provider
        && archive.cwd == context.cwd
        && archive.transport == context.transport
        && archive.boundary == crate::multiplexer::types::ContextEpochBoundary::ProviderHandoff
        && visit.tab_id == context.tab_id
        && visit.account_id.as_deref() == context.account
        && visit.account_namespace.as_deref() == context.namespace
        && visit.launch_profile.as_deref() == context.profile
}

fn complete_visit(
    archive: &crate::multiplexer::types::ContextEpochArchive,
    visit: &crate::multiplexer::types::ProviderSessionVisit,
) -> bool {
    let fingerprinted = |record: Option<&codeterm_types::agent::delivery::SourceRecord>,
                         digest: Option<&String>| match record {
        Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { incarnation, .. }) => {
            !incarnation.is_empty() && digest.is_some_and(|value| !value.is_empty())
        }
        Some(codeterm_types::agent::delivery::SourceRecord::Structured { thread_id, item_id }) => {
            thread_id == &archive.session_id && !item_id.is_empty()
        }
        None => true,
    };
    !visit.id.is_empty()
        && visit
            .source_identity
            .as_ref()
            .is_some_and(|value| !value.is_empty())
        && match visit.end_at.as_ref() {
            Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { incarnation, .. }) => {
                visit.source_identity.as_deref() == Some(incarnation.as_str())
            }
            Some(codeterm_types::agent::delivery::SourceRecord::Structured {
                thread_id, ..
            }) => {
                visit
                    .source_identity
                    .as_deref()
                    .and_then(|identity| identity.strip_prefix("structured:"))
                    == Some(thread_id.as_str())
            }
            None => true,
        }
        && (archive.transport != ContextEpochTransport::ChatBackend || visit.end_offset.is_some())
        && fingerprinted(visit.start_after.as_ref(), visit.start_digest.as_ref())
        && fingerprinted(visit.end_at.as_ref(), visit.end_digest.as_ref())
}

pub fn return_visit<'a>(
    archives: &'a [crate::multiplexer::types::ContextEpochArchive],
    context: &ReturnContext<'_>,
) -> Result<Option<&'a crate::multiplexer::types::ContextEpochArchive>, String> {
    let provider = context.provider;
    let requested_session = context.requested_session;
    let mut ids = std::collections::HashMap::new();
    for visit in archives.iter().filter_map(|archive| archive.visit.as_ref()) {
        *ids.entry(visit.id.as_str()).or_insert(0usize) += 1;
    }
    for archive in archives
        .iter()
        .rev()
        .filter(|archive| archive.provider == provider)
    {
        if requested_session.is_some_and(|session| session != archive.session_id.as_str()) {
            continue;
        }
        let Some(visit) = &archive.visit else {
            if requested_session.is_some() {
                return Err(
                    "provider_switch_resume_unverified: prior session lacks visit provenance"
                        .into(),
                );
            }
            continue;
        };
        if !matches_return(archive, visit, context) {
            continue;
        }
        if !complete_visit(archive, visit) || ids.get(visit.id.as_str()) != Some(&1) {
            if requested_session.is_some() {
                return Err(
                    "provider_switch_resume_unverified: visit identity is missing or ambiguous"
                        .into(),
                );
            }
            continue;
        }
        return Ok(Some(archive));
    }
    if requested_session.is_some() {
        return Err("provider_switch_resume_unavailable: no prior session matches this tab and launch context".into());
    }
    Ok(None)
}

pub fn return_visits<'a>(
    archives: &'a [crate::multiplexer::types::ContextEpochArchive],
    context: &ReturnContext<'_>,
) -> Result<Vec<&'a crate::multiplexer::types::ContextEpochArchive>, String> {
    let default = return_visit(archives, context)?;
    let mut ids = std::collections::HashMap::new();
    for visit in archives.iter().filter_map(|archive| archive.visit.as_ref()) {
        *ids.entry(visit.id.as_str()).or_insert(0usize) += 1;
    }
    let mut sessions = std::collections::HashSet::new();
    let mut result = Vec::new();
    for archive in archives.iter().rev() {
        let Some(visit) = &archive.visit else {
            continue;
        };
        if !matches_return(archive, visit, context) {
            continue;
        }
        if !complete_visit(archive, visit) || ids.get(visit.id.as_str()) != Some(&1) {
            continue;
        }
        if sessions.insert(archive.session_id.as_str()) {
            result.push(archive);
        }
    }
    if default != result.first().copied() {
        return Err("provider_switch_resume_unverified: candidate order changed".into());
    }
    Ok(result)
}

pub(super) fn route(
    source: (ProviderTransport, bool),
    target: (ProviderTransport, bool),
    same_provider: bool,
    backing: &TabBacking,
) -> Result<HandoffRoute, String> {
    if same_provider {
        return Err("provider_switch_same_provider: select a different provider".into());
    }
    let classify = |(transport, runtime)| {
        if runtime {
            Ok(TargetRoute::Runtime)
        } else if transport == ProviderTransport::Pty {
            Ok(TargetRoute::Pty)
        } else {
            Err("provider_switch_capability_mismatch: provider lacks managed agent lifecycle and binding support".to_owned())
        }
    };
    let target = classify(target)?;
    let source = match backing {
        TabBacking::Pty if source.0 == ProviderTransport::Pty => TargetRoute::Pty,
        TabBacking::ChatBackend { .. } if source.1 => TargetRoute::Runtime,
        _ => {
            return Err(
                "provider_switch_backing_mismatch: source transport does not match its backing"
                    .into(),
            )
        }
    };
    Ok(HandoffRoute { source, target })
}

pub(super) fn require_idle(idle: bool, force: bool, booting: bool) -> Result<(), String> {
    if booting {
        return Err("provider_switch_launch_busy: wait for the current launch to finish".into());
    }
    if !idle && !force {
        return Err("provider_switch_busy: wait for idle or stop the current turn first".into());
    }
    Ok(())
}

pub(super) fn runtime_idle(live: bool, active_turn: bool, pending_prompts: bool) -> bool {
    live && !active_turn && !pending_prompts
}

pub(super) fn sleeping_source_idle(tab: &Tab) -> bool {
    tab.frozen && tab.pty_id.is_none() && !tab.agent_booting && tab.pending_prompt.is_none()
}

pub(super) fn reset_for_target(
    tab: &mut Tab,
    target: &str,
    route: TargetRoute,
    launch: &RestorableLaunchParameters,
) {
    provider_handoff::reset_tab_identity_for_provider_change(
        tab,
        launch.permission_bypass_requested,
    );
    tab.restorable_launch = launch.clone();
    tab.agent_type = Some(target.into());
    tab.agent_session_id = None;
    tab.agent_session_name = None;
    tab.agent_state = None;
    tab.session_binding_nonce = None;
    tab.reported_session_binding_nonce = None;
    tab.restored_from_snapshot = false;
    tab.frozen = false;
    tab.close_restore = None;
    tab.pty_id = None;
    tab.agent_booting = true;
    tab.agent_runtime_state = None;
    tab.agent_runtime_config = None;
    tab.fork_source_session_id = None;
    tab.agent_requested_model = launch.requested_model.clone();
    tab.agent_provider_resolved_model = launch.model.clone();
    tab.reasoning_effort_identity.requested = launch.requested_reasoning_effort.clone();
    tab.reasoning_effort_identity.resolved = launch.resolved_reasoning_effort.clone();
    tab.provider_signals = Default::default();
    tab.backing = match route {
        TargetRoute::Pty => TabBacking::Pty,
        TargetRoute::Runtime => TabBacking::ChatBackend {
            plugin_id: target.into(),
            session_id: String::new(),
        },
    };
    if route == TargetRoute::Runtime {
        tab.chat_view = true;
        tab.agent_runtime_config = Some(
            serde_json::json!({"model": launch.model, "effort": launch.resolved_reasoning_effort}),
        );
    }
}

/// The host marks a thread it opened until its first turn starts; such a session has no history.
pub(super) fn never_had_a_turn(source: &Tab, provider: &str, session_id: &str) -> bool {
    source.agent_runtime_config.as_ref().is_some_and(|config| {
        config["unusedThreadId"].as_str() == Some(session_id)
            && config.get("usedThreadId").is_none()
    }) && !source
        .context_epoch_archives
        .iter()
        .any(|archive| archive.provider == provider && archive.session_id == session_id)
}

pub(super) fn has_resumable_visit_history(
    svc: &ServiceContext,
    provider: &str,
    transport: ContextEpochTransport,
) -> bool {
    transport != ContextEpochTransport::ChatBackend
        || svc
            .agent_registry
            .with_provider(provider, |adapter| {
                adapter
                    .agent_runtime()
                    .is_some_and(|runtime| runtime.stored_history)
            })
            .unwrap_or(false)
}

pub(super) fn preflight_source_archive(
    svc: &ServiceContext,
    source: &Tab,
    returning: bool,
) -> Result<(), String> {
    if !returning {
        return Ok(());
    }
    let (provider, session_id, transport) = match &source.backing {
        TabBacking::Pty => (
            source.agent_type.as_deref(),
            source.agent_session_id.as_deref(),
            ContextEpochTransport::AgentProvider,
        ),
        TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } => (
            Some(plugin_id.as_str()),
            Some(session_id.as_str())
                .filter(|id| !id.is_empty())
                .or(source.agent_session_id.as_deref()),
            ContextEpochTransport::ChatBackend,
        ),
        TabBacking::Surface(_) => (None, None, ContextEpochTransport::AgentProvider),
    };
    let (Some(provider), Some(session_id)) = (provider, session_id) else {
        return Ok(());
    };
    if never_had_a_turn(source, provider, session_id) {
        return Ok(());
    }
    let host_retained = transport == ContextEpochTransport::ChatBackend
        && svc
            .agent_registry
            .with_provider(provider, |adapter| adapter.agent_runtime())
            .flatten()
            .is_some_and(|capability| {
                !capability.stored_history
                    && !capability
                        .request_methods
                        .get("readHistory")
                        .is_some_and(|methods| !methods.is_empty())
            });
    if host_retained {
        return Ok(());
    }
    if !source.launch_session_authenticated() || source.cwd.as_deref().is_none_or(str::is_empty) {
        return Err(
            "provider_switch_history_unverified: active source session ownership cannot be verified"
                .into(),
        );
    }
    if !has_resumable_visit_history(svc, provider, transport)
        && !crate::service::tab_chat::session_segments::uses_fallback_mirror_visit(
            svc, provider, transport,
        )
    {
        return Err(
            "provider_switch_history_unverified: active source has no verifiable visit history"
                .into(),
        );
    }
    Ok(())
}

pub(super) fn archive_fallback_mirror_visit(
    svc: &ServiceContext,
    tab_id: &str,
    source: &Tab,
    provider: &str,
    session_id: &str,
    transport: ContextEpochTransport,
    fallback_flush: Option<crate::service::agent_runtime::SwitchFallbackMirror>,
) -> Result<(), String> {
    let flush = match fallback_flush {
        Some(crate::service::agent_runtime::SwitchFallbackMirror::Flushed(flush)) => flush,
        Some(crate::service::agent_runtime::SwitchFallbackMirror::PostStopFailed(reason)) => {
            return Err(reason);
        }
        None => {
            return Err(
                "provider_switch_history_unavailable: source transcript mirror was not flushed"
                    .into(),
            );
        }
    };
    let source_identity = crate::service::tab_chat::session_segments::retained_visit_identity(
        session_id,
        flush.truncated,
    );
    let mut mux = svc.mux.write();
    let tab = mux
        .get_tab_mut(tab_id)
        .ok_or("provider_switch_superseded: tab closed after source retirement")?;
    if !crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(source)
        .matches_retired(tab)
        || tab.context_epoch_archives != source.context_epoch_archives
        || crate::service::agent_runtime::launch_profile::of_tab(tab)
            != crate::service::agent_runtime::launch_profile::of_tab(source)
    {
        return Err(
            "provider_switch_superseded: source authority changed before archive commit".into(),
        );
    }
    tab.archive_provider_visit(
        provider,
        source.cwd.as_deref().unwrap_or_default(),
        session_id,
        transport,
        crate::multiplexer::types::ProviderSessionVisit {
            id: uuid::Uuid::new_v4().to_string(),
            tab_id: source.id.clone(),
            account_id: source
                .restorable_launch
                .account_id
                .clone()
                .filter(|id| id != "default"),
            account_namespace: source.restorable_launch.account_namespace.clone(),
            launch_profile: crate::service::agent_runtime::launch_profile::of_tab(source),
            model: source.agent_session_model.clone(),
            session_name: source.agent_session_name.clone(),
            last_used_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .min(u64::MAX as u128) as u64,
            start_after: None,
            end_at: None,
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: Some(source_identity),
        },
    );
    Ok(())
}

pub(super) fn archive_unvisited_handoff(
    svc: &ServiceContext,
    tab_id: &str,
    source: &Tab,
    provider: &str,
    session_id: &str,
    transport: ContextEpochTransport,
) -> Result<(), String> {
    let mut mux = svc.mux.write();
    let tab = mux
        .get_tab_mut(tab_id)
        .ok_or("provider_switch_superseded: tab closed after source retirement")?;
    if !crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(source)
        .matches_retired(tab)
        || tab.context_epoch_archives != source.context_epoch_archives
        || crate::service::agent_runtime::launch_profile::of_tab(tab)
            != crate::service::agent_runtime::launch_profile::of_tab(source)
    {
        return Err(
            "provider_switch_superseded: source authority changed before archive commit".into(),
        );
    }
    tab.archive_provider_handoff(
        provider,
        source.cwd.as_deref().unwrap_or_default(),
        session_id,
        transport,
    );
    Ok(())
}

pub(super) fn restore_retired_source(current: &mut Tab, expected: &Tab, reason: &str) {
    current.agent_type = expected.agent_type.clone();
    current.agent_type_locked = expected.agent_type_locked;
    current.agent_set_at = expected.agent_set_at;
    current.agent_booting = false;
    current.agent_session_id = expected.agent_session_id.clone();
    current.agent_session_name = expected.agent_session_name.clone();
    current.session_binding_nonce = expected.session_binding_nonce.clone();
    current.reported_session_binding_nonce = None;
    current.prior_session_binding_nonces = expected.prior_session_binding_nonces.clone();
    current.agent_requested_model = expected.agent_requested_model.clone();
    current.agent_provider_resolved_model = expected.agent_provider_resolved_model.clone();
    current.agent_session_model = expected.agent_session_model.clone();
    current.agent_session_model_identity = expected.agent_session_model_identity.clone();
    current.reasoning_effort_identity = expected.reasoning_effort_identity.clone();
    current.backing = expected.backing.clone();
    current.agent_runtime_config = expected.agent_runtime_config.clone();
    current.context_epoch_archives = expected.context_epoch_archives.clone();
    current.restorable_launch.failed_provider = expected.agent_type.clone();
    crate::service::boot_stage::apply_boot_stage(
        current,
        codeterm_types::pty::BootStage::SpawnFailed,
        Some(reason),
    );
}

pub(super) fn rollback_failed_source_retirement(
    svc: &ServiceContext,
    source_authority: &crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    reason: &str,
) -> bool {
    let expected = source_authority.snapshot();
    let rolled_back = {
        let mut mux = svc.mux.write();
        let Some(current) = mux.get_tab_mut(&expected.id) else {
            return false;
        };
        if !source_authority.matches_retired(current) {
            return false;
        }
        restore_retired_source(current, expected, reason);
        true
    };
    if rolled_back {
        if let (TabBacking::ChatBackend { .. }, Some(provider), Some(nonce)) = (
            &expected.backing,
            expected.agent_type.as_deref(),
            expected.session_binding_nonce.as_deref(),
        ) {
            if let Err(error) =
                crate::service::agent_runtime::authority::restore_after_failed_switch_retirement(
                    svc,
                    &expected.id,
                    provider,
                    nonce,
                )
            {
                log::debug!(
                    "[provider-switch] tab={} rollback authority restore skipped: {error}",
                    expected.id
                );
            }
        }
        crate::service::boot_wait::notify_boot_changed();
        svc.schedule_session_persist_debounced();
        svc.emit_state_changed(crate::service::MuxEmitCause::AgentRestart);
        svc.request_curator_reconcile_for_tab(&expected.id);
    }
    rolled_back
}

pub(super) fn switch_attempt_error(code: &str, error: super::super::RestartAttemptError) -> String {
    match error {
        super::super::RestartAttemptError::Request(error) => switch_restart_error(code, error),
        super::super::RestartAttemptError::Failed { reason, .. } => format!("{code}: {reason}"),
    }
}

pub(super) fn switch_restart_error(code: &str, error: super::super::AgentRestartError) -> String {
    use super::super::AgentRestartError;
    match error {
        error @ AgentRestartError::RuntimeThreadIdentityMissing => error.command_error(),
        AgentRestartError::BackgroundWork { items } => {
            format!("provider_switch_background_work: {}", items.join(", "))
        }
        AgentRestartError::RuntimeProviderHandoffUnsupported => {
            "runtime_provider_handoff_unsupported: this harness cannot transfer its session".into()
        }
        AgentRestartError::RateLimited { retry_after_secs } => {
            format!("provider_switch_rate_limited: {retry_after_secs}")
        }
        AgentRestartError::NotFound(message)
        | AgentRestartError::BadRequest(message)
        | AgentRestartError::Internal(message) => format!("{code}: {message}"),
    }
}

pub(super) fn switch_preflight_error(
    error: crate::service::spawn_cli::ProviderPreflightError,
) -> String {
    match error {
        crate::service::spawn_cli::ProviderPreflightError::BinaryUnavailable {
            display_name,
            binary,
            ..
        } => format!(
            "provider_switch_unavailable: {display_name} requires {binary}, which is not installed; install it before switching"
        ),
        other => format!("provider_switch_unavailable: {other}"),
    }
}

pub(super) fn is_asleep_restored_runtime(tab: &Tab) -> bool {
    tab.frozen
        && tab.restored_from_snapshot
        && tab.pty_id.is_none()
        && matches!(tab.backing, TabBacking::ChatBackend { .. })
        && tab.pending_prompt.is_none()
        && crate::service::agent_runtime::engine::for_tab(&tab.id).is_none()
}

#[cfg(test)]
mod tests;
