use super::*;
use std::collections::VecDeque;

const RETAINED_INPUTS: usize = 8;

#[derive(Clone)]
struct RetainedInput {
    epoch: u64,
    nonce: String,
    thread: String,
    send: String,
    turn: String,
    order: u64,
    after_sequence: Option<u64>,
    written: bool,
    handed_off: bool,
    /// Only a prompt the agent took in can be read in a later turn; a refused one has none.
    accepted_after: Option<u64>,
    /// True when this joined input belonged to a turn stopped by a person, so a late post-Stop
    /// `SendWithdrawn` can still re-queue its preserved payload.
    stopped_by_person: bool,
}

impl RetainedInput {
    fn matches(&self, context: &RuntimeContext) -> bool {
        self.epoch == context.epoch
            && self.nonce == context.binding_nonce
            && context.thread_id.as_deref() == Some(self.thread.as_str())
    }

    fn witness(&self) -> RuntimeTurnRequestWitness {
        RuntimeTurnRequestWitness {
            send_id: self.send.clone(),
            turn_id: self.turn.clone(),
            after_sequence: self.after_sequence,
            written: self.written,
            handed_off: self.handed_off,
            accepted_after_sequence: self.accepted_after,
        }
    }
}

#[derive(Default)]
pub(in crate::service::agent_runtime) struct RetainedInputs(VecDeque<RetainedInput>);

impl RetainedInputs {
    pub(in crate::service::agent_runtime) fn remove(&mut self, send: &str) {
        self.0.retain(|entry| entry.send != send);
    }

    pub(in crate::service::agent_runtime) fn contains(&self, send: &str) -> bool {
        self.0.iter().any(|entry| entry.send == send)
    }

    pub(in crate::service::agent_runtime) fn is_stopped_by_person(&self, send: &str) -> bool {
        self.0
            .iter()
            .any(|entry| entry.send == send && entry.stopped_by_person)
    }
}

fn retire_evicted_stopped(svc: &ServiceContext, sends: Vec<String>) {
    if sends.is_empty() {
        return;
    }
    let owner = svc.clone();
    drop(crate::async_runtime::spawn_blocking(move || {
        for send in sends {
            super::super::inbound::persist_outcome(&owner, &send);
        }
    }));
}

fn forget(session: &Session, expected: &RuntimeContext, sends: &[String]) {
    {
        let mut context = session.context.lock();
        if context.epoch != expected.epoch
            || context.binding_nonce != expected.binding_nonce
            || context.thread_id != expected.thread_id
        {
            return;
        }
        context
            .claimed_sends
            .retain(|claim| !sends.contains(&claim.send_id));
    }
    let mut maps = session.maps.lock();
    for send in sends {
        maps.forget_input_claim(send);
    }
}

pub(super) fn retire(svc: &ServiceContext, session: &Session, pending: &PendingTurn) {
    if let Some(status) = svc.chat_send_ledger.mark_rpc_uncertain(&pending.send_id) {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
    let mut expired = Vec::new();
    let mut evicted_stopped = Vec::new();
    if pending.witness.written() || pending.witness.handed_off() {
        let stopped_by_person = pending.context.thread_id.as_deref().is_some_and(|thread| {
            session.recovery.is_stopped_by_person(
                pending.context.epoch,
                thread,
                &pending.turn,
                &pending.send_id,
            )
        });
        let mut maps = session.maps.lock();
        let retained = &mut maps.late_inputs;
        retained.remove(&pending.send_id);
        retained.0.push_back(RetainedInput {
            epoch: pending.context.epoch,
            nonce: pending.context.binding_nonce.clone(),
            thread: pending.context.thread_id.clone().unwrap_or_default(),
            send: pending.send_id.clone(),
            turn: pending.turn.clone(),
            order: pending.order,
            after_sequence: pending.witness.after_sequence(),
            written: pending.witness.written(),
            handed_off: pending.witness.handed_off(),
            accepted_after: pending.link.accepted_after(),
            stopped_by_person,
        });
        retained
            .0
            .make_contiguous()
            .sort_by_key(|entry| entry.order);
        while retained.0.len() > RETAINED_INPUTS {
            if let Some(entry) = retained.0.pop_front() {
                if entry.stopped_by_person {
                    evicted_stopped.push(entry.send.clone());
                }
                expired.push(entry.send);
            }
        }
    } else {
        expired.push(pending.send_id.clone());
    }
    forget(session, &pending.context, &expired);
    retire_evicted_stopped(svc, evicted_stopped);
}

pub(super) fn window(
    session: &Session,
    context: &RuntimeContext,
) -> Vec<RuntimeTurnRequestWitness> {
    session
        .maps
        .lock()
        .late_inputs
        .0
        .iter()
        .filter(|entry| entry.matches(context))
        .map(RetainedInput::witness)
        .collect()
}

/// Messages the agent took in during an earlier turn that this turn's output did not prove read.
pub(super) fn unproven_before(session: &Session, turn: &PendingTurn) -> Vec<String> {
    session
        .maps
        .lock()
        .late_inputs
        .0
        .iter()
        .filter(|entry| {
            entry.matches(&turn.context)
                && entry.accepted_after.is_some()
                && entry.turn != turn.turn
                && entry.order < turn.order
        })
        .map(|entry| entry.send.clone())
        .collect()
}

pub(super) fn evidence(session: &Session, send: &str, thread: &str, turn: &str) -> Option<bool> {
    let retained = session
        .maps
        .lock()
        .late_inputs
        .0
        .iter()
        .find(|entry| entry.send == send)
        .cloned()?;
    let (matches, active) = {
        let context = session.context.lock();
        (
            retained.matches(&context) && retained.thread == thread,
            context.active_turn_id.as_deref() == Some(turn),
        )
    };
    let valid = matches
        && (retained.written || retained.handed_off)
        && (active || session.completions.lock().contains(thread, turn));
    if valid {
        session.maps.lock().late_inputs.remove(send);
    }
    Some(valid)
}

pub(super) fn drain_stopped_before(session: &Session, turn: &PendingTurn) -> Vec<String> {
    let mut retired = Vec::new();
    {
        let mut maps = session.maps.lock();
        maps.late_inputs.0.retain(|entry| {
            let expired = entry.matches(&turn.context)
                && entry.stopped_by_person
                && entry.turn != turn.turn
                && entry.order < turn.order;
            if expired {
                retired.push(entry.send.clone());
            }
            !expired
        });
    }
    if !retired.is_empty() {
        forget(session, &turn.context, &retired);
    }
    retired
}

pub(in crate::service::agent_runtime) fn prepare_admission(
    svc: &ServiceContext,
    session: &Session,
) {
    let context = session.context.lock();
    if context.claimed_sends.len() < MAX_RUNTIME_BATCH {
        return;
    }
    let expected = context.clone();
    drop(context);
    let mut count = expected.claimed_sends.len();
    let mut expired = Vec::new();
    let mut evicted_stopped = Vec::new();
    {
        let mut maps = session.maps.lock();
        while count >= MAX_RUNTIME_BATCH {
            let Some(entry) = maps.late_inputs.0.pop_front() else {
                break;
            };
            if entry.matches(&expected) {
                if expected
                    .claimed_sends
                    .iter()
                    .any(|claim| claim.send_id == entry.send)
                {
                    count -= 1;
                }
                if entry.stopped_by_person {
                    evicted_stopped.push(entry.send.clone());
                }
                expired.push(entry.send);
            }
        }
    }
    forget(session, &expected, &expired);
    retire_evicted_stopped(svc, evicted_stopped);
}
