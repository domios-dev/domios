//! Explicit tab sleep: retire an idle agent tab's live process into `tab.frozen`
//! while preserving its exact session identity, history, and team/task bindings
//! so `lazy_restore` wakes it cleanly on open, send, or restart.

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use codeterm_types::agent::role_kind::builtins;
use codeterm_types::pty::{BootStage, TimelineState};
use serde::Serialize;

use crate::multiplexer::types::{SleepReason, Tab, TabBacking, TabType};
use crate::service::agent_lifecycle::{sleep_transition, RestartTracker};
use crate::service::session_persist::{self, SessionPersistUrgency};
use crate::service::{MuxEmitCause, ServiceContext};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TabSleepOutcome {
    pub tab_id: String,
    pub slept_at_ms: u64,
    pub session_id: Option<String>,
    pub frozen: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TabSleepBusyReason {
    Working,
    BackgroundWork,
    SendingMessage,
    AwaitingAnswer,
}

impl TabSleepBusyReason {
    pub fn code(self) -> &'static str {
        match self {
            Self::Working => "tab_busy_working",
            Self::BackgroundWork => "tab_busy_background_work",
            Self::SendingMessage => "tab_busy_sending_message",
            Self::AwaitingAnswer => "tab_busy_awaiting_answer",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TabSleepBusy {
    pub reason: TabSleepBusyReason,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TabSleepError {
    NotFound(String),
    AlreadyAsleep(String),
    Protected(String),
    NotAgent(String),
    Busy(TabSleepBusy),
    Conflict(String),
    Internal(String),
}

impl TabSleepError {
    pub(crate) fn busy(reason: TabSleepBusyReason, message: impl Into<String>) -> Self {
        Self::Busy(TabSleepBusy {
            reason,
            message: message.into(),
        })
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "tab_not_found",
            Self::AlreadyAsleep(_) => "already_asleep",
            Self::Protected(_) => "protected_tab",
            Self::NotAgent(_) => "not_agent_tab",
            Self::Busy(_) => "tab_busy",
            Self::Conflict(_) => "lifecycle_conflict",
            Self::Internal(_) => "internal_error",
        }
    }

    pub fn reason_code(&self) -> Option<&'static str> {
        match self {
            Self::Busy(busy) => Some(busy.reason.code()),
            _ => None,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::NotFound(message)
            | Self::AlreadyAsleep(message)
            | Self::Protected(message)
            | Self::NotAgent(message)
            | Self::Conflict(message)
            | Self::Internal(message) => message,
            Self::Busy(busy) => &busy.message,
        }
    }
}

impl fmt::Display for TabSleepError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for TabSleepError {}

struct SleepPlan {
    tab_id: String,
    claim: sleep_transition::SleepTransitionClaim,
    pty_id: Option<String>,
    is_runtime: bool,
    chat_backing: Option<(String, String)>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

fn is_protected_or_general(tab: &Tab) -> bool {
    tab.protected || tab.role_profile.as_deref() == Some(builtins::GENERAL_AGENT)
}

fn is_agent_tab(tab: &Tab) -> bool {
    if tab.tab_type != TabType::Terminal || matches!(tab.backing, TabBacking::Surface(_)) {
        return false;
    }
    tab.agent_type.is_some() || matches!(tab.backing, TabBacking::ChatBackend { .. })
}

fn check_tab_snapshot_eligibility(tab: &Tab) -> Result<(), TabSleepError> {
    if is_protected_or_general(tab) {
        return Err(TabSleepError::Protected(
            "Protected Main/General tab cannot be put to sleep".into(),
        ));
    }
    if matches!(tab.backing, TabBacking::Surface(_)) {
        return Err(TabSleepError::NotAgent(
            "Surface tabs cannot be put to sleep".into(),
        ));
    }
    if !is_agent_tab(tab) {
        return Err(TabSleepError::NotAgent(
            "Only agent tabs can be put to sleep; utility shells and plain terminals are not eligible".into(),
        ));
    }
    check_tab_activity(tab)
}

fn check_tab_activity(tab: &Tab) -> Result<(), TabSleepError> {
    if tab
        .close_restore
        .as_ref()
        .is_some_and(|closed| closed.stopped)
    {
        return Err(TabSleepError::Conflict(format!(
            "Tab {} is already stopped",
            tab.id
        )));
    }
    if tab.frozen {
        return Err(TabSleepError::AlreadyAsleep(format!(
            "Tab {} is already asleep",
            tab.id
        )));
    }
    if tab.boot_stage == Some(BootStage::SpawnFailed) {
        return Err(TabSleepError::Conflict(format!(
            "Tab {} failed to start; restart or close it instead",
            tab.id
        )));
    }
    if tab.agent_booting {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::Working,
            format!("Tab {} is still starting up", tab.id),
        ));
    }
    if let Some(stage) = tab.boot_stage {
        if !matches!(stage, BootStage::AgentReady | BootStage::PtyReattached) {
            let (reason, message) = if stage == BootStage::AwaitingOwnerPrompt {
                (
                    TabSleepBusyReason::AwaitingAnswer,
                    format!("Tab {} is waiting on a startup prompt", tab.id),
                )
            } else {
                (
                    TabSleepBusyReason::Working,
                    format!("Tab {} is still starting up", tab.id),
                )
            };
            return Err(TabSleepError::busy(reason, message));
        }
    }
    if tab.pending_prompt.is_some() {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::AwaitingAnswer,
            format!("Tab {} is waiting on a prompt", tab.id),
        ));
    }
    if let Some(state) = tab.agent_state.as_ref() {
        match state.state {
            TimelineState::Question => {
                return Err(TabSleepError::busy(
                    TabSleepBusyReason::AwaitingAnswer,
                    format!("Tab {} is waiting on an answer", tab.id),
                ));
            }
            TimelineState::Working => {
                return Err(TabSleepError::busy(
                    TabSleepBusyReason::Working,
                    format!("Tab {} is currently working", tab.id),
                ));
            }
            _ => {}
        }
    }
    if let Some(state) = tab.agent_runtime_state.as_ref() {
        if state.get("state").and_then(serde_json::Value::as_str) == Some("loginPending") {
            return Err(TabSleepError::busy(
                TabSleepBusyReason::AwaitingAnswer,
                format!("Tab {} is waiting on sign-in", tab.id),
            ));
        }
        if state
            .get("active_turn_started_at_ms")
            .is_some_and(|value| !value.is_null())
            || matches!(
                state.get("status").and_then(serde_json::Value::as_str),
                Some("working" | "running" | "streaming")
            )
            || matches!(
                state.get("state").and_then(serde_json::Value::as_str),
                Some("loading")
            )
        {
            return Err(TabSleepError::busy(
                TabSleepBusyReason::Working,
                format!("Tab {} has an active agent turn", tab.id),
            ));
        }
    }
    if tab
        .agent_runtime_questions
        .as_ref()
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| item.get("resolved").is_none_or(serde_json::Value::is_null))
        })
    {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::AwaitingAnswer,
            format!("Tab {} has an unresolved question", tab.id),
        ));
    }
    if tab.pending_delivery.is_some() {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::SendingMessage,
            format!("Tab {} has a pending delivery in progress", tab.id),
        ));
    }
    if super::background_work::has_active_for_tab(tab) {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::BackgroundWork,
            format_background_work_sleep_message(tab),
        ));
    }
    if tab
        .turn_resume
        .as_ref()
        .is_some_and(|mark| mark.settled.is_none())
    {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::Working,
            format!("Tab {} has an active turn resume in progress", tab.id),
        ));
    }
    Ok(())
}

fn format_background_work_sleep_message(tab: &Tab) -> String {
    let labels = super::background_work::active_labels_for_tab(tab);
    match labels.as_slice() {
        [] => "Background work is running. Stop it or wait for it to finish before sleeping this tab.".into(),
        [only] => format!(
            "Background work is running ({only}). Stop it or wait for it to finish before sleeping this tab."
        ),
        [first, rest @ ..] => format!(
            "Background work is running ({first} and {} more). Stop it or wait for it to finish before sleeping this tab.",
            rest.len()
        ),
    }
}

fn check_live_busy_state(
    svc: &ServiceContext,
    tab_id: &str,
    pty_id: Option<&str>,
) -> Result<(), TabSleepError> {
    if let Some(pty_id) = pty_id {
        if svc
            .agent_tracker
            .lock()
            .get_status(pty_id)
            .has_active_turn()
        {
            return Err(TabSleepError::busy(
                TabSleepBusyReason::Working,
                format!("Tab {tab_id} is currently working"),
            ));
        }
    }
    if let Some(session) = super::agent_runtime::engine::for_tab(tab_id) {
        let context_busy = {
            let ctx = session.context.lock();
            ctx.active_turn_id.is_some() || !ctx.active_turns.is_empty()
        };
        let state_busy = session.state.lock().active_turn_started_at_ms.is_some();
        let prompt_busy = !session.prompts.lock().is_empty();
        if context_busy || state_busy {
            return Err(TabSleepError::busy(
                TabSleepBusyReason::Working,
                format!("Tab {tab_id} has an active agent turn"),
            ));
        }
        if prompt_busy {
            return Err(TabSleepError::busy(
                TabSleepBusyReason::AwaitingAnswer,
                format!("Tab {tab_id} is waiting on a prompt"),
            ));
        }
    }
    if !super::background_work::running(svc, tab_id).is_empty() {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::BackgroundWork,
            "Background work is running. Stop it or wait for it to finish before sleeping this tab.",
        ));
    }
    if svc.chat_send_ledger.has_unsettled_update_input(tab_id) {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::SendingMessage,
            format!("Tab {tab_id} has a message delivery in progress"),
        ));
    }
    if svc
        .pending_delivery_payloads
        .user_sends
        .queued(tab_id)
        .ok()
        .is_some_and(|queued| queued.iter().any(|record| !record.held_after_stop))
    {
        return Err(TabSleepError::busy(
            TabSleepBusyReason::SendingMessage,
            format!("Tab {tab_id} has queued messages pending delivery"),
        ));
    }
    Ok(())
}

/// Refuses a tab with open work, and one that is asleep or not fully started.
pub(crate) fn require_idle(svc: &ServiceContext, tab_id: &str) -> Result<(), TabSleepError> {
    let pty_id = {
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(tab_id)
            .ok_or_else(|| TabSleepError::NotFound(format!("Tab {tab_id} not found")))?;
        check_tab_activity(tab)?;
        tab.pty_id.clone()
    };
    check_live_busy_state(svc, tab_id, pty_id.as_deref())
}

fn prepare_sleep(svc: &ServiceContext, tab_id: &str) -> Result<SleepPlan, TabSleepError> {
    let resolved = {
        let mux = svc.mux.read();
        let id = mux
            .resolve_tab_id(tab_id)
            .ok_or_else(|| TabSleepError::NotFound(format!("Tab {tab_id} not found")))?;
        let tab = mux
            .get_tab(&id)
            .ok_or_else(|| TabSleepError::NotFound(format!("Tab {tab_id} not found")))?;
        check_tab_snapshot_eligibility(tab)?;
        id
    };

    let tracker = svc.ext::<RestartTracker>();
    if tracker.lock().model_switch_busy(&resolved) {
        return Err(TabSleepError::Conflict(format!(
            "Tab {resolved} already has a lifecycle transition in progress"
        )));
    }
    let claim = sleep_transition::claim(tracker, &resolved).map_err(TabSleepError::Conflict)?;

    let check = (|| {
        let (pty_id, chat_backing) = {
            let mux = svc.mux.read();
            let tab = mux
                .get_tab(&resolved)
                .ok_or_else(|| TabSleepError::NotFound(format!("Tab {resolved} not found")))?;
            check_tab_snapshot_eligibility(tab)?;
            let chat_backing = match &tab.backing {
                TabBacking::ChatBackend {
                    plugin_id,
                    session_id,
                } => Some((plugin_id.clone(), session_id.clone())),
                _ => None,
            };
            (tab.pty_id.clone(), chat_backing)
        };
        check_live_busy_state(svc, &resolved, pty_id.as_deref())?;
        let is_runtime = super::agent_runtime::requested_for_tab(svc, &resolved)
            || super::agent_runtime::engine::for_tab(&resolved).is_some();
        Ok((pty_id, is_runtime, chat_backing))
    })();

    match check {
        Ok((pty_id, is_runtime, chat_backing)) => {
            if claim.wake_requested() {
                claim.finish(Ok(()));
                return Err(TabSleepError::Conflict(format!(
                    "Tab {resolved} has a pending wake request"
                )));
            }
            Ok(SleepPlan {
                tab_id: resolved,
                claim,
                pty_id,
                is_runtime,
                chat_backing,
            })
        }
        Err(error) => {
            claim.finish(Ok(()));
            Err(error)
        }
    }
}

fn finalize_sleep(
    svc: &ServiceContext,
    tab_id: &str,
    pty_id: Option<String>,
    claim: sleep_transition::SleepTransitionClaim,
) -> Result<TabSleepOutcome, TabSleepError> {
    let slept_at_ms = now_ms();
    let (session_id, detached_pty) = {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(tab_id) else {
            drop(mux);
            claim.finish(Err(format!("Tab {tab_id} closed during sleep")));
            return Err(TabSleepError::NotFound(format!("Tab {tab_id} not found")));
        };
        let detached_pty = tab.pty_id.take().or(pty_id);
        tab.frozen = true;
        tab.slept_at_ms = Some(slept_at_ms);
        tab.sleep_reason = Some(SleepReason::Idle);
        tab.restored_from_snapshot = true;
        tab.agent_booting = false;
        tab.agent_state = None;
        tab.agent_runtime_state = None;
        tab.provider_signals.background.invalidate();
        tab.pending_prompt = None;
        tab.pending_prompt_kind = None;
        tab.pending_prompt_text_entry = false;
        tab.pending_prompt_link = None;
        tab.provisional_launch = None;
        tab.exit_suspected_at = None;
        tab.boot_failure_reason = None;
        tab.boot_stage = None;
        let session_id = tab.agent_session_id.clone().or_else(|| match &tab.backing {
            TabBacking::ChatBackend { session_id, .. } if !session_id.is_empty() => {
                Some(session_id.clone())
            }
            _ => None,
        });
        (session_id, detached_pty)
    };

    // PTY is detached from the tab before kill so its EOF handler never treats
    // an explicit sleep as an unexpected worker crash.
    if let Some(pty_id) = detached_pty {
        svc.kill_ptys(&[pty_id]);
    }
    svc.prompt_detector.lock().remove_tab(tab_id);
    svc.remove_prompt_suggestion(tab_id);
    let _ = session_persist::persist_session_after_mutation(svc, SessionPersistUrgency::Prompt);
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    claim.finish(Ok(()));
    super::agent_runtime::agent_left(svc, tab_id);

    Ok(TabSleepOutcome {
        tab_id: tab_id.to_string(),
        slept_at_ms,
        session_id,
        frozen: true,
    })
}

impl ServiceContext {
    /// Put an awake, idle agent tab to sleep, freeing its live PTY/runtime/chatBackend
    /// process while preserving session identity, history, and team/task bindings.
    pub fn sleep_tab(&self, tab_id: &str) -> Result<TabSleepOutcome, TabSleepError> {
        let plan = prepare_sleep(self, tab_id)?;
        let SleepPlan {
            tab_id,
            claim,
            pty_id,
            is_runtime,
            chat_backing,
        } = plan;

        super::background_work_watch::cancel(self, &tab_id);
        self.chat_registry.shutdown_tab(&tab_id);

        if is_runtime {
            let recovery = super::agent_runtime::engine::SleepRecovery::capture(self, &tab_id);
            if let Err(reason) = self.shutdown_tab_agent_runtime(&tab_id) {
                claim.finish(Err(reason.clone()));
                if let Some(recovery) = recovery {
                    recovery.after_error(self.clone());
                }
                return Err(TabSleepError::Internal(reason));
            }
            if let Some((plugin_id, session_id)) = chat_backing.as_ref() {
                super::tab_chat::chatbackend_history::ChatBackendHistory::release(
                    plugin_id, session_id,
                );
                super::tab_chat::chatbackend_history::ChatBackendHistory::release_runtime(
                    plugin_id, session_id,
                );
            }
        } else if let Some((plugin_id, session_id)) = chat_backing.as_ref() {
            if let Err(reason) = self.chatbackend_close(plugin_id, session_id) {
                claim.finish(Err(reason.clone()));
                return Err(TabSleepError::Internal(reason));
            }
        }

        finalize_sleep(self, &tab_id, pty_id, claim)
    }

    /// Async wrapper for `sleep_tab` that stops agent runtimes without blocking the
    /// async executor and keeps all blocking PTY/persistence work off runtime threads.
    pub async fn sleep_tab_async(&self, tab_id: &str) -> Result<TabSleepOutcome, TabSleepError> {
        let svc = self.clone();
        let requested = tab_id.to_string();
        let plan = tokio::task::spawn_blocking(move || prepare_sleep(&svc, &requested))
            .await
            .map_err(|error| TabSleepError::Internal(error.to_string()))??;

        let SleepPlan {
            tab_id,
            claim,
            pty_id,
            is_runtime,
            chat_backing,
        } = plan;

        let prep_svc = self.clone();
        let prep_tab = tab_id.clone();
        tokio::task::spawn_blocking(move || {
            super::background_work_watch::cancel(&prep_svc, &prep_tab);
            prep_svc.chat_registry.shutdown_tab(&prep_tab);
        })
        .await
        .map_err(|error| TabSleepError::Internal(error.to_string()))?;

        if is_runtime {
            let recovery = super::agent_runtime::engine::SleepRecovery::capture(self, &tab_id);
            if let Err(reason) = self.shutdown_tab_agent_runtime_async(&tab_id).await {
                claim.finish(Err(reason.clone()));
                if let Some(recovery) = recovery {
                    recovery.after_error(self.clone());
                }
                return Err(TabSleepError::Internal(reason));
            }
            if let Some((plugin_id, session_id)) = chat_backing {
                let _ = tokio::task::spawn_blocking(move || {
                    super::tab_chat::chatbackend_history::ChatBackendHistory::release(
                        &plugin_id,
                        &session_id,
                    );
                    super::tab_chat::chatbackend_history::ChatBackendHistory::release_runtime(
                        &plugin_id,
                        &session_id,
                    );
                })
                .await;
            }
        } else if let Some((plugin_id, session_id)) = chat_backing {
            let close_svc = self.clone();
            let close_result = tokio::task::spawn_blocking(move || {
                close_svc.chatbackend_close(&plugin_id, &session_id)
            })
            .await
            .map_err(|error| error.to_string())
            .and_then(|res| res);
            if let Err(reason) = close_result {
                claim.finish(Err(reason.clone()));
                return Err(TabSleepError::Internal(reason));
            }
        }

        let fin_svc = self.clone();
        tokio::task::spawn_blocking(move || finalize_sleep(&fin_svc, &tab_id, pty_id, claim))
            .await
            .map_err(|error| TabSleepError::Internal(error.to_string()))?
    }
}

#[cfg(test)]
mod tests;
