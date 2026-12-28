use super::super::{
    engine,
    model::{RuntimeFailure, RuntimePhase},
};
use crate::service::pending_delivery_payloads::user_sends::continuity::IdleStopQueue;
use crate::service::MuxEmitCause;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{
    RuntimeActiveTurn, RuntimeContext, RuntimeOperation, RuntimeResult, RuntimeTurnDetail,
};
use parking_lot::Mutex;
use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
    time::Duration,
};

const PRE_START_INTERRUPT_WAIT: Duration = Duration::from_secs(15);
/// Wait bound for turnless async compaction when Stop has no active turn to interrupt
/// (gate-owned and active-turn compactions use the existing 30 s wait).
const COMPACTION_STOP_WAIT: Duration = Duration::from_secs(3);

#[cfg(test)]
static COMPACTION_STOP_WAIT_OVERRIDE_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

#[cfg(test)]
pub(in crate::service::agent_runtime) fn set_compaction_stop_wait_for_test(
    duration: Option<Duration>,
) {
    let ms = duration.map_or(0, |d| {
        u64::try_from(d.as_millis()).unwrap_or(u64::MAX).max(1)
    });
    COMPACTION_STOP_WAIT_OVERRIDE_MS.store(ms, std::sync::atomic::Ordering::Release);
}

fn compaction_stop_wait() -> Duration {
    #[cfg(test)]
    {
        let ms = COMPACTION_STOP_WAIT_OVERRIDE_MS.load(std::sync::atomic::Ordering::Acquire);
        if ms > 0 {
            return Duration::from_millis(ms);
        }
    }
    COMPACTION_STOP_WAIT
}

#[derive(Debug, PartialEq, Eq)]
enum CompletionState {
    Waiting,
    Complete,
    Superseded,
    Unloaded,
}

#[derive(Debug, PartialEq, Eq)]
enum PreStartOutcome {
    Started,
    Completed,
    TimedOut,
}

struct InterruptTarget {
    epoch: u64,
    nonce: String,
    thread: String,
    turns: Vec<RuntimeActiveTurn>,
}

impl InterruptTarget {
    fn capture(context: &RuntimeContext) -> Result<Self, RuntimeFailure> {
        let thread = context
            .thread_id
            .clone()
            .ok_or(RuntimeFailure::Superseded)?;
        let mut threads = HashSet::from([thread.clone()]);
        loop {
            let before = threads.len();
            for parent in &context.thread_parents {
                if threads.contains(&parent.parent_thread_id) {
                    threads.insert(parent.thread_id.clone());
                }
            }
            if before == threads.len() {
                break;
            }
        }
        let mut turns = context
            .active_turns
            .iter()
            .filter(|turn| threads.contains(&turn.thread_id) && turn.thread_id != thread)
            .cloned()
            .collect::<Vec<_>>();
        let root = context
            .active_turn_id
            .as_ref()
            .map(|turn_id| {
                let control_turn_id = context
                    .active_turns
                    .iter()
                    .find(|turn| turn.thread_id == thread && &turn.turn_id == turn_id)
                    .and_then(|turn| turn.control_turn_id.clone());
                RuntimeActiveTurn {
                    thread_id: thread.clone(),
                    turn_id: turn_id.clone(),
                    parent_thread_id: None,
                    control_turn_id,
                }
            })
            .or_else(|| {
                context
                    .active_turns
                    .iter()
                    .find(|turn| turn.thread_id == thread)
                    .cloned()
            });
        if let Some(root) = root {
            turns.push(root);
        }
        Ok(Self {
            epoch: context.epoch,
            nonce: context.binding_nonce.clone(),
            thread,
            turns,
        })
    }

    fn state(
        &self,
        context: &RuntimeContext,
        phase: &RuntimePhase,
        completed: impl Fn(&str, &str) -> bool,
    ) -> CompletionState {
        if context.epoch != self.epoch
            || context.binding_nonce != self.nonce
            || context.thread_id.as_ref() != Some(&self.thread)
        {
            return CompletionState::Superseded;
        }
        if matches!(
            phase,
            RuntimePhase::Unloaded { .. } | RuntimePhase::Degraded { .. }
        ) {
            return CompletionState::Unloaded;
        }
        if self.turns.iter().all(|turn| {
            completed(&turn.thread_id, &turn.turn_id)
                && !(turn.thread_id == self.thread
                    && context.active_turn_id.as_ref() == Some(&turn.turn_id))
                && !context.active_turns.iter().any(|active| {
                    active.thread_id == turn.thread_id && active.turn_id == turn.turn_id
                })
        }) {
            CompletionState::Complete
        } else {
            CompletionState::Waiting
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum InterruptOutcome {
    Stopped {
        session_binding_nonce: String,
        session_id: String,
        epoch: u64,
        turn_started_at_ms: Option<u64>,
    },
    NoTurn,
    /// An earlier stop or runtime operation still owns the outcome; this request sent nothing.
    Pending,
    Dropped(InterruptDropped),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InterruptDropped {
    TurnEnded,
    TurnChanged,
}

/// The work a Stop press meant to end. The gate can free long after the press, and a late
/// interrupt may only reach this work.
#[derive(Debug, Default)]
struct StopPress {
    session: Option<(u64, String, Option<String>)>,
    turns: HashSet<String>,
    sends: HashSet<String>,
    compacting_generation: Option<u64>,
    admissions: Option<super::super::events::StopAdmissions>,
}

impl StopPress {
    fn of(svc: &ServiceContext, session: &engine::Session, context: &RuntimeContext) -> Self {
        let compacting_generation = session
            .compaction
            .lock()
            .compacting_generation(context.epoch);
        let mut turns = super::super::turn_requests::open_turns(session, context)
            .into_iter()
            .collect::<HashSet<_>>();
        turns.extend(context.active_turn_id.clone());
        turns.extend(context.active_turns.iter().map(|turn| turn.turn_id.clone()));
        let mut sends = outstanding_claims(svc, context);
        sends.extend(super::super::turn_requests::open_turn_sends(
            session, context,
        ));
        if let Some(thread) = context.thread_id.as_deref() {
            let maps = session.maps.lock();
            for turn in &turns {
                if let Some(opener) = maps.turn_opener(context.epoch, thread, turn) {
                    sends.insert(opener);
                }
            }
        }
        if compacting_generation.is_none()
            && turns.is_empty()
            && sends.is_empty()
            && idle_queued_sends_active(svc, &context.tab_id)
        {
            if let Some(head) = svc
                .pending_delivery_payloads
                .user_sends
                .head_queued_or_claimed_id(&context.tab_id)
            {
                sends.insert(head);
            }
        }
        Self {
            session: Some((
                context.epoch,
                context.binding_nonce.clone(),
                context.thread_id.clone(),
            )),
            turns,
            sends,
            compacting_generation,
            admissions: None,
        }
    }

    /// A runtime still loading has not reported its turns, so that press binds to nothing.
    fn at_press(svc: &ServiceContext, tab: &str) -> Option<Self> {
        let session = engine::for_tab(tab)?;
        if !matches!(session.state.lock().phase, RuntimePhase::Ready) {
            return None;
        }
        let context = session.context.lock().clone();
        let mut press = Self::of(svc, &session, &context);
        match svc.pending_delivery_payloads.user_sends.records(tab) {
            Ok(records) => {
                press.admissions = Some(super::super::events::StopAdmissions::capture(
                    records,
                    &context.binding_nonce,
                ));
            }
            Err(reason) => log::warn!("[tab-stop] queue snapshot failed: {reason}"),
        }
        Some(press)
    }

    fn dropped(&self, now: &Self, active: Option<&str>) -> Option<InterruptDropped> {
        let same_work = if let Some(generation) = self.compacting_generation {
            now.compacting_generation == Some(generation)
        } else if self.turns.is_empty() && self.sends.is_empty() {
            now.compacting_generation.is_none() && now.turns.is_empty() && now.sends.is_empty()
        } else if self.turns.is_empty() {
            !self.sends.is_disjoint(&now.sends)
        } else {
            match active {
                Some(active) => self.turns.contains(active),
                None => !self.turns.is_disjoint(&now.turns),
            }
        };
        if self.session == now.session && same_work {
            None
        } else if now.compacting_generation.is_none()
            && now.turns.is_empty()
            && now.sends.is_empty()
        {
            Some(InterruptDropped::TurnEnded)
        } else {
            Some(InterruptDropped::TurnChanged)
        }
    }
}

static IN_FLIGHT: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// One interrupt per tab, so a repeated Stop never queues behind the first and hits a later turn.
struct InterruptClaim(String);

impl InterruptClaim {
    fn take(tab: &str) -> Option<Self> {
        IN_FLIGHT
            .lock()
            .insert(tab.to_owned())
            .then(|| Self(tab.to_owned()))
    }
}

impl Drop for InterruptClaim {
    fn drop(&mut self) {
        IN_FLIGHT.lock().remove(&self.0);
    }
}

pub(super) fn interrupt(svc: &ServiceContext, tab: &str) -> Result<InterruptOutcome, String> {
    interrupt_typed(svc, tab).map_err(|reason| reason.to_string())
}

pub(super) fn interrupt_typed(
    svc: &ServiceContext,
    tab: &str,
) -> Result<InterruptOutcome, RuntimeFailure> {
    let Some(_claim) = InterruptClaim::take(tab) else {
        return Ok(InterruptOutcome::Pending);
    };
    interrupt_pressed(svc, tab, StopPress::at_press(svc, tab))
}

/// Wakes queued sends after Stop releases `session.gate` when Stop had to ensure the session.
struct DeferredEnsureWake<'a> {
    svc: &'a ServiceContext,
    tab: &'a str,
    pending: bool,
}

impl<'a> DeferredEnsureWake<'a> {
    fn new(svc: &'a ServiceContext, tab: &'a str, pending: bool) -> Self {
        Self { svc, tab, pending }
    }

    fn disarm(&mut self) {
        self.pending = false;
    }
}

impl Drop for DeferredEnsureWake<'_> {
    fn drop(&mut self) {
        if self.pending {
            self.svc.wake_user_owner_on_state_change(self.tab);
        }
    }
}

fn mark_stop_batch(session: &engine::Session, context: &RuntimeContext, press: Option<&StopPress>) {
    let Some(admissions) = press.and_then(|press| press.admissions.clone()) else {
        return;
    };
    let current = session.context.lock();
    if current.epoch == context.epoch
        && current.binding_nonce == context.binding_nonce
        && current.thread_id == context.thread_id
    {
        session.maps.lock().mark_stop_batch(&current, admissions);
    }
}

fn interrupt_pressed(
    svc: &ServiceContext,
    tab: &str,
    press: Option<StopPress>,
) -> Result<InterruptOutcome, RuntimeFailure> {
    svc.clear_prompt_suggestion(tab);
    super::super::capacity_retry::cancel(svc, tab).map_err(RuntimeFailure::Refused)?;
    if engine::for_tab(tab).is_some_and(|session| {
        session.recovery.cancel_for_stop_session(&session)
            || (press.is_none() && !matches!(session.state.lock().phase, RuntimePhase::Ready))
    }) {
        svc.release_provider_limit(tab, true)
            .map_err(RuntimeFailure::Refused)?;
        return Ok(InterruptOutcome::NoTurn);
    }
    crate::async_runtime::block_on(async {
        // Use a live ready session directly so Stop never wakes queued sends before taking gate.
        let (session, ensured_for_stop) = match super::super::user_delivery::ready_session(svc, tab)
        {
            Some(session) => (session, false),
            None => (engine::ensure_for_stop(svc, tab).await?, true),
        };
        // Declared before `permit` so `permit` drops first on every exit before waking queued sends.
        let mut deferred_wake = DeferredEnsureWake::new(svc, tab, ensured_for_stop);
        #[cfg(test)]
        before_gate_acquire(tab).await;
        let Ok(permit) = tokio::time::timeout(super::GATE_WAIT, session.gate.acquire()).await
        else {
            return Ok(InterruptOutcome::Pending);
        };
        let permit = permit.map_err(|_| RuntimeFailure::Superseded)?;
        engine::validate_binding(svc, &session)?;
        let context = session.context.lock().clone();
        if let Some(reason) = press.as_ref().and_then(|press| {
            press.dropped(
                &StopPress::of(svc, &session, &context),
                context.active_turn_id.as_deref(),
            )
        }) {
            log::info!("[tab-stop] interrupt dropped tab={tab} reason={reason:?}");
            return Ok(InterruptOutcome::Dropped(reason));
        }
        svc.release_provider_limit(tab, true)
            .map_err(RuntimeFailure::Refused)?;
        let mut target = InterruptTarget::capture(&context)?;
        let no_provider_turn =
            super::super::turn_requests::no_provider_turn(&session, context.epoch);
        if no_provider_turn {
            target.turns.clear();
        }
        let turn_started_at_ms = session.state.lock().active_turn_started_at_ms;
        let before_first = before_first_turn(svc, &session, &context);
        let compaction_generation = session
            .compaction
            .lock()
            .compacting_generation(context.epoch);
        let had_compaction = compaction_generation.is_some();
        let had_turn = !target.turns.is_empty() || before_first || had_compaction;
        if !had_turn && idle_queued_sends_active(svc, tab) {
            if let Some(at_press) = press.as_ref() {
                let store = &svc.pending_delivery_payloads.user_sends;
                match store.stop_idle_queue(tab, &at_press.sends, |record| {
                    at_press
                        .admissions
                        .as_ref()
                        .is_some_and(|admissions| admissions.includes(record))
                }) {
                    Ok(Some(decision)) => {
                        if super::super::turn_requests::holds_busy_submits(&session) {
                            for held_id in
                                store.hold_queued_envelopes_on_stop(tab).unwrap_or_default()
                            {
                                if let Some(status) = svc
                                    .chat_send_ledger
                                    .set_user_pending_reason(&held_id, Some("stopped_by_person"))
                                {
                                    svc.ui.emit(
                                        "chat-send-status",
                                        serde_json::to_value(status).unwrap_or_default(),
                                    );
                                }
                            }
                            super::super::user_delivery::record_stop_policy(
                                svc,
                                tab,
                                context.thread_id.clone(),
                            );
                        }
                        if let IdleStopQueue::Withdrawn(send_id) = decision {
                            drop(svc.chat_send_ledger.take_user_submit_claim(&send_id));
                            if let Some(status) = svc.chat_send_ledger.expire_owned_before_write(
                                &send_id,
                                crate::service::chat_send_transaction::RPC_WITHDRAWN_UNREAD,
                            ) {
                                svc.ui.emit(
                                    "chat-send-status",
                                    serde_json::to_value(status).unwrap_or_default(),
                                );
                            }
                        }
                        let remaining_queued = store.head_queued_or_claimed_id(tab).is_some();
                        if remaining_queued {
                            mark_stop_batch(&session, &context, press.as_ref());
                        }
                        drop(permit);
                        if remaining_queued {
                            deferred_wake.disarm();
                            svc.wake_user_owner_on_state_change(tab);
                        }
                        return Ok(InterruptOutcome::Stopped {
                            session_binding_nonce: target.nonce,
                            session_id: target.thread,
                            epoch: target.epoch,
                            turn_started_at_ms: None,
                        });
                    }
                    Ok(None) => {}
                    Err(error) => {
                        log::warn!("[tab-stop] withdraw queued send failed tab={tab}: {error}");
                    }
                }
            }
        }
        if had_turn {
            let mut stopped_turns = Vec::new();
            for turn in &target.turns {
                stopped_turns.push((turn.thread_id.clone(), turn.turn_id.clone()));
                if let Some(control) = &turn.control_turn_id {
                    stopped_turns.push((turn.thread_id.clone(), control.clone()));
                }
            }
            for turn_id in super::super::turn_requests::open_turns(&session, &context) {
                stopped_turns.push((target.thread.clone(), turn_id));
            }
            let before_first_sends = if stopped_turns.is_empty() && before_first {
                context
                    .claimed_sends
                    .iter()
                    .filter(|claim| claim.thread_id == target.thread)
                    .map(|claim| (claim.thread_id.clone(), claim.send_id.clone()))
                    .collect()
            } else {
                Vec::new()
            };
            session.recovery.record_person_stopped_turn(
                target.epoch,
                stopped_turns,
                before_first_sends,
            );
            let store = &svc.pending_delivery_payloads.user_sends;
            session
                .state
                .lock()
                .tool_boundary
                .consume_completion_flush();
            if super::super::turn_requests::holds_busy_submits(&session) {
                for held_id in store.hold_queued_envelopes_on_stop(tab).unwrap_or_default() {
                    if let Some(status) = svc
                        .chat_send_ledger
                        .set_user_pending_reason(&held_id, Some("stopped_by_person"))
                    {
                        svc.ui.emit(
                            "chat-send-status",
                            serde_json::to_value(status).unwrap_or_default(),
                        );
                    }
                }
                super::super::user_delivery::record_stop_policy(
                    svc,
                    tab,
                    context.thread_id.clone(),
                );
            }
        }
        let process = session
            .process
            .lock()
            .clone()
            .ok_or(RuntimeFailure::PipeEof)?;
        super::super::client_bridge::cancel_all(svc, &session, &process, false).await?;
        let context = if had_turn {
            context
        } else {
            super::super::subscriber::publish_events(
                svc,
                &session,
                context.epoch,
                vec![
                    codeterm_plugin::agent_runtime::AgentRuntimeEvent::TurnState {
                        thread_id: target.thread.clone(),
                        turn_id: None,
                        parent_thread_id: None,
                        state: codeterm_plugin::agent_runtime::RuntimeTurnState::Idle,
                        detail: None,
                        status_line: None,
                        started_at: None,
                        completed_at: None,
                    },
                ],
                chrono::Utc::now().timestamp_millis().max(1) as u64,
            )
            .await?;
            if no_provider_turn {
                session.context.lock().active_turns.clear();
            }
            if !super::super::background::supported(&session) {
                return Ok(InterruptOutcome::NoTurn);
            }
            session.context.lock().clone()
        };
        let root_turn = target
            .turns
            .iter()
            .find(|turn| turn.thread_id == target.thread)
            .map(|turn| turn.turn_id.clone());
        let starts = svc.runtime_turn_starts(tab, &target.nonce, target.epoch);
        let mut pre_start_root = root_turn.filter(|turn| {
            !context
                .active_turns
                .iter()
                .any(|active| active.thread_id == target.thread && &active.turn_id == turn)
                && !starts.has_observed(turn)
        });
        {
            let mut current = session.context.lock();
            if current.epoch != context.epoch
                || current.binding_nonce != context.binding_nonce
                || current.thread_id != context.thread_id
                || current.active_turn_id != context.active_turn_id
            {
                return Err(RuntimeFailure::Superseded);
            }
            if current.active_turns == context.active_turns {
                current.active_turns = target.turns.clone();
            } else if same_turn_identities(&current.active_turns, &target.turns) {
                target.turns = current.active_turns.clone();
                if pre_start_root
                    .as_deref()
                    .is_some_and(|root| starts.has_observed(root))
                {
                    pre_start_root = None;
                }
            } else {
                return Err(RuntimeFailure::Superseded);
            }
        }
        let mut changes = session.control_changes.subscribe();
        let mut ended = process.ended.clone();
        let background = super::super::background::supported(&session);
        let captured = if background {
            match process.observe().await {
                Ok(captured) => captured,
                Err(reason) => {
                    log::debug!(
                        "[agent-runtime] initial interrupt process observation failed: {reason}"
                    );
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        let tools = process.capture_tools().await;
        let mut compaction_unconfirmed = false;
        let interrupted = async {
            if target.turns.is_empty() && background && !had_compaction {
                return Ok(());
            }
            let can_interrupt_compaction_without_turn = had_compaction
                && session
                    .adapter
                    .lock()
                    .as_ref()
                    .and_then(|adapter| adapter.agent_runtime())
                    .is_some_and(|cap| {
                        cap.interrupt
                            .as_ref()
                            .is_some_and(|interrupt| interrupt.before_first_turn)
                    });
            if had_compaction
                && target.turns.is_empty()
                && !before_first
                && !can_interrupt_compaction_without_turn
            {
                // Provider cannot interrupt without a turn id; wait briefly for compaction to settle
                // or expose a turn, then release the hold honestly rather than refusing Stop.
                let deadline = tokio::time::Instant::now() + compaction_stop_wait();
                let observed_turn = loop {
                    if !session.compaction.lock().is_compacting(target.epoch) {
                        break None;
                    }
                    let current = session.context.lock().clone();
                    if current.epoch != target.epoch
                        || current.binding_nonce != target.nonce
                        || current.thread_id.as_deref() != Some(target.thread.as_str())
                    {
                        return Err(RuntimeFailure::Superseded);
                    }
                    if let Some(turn_id) = current.active_turn_id {
                        break Some(turn_id);
                    }
                    tokio::select! {
                        changed = changes.changed() => {
                            if changed.is_err() {
                                return Err(RuntimeFailure::Superseded);
                            }
                        }
                        changed = ended.changed() => {
                            if changed.is_err() || ended.borrow().is_some() {
                                return Err(ended.borrow().clone().unwrap_or(RuntimeFailure::PipeEof));
                            }
                        }
                        _ = tokio::time::sleep_until(deadline) => {
                            compaction_unconfirmed = true;
                            break None;
                        }
                    }
                };
                if let Some(turn_id) = observed_turn {
                    if run_interrupt(svc, &session, &process, &target.thread, Some(turn_id))
                        .await
                        .is_err()
                    {
                        compaction_unconfirmed = true;
                    }
                }
                return Ok(());
            }
            if had_compaction {
                session
                    .compaction
                    .lock()
                    .note_stopping(target.epoch, compaction_generation);
            }
            match run_interrupt(
                svc,
                &session,
                &process,
                &target.thread,
                context.active_turn_id.clone(),
            )
            .await
            {
                Ok(()) => {}
                Err(RuntimeFailure::Refused(first_refusal)) => {
                    if had_compaction && target.turns.is_empty() {
                        compaction_unconfirmed = true;
                        return Ok(());
                    }
                    let Some(root_turn) = pre_start_root.as_deref() else {
                        return Err(RuntimeFailure::Refused(first_refusal));
                    };
                    match wait_for_turn_start(
                        svc,
                        &session,
                        &target,
                        &starts,
                        root_turn,
                        &mut changes,
                        &mut ended,
                        PRE_START_INTERRUPT_WAIT,
                    )
                    .await?
                    {
                        PreStartOutcome::Completed => return Ok(()),
                        PreStartOutcome::TimedOut => {
                            clear_unstarted_synthetic_turns(&session, &target, &starts, root_turn);
                            return Err(RuntimeFailure::Refused(first_refusal));
                        }
                        PreStartOutcome::Started => {
                            engine::validate_binding(svc, &session)?;
                            let current_context = session.context.lock().clone();
                            let phase = session.state.lock().phase.clone();
                            match target.state(&current_context, &phase, |thread, turn| {
                                session.completions.lock().contains(thread, turn)
                            }) {
                                CompletionState::Complete => return Ok(()),
                                CompletionState::Superseded => {
                                    return Err(RuntimeFailure::Superseded)
                                }
                                CompletionState::Unloaded => {
                                    return Err(RuntimeFailure::Refused(
                                        "Runtime unloaded before interrupt completion".into(),
                                    ))
                                }
                                CompletionState::Waiting => {}
                            }
                            run_interrupt(
                                svc,
                                &session,
                                &process,
                                &target.thread,
                                current_context.active_turn_id,
                            )
                            .await?;
                        }
                    }
                }
                Err(other) => return Err(other),
            }
            let wait_bound = if had_compaction && target.turns.is_empty() {
                compaction_stop_wait()
            } else {
                Duration::from_secs(30)
            };
            match wait(svc, &session, &target, &mut changes, &mut ended, wait_bound).await {
                Ok(()) => Ok(()),
                Err(RuntimeFailure::Deadline) if had_compaction => {
                    compaction_unconfirmed = true;
                    Ok(())
                }
                Err(other) => Err(other),
            }
        }
        .await;
        let degrade = |reason: RuntimeFailure| {
            if engine::validate_binding(svc, &session).is_ok()
                && session.context.lock().epoch == target.epoch
            {
                session.state.lock().degrade(target.epoch, &reason);
                engine::publish_degraded(svc, tab, &session);
                svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
            }
            reason
        };
        if background {
            super::super::background::cleanup(
                svc,
                &session,
                &process,
                super::super::background::Mode::Interrupt,
                captured,
                true,
            )
            .await
            .map_err(degrade)?;
        }
        if let Some(tools) = tool_settlement(tools, process.terminated()).map_err(degrade)? {
            let reaped = process.reap_orphans(tools).await.map_err(degrade)?;
            if !reaped.is_empty() {
                log::info!("[tab-stop] reaped orphaned tool processes tab={tab} pids={reaped:?}");
            }
        }
        let ended = interrupted.is_ok() || (background && process.terminated());
        let persist_interrupted = had_turn && ended && session.context.lock().epoch == target.epoch;
        if persist_interrupted {
            let root = target
                .turns
                .iter()
                .find(|turn| turn.thread_id == target.thread);
            let marker = super::super::chat_markers::Marker::Interrupted {
                turn: root.map(|turn| turn.turn_id.as_str()),
            };
            let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
            // Subscriber may already have appended the marker in memory; Stop still awaits its disk write.
            super::super::chat_markers::append(svc, &session, marker, at);
            if had_compaction {
                super::super::subscriber::compaction::finish_compacting_generation(
                    svc,
                    &session,
                    target.epoch,
                    compaction_generation,
                    Some(RuntimeTurnDetail::Interrupted),
                );
                if compaction_unconfirmed {
                    session.compaction.lock().mark_outcome_unknown(target.epoch);
                    let still_held_by_turn =
                        super::super::turn_requests::holds_submit(&session, "");
                    let notice = if still_held_by_turn {
                        "Compaction did not confirm cancellation when Stop was pressed; its outcome is unknown and the compaction request was not repeated. Queued messages are still waiting for the running turn; press Stop to interrupt the turn and send them."
                    } else {
                        "Compaction did not confirm cancellation when Stop was pressed; its outcome is unknown. Queued messages were released without repeating the compaction request."
                    };
                    super::super::subscriber::tell(
                        svc,
                        &session,
                        &format!("compaction-stop-unconfirmed-{}", target.epoch),
                        notice,
                    );
                }
            }
            mark_stop_batch(&session, &context, press.as_ref());
        } else if had_compaction {
            super::super::subscriber::compaction::finish_compacting_generation(
                svc,
                &session,
                target.epoch,
                compaction_generation,
                Some(RuntimeTurnDetail::Interrupted),
            );
        }
        drop(permit);
        if had_turn && ended {
            deferred_wake.disarm();
            svc.wake_user_owner_on_state_change(tab);
        }
        if persist_interrupted {
            super::super::transcript::persist(&session).await;
        }
        let outcome = if had_turn {
            InterruptOutcome::Stopped {
                session_binding_nonce: target.nonce,
                session_id: target.thread,
                epoch: target.epoch,
                turn_started_at_ms,
            }
        } else {
            InterruptOutcome::NoTurn
        };
        if background
            && process.terminated()
            && engine::validate_binding(svc, &session).is_ok()
            && session.context.lock().epoch == target.epoch
        {
            return Ok(outcome);
        }
        interrupted.map(|()| outcome)
    })
}

fn same_turn_identities(left: &[RuntimeActiveTurn], right: &[RuntimeActiveTurn]) -> bool {
    left.len() == right.len()
        && left.iter().all(|turn| {
            right
                .iter()
                .any(|other| other.thread_id == turn.thread_id && other.turn_id == turn.turn_id)
        })
}

async fn run_interrupt(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    process: &Arc<super::super::process::Process>,
    thread: &str,
    active_turn_id: Option<String>,
) -> Result<(), RuntimeFailure> {
    let result = engine::run(
        svc,
        &session.provider,
        session,
        process,
        RuntimeOperation::Interrupt {
            thread_id: thread.to_owned(),
            active_turn_id,
        },
    )
    .await?;
    if !matches!(result, RuntimeResult::Done) {
        return Err(RuntimeFailure::Refused(
            "Runtime interrupt was not accepted".into(),
        ));
    }
    Ok(())
}

fn clear_unstarted_synthetic_turns(
    session: &engine::Session,
    target: &InterruptTarget,
    starts: &crate::service::tab_transport_chat::TurnStarts,
    root_turn: &str,
) {
    if starts.has_observed(root_turn) {
        return;
    }
    let mut current = session.context.lock();
    if current.epoch == target.epoch
        && current.binding_nonce == target.nonce
        && current.thread_id.as_deref() == Some(target.thread.as_str())
        && current.active_turns == target.turns
    {
        current.active_turns.clear();
    }
}

async fn wait_for_turn_start(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    target: &InterruptTarget,
    starts: &crate::service::tab_transport_chat::TurnStarts,
    root_turn: &str,
    changes: &mut tokio::sync::watch::Receiver<()>,
    ended: &mut tokio::sync::watch::Receiver<Option<RuntimeFailure>>,
    deadline: Duration,
) -> Result<PreStartOutcome, RuntimeFailure> {
    let result = tokio::time::timeout(deadline, async {
        let mut started = starts.subscribe();
        loop {
            changes.borrow_and_update();
            started.borrow_and_update();
            engine::validate_binding(svc, session)?;
            let context = session.context.lock().clone();
            let phase = session.state.lock().phase.clone();
            match target.state(&context, &phase, |thread, turn| {
                session.completions.lock().contains(thread, turn)
            }) {
                CompletionState::Complete => return Ok(PreStartOutcome::Completed),
                CompletionState::Superseded => return Err(RuntimeFailure::Superseded),
                CompletionState::Unloaded => {
                    return Err(RuntimeFailure::Refused(
                        "Runtime unloaded before interrupt completion".into(),
                    ))
                }
                CompletionState::Waiting => {}
            }
            if starts.has_observed(root_turn) {
                return Ok(PreStartOutcome::Started);
            }
            if let Some(reason) = ended.borrow_and_update().clone() {
                return Err(reason);
            }
            tokio::select! {
                changed = started.changed() => {
                    changed.map_err(|_| RuntimeFailure::Superseded)?;
                }
                changed = changes.changed() => {
                    changed.map_err(|_| RuntimeFailure::Superseded)?;
                }
                changed = ended.changed() => {
                    changed.map_err(|_| RuntimeFailure::PipeEof)?;
                }
            }
        }
    })
    .await;
    match result {
        Ok(outcome) => outcome,
        Err(_) => Ok(PreStartOutcome::TimedOut),
    }
}

async fn wait(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    target: &InterruptTarget,
    changes: &mut tokio::sync::watch::Receiver<()>,
    ended: &mut tokio::sync::watch::Receiver<Option<RuntimeFailure>>,
    deadline: Duration,
) -> Result<(), RuntimeFailure> {
    let result = tokio::time::timeout(deadline, async {
        loop {
            changes.borrow_and_update();
            engine::validate_binding(svc, session)?;
            let context = session.context.lock().clone();
            let phase = session.state.lock().phase.clone();
            let state = target.state(&context, &phase, |thread, turn| {
                session.completions.lock().contains(thread, turn)
            });
            match state {
                CompletionState::Complete
                    if !target.turns.is_empty()
                        || (!super::super::turn_requests::waiting(session, target.epoch)
                            && !session.compaction.lock().is_compacting(target.epoch)) =>
                {
                    return Ok(())
                }
                CompletionState::Complete => {}
                CompletionState::Superseded => return Err(RuntimeFailure::Superseded),
                CompletionState::Unloaded => {
                    return Err(RuntimeFailure::Refused(
                        "Runtime unloaded before interrupt completion".into(),
                    ))
                }
                CompletionState::Waiting => {}
            }
            if let Some(reason) = ended.borrow_and_update().clone() {
                return Err(reason);
            }
            tokio::select! {
                changed = changes.changed() => { changed.map_err(|_| RuntimeFailure::Superseded)?; }
                changed = ended.changed() => { changed.map_err(|_| RuntimeFailure::PipeEof)?; }
            }
        }
    })
    .await;
    match result {
        Ok(result) => result,
        Err(_) => {
            if super::super::turn_requests::cancel_timed_out(svc, session, target.epoch).await? {
                return Ok(());
            }
            // A provider that stays silent has refused nothing, and a refusal would bar every later resume.
            let reason = RuntimeFailure::Deadline;
            if engine::validate_binding(svc, session).is_ok()
                && session.context.lock().epoch == target.epoch
            {
                session.state.lock().degrade(target.epoch, &reason);
                let tab = session.context.lock().tab_id.clone();
                engine::publish_degraded(svc, &tab, session);
                svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
            }
            Err(reason)
        }
    }
}

/// The tool tree to reap after a Stop; without a captured tree a live runtime has no orphan proof.
fn tool_settlement<T>(
    capture: Result<Option<T>, RuntimeFailure>,
    runtime_terminated: bool,
) -> Result<Option<T>, RuntimeFailure> {
    if runtime_terminated {
        return Ok(None);
    }
    capture.map_err(|reason| {
        RuntimeFailure::Refused(format!(
            "Interrupted turn tool processes were not captured: {reason}"
        ))
    })
}

#[cfg(test)]
type BeforeGateAcquireGate = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

#[cfg(test)]
static BEFORE_GATE_ACQUIRE: LazyLock<
    Mutex<std::collections::HashMap<String, BeforeGateAcquireGate>>,
> = LazyLock::new(Default::default);

#[cfg(test)]
struct BeforeGateAcquireGuard(String);

#[cfg(test)]
impl BeforeGateAcquireGuard {
    fn install(
        tab: &str,
    ) -> (
        Self,
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        assert!(BEFORE_GATE_ACQUIRE
            .lock()
            .insert(tab.to_owned(), (entered_tx, release_rx))
            .is_none());
        (Self(tab.to_owned()), entered_rx, release_tx)
    }
}

#[cfg(test)]
impl Drop for BeforeGateAcquireGuard {
    fn drop(&mut self) {
        BEFORE_GATE_ACQUIRE.lock().remove(&self.0);
    }
}

#[cfg(test)]
async fn before_gate_acquire(tab: &str) {
    let gate = BEFORE_GATE_ACQUIRE.lock().remove(tab);
    if let Some((entered, release)) = gate {
        let _ = entered.send(());
        let _ = tokio::time::timeout(Duration::from_secs(10), release).await;
    }
}

#[cfg(test)]
mod early_stop_tests;
#[cfg(test)]
mod stop_requeue_tests;
#[cfg(test)]
mod tests;

fn before_first_turn(
    svc: &ServiceContext,
    session: &engine::Session,
    context: &RuntimeContext,
) -> bool {
    let current = session.context.lock().clone();
    if current.tab_id != context.tab_id
        || current.thread_id != context.thread_id
        || current.epoch != context.epoch
        || current.binding_nonce != context.binding_nonce
    {
        return false;
    }
    let declared = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .and_then(|cap| cap.interrupt)
        .is_some_and(|interrupt| interrupt.before_first_turn);
    declared
        && context.active_turn_id.is_none()
        && (super::super::turn_requests::written_pending(session, context)
            || !outstanding_claims(svc, context).is_empty())
}

fn outstanding_claims(svc: &ServiceContext, context: &RuntimeContext) -> HashSet<String> {
    context
        .claimed_sends
        .iter()
        .filter(|claim| {
            Some(&claim.thread_id) == context.thread_id.as_ref()
                && svc.chat_send_ledger.has_rpc_handoff(&claim.send_id)
                && svc
                    .chat_send_ledger
                    .status(&claim.send_id)
                    .is_some_and(|status| {
                        status.tab_id == context.tab_id
                            && status.state
                                == crate::service::chat_send_transaction::ChatSendState::Pending
                    })
        })
        .map(|claim| claim.send_id.clone())
        .collect()
}

fn idle_queued_sends_active(svc: &ServiceContext, tab: &str) -> bool {
    !svc.provider_switch_holds_sends(tab) && !svc.runtime_recovery_owns_sends(tab)
}

pub(crate) fn runtime_stop_pending(svc: &ServiceContext, tab: &str) -> bool {
    let Some(session) = engine::for_tab(tab) else {
        return false;
    };
    if !matches!(session.state.lock().phase, RuntimePhase::Ready) {
        return false;
    }
    if engine::validate_binding(svc, &session).is_err() {
        return false;
    }
    let context = session.context.lock().clone();
    context.active_turn_id.is_some()
        || !context.active_turns.is_empty()
        || session.compaction.lock().is_compacting(context.epoch)
        || super::super::turn_requests::written_pending(&session, &context)
        || !outstanding_claims(svc, &context).is_empty()
        || (idle_queued_sends_active(svc, tab)
            && svc
                .pending_delivery_payloads
                .user_sends
                .head_queued_or_claimed_id(tab)
                .is_some())
}
