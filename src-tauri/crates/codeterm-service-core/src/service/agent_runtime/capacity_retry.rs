use super::{engine, events::RuntimeEvent, model::RuntimeFailure};
use crate::delayed_send::{DelayedMessageState, DelayedSendQueue, ReminderCreator};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{
    RuntimeErrorSignal, RuntimeRetryableErrorKind, RuntimeTurnDetail, RuntimeTurnState,
};

mod access;
pub(super) use access::invalidate_auth_check;
pub(super) use access::recheck_after_failed_turn;
pub(crate) use access::resume_after_owner_idle;
pub(super) use access::{blocks_submits as authentication_check_blocks_submits, submit_refused};
mod cause;
pub(super) mod notice;
pub(crate) mod transcript;

pub(crate) use cause::StopCause;

const MAX_ATTEMPTS: u8 = 10;
const DELAY_MS: u64 = 10_000;
pub(crate) const AUTH_AUTHORITY_BLOCKED_STOP_REASON: &str = "auth_authority_blocked";

pub(super) fn turn_reply_failure_message(reason: &RuntimeFailure) -> String {
    if let RuntimeFailure::PrewriteRefused(code) = reason {
        if code == AUTH_AUTHORITY_BLOCKED_STOP_REASON {
            return "Message was not sent because account access is currently blocked.".into();
        }
        if let Some(detail) = code.strip_prefix(super::login::AUTH_REFUSED_BEFORE_WRITE) {
            return detail.to_owned();
        }
    }
    format!("Turn completion reply failed: {reason}")
}

#[derive(Default)]
pub(super) struct RetryState {
    attempts: u8,
    pending: Option<String>,
    limit_until: Option<u64>,
    cancelled: std::collections::HashSet<String>,
    error: Option<(String, RuntimeErrorSignal)>,
    unavailable_turn: Option<(String, RuntimeFailure)>,
    authority_blocked_turn: Option<String>,
    output_continued: bool,
    stopped: bool,
    cause: Option<StopCause>,
    last_failure: Option<String>,
    refused_turn: Option<String>,
    authentication_failure_turn: Option<std::sync::Arc<access::AuthenticationCheck>>,
    authentication_check_running: bool,
    authentication_check_requested: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Ignore,
    Schedule { attempt: u8, at: u64 },
    Stopped,
    ModelUnavailable(RuntimeFailure),
    AuthorityBlocked,
    Reset,
}

impl RetryState {
    /// The failed send carries its own reason and Retry, so this turn end adds no second one.
    pub(super) fn settled_without_agent(&mut self, turn: &str) {
        self.error = None;
        self.last_failure = Some(turn.into());
    }

    fn clear_cycle(&mut self) {
        self.attempts = 0;
        self.output_continued = false;
        self.stopped = false;
        self.error = None;
        self.unavailable_turn = None;
        self.limit_until = None;
        self.authority_blocked_turn = None;
        self.cause = None;
        self.last_failure = None;
    }

    fn finish(&mut self, turn: &str, detail: Option<&RuntimeTurnDetail>, now: u64) -> Decision {
        self.limit_until = None;
        if detail.is_none() {
            self.clear_cycle();
            return Decision::Reset;
        }
        if detail != Some(&RuntimeTurnDetail::Failed) {
            self.error = None;
            return Decision::Ignore;
        }
        if let Some((_, refusal)) = self
            .unavailable_turn
            .take_if(|(previous, _)| previous == turn)
        {
            self.error = None;
            self.last_failure = Some(turn.into());
            return Decision::ModelUnavailable(refusal);
        }
        if self
            .authority_blocked_turn
            .take_if(|previous| previous == turn)
            .is_some()
        {
            self.error = None;
            self.last_failure = Some(turn.into());
            return Decision::AuthorityBlocked;
        }
        if self.stopped {
            return Decision::Ignore;
        }
        let Some((error_turn, signal)) = self.error.take() else {
            if self.last_failure.as_deref() == Some(turn) {
                return Decision::Ignore;
            }
            self.stopped = true;
            return Decision::Stopped;
        };
        if error_turn != turn || signal.retryable {
            return Decision::Ignore;
        }
        self.last_failure = Some(turn.into());
        if signal.retryable_kind == Some(RuntimeRetryableErrorKind::OutputLimit) {
            self.cause.get_or_insert(StopCause::OutputLimit);
        }
        let at = match (signal.retryable_kind, signal.retry_at_ms) {
            (Some(RuntimeRetryableErrorKind::OutputLimit), _) if !self.output_continued => {
                self.output_continued = true;
                now
            }
            (Some(RuntimeRetryableErrorKind::Transient), _) => now.saturating_add(DELAY_MS),
            (Some(RuntimeRetryableErrorKind::RateLimitedUntil), Some(at))
                if at > now && at <= 9_007_199_254_740_991 =>
            {
                self.limit_until =
                    (at <= now.saturating_add(7 * 24 * 60 * 60 * 1000)).then_some(at);
                at
            }
            _ => {
                self.stopped = true;
                return Decision::Stopped;
            }
        };
        self.attempts += 1;
        if self.attempts == MAX_ATTEMPTS {
            self.stopped = true;
            Decision::Stopped
        } else {
            Decision::Schedule {
                attempt: self.attempts,
                at,
            }
        }
    }
}

pub(crate) fn cancel(svc: &ServiceContext, tab: &str) -> Result<(), String> {
    transcript::cancel(svc, tab)?;
    crate::delayed_send::emit_changed(svc, tab);
    if let Some(session) = engine::for_tab(tab) {
        reset(svc, &session)?;
    }
    Ok(())
}

pub(crate) fn skip_retry(svc: &ServiceContext, tab: &str, message: &str) -> bool {
    if let Some(skip) = transcript::skip_retry(svc, tab, message) {
        return skip;
    }
    let Some(session) = engine::for_tab(tab) else {
        return false;
    };
    let busy = {
        let context = session.context.lock();
        context.active_turn_id.is_some() || !context.active_turns.is_empty()
    };
    let mut retry = session.capacity_retry.lock();
    if retry.cancelled.remove(message) {
        return true;
    }
    if retry.pending.as_deref() != Some(message) {
        return false;
    }
    retry.pending = None;
    busy
}

fn reset(svc: &ServiceContext, session: &engine::Session) -> Result<(), String> {
    let tab = session.context.lock().tab_id.clone();
    let mut retry = session.capacity_retry.lock();
    remove_pending(svc, &tab, &mut retry)?;
    retry.clear_cycle();
    drop(retry);
    crate::delayed_send::emit_changed(svc, &tab);
    Ok(())
}

fn remove_pending(svc: &ServiceContext, tab: &str, retry: &mut RetryState) -> Result<(), String> {
    if let Some(id) = retry.pending.as_deref() {
        let queue = svc.ext::<DelayedSendQueue>();
        if let Some(message) = queue.list(Some(tab)).iter().find(|msg| msg.id == id) {
            retry.cancelled.insert(id.to_owned());
            if message.state != DelayedMessageState::Sending {
                queue.delete(id)?;
                retry.cancelled.remove(id);
            }
        }
    }
    retry.pending = None;
    Ok(())
}

pub(super) async fn observe(
    svc: &ServiceContext,
    session: &std::sync::Arc<engine::Session>,
    event: &RuntimeEvent,
    at: u64,
) -> Result<(), RuntimeFailure> {
    access::observe(svc, session, event).await?;
    if crate::service::provider_accounts::runtime_observe(svc, session, event) {
        remove_pending(
            svc,
            &session.context.lock().tab_id,
            &mut session.capacity_retry.lock(),
        )
        .map_err(RuntimeFailure::HookFailed)?;
        return Ok(());
    }
    let context = session.context.lock().clone();
    match event {
        RuntimeEvent::ItemUpdated { thread_id, item }
            if context.thread_id.as_ref() == Some(thread_id)
                && item.system_subtype.as_deref() == Some(super::model_unavailable::SUBTYPE) =>
        {
            if let (Some(turn), Some(refusal)) = (
                item.tool_flow_id.as_deref(),
                item.tool_input.as_ref().and_then(|value| {
                    serde_json::from_value::<super::model_unavailable::RefusedModel>(value.clone())
                        .ok()
                }),
            ) {
                if session.completions.lock().contains(thread_id, turn) {
                    return Ok(());
                }
                {
                    let mut retry = session.capacity_retry.lock();
                    retry.unavailable_turn = Some((
                        turn.into(),
                        RuntimeFailure::ModelUnavailable {
                            model: refusal.model.clone(),
                            message: item.content.clone(),
                        },
                    ));
                }
                let process = session.process.lock().clone();
                if let Some(process) = process {
                    super::model_unavailable::remember(svc, session, &process, &refusal.model)
                        .await;
                }
            }
        }
        RuntimeEvent::ItemUpdated { thread_id, item }
            if context.thread_id.as_ref() == Some(thread_id)
                && item.system_subtype.as_deref() == Some("turn_stop_reason")
                && item
                    .tool_input
                    .as_ref()
                    .and_then(|value| value.get("stopReason"))
                    .and_then(|value| value.as_str())
                    == Some(AUTH_AUTHORITY_BLOCKED_STOP_REASON) =>
        {
            if let Some(turn) = item.tool_flow_id.as_deref() {
                if !session.completions.lock().contains(thread_id, turn) {
                    session.capacity_retry.lock().authority_blocked_turn = Some(turn.into());
                }
            }
        }
        RuntimeEvent::ItemUpdated { thread_id, item }
            if context.thread_id.as_ref() == Some(thread_id)
                && matches!(
                    item.system_subtype.as_deref(),
                    Some("api_error" | "provider_retry")
                ) =>
        {
            if let Some(turn) = item.tool_flow_id.as_deref() {
                if !session.completions.lock().contains(thread_id, turn) {
                    let mut signal = item
                        .tool_input
                        .as_ref()
                        .and_then(|value| {
                            serde_json::from_value::<RuntimeErrorSignal>(value.clone()).ok()
                        })
                        .unwrap_or(RuntimeErrorSignal {
                            account_limit: None,
                            retryable: false,
                            retryable_kind: None,
                            retry_at_ms: None,
                        });
                    if item.system_subtype.as_deref() == Some("provider_retry") {
                        signal.retryable = true;
                    }
                    let named = item.tool_input.as_ref().and_then(|value| {
                        let kind = value.get("apiError").or_else(|| value.get("class"))?;
                        serde_json::from_value(kind.clone()).ok()
                    });
                    let mut retry = session.capacity_retry.lock();
                    retry.cause = Some(StopCause::of(named, Some(&signal)));
                    retry.error = Some((turn.into(), signal));
                }
            }
        }
        RuntimeEvent::TurnUpdated {
            thread_id,
            turn_id: Some(turn),
            state: RuntimeTurnState::Idle,
            detail,
            ..
        } if context.thread_id.as_ref() == Some(thread_id)
            && super::model::accepts_turn_transition(
                context.active_turn_id.as_deref(),
                Some(turn),
                &RuntimeTurnState::Idle,
            )
            && !session.completions.lock().contains(thread_id, turn) =>
        {
            let service = svc.clone();
            let owned_session = session.clone();
            let ended = turn.clone();
            let turn = turn.clone();
            let detail = *detail;
            let tab = context.tab_id.clone();
            let nonce = context.binding_nonce.clone();
            let account = owned_session.account_id();
            let limit_revision = svc
                .pending_delivery_payloads
                .user_sends
                .tab(&tab)
                .provider_limit_revision
                .load(std::sync::atomic::Ordering::Acquire);
            let line = tokio::task::spawn_blocking(move || {
                let mut retry = owned_session.capacity_retry.lock();
                if detail.is_none()
                    && !complete_success(
                        &service,
                        &owned_session,
                        &context,
                        &account,
                        limit_revision,
                    )?
                {
                    return Ok(None);
                }
                let decision = retry.finish(&turn, detail.as_ref(), at);
                let unavailable = match &decision {
                    Decision::ModelUnavailable(refusal) => Some(refusal.clone()),
                    _ => None,
                };
                let authority_blocked = decision == Decision::AuthorityBlocked;
                let line = apply_decision(
                    &service,
                    &context.tab_id,
                    context.thread_id.clone(),
                    &mut retry,
                    decision,
                    Some((&context.binding_nonce, &owned_session.provider, &account)),
                )?;
                drop(retry);
                if let Some(refusal) = unavailable {
                    notice::model_unavailable(
                        &service,
                        &context.tab_id,
                        &context.binding_nonce,
                        &refusal.to_string(),
                    );
                    service.run_watcher.runtime_turn_failed(
                        &service,
                        &context,
                        refusal.to_string(),
                    );
                } else if authority_blocked {
                    notice::authority_blocked(&service, &context.tab_id, &context.binding_nonce);
                }
                Ok::<_, String>(line)
            })
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
            .map_err(RuntimeFailure::HookFailed)?;
            crate::delayed_send::emit_changed(svc, &tab);
            if let Some(line) = line {
                if let RecoveryLine::Stopped { cause } = &line {
                    notice::stopped(svc, &tab, &nonce, *cause);
                }
                publish_line(svc, session, line.chat_item(&ended, at), at);
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn complete_success(
    svc: &ServiceContext,
    session: &std::sync::Arc<engine::Session>,
    observed: &codeterm_plugin::agent_runtime::RuntimeContext,
    account: &str,
    revision: u64,
) -> Result<bool, String> {
    let active = engine::for_tab(&observed.tab_id);
    let current = session.context.lock().clone();
    let epoch = session.state.lock().epoch;
    if !active
        .as_ref()
        .is_some_and(|active| std::sync::Arc::ptr_eq(active, session))
        || (current.epoch, &current.binding_nonce, &current.thread_id)
            != (observed.epoch, &observed.binding_nonce, &observed.thread_id)
        || epoch != observed.epoch
        || session.account_id() != account
        || engine::validate_binding(svc, session).is_err()
    {
        return Ok(false);
    }
    svc.complete_provider_limit(
        &observed.tab_id,
        revision,
        (&session.provider, account, observed.thread_id.as_deref()),
    )
}

/// A chat line the retry owner publishes. A stopped recovery is typed so Chat offers a Retry action
/// that sends a new explicit turn; it never carries a CLI instruction or replays the original.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RecoveryLine {
    Retrying { attempt: u8, retry_at_ms: u64 },
    Stopped { cause: StopCause },
}

pub(crate) const RECOVERY_STOPPED_SUBTYPE: &str = "recovery_stopped";

impl RecoveryLine {
    pub(crate) fn content(&self) -> String {
        match self {
            Self::Retrying {
                attempt,
                retry_at_ms,
            } => {
                let when = chrono::DateTime::from_timestamp_millis(*retry_at_ms as i64)
                    .map(|at| at.to_rfc3339())
                    .unwrap_or_else(|| retry_at_ms.to_string());
                format!("Automatic retry scheduled for {when} (attempt {attempt}/{MAX_ATTEMPTS}).")
            }
            Self::Stopped { cause } => format!("The agent stopped: {}.", cause.reason()),
        }
    }

    /// `failure` names the failed turn or record, so one failure is always the same row.
    /// It carries its time because Chat keeps an untimed row below everything that follows it.
    pub(crate) fn chat_item(
        &self,
        failure: &str,
        at: u64,
    ) -> codeterm_types::agent::chat_types::ChatMsg {
        let next_step = match self {
            Self::Stopped { cause } => Some(cause.next_step()),
            Self::Retrying { .. } => None,
        };
        codeterm_types::agent::chat_types::ChatMsg {
            id: format!("capacity-retry:{failure}"),
            kind: "system".into(),
            content: self.content(),
            timestamp: chrono::DateTime::from_timestamp_millis(at as i64).map(|at| at.to_rfc3339()),
            system_subtype: Some(
                if next_step.is_some() {
                    RECOVERY_STOPPED_SUBTYPE
                } else {
                    "automatic_retry"
                }
                .into(),
            ),
            tool_input: match self {
                Self::Retrying {
                    attempt,
                    retry_at_ms,
                } => Some(
                    serde_json::json!({"retryAtMs":retry_at_ms,"attempt":attempt,"limit":MAX_ATTEMPTS}),
                ),
                Self::Stopped { .. } => next_step
                    .map(|step| serde_json::json!({"continuation":"retry","nextStep":step})),
            },
            ..Default::default()
        }
    }
}

fn apply_decision(
    svc: &ServiceContext,
    tab: &str,
    session: Option<String>,
    retry: &mut RetryState,
    decision: Decision,
    source: Option<(&str, &str, &str)>,
) -> Result<Option<RecoveryLine>, String> {
    let structured = source.is_some();
    if structured && matches!(decision, Decision::Schedule { .. } | Decision::Stopped) {
        if let Some(until) = retry.limit_until {
            svc.arm_provider_limit(tab, until, source)?;
        }
    }
    match decision {
        Decision::Ignore => Ok(None),
        Decision::Reset => {
            notice::settled(svc, tab);
            remove_pending(svc, tab, retry)?;
            Ok(None)
        }
        Decision::ModelUnavailable(_) | Decision::AuthorityBlocked => {
            remove_pending(svc, tab, retry)?;
            Ok(None)
        }
        Decision::Stopped => {
            remove_pending(svc, tab, retry)?;
            Ok(Some(RecoveryLine::Stopped {
                cause: retry.cause.unwrap_or(StopCause::Unreported),
            }))
        }
        Decision::Schedule { attempt, at } => {
            remove_pending(svc, tab, retry)?;
            if structured && svc.provider_limit_until(tab)?.is_some() {
                if !svc
                    .pending_delivery_payloads
                    .user_sends
                    .queued(tab)?
                    .is_empty()
                {
                    return Ok(None);
                }
            }
            let message = svc.ext::<DelayedSendQueue>().enqueue(
                tab.into(),
                None,
                session,
                "continue".into(),
                Some(at),
                ReminderCreator::default(),
            )?;
            retry.pending = Some(message.id);
            Ok(Some(RecoveryLine::Retrying {
                attempt,
                retry_at_ms: at,
            }))
        }
    }
}

fn publish_line(
    svc: &ServiceContext,
    session: &engine::Session,
    line: codeterm_types::agent::chat_types::ChatMsg,
    at: u64,
) {
    let context = session.context.lock().clone();
    let (item, cursor) = {
        let mut cache = session.cache.lock();
        let item = cache.reconcile_live(line, at);
        let cursor = cache.items_cursor_for(&item);
        (item, cursor)
    };
    crate::service::tab_chat::structured_sink::emit_chat_msgs(
        svc.ui.as_ref(),
        &context.tab_id,
        &[item],
        Some(&cursor),
        context.thread_id.as_deref(),
        Some(&context.binding_nonce),
    );
}

#[cfg(test)]
mod tests;
