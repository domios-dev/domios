use super::{tab_stop::StopDecision, ServiceContext};
use codeterm_types::pty::TabStatusSignal;
use std::sync::Arc;
use std::time::{Duration, Instant};

const STOP_CONFIRMATION_TIMEOUT: Duration = Duration::from_secs(10);

fn stop_is_complete(decision: &StopDecision) -> bool {
    matches!(
        decision,
        StopDecision::NoAgent | StopDecision::NotWorking(_)
    )
}

async fn stopped_after_status_event(
    svc: crate::service::ServiceContext,
    tab_id: String,
    signal: Arc<TabStatusSignal>,
    mut generation: u64,
    deadline: Instant,
) -> bool {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        let wait_signal = signal.clone();
        let changed =
            tokio::task::spawn_blocking(move || wait_signal.wait_after(generation, remaining))
                .await
                .unwrap_or(false);
        if !changed {
            let check_svc = svc.clone();
            let check_tab = tab_id.clone();
            return tokio::task::spawn_blocking(move || check_svc.stop_decision(&check_tab))
                .await
                .is_ok_and(|decision| stop_is_complete(&decision));
        }
        generation = signal.generation();
        let check_svc = svc.clone();
        let check_tab = tab_id.clone();
        match tokio::task::spawn_blocking(move || check_svc.stop_decision(&check_tab)).await {
            Ok(decision) if stop_is_complete(&decision) => return true,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopSequenceStep<'a> {
    Key(&'a str),
    ScreenChange,
}

fn stop_sequence_steps(keys: &[String], wait_for_output: bool) -> Vec<StopSequenceStep<'_>> {
    let mut steps = Vec::with_capacity(keys.len() * 2);
    for (index, key) in keys.iter().enumerate() {
        steps.push(StopSequenceStep::Key(key));
        if wait_for_output && index + 1 < keys.len() {
            steps.push(StopSequenceStep::ScreenChange);
        }
    }
    steps
}

fn runtime_interrupt_unconfirmed() -> serde_json::Value {
    serde_json::json!({"ok": true, "stopped": false, "reason": "interrupt_unconfirmed", "route": "runtime"})
}

/// A session-only chatBackend owns its turn, so Stop asks its bound session to cancel.
async fn stop_chatbackend_turn(
    svc: ServiceContext,
    tab_id: String,
    plugin_id: String,
    session_id: String,
) -> Result<serde_json::Value, String> {
    if session_id.is_empty() {
        return Ok(
            serde_json::json!({"ok": true, "stopped": false, "reason": "not_working", "route": "chat_backend"}),
        );
    }
    let cancel =
        tokio::task::spawn_blocking(move || svc.chatbackend_cancel_turn(&plugin_id, &session_id));
    let cancelled = match tokio::time::timeout(STOP_CONFIRMATION_TIMEOUT, cancel).await {
        Ok(joined) => joined.map_err(|error| format!("chatBackend stop failed: {error}"))??,
        Err(_) => {
            log::info!("[tab-stop] outcome tab={tab_id} stopped=false reason=interrupt_unconfirmed route=chat_backend");
            return Ok(
                serde_json::json!({"ok": true, "stopped": false, "reason": "interrupt_unconfirmed", "route": "chat_backend"}),
            );
        }
    };
    let reason = if cancelled {
        "stopped"
    } else {
        "not_cancelled"
    };
    log::info!(
        "[tab-stop] outcome tab={tab_id} stopped={cancelled} reason={reason} route=chat_backend"
    );
    Ok(
        serde_json::json!({"ok": true, "stopped": cancelled, "reason": reason, "route": "chat_backend"}),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopTabError {
    NotFound(String),
    Refused { code: &'static str, message: String },
    Internal(String),
}

impl StopTabError {
    pub fn message(&self) -> &str {
        match self {
            Self::NotFound(message) | Self::Refused { message, .. } | Self::Internal(message) => {
                message
            }
        }
    }
}

fn map_runtime_stop_error(reason: super::agent_runtime::model::RuntimeFailure) -> StopTabError {
    use super::agent_runtime::model::RuntimeFailure;
    match reason {
        RuntimeFailure::Refused(detail) => {
            let message = if detail == "No active turn to interrupt" {
                "There is nothing running to stop."
            } else {
                "The agent couldn't stop this turn. Try again in a moment."
            };
            StopTabError::Refused {
                code: "stop_refused",
                message: message.to_string(),
            }
        }
        RuntimeFailure::Superseded => StopTabError::Refused {
            code: "stop_superseded",
            message: "The session restarted while stopping. Check the chat before trying again."
                .to_string(),
        },
        RuntimeFailure::Deadline => StopTabError::Refused {
            code: "stop_unconfirmed",
            message: "The agent didn't confirm that it stopped. Wait a moment and try again."
                .to_string(),
        },
        RuntimeFailure::PipeEof
        | RuntimeFailure::ProcessExited { .. }
        | RuntimeFailure::PipeFailure { .. } => StopTabError::Refused {
            code: "stop_refused",
            message: "The agent runtime closed before stopping finished.".to_string(),
        },
        other => StopTabError::Internal(other.to_string()),
    }
}

pub async fn stop_agent_turn(
    svc: ServiceContext,
    tab_id: String,
) -> Result<serde_json::Value, String> {
    stop_agent_turn_typed(svc, tab_id)
        .await
        .map_err(|error| error.message().to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopOrigin {
    Person,
    Agent,
}

pub async fn stop_agent_turn_typed(
    svc: ServiceContext,
    tab_id: String,
) -> Result<serde_json::Value, StopTabError> {
    stop_agent_turn_with_origin(svc, tab_id, StopOrigin::Person).await
}

pub async fn stop_agent_turn_with_origin(
    svc: ServiceContext,
    tab_id: String,
    origin: StopOrigin,
) -> Result<serde_json::Value, StopTabError> {
    log::info!("[tab-stop] attempt tab={}", tab_id);
    if let Some(runtime_tab) = super::agent_runtime::controls::routed_tab(&svc, &tab_id) {
        if super::agent_runtime::engine::cancel_recovery_for_stop(&runtime_tab) {
            return Ok(
                serde_json::json!({"ok": true, "stopped": false, "reason": "recovery_cancelled", "route": "runtime"}),
            );
        }
        let stop: tokio::task::JoinHandle<Result<serde_json::Value, StopTabError>> =
            tokio::task::spawn_blocking(move || match svc.stop_decision(&runtime_tab) {
                StopDecision::NoAgent => Ok(serde_json::json!({"ok": true, "stopped": false})),
                StopDecision::NotWorking(status)
                    if !super::agent_runtime::controls::runtime_stop_pending(
                        &svc,
                        &runtime_tab,
                    ) =>
                {
                    Ok(serde_json::json!({
                        "ok": true, "stopped": false, "reason": "not_working", "status": status.label(),
                    }))
                }
                StopDecision::Interrupt { .. } | StopDecision::NotWorking(_) => {
                    use super::agent_runtime::controls::{InterruptDropped, InterruptOutcome};
                    match super::agent_runtime::controls::stop_with_origin(
                        &svc,
                        &runtime_tab,
                        origin,
                    )
                    .map_err(map_runtime_stop_error)?
                    {
                        InterruptOutcome::Dropped(InterruptDropped::TurnEnded) => Ok(
                            serde_json::json!({"ok": true, "stopped": false, "reason": "turn_ended", "route": "runtime"}),
                        ),
                        InterruptOutcome::Dropped(InterruptDropped::TurnChanged) => Ok(
                            serde_json::json!({"ok": true, "stopped": false, "reason": "turn_changed", "route": "runtime"}),
                        ),
                        InterruptOutcome::Stopped {
                            session_binding_nonce,
                            session_id,
                            epoch,
                            turn_started_at_ms,
                        } => Ok(serde_json::json!({
                            "ok": true, "stopped": true, "reason": "stopped", "route": "runtime",
                            "interrupted_turn": { "session_binding_nonce": session_binding_nonce,
                                "session_id": session_id, "epoch": epoch, "started_at_ms": turn_started_at_ms },
                        })),
                        InterruptOutcome::NoTurn => Ok(
                            serde_json::json!({"ok": true, "stopped": false, "reason": "not_working", "status": crate::agent::status::TabStatus::Idle.label(), "route": "runtime"}),
                        ),
                        InterruptOutcome::Pending => Ok(runtime_interrupt_unconfirmed()),
                    }
                }
            });
        // The detached interrupt keeps owning the provider's cancel grace; only the caller stops waiting.
        return match tokio::time::timeout(STOP_CONFIRMATION_TIMEOUT, stop).await {
            Ok(joined) => joined.map_err(|error| {
                StopTabError::Internal(format!("Runtime stop operation failed: {error}"))
            })?,
            Err(_) => {
                log::info!(
                    "[tab-stop] outcome tab={} stopped=false reason=interrupt_unconfirmed route=runtime",
                    tab_id
                );
                Ok(runtime_interrupt_unconfirmed())
            }
        };
    }
    if let Some((plugin_id, session_id)) = svc.tab_chat_backing(&tab_id) {
        return stop_chatbackend_turn(svc, tab_id, plugin_id, session_id)
            .await
            .map_err(|message| StopTabError::Refused {
                code: "stop_refused",
                message,
            });
    }
    let deadline = Instant::now() + STOP_CONFIRMATION_TIMEOUT;
    let decision_svc = svc.clone();
    let decided_tab = tab_id.clone();
    let decision = tokio::task::spawn_blocking(move || decision_svc.stop_decision(&decided_tab))
        .await
        .map_err(|_| StopTabError::Internal("Stop decision failed".to_string()))?;
    match &decision {
        StopDecision::NoAgent => {
            log::info!(
                "[tab-stop] outcome tab={} stopped=false reason=no_agent",
                tab_id
            )
        }
        StopDecision::NotWorking(status) => log::info!(
            "[tab-stop] outcome tab={} stopped=false reason=not_working status={}",
            tab_id,
            status.label()
        ),
        StopDecision::Interrupt { agent_id, .. } => {
            log::info!("[tab-stop] decision tab={} provider={}", tab_id, agent_id)
        }
    }
    let (aid, session_id) = match decision {
        StopDecision::NoAgent => {
            return Ok(serde_json::json!({"ok": true, "stopped": false}));
        }
        StopDecision::NotWorking(status) => {
            return Ok(serde_json::json!({
                "ok": true,
                "stopped": false,
                "reason": "not_working",
                "status": status.label(),
            }));
        }
        StopDecision::Interrupt {
            agent_id,
            session_id,
        } => (agent_id, session_id),
    };
    let pty_id = svc
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.pty_id.clone());
    let (signal, generation) = pty_id
        .as_deref()
        .map(|pty_id| {
            let mut tracker = svc.agent_tracker.lock();
            let signal = tracker.arm_terminal_event_signal(pty_id);
            let generation = signal.generation();
            (Some(signal), Some(generation))
        })
        .unwrap_or((None, None));
    if let Some(sid) = session_id {
        if let Some(pty_id) = pty_id.as_deref() {
            svc.arm_agent_stop_suppression(pty_id);
        }
        let abort_svc = svc.clone();
        let tab = tab_id.clone();
        let structured_abort = tokio::task::spawn_blocking(move || {
            crate::service::structured_prompt::abort_session(&abort_svc, &tab, &sid)
        })
        .await
        .ok()
        .flatten();
        if let Some(Ok(())) = structured_abort {
            if let Some(pty_id) = pty_id.as_deref() {
                svc.mark_agent_interrupted(pty_id);
            }
            if let (Some(signal), Some(generation)) = (signal.clone(), generation) {
                let stopped = stopped_after_status_event(
                    svc.clone(),
                    tab_id.clone(),
                    signal,
                    generation,
                    deadline,
                )
                .await;
                log::info!(
                    "[tab-stop] outcome tab={} stopped={} route=structured_abort",
                    tab_id,
                    stopped
                );
                return Ok(serde_json::json!({
                    "ok": true,
                    "stopped": stopped,
                    "structured_abort": true,
                    "reason": if stopped { "stopped" } else { "interrupt_unconfirmed" },
                }));
            }
            log::info!(
                "[tab-stop] outcome tab={} stopped=true route=structured_abort",
                tab_id
            );
            return Ok(serde_json::json!({"ok": true, "stopped": true, "structured_abort": true}));
        }
    }
    let stop_config = svc
        .agent_registry
        .with_provider(&aid, |provider| {
            provider
                .stop_keys()
                .map(|keys| (keys, provider.stop_key_wait_for_output()))
        })
        .flatten()
        .filter(|(keys, _)| !keys.is_empty() && keys.iter().all(|key| !key.is_empty()));
    let Some((keys, wait_for_output)) = stop_config else {
        log::info!(
            "[tab-stop] outcome tab={} stopped=false reason=stop_unsupported",
            tab_id
        );
        return Ok(serde_json::json!({
            "ok": true,
            "stopped": false,
            "reason": "stop_unsupported",
        }));
    };
    let screen_signal = if wait_for_output {
        pty_id
            .as_deref()
            .map(|pty_id| svc.screen_state.arm_screen_change_signal(pty_id))
    } else {
        None
    };
    if wait_for_output && screen_signal.is_none() {
        log::warn!(
            "[tab-stop] outcome tab={} stopped=false reason=screen_signal_unavailable",
            tab_id
        );
        return Ok(serde_json::json!({
            "ok": true,
            "stopped": false,
            "reason": "status_signal_unavailable",
        }));
    }
    let mut screen_generation = screen_signal.as_ref().map(|signal| signal.generation());
    if let Some(pty_id) = pty_id.as_deref() {
        svc.arm_agent_stop_suppression(pty_id);
    }
    log::info!(
        "[tab-stop] sequence tab={} keys={} wait_for_output={}",
        tab_id,
        keys.len(),
        wait_for_output
    );
    for step in stop_sequence_steps(&keys, wait_for_output) {
        match step {
            StopSequenceStep::Key(key) => {
                if let Err(error) = svc.write_human_keys(
                    &tab_id,
                    &crate::service::messenger::HumanKeys::new(key.as_bytes()),
                ) {
                    log::warn!("[tab-stop] write_failed tab={} error={}", tab_id, error);
                    return Err(StopTabError::NotFound(
                        "Tab not found or has no PTY".to_string(),
                    ));
                }
            }
            StopSequenceStep::ScreenChange => {
                let (Some(signal), Some(generation)) = (screen_signal.clone(), screen_generation)
                else {
                    return Ok(serde_json::json!({
                        "ok": true,
                        "stopped": false,
                        "reason": "status_signal_unavailable",
                    }));
                };
                let remaining = deadline.saturating_duration_since(Instant::now());
                let wait_signal = signal.clone();
                let changed = !remaining.is_zero()
                    && tokio::task::spawn_blocking(move || {
                        wait_signal.wait_after(generation, remaining)
                    })
                    .await
                    .unwrap_or(false);
                if !changed {
                    log::warn!(
                        "[tab-stop] outcome tab={} stopped=false reason=interrupt_unconfirmed sequence_step=screen_change",
                        tab_id
                    );
                    return Ok(serde_json::json!({
                        "ok": true,
                        "stopped": false,
                        "reason": "interrupt_unconfirmed",
                    }));
                }
                screen_generation = Some(signal.generation());
            }
        }
    }
    if let Some(pty_id) = pty_id.as_deref() {
        svc.mark_agent_interrupted(pty_id);
    }
    let (Some(signal), Some(generation)) = (signal, generation) else {
        log::info!(
            "[tab-stop] outcome tab={} stopped=false reason=status_signal_unavailable",
            tab_id
        );
        return Ok(serde_json::json!({
            "ok": true,
            "stopped": false,
            "reason": "status_signal_unavailable",
        }));
    };
    let stopped =
        stopped_after_status_event(svc.clone(), tab_id.clone(), signal, generation, deadline).await;
    log::info!("[tab-stop] outcome tab={} stopped={}", tab_id, stopped);
    Ok(serde_json::json!({
        "ok": true,
        "stopped": stopped,
        "reason": if stopped { "stopped" } else { "interrupt_unconfirmed" },
    }))
}

#[cfg(test)]
mod tests {
    use super::{stop_is_complete, stop_sequence_steps, StopSequenceStep};

    #[test]
    fn final_stop_snapshot_confirms_idle_without_a_terminal_event() {
        use crate::agent::status::TabStatus;
        use crate::service::tab_stop::StopDecision;

        for decision in [
            StopDecision::NoAgent,
            StopDecision::NotWorking(TabStatus::Idle),
            StopDecision::NotWorking(TabStatus::Dead),
        ] {
            assert!(stop_is_complete(&decision));
        }
        assert!(!stop_is_complete(&StopDecision::Interrupt {
            agent_id: "opaque-provider".into(),
            session_id: Some("own-session".into()),
        }));
    }

    #[test]
    fn stop_sequence_writes_each_key_with_the_declared_screen_gap() {
        let keys = vec!["\x1b".to_string(), "\x1b".to_string()];
        assert_eq!(
            stop_sequence_steps(&keys, true),
            vec![
                StopSequenceStep::Key("\x1b"),
                StopSequenceStep::ScreenChange,
                StopSequenceStep::Key("\x1b"),
            ]
        );
    }

    #[test]
    fn single_stop_key_has_no_inter_key_wait() {
        let keys = vec!["\x1b".to_string()];
        assert_eq!(
            stop_sequence_steps(&keys, true),
            vec![StopSequenceStep::Key("\x1b")]
        );
    }

    #[test]
    fn provider_refused_stop_maps_to_plain_words_refusal_never_internal_error() {
        use super::{map_runtime_stop_error, StopTabError};
        use crate::service::agent_runtime::model::RuntimeFailure;

        let mapped = map_runtime_stop_error(RuntimeFailure::Refused(
            "expected active turn id 01a2768d-efa1-73c2-9d98-372dcceb69c0 but found 01a2768d-f00d-7063-b7dd-a3474a585181".into(),
        ));
        assert_eq!(
            mapped,
            StopTabError::Refused {
                code: "stop_refused",
                message: "The agent couldn't stop this turn. Try again in a moment.".into(),
            }
        );
        assert_eq!(
            map_runtime_stop_error(RuntimeFailure::Refused(
                "No active turn to interrupt".into()
            )),
            StopTabError::Refused {
                code: "stop_refused",
                message: "There is nothing running to stop.".into(),
            }
        );
        assert_eq!(
            map_runtime_stop_error(RuntimeFailure::Superseded),
            StopTabError::Refused {
                code: "stop_superseded",
                message:
                    "The session restarted while stopping. Check the chat before trying again."
                        .into(),
            }
        );
    }
}
