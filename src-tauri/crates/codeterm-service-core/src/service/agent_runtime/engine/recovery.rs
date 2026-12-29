use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::{sync::watch, time::Instant};

type RecoveryFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), RuntimeFailure>> + Send + 'a>>;

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn start_locked<'a>(
    svc: &'a ServiceContext,
    tab: &'a str,
    provider: &'a str,
    config: &'a Value,
    session: &'a Arc<Session>,
    fork: Option<&'a (String, String)>,
    exact_resume: bool,
    check: &'a mut Option<super::account_check::Entry>,
) -> RecoveryFuture<'a> {
    super::stack_budget::record(tab, "initialize.construct");
    Box::pin(super::start_locked_inner(
        svc,
        tab,
        provider,
        config,
        session,
        fork,
        exact_resume,
        check,
    ))
}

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

struct Budget {
    attempts: u8,
    limit: u8,
    deadline: Option<Instant>,
}

impl Budget {
    fn new(limit: u8) -> Self {
        Self {
            attempts: 0,
            limit,
            deadline: None,
        }
    }

    fn claim(&mut self, now: Instant, reason: &RuntimeFailure, eligible: bool) -> Option<Instant> {
        if !eligible || !transient(reason) || self.attempts == self.limit {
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
struct StopClock {
    seq: u64,
    last_wake: u64,
    last_send_admission: u64,
    last_stop: u64,
    quiet_stop: bool,
}

const MAX_STOPPED_TURNS: usize = 16;
const MAX_STOPPED_BEFORE_FIRST_SENDS: usize = 32;

/// Turns ended by a person's Stop in the current epoch, so late withdrawals still re-queue.
#[derive(Default)]
struct StoppedTurns {
    epoch: u64,
    turns: std::collections::VecDeque<(String, String)>,
    before_first_sends: std::collections::VecDeque<(String, String)>,
}

#[derive(Default)]
pub(in crate::service::agent_runtime) struct Control {
    cancelled: watch::Sender<bool>,
    active: AtomicBool,
    terminal: Mutex<Option<ExhaustedRecovery>>,
    exhausted: Mutex<Option<(u32, u32)>>,
    recovering: Mutex<Option<model::RuntimeRestoreState>>,
    starting: AtomicBool,
    waiting_start: AtomicUsize,
    stop_clock: Mutex<StopClock>,
    stopped_turns: Mutex<StoppedTurns>,
    /// The stored chat is large, or only its agent knows its size.
    may_be_large: AtomicBool,
    /// The chat is known to be large, or it already takes as long as one.
    opening_large: AtomicBool,
}

#[derive(Clone)]
struct ExhaustedRecovery {
    reason: RuntimeFailure,
    send_admission: u64,
}

impl Control {
    pub(in crate::service::agent_runtime) fn opening_large(&self) -> bool {
        self.opening_large.load(Ordering::Acquire)
    }

    /// How long this start may take to bring the stored chat back.
    pub(in crate::service::agent_runtime) fn opening_limit(&self) -> Duration {
        self.reply_limit(ATTEMPT_TIMEOUT)
    }

    /// How long the agent may take for one reply that has `usual` outside of such a start.
    pub(super) fn reply_limit(&self, usual: Duration) -> Duration {
        if self.may_be_large.load(Ordering::Acquire) {
            LARGE_CHAT_TIMEOUT
        } else {
            usual
        }
    }

    /// Waits for `work` as long as a start may take. A start sizes its chat only after others
    /// already wait for it, so the limit is read again when it passes.
    pub(super) async fn within_opening<T>(
        &self,
        work: impl std::future::Future<Output = T>,
    ) -> Result<T, RuntimeFailure> {
        let since = Instant::now();
        tokio::pin!(work);
        loop {
            let limit = self.opening_limit();
            match tokio::time::timeout_at(since + limit, &mut work).await {
                Ok(done) => return Ok(done),
                Err(_) if self.opening_limit() > limit => {}
                Err(_) => return Err(RuntimeFailure::Deadline),
            }
        }
    }

    pub(super) fn begin_start(
        &self,
        enter_waiting: bool,
        respect_person_stop: bool,
    ) -> Result<(u64, watch::Receiver<bool>, Option<WaitingStart<'_>>), RuntimeFailure> {
        let mut clock = self.stop_clock.lock();
        if respect_person_stop && clock.quiet_stop {
            return Err(RuntimeFailure::StoppedByPerson);
        }
        let waiting = enter_waiting.then(|| WaitingStart::enter(self));
        clock.seq += 1;
        clock.last_wake = clock.seq;
        clock.quiet_stop = false;
        let cancellation = self.cancelled.subscribe();
        Ok((clock.seq, cancellation, waiting))
    }

    pub(super) fn current_start_gen(&self) -> u64 {
        self.stop_clock.lock().last_wake
    }

    pub(in crate::service::agent_runtime) fn cancel(&self) {
        self.cancelled.send_replace(false);
    }

    pub(in crate::service::agent_runtime) fn cancel_for_stop(&self) -> bool {
        let mut clock = self.stop_clock.lock();
        let active =
            self.starting.load(Ordering::Acquire) || self.waiting_start.load(Ordering::Acquire) > 0;
        clock.seq += 1;
        clock.last_stop = clock.seq;
        if active {
            clock.quiet_stop = true;
        }
        self.cancelled.send_replace(true);
        active
    }

    /// Answers Stop for an opening or queued start, never swallowing Stop for a running turn.
    pub(in crate::service::agent_runtime) fn cancel_for_stop_session(
        &self,
        session: &Session,
    ) -> bool {
        let turn_running = {
            let context = session.context.lock();
            context.active_turn_id.is_some() || !context.active_turns.is_empty()
        } || !session.turn_requests.lock().is_empty();
        if turn_running {
            return false;
        }
        if !self.starting.load(Ordering::Acquire)
            && account_check::running(session)
            && matches!(session.state.lock().phase, RuntimePhase::Ready)
        {
            if self.waiting_start.load(Ordering::Acquire) > 0 {
                self.cancel();
            }
            return false;
        }
        self.cancel_for_stop()
    }

    pub(super) fn active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    pub(super) fn stop_superseded(&self, start_gen: u64) -> bool {
        let clock = self.stop_clock.lock();
        clock.last_stop > start_gen && clock.last_wake > clock.last_stop
    }

    pub(super) fn stop_applies(&self, start_gen: u64) -> bool {
        let clock = self.stop_clock.lock();
        clock.last_stop > start_gen && clock.last_wake <= clock.last_stop
    }

    pub(super) fn mark_quiet_stop_if_current(&self) {
        let mut clock = self.stop_clock.lock();
        if clock.last_wake <= clock.last_stop {
            clock.quiet_stop = true;
        }
    }

    pub(super) fn quiet_stop(&self) -> bool {
        self.stop_clock.lock().quiet_stop
    }

    pub(in crate::service::agent_runtime) fn clear_person_stop(&self) {
        self.record_wake(false);
    }

    fn record_wake(&self, send_admitted: bool) {
        let mut clock = self.stop_clock.lock();
        clock.seq += 1;
        clock.last_wake = clock.seq;
        if send_admitted {
            clock.last_send_admission = clock.seq;
        }
        clock.quiet_stop = false;
    }

    fn latch_failure(&self, reason: RuntimeFailure, send_admission: u64, attempts: u8, limit: u8) {
        *self.terminal.lock() = Some(ExhaustedRecovery {
            reason,
            send_admission,
        });
        *self.exhausted.lock() = Some((u32::from(attempts), u32::from(limit)));
    }

    /// Clears latched recovery failure state without disturbing person-stop state.
    pub(in crate::service::agent_runtime) fn clear_failure(&self) {
        self.terminal.lock().take();
        self.exhausted.lock().take();
        self.recovering.lock().take();
    }

    pub(in crate::service::agent_runtime) fn reset(&self) {
        self.stop_clock.lock().quiet_stop = false;
        *self.stopped_turns.lock() = StoppedTurns::default();
        self.clear_failure();
    }

    pub(in crate::service::agent_runtime) fn record_person_stopped_turn(
        &self,
        epoch: u64,
        turns: Vec<(String, String)>,
        before_first_sends: Vec<(String, String)>,
    ) {
        let mut state = self.stopped_turns.lock();
        if state.epoch != epoch {
            state.epoch = epoch;
            state.turns.clear();
            state.before_first_sends.clear();
        }
        for entry in turns {
            if !state.turns.contains(&entry) {
                if state.turns.len() >= MAX_STOPPED_TURNS {
                    state.turns.pop_front();
                }
                state.turns.push_back(entry);
            }
        }
        for entry in before_first_sends {
            if !state.before_first_sends.contains(&entry) {
                if state.before_first_sends.len() >= MAX_STOPPED_BEFORE_FIRST_SENDS {
                    state.before_first_sends.pop_front();
                }
                state.before_first_sends.push_back(entry);
            }
        }
    }

    pub(in crate::service::agent_runtime) fn was_stopped_by_person(
        &self,
        epoch: u64,
        thread_id: &str,
        turn_id: &str,
        send_id: &str,
    ) -> bool {
        let mut state = self.stopped_turns.lock();
        if state.epoch != epoch {
            return false;
        }
        if state
            .turns
            .iter()
            .any(|(thread, turn)| thread == thread_id && turn == turn_id)
        {
            return true;
        }
        if let Some(pos) = state
            .before_first_sends
            .iter()
            .position(|(thread, send)| thread == thread_id && send == send_id)
        {
            state.before_first_sends.remove(pos);
            return true;
        }
        false
    }

    pub(super) fn exhausted_counts(&self) -> Option<(u32, u32)> {
        *self.exhausted.lock()
    }

    #[cfg(test)]
    pub(in crate::service::agent_runtime) fn set_exhausted_for_test(
        &self,
        attempts: u32,
        limit: u32,
    ) {
        *self.exhausted.lock() = Some((attempts, limit));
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

/// Whether the stored chat is large; `None` when only its agent knows.
async fn large_chat(svc: &ServiceContext, tab: &str, thread: &str) -> Option<bool> {
    let (svc, tab, thread) = (svc.clone(), tab.to_owned(), thread.to_owned());
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        crate::service::tab_chat::runtime_stored::stores_more_than(
            &svc,
            &tab,
            &thread,
            LARGE_CHAT_BYTES,
        )
    })
    .await
    .ok()
    .flatten()
}

/// Tells the windows that the chat takes a few minutes to open.
fn announce_large(svc: &ServiceContext, tab: &str, session: &Session) {
    session
        .recovery
        .opening_large
        .store(true, Ordering::Release);
    {
        let mut state = session.state.lock();
        // An agent that already runs opens the chat without a new epoch, which would say so.
        // A kept refusal stays, as in `launch::refused_start`: the start is about to answer with it.
        let opens = match &state.phase {
            RuntimePhase::Unloaded { .. } => true,
            RuntimePhase::Degraded { reason } => match state.failure_code {
                Some(RuntimeFailureCode::ModelUnavailable) => false,
                Some(RuntimeFailureCode::ProviderRefused) => {
                    reason.contains(super::super::login::AUTH_REFUSED_BEFORE_WRITE.trim())
                }
                _ => true,
            },
            _ => false,
        };
        if opens {
            state.phase = RuntimePhase::Loading;
        }
    }
    publish(svc, tab, session);
}

/// Resolves when this start is called off: true when the person stopped it.
pub(super) async fn called_off(cancelled: &mut watch::Receiver<bool>, replaceable: bool) -> bool {
    while cancelled.changed().await.is_ok() {
        let stopped = *cancelled.borrow_and_update();
        if stopped || replaceable {
            return stopped;
        }
    }
    std::future::pending().await
}

/// Ends the agent of a start the person stopped, leaving no lasting refusal in `recovery.terminal`.
async fn stopped_by_person(svc: &ServiceContext, session: &Arc<Session>) -> RuntimeFailure {
    session.recovery.mark_quiet_stop_if_current();
    launch::retire(svc, session).await;
    RuntimeFailure::StoppedByPerson
}

pub(crate) fn is_person_stop(reason: &RuntimeFailure) -> bool {
    matches!(reason, RuntimeFailure::StoppedByPerson)
}

pub(crate) fn person_stopped(tab: &str) -> bool {
    for_tab(tab).is_some_and(|session| session.recovery.quiet_stop())
}

pub(crate) fn clear_person_stop(tab: &str) {
    if let Some(session) = for_tab(tab) {
        session.recovery.clear_person_stop();
    }
}

pub(crate) fn note_send_admission(tab: &str) {
    if let Some(session) = for_tab(tab) {
        session.recovery.record_wake(true);
    }
}

pub(in crate::service::agent_runtime) struct WaitingStart<'a>(&'a Control);

impl<'a> WaitingStart<'a> {
    pub(in crate::service::agent_runtime) fn enter(control: &'a Control) -> Self {
        control.waiting_start.fetch_add(1, Ordering::AcqRel);
        Self(control)
    }
}

impl Drop for WaitingStart<'_> {
    fn drop(&mut self) {
        self.0.waiting_start.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Stop for a start that still waits for another tab: a newer start supersedes a stale waiter.
pub(super) async fn stopped_while_waiting(
    svc: &ServiceContext,
    session: &Arc<Session>,
    start_gen: u64,
) -> RuntimeFailure {
    if session.recovery.stop_superseded(start_gen) {
        return RuntimeFailure::Superseded;
    }
    // Whoever holds the tab's turn answers the same Stop.
    let Ok(_turn) = session.gate.try_acquire() else {
        return RuntimeFailure::Superseded;
    };
    if session.recovery.stop_superseded(start_gen) {
        return RuntimeFailure::Superseded;
    }
    let reason = stopped_by_person(svc, session).await;
    let tab = session.context.lock().tab_id.clone();
    let epoch = session.state.lock().epoch;
    finish_failure(svc, &tab, session, epoch, &reason);
    reason
}

pub(super) fn apply_stopped_by_person(session: &Session, epoch: u64) {
    session.recovery.recovering.lock().take();
    let mut state = session.state.lock();
    if state.epoch != epoch {
        return;
    }
    state.failure_code = None;
    state.store_mismatch = None;
    state.restore_state = None;
    state.clear_active_turn();
    state.phase = RuntimePhase::Unloaded { reason: None };
}

pub(in crate::service::agent_runtime) fn finish_failure(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    epoch: u64,
    reason: &RuntimeFailure,
) {
    if is_person_stop(reason) {
        apply_stopped_by_person(session, epoch);
        publish(svc, tab, session);
        svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    } else {
        apply_degraded(session, epoch, reason);
        publish(svc, tab, session);
        svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
    }
}

pub(super) async fn handle_ensure_failure(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    reason: &RuntimeFailure,
) {
    if matches!(reason, RuntimeFailure::Superseded) {
        return;
    }
    launch::retire_refused_start(svc, session, reason).await;
    let epoch = session.state.lock().epoch;
    finish_failure(svc, tab, session, epoch, reason);
    if !is_person_stop(reason) {
        super::super::lost_session::schedule(svc, session, reason);
    }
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
        for flag in [
            &self.0.active,
            &self.0.starting,
            &self.0.may_be_large,
            &self.0.opening_large,
        ] {
            flag.store(false, Ordering::Release);
        }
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

/// Starts the agent of a tab whose turn the caller holds, without a check of another tab.
#[cfg(any(test, feature = "test-support"))]
pub async fn ensure_locked(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    config: &Value,
    session: &Arc<Session>,
    fork: Option<&(String, String)>,
    exact_resume: bool,
) -> Result<(), RuntimeFailure> {
    start_locked(
        svc,
        tab,
        provider,
        config,
        session,
        fork,
        exact_resume,
        &mut None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(super) fn ensure<'a>(
    svc: &'a ServiceContext,
    tab: &'a str,
    config: &'a Value,
    session: &'a Arc<Session>,
    fork: Option<&'a (String, String)>,
    cancelled: watch::Receiver<bool>,
    initial_failure: Option<RuntimeFailure>,
    check: Option<super::account_check::Entry>,
    start_gen: u64,
) -> RecoveryFuture<'a> {
    super::stack_budget::record(tab, "recovery.construct");
    Box::pin(ensure_inner(
        svc,
        tab,
        config,
        session,
        fork,
        cancelled,
        initial_failure,
        check,
        start_gen,
    ))
}

#[allow(clippy::too_many_arguments)]
async fn ensure_inner(
    svc: &ServiceContext,
    tab: &str,
    config: &Value,
    session: &Arc<Session>,
    fork: Option<&(String, String)>,
    mut cancelled: watch::Receiver<bool>,
    initial_failure: Option<RuntimeFailure>,
    mut check: Option<super::account_check::Entry>,
    start_gen: u64,
) -> Result<(), RuntimeFailure> {
    super::stack_budget::record(tab, "ensure.recovery");
    if session.recovery.stop_superseded(start_gen) {
        return Err(RuntimeFailure::Superseded);
    }
    if session.recovery.stop_applies(start_gen) && !account_check::running(session) {
        return Err(stopped_by_person(svc, session).await);
    }
    if cancelled.has_changed().unwrap_or(true) {
        return Err(RuntimeFailure::Superseded);
    }
    let resume = fork
        .is_none()
        .then(|| Resume::from_session(session))
        .flatten();
    let send_admission = session.recovery.stop_clock.lock().last_send_admission;
    let terminal = session.recovery.terminal.lock().clone();
    let rearmed = match terminal {
        Some(terminal)
            if initial_failure.is_none()
                && send_admission > terminal.send_admission
                && resume
                    .as_ref()
                    .is_some_and(|resume| resume.eligible(svc, tab, session)) =>
        {
            Some(terminal.reason)
        }
        Some(terminal) => return Err(terminal.reason),
        None => None,
    };
    let reopening_exhausted = rearmed.is_some();
    let attempt_limit = if reopening_exhausted {
        1
    } else {
        ATTEMPT_LIMIT
    };
    let initial_failure = initial_failure.or(rearmed);
    let mut budget = Budget::new(attempt_limit);
    let _active = Active(&session.recovery);
    let alive = session
        .process
        .lock()
        .as_ref()
        .is_some_and(|process| process.ended.borrow().is_none());
    let loaded = initial_failure.is_none()
        && alive
        && matches!(session.state.lock().phase, RuntimePhase::Ready);
    session.recovery.starting.store(!loaded, Ordering::Release);
    // A copy watches for Stop here, so the start below still sees every other change.
    let mut stop = cancelled.clone();
    let large = match resume.as_ref().filter(|_| !loaded) {
        Some(resume) => tokio::select! {
            biased;
            _ = called_off(&mut stop, false) => {
                return Err(stopped_by_person(svc, session).await);
            }
            large = large_chat(svc, tab, &resume.thread) => large,
        },
        None => Some(false),
    };
    session
        .recovery
        .may_be_large
        .store(large != Some(false), Ordering::Release);
    if large == Some(true) {
        announce_large(svc, tab, session);
    }
    let opening_end = Instant::now() + session.recovery.opening_limit();
    let mut deadline = opening_end;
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
                    session.recovery.latch_failure(
                        reason.clone(),
                        send_admission,
                        budget.attempts,
                        attempt_limit,
                    );
                    launch::retire(svc, session).await;
                }
                return Err(reason);
            };
            if reopening_exhausted {
                session.recovery.clear_failure();
            }
            session.recovery.active.store(true, Ordering::Release);
            let recovering_state = model::RuntimeRestoreState::Recovering {
                attempt: u32::from(budget.attempts),
                limit: u32::from(attempt_limit),
                trigger: Some(trigger.to_owned()),
            };
            *session.recovery.recovering.lock() = Some(recovering_state);
            let epoch = session.state.lock().epoch;
            if session.state.lock().set_recovering(
                epoch,
                u32::from(budget.attempts),
                u32::from(attempt_limit),
                trigger,
            ) {
                publish(svc, tab, session);
            }
            retrying = true;
            deadline = if large == Some(false) {
                next_deadline
            } else {
                opening_end
            };
        }
        let usual_end = Instant::now() + ATTEMPT_TIMEOUT;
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
            start_locked(
                svc,
                tab,
                &session.provider,
                config,
                session,
                fork,
                exact,
                &mut check,
            )
            .await
        };
        let mut stopped = false;
        let result = {
            let attempt = tokio::time::timeout_at(deadline, attempt);
            tokio::pin!(attempt);
            loop {
                let large = session.recovery.opening_large();
                tokio::select! {
                    biased;
                    by_person = called_off(&mut cancelled, retrying || large) => {
                        stopped = by_person;
                        break Err(RuntimeFailure::Superseded);
                    }
                    result = &mut attempt => {
                        break result.unwrap_or(Err(RuntimeFailure::Deadline));
                    }
                    _ = tokio::time::sleep_until(usual_end), if !large && usual_end < deadline => {
                        announce_large(svc, tab, session);
                    }
                }
            }
        };
        if stopped {
            return Err(stopped_by_person(svc, session).await);
        }
        match result {
            Ok(()) => {
                session.recovery.reset();
                return Ok(());
            }
            // Another attempt would load the whole chat from the start; only the person asks for that.
            Err(reason)
                if session.recovery.opening_large()
                    && transient(&reason)
                    && !matches!(reason, RuntimeFailure::OwnedCleanupPending(_)) =>
            {
                session
                    .recovery
                    .latch_failure(reason.clone(), send_admission, 1, 1);
                launch::retire(svc, session).await;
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
            let start_gen = session.recovery.current_start_gen();
            let result = ensure(
                &svc,
                tab,
                &config,
                &session,
                None,
                cancelled,
                Some(reason),
                None,
                start_gen,
            )
            .await;
            if let Err(reason) = result {
                if !matches!(reason, RuntimeFailure::Superseded) {
                    let epoch = session.context.lock().epoch;
                    finish_failure(&svc, tab, &session, epoch, &reason);
                    if !is_person_stop(&reason) {
                        svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
                    }
                }
            }
        });
    crate::async_runtime::spawn(task);
}

#[cfg(test)]
mod tests;
