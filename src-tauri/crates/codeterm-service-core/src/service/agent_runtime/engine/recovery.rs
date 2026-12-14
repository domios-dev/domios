use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::{sync::watch, time::Instant};

#[cfg(test)]
pub(crate) struct TestProcessFactory(
    pub Box<dyn Fn() -> Result<Arc<Process>, RuntimeFailure> + Send + Sync>,
);

const ATTEMPT_LIMIT: u8 = 2;
const RECOVERY_WINDOW: Duration = Duration::from_secs(60);
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(60);
/// Above this much stored history an agent may need minutes to load the chat.
const LARGE_CHAT_BYTES: u64 = 200 * 1024 * 1024;
const LARGE_CHAT_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
struct Budget {
    attempts: u8,
    deadline: Option<Instant>,
}

impl Budget {
    fn claim(&mut self, now: Instant, reason: &RuntimeFailure, eligible: bool) -> Option<Instant> {
        if !eligible || !transient(reason) || self.attempts == ATTEMPT_LIMIT {
            return None;
        }
        let deadline = *self.deadline.get_or_insert(now + RECOVERY_WINDOW);
        if now >= deadline {
            return None;
        }
        self.attempts += 1;
        Some(deadline)
    }
}

pub(in crate::service::agent_runtime) fn transient(reason: &RuntimeFailure) -> bool {
    matches!(
        reason,
        RuntimeFailure::Deadline
            | RuntimeFailure::OwnedCleanupPending(_)
            | RuntimeFailure::PipeEof
            | RuntimeFailure::PipeFailure { .. }
            | RuntimeFailure::ProcessExited {
                requested: false,
                ..
            }
    )
}

#[derive(Default)]
pub(in crate::service::agent_runtime) struct Control {
    cancelled: watch::Sender<bool>,
    active: AtomicBool,
    terminal: Mutex<Option<RuntimeFailure>>,
    exhausted: Mutex<Option<(u32, u32)>>,
    recovering: Mutex<Option<model::RuntimeRestoreState>>,
    opening_large: AtomicBool,
}

impl Control {
    pub(in crate::service::agent_runtime) fn opening_large(&self) -> bool {
        self.opening_large.load(Ordering::Acquire)
    }

    /// How long this start may take to bring the stored chat back.
    pub(in crate::service::agent_runtime) fn opening_limit(&self) -> Duration {
        if self.opening_large() {
            LARGE_CHAT_TIMEOUT
        } else {
            ATTEMPT_TIMEOUT
        }
    }

    pub(in crate::service::agent_runtime) fn cancel(&self) {
        self.cancelled.send_replace(false);
    }

    pub(in crate::service::agent_runtime) fn cancel_for_stop(&self) -> bool {
        self.cancelled.send_replace(true);
        self.active() || self.opening_large()
    }

    pub(super) fn active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    pub(in crate::service::agent_runtime) fn reset(&self) {
        self.terminal.lock().take();
        self.exhausted.lock().take();
        self.recovering.lock().take();
    }

    pub(super) fn exhausted_counts(&self) -> Option<(u32, u32)> {
        *self.exhausted.lock()
    }

    pub(super) fn recovering_state(&self) -> Option<model::RuntimeRestoreState> {
        self.recovering.lock().clone()
    }

    pub(in crate::service::agent_runtime) fn observe(&self) -> watch::Receiver<bool> {
        self.cancelled.subscribe()
    }
}

pub(super) fn overlay_snapshot(session: &Session, snapshot: &mut model::RuntimeSnapshot) {
    if snapshot.state == "loading" && snapshot.restore_state.is_none() {
        snapshot.restore_state = session.recovery.recovering_state();
    }
    snapshot.opening_large = snapshot.state == "loading" && session.recovery.opening_large();
}

async fn large_chat(svc: &ServiceContext, tab: &str, thread: &str) -> bool {
    let (svc, tab, thread) = (svc.clone(), tab.to_owned(), thread.to_owned());
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        crate::service::tab_chat::runtime_stored::stored_bytes(&svc, &tab, &thread)
    })
    .await
    .ok()
    .flatten()
    .is_some_and(|bytes| bytes > LARGE_CHAT_BYTES)
}

pub(super) fn apply_degraded(session: &Session, epoch: u64, reason: &RuntimeFailure) {
    session.recovery.recovering.lock().take();
    if let Some((attempts, limit)) = session.recovery.exhausted_counts() {
        session
            .state
            .lock()
            .degrade_budget_exhausted(epoch, attempts, limit, reason);
    } else {
        session.state.lock().degrade(epoch, reason);
    }
}

struct Active<'a>(&'a Control);

impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.0.active.store(false, Ordering::Release);
        self.0.opening_large.store(false, Ordering::Release);
        self.0.recovering.lock().take();
    }
}

struct Resume {
    nonce: String,
    thread: String,
}

impl Resume {
    fn from_session(session: &Session) -> Option<Self> {
        let context = session.context.lock();
        Some(Self {
            thread: context.thread_id.clone().filter(|id| !id.is_empty())?,
            nonce: context.binding_nonce.clone(),
        })
    }

    fn eligible(&self, svc: &ServiceContext, tab: &str, session: &Session) -> bool {
        let context = session.context.lock().clone();
        if crate::crash::shutdown::is_shutting_down()
            || session.gate.is_closed()
            || context.binding_nonce != self.nonce
            || context.thread_id.as_deref() != Some(&self.thread)
            || !idle(svc, session, &context)
            || !crate::service::background_work::running(svc, tab).is_empty()
            || !super::super::authority::verifies(svc, tab, &session.provider, &self.nonce)
        {
            return false;
        }
        let account = session.account.lock().clone();
        svc.mux.read().get_tab(tab).is_some_and(|target| {
            !target.frozen
                && !target.is_transcript_router()
                && binding::matches_launch(target, &session.provider, &account, &self.nonce)
                && target.agent_session_id.as_deref() == Some(&self.thread)
                && matches!(&target.backing, crate::multiplexer::types::TabBacking::ChatBackend {
                    plugin_id, session_id
                } if plugin_id == &session.provider && session_id == &self.thread)
        })
    }
}

pub(in crate::service::agent_runtime) fn idle(
    svc: &ServiceContext,
    session: &Session,
    context: &RuntimeContext,
) -> bool {
    context.active_turn_id.is_none()
        && context.active_turns.is_empty()
        && context.claimed_sends.is_empty()
        && context.pending_request.is_none()
        && session.turn_requests.lock().is_empty()
        && session.prompts.lock().is_empty()
        && !svc
            .chat_send_ledger
            .runtime_write_unsettled(&context.tab_id, context.thread_id.as_deref())
}

pub(super) async fn ensure(
    svc: &ServiceContext,
    tab: &str,
    config: &Value,
    session: &Arc<Session>,
    fork: Option<&(String, String)>,
    mut cancelled: watch::Receiver<bool>,
    initial_failure: Option<RuntimeFailure>,
) -> Result<(), RuntimeFailure> {
    if cancelled.has_changed().unwrap_or(true) {
        return Err(RuntimeFailure::Superseded);
    }
    if let Some(reason) = session.recovery.terminal.lock().clone() {
        return Err(reason);
    }
    let resume = fork
        .is_none()
        .then(|| Resume::from_session(session))
        .flatten();
    let mut budget = Budget::default();
    let _active = Active(&session.recovery);
    let alive = session
        .process
        .lock()
        .as_ref()
        .is_some_and(|process| process.ended.borrow().is_none());
    let loaded = initial_failure.is_none()
        && alive
        && matches!(session.state.lock().phase, RuntimePhase::Ready);
    let large = match resume.as_ref().filter(|_| !loaded) {
        Some(resume) => large_chat(svc, tab, &resume.thread).await,
        None => false,
    };
    session
        .recovery
        .opening_large
        .store(large, Ordering::Release);
    let mut deadline = Instant::now() + session.recovery.opening_limit();
    let trigger = if initial_failure.is_some() {
        "provider_restart"
    } else {
        "runtime_start"
    };
    let mut failure = initial_failure;
    let mut retrying = failure.is_some();
    loop {
        if let Some(reason) = failure.take() {
            if let RuntimeFailure::ModelUnavailable { ref model, .. } = reason {
                if resume.is_some() {
                    let diag_svc = svc.clone();
                    let diag_tab = tab.to_owned();
                    let diag_provider = session.provider.clone();
                    let diag_model = model.clone();
                    if let Ok(Some(mismatch)) =
                        codeterm_plugin::js_runtime::spawn_blocking(move || {
                            super::super::session_store::diagnose_model_unavailable_mismatch(
                                &diag_svc,
                                &diag_tab,
                                &diag_provider,
                                &diag_model,
                            )
                        })
                        .await
                    {
                        return Err(mismatch);
                    }
                }
            }
            let eligible = resume
                .as_ref()
                .is_some_and(|resume| resume.eligible(svc, tab, session));
            let Some(next_deadline) = budget.claim(Instant::now(), &reason, eligible) else {
                session.recovery.recovering.lock().take();
                if transient(&reason) && budget.attempts != 0 {
                    *session.recovery.terminal.lock() = Some(reason.clone());
                    *session.recovery.exhausted.lock() =
                        Some((u32::from(budget.attempts), u32::from(ATTEMPT_LIMIT)));
                }
                return Err(reason);
            };
            session.recovery.active.store(true, Ordering::Release);
            let recovering_state = model::RuntimeRestoreState::Recovering {
                attempt: u32::from(budget.attempts),
                limit: u32::from(ATTEMPT_LIMIT),
                trigger: Some(trigger.to_owned()),
            };
            *session.recovery.recovering.lock() = Some(recovering_state);
            let epoch = session.state.lock().epoch;
            if session.state.lock().set_recovering(
                epoch,
                u32::from(budget.attempts),
                u32::from(ATTEMPT_LIMIT),
                trigger,
            ) {
                publish(svc, tab, session);
            }
            retrying = true;
            deadline = if large {
                Instant::now() + LARGE_CHAT_TIMEOUT
            } else {
                next_deadline
            };
        }
        let attempt = async {
            let old = session.process.lock().clone();
            if let Some(old) = old {
                old.recheck_owned_cleanup().await?;
                if retrying {
                    old.finish().await?;
                    session.process.lock().take();
                }
            }
            if retrying
                && !resume
                    .as_ref()
                    .is_some_and(|resume| resume.eligible(svc, tab, session))
            {
                return Err(RuntimeFailure::Superseded);
            }
            let requested = config["switchExactResume"].as_str();
            if requested.is_some_and(|expected| {
                session.context.lock().thread_id.as_deref() != Some(expected)
            }) {
                return Err(RuntimeFailure::Superseded);
            }
            let exact = retrying || requested.is_some();
            ensure_locked(svc, tab, &session.provider, config, session, fork, exact).await
        };
        let bounded = tokio::time::timeout_at(deadline, attempt);
        let result = if retrying || large {
            tokio::select! {
                biased;
                _ = cancelled.changed() => {
                    if *cancelled.borrow() {
                        if let Some(process) = session.process.lock().as_ref() {
                            process.stop();
                        }
                        let stopped = RuntimeFailure::ProcessExited {
                            code: None, signal: None, stderr: String::new(), requested: true,
                        };
                        *session.recovery.terminal.lock() = Some(stopped.clone());
                        return Err(stopped);
                    }
                    return Err(RuntimeFailure::Superseded);
                }
                result = bounded => result,
            }
        } else {
            bounded.await
        };
        match result.unwrap_or(Err(RuntimeFailure::Deadline)) {
            Ok(()) => {
                session.recovery.reset();
                return Ok(());
            }
            // Another attempt would load the whole chat from the start; only the person asks for that.
            Err(reason)
                if large
                    && transient(&reason)
                    && !matches!(reason, RuntimeFailure::OwnedCleanupPending(_)) =>
            {
                *session.recovery.terminal.lock() = Some(reason.clone());
                *session.recovery.exhausted.lock() = Some((1, 1));
                return Err(reason);
            }
            Err(reason) => failure = Some(reason),
        }
    }
}

pub(in crate::service::agent_runtime) fn after_idle_exit(
    svc: ServiceContext,
    session: Arc<Session>,
    context: RuntimeContext,
    reason: RuntimeFailure,
    mut cancelled: watch::Receiver<bool>,
    exit: Option<crate::service::tab_transport_chat::RuntimeExitHandling>,
) {
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let _exit = exit;
            let Ok(_permit) = (tokio::select! {
                biased;
                _ = cancelled.changed() => return,
                permit = session.gate.acquire() => permit,
            }) else {
                return;
            };
            let tab = &context.tab_id;
            if session.context.lock().epoch != context.epoch
                || cancelled.has_changed().unwrap_or(true)
                || validate_binding(&svc, &session).is_err()
            {
                return;
            }
            let config = svc
                .mux
                .read()
                .get_tab(tab)
                .and_then(|target| target.agent_runtime_config.clone())
                .unwrap_or(Value::Null);
            let result = ensure(&svc, tab, &config, &session, None, cancelled, Some(reason)).await;
            if let Err(reason) = result {
                if !matches!(reason, RuntimeFailure::Superseded) {
                    let epoch = session.context.lock().epoch;
                    apply_degraded(&session, epoch, &reason);
                    publish(&svc, tab, &session);
                    svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
                }
            }
        });
    crate::async_runtime::spawn(task);
}

#[cfg(test)]
mod tests;
