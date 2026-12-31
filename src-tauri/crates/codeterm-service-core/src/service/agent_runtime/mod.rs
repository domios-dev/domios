use crate::service::MuxEmitCause;
mod abort_provenance;
pub mod acp_profiles;
mod auth_env;
pub mod authority;
pub mod background;
pub(crate) mod blocking;
mod bootstrap;
pub(crate) mod capacity_retry;
pub(crate) mod capture;
pub mod chat_markers;
pub mod children;
pub mod clear;
pub mod cli_exception;
mod client_bridge;
pub mod compact;
mod completions;
pub mod controls;
pub mod declared_controls;
pub mod denied_action;
pub mod engine;
mod envelope_delivery;
mod environment;
mod events;
pub(crate) use events::RuntimeEvent;
pub mod full_access;
pub mod goals;
mod host_mcp;
mod host_prefix;
pub(crate) mod host_runtime;
pub(crate) mod host_transcript;
mod idle_compaction;
pub(super) mod inbound;
mod initialize;
pub mod launch_options;
pub mod launch_profile;
pub mod launch_profile_install;
pub mod launch_profile_setup;
#[cfg(unix)]
pub(crate) mod lease;
mod limit_message;
pub mod liveness;
pub mod login;
pub mod lost_session;
pub mod mcp;
pub mod mcp_config;
pub mod model;
mod model_unavailable;
mod owned_context;
#[cfg(any(unix, test))]
mod ownership;
mod parent_push;
pub mod plan_warning;
pub mod process;
mod process_boundary;
mod process_slot;
pub mod profile_options;
pub mod projections;
pub mod report_position;
pub mod reset_credits;
pub(crate) mod sdk_runtime_preflight;
pub mod session_list;
pub mod session_store;
pub mod thread_history;
pub(crate) mod transcript;
pub use transcript::{FallbackMirrorFlush, SwitchFallbackMirror};
mod turn_end;
pub(crate) mod update;
pub use projections::latest as projections_latest;
pub use projections::read_for_tab as read_usage_for_tab;
mod permission_policy;
pub(crate) mod prompt_answers;
mod prompt_notices;
pub(crate) use prompt_notices::agent_left;
mod provider_commands;
mod question_answers;
mod question_delivery;
pub mod questions;
pub mod restart;
pub mod restore;
pub mod review;
pub use restore::all as restore_all;
mod restore_attempt;
pub(crate) mod rpc;
pub(super) mod selections;
pub mod start_failure;
mod subscriber;
pub mod transport;
mod turn_requests;
pub(crate) use turn_requests::ACTIVE_TURN_HOLD;
pub(crate) mod user_delivery;
pub mod window_presence;
mod working_directory;

pub fn requested_for_tab(svc: &crate::service::ServiceContext, tab: &str) -> bool {
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .filter(|tab| tab.restorable_launch.execution_mode.is_none())
        .and_then(|tab| tab.agent_type.clone());
    provider.is_some_and(|provider| engine::requested(svc, &provider))
}

pub async fn retry(
    svc: &crate::service::ServiceContext,
    tab: &str,
) -> Result<model::RuntimeSnapshot, String> {
    if !requested_for_tab(svc, tab) {
        return Err("Tab has no agent runtime capability".into());
    }
    if let Some(existing) = engine::for_tab(tab) {
        existing.recovery.reset();
    }
    let refused = svc.mux.read().get_tab(tab).is_some_and(|target| {
        target.agent_runtime_state.as_ref().is_some_and(|state| {
            state["state"] == "degraded" && state["failureCode"] == "provider_refused"
        })
    });
    let session = if refused {
        let owner = svc.clone();
        let target = tab.to_owned();
        codeterm_plugin::js_runtime::spawn_blocking(move || {
            owner.lifecycle_port().agent_restart_observed_with_options(
                &target,
                crate::service::agent_lifecycle::RestartOptions {
                    retry_refused_start: true,
                    ..Default::default()
                },
            )
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| match error {
            crate::service::agent_lifecycle::RestartAttemptError::Request(reason) => match reason {
                error @ crate::service::agent_lifecycle::AgentRestartError::RuntimeThreadIdentityMissing => {
                    error.command_error()
                }
                crate::service::agent_lifecycle::AgentRestartError::NotFound(message)
                | crate::service::agent_lifecycle::AgentRestartError::BadRequest(message)
                | crate::service::agent_lifecycle::AgentRestartError::Internal(message) => message,
                crate::service::agent_lifecycle::AgentRestartError::RateLimited { retry_after_secs } => {
                    format!("Restart rate limited; try again in {retry_after_secs} seconds")
                }
                crate::service::agent_lifecycle::AgentRestartError::BackgroundWork { .. } => {
                    "Restart refused while background work is running".into()
                }
                crate::service::agent_lifecycle::AgentRestartError::RuntimeProviderHandoffUnsupported => {
                    "Restart with the same provider; runtime provider handoff is unavailable".into()
                }
            },
            crate::service::agent_lifecycle::RestartAttemptError::Failed { reason, .. } => reason,
        })?;
        engine::for_tab(tab).ok_or_else(|| "Runtime binding unavailable".to_string())?
    } else {
        engine::ensure_addressed(svc, tab)
            .await
            .map_err(|error| error.to_string())?
    };
    engine::validate_binding(svc, &session).map_err(|reason| reason.to_string())?;
    engine::backfill::retry(svc, tab, &session).map_err(|reason| reason.to_string())?;
    let snapshot = engine::snapshot(&session);
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    Ok(snapshot)
}

pub async fn answer_question(
    svc: &crate::service::ServiceContext,
    tab: &str,
    item: &str,
    answers: Vec<codeterm_plugin::agent_runtime::RuntimeQuestionAnswer>,
) -> Result<crate::service::chat_send_transaction::ChatSendStatus, String> {
    let svc = svc.clone();
    let tab = tab.to_string();
    let item = item.to_string();
    tokio::task::spawn_blocking(move || question_delivery::answer(&svc, &tab, &item, answers))
        .await
        .map_err(|reason| reason.to_string())?
}

pub use engine::refresh_provider_profile_icons;
pub use restore::tab as restore_tab;

/// Applies the agent child process priority policy to every running runtime session
/// and active bridge terminal (hot config toggle).
pub fn apply_child_priority(lower: bool) {
    for (_, session) in engine::all_sessions() {
        let process = session.process.lock().clone();
        if let Some(process) = process {
            process.apply_priority(lower);
        }
    }
    client_bridge::apply_priority(lower);
}
