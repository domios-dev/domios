//! Queue selection and starvation-bounded envelope priority for structured runtime delivery.

use super::limited_peer;
use crate::service::agent_runtime::engine::Session;
use crate::service::pending_delivery_payloads::user_sends::UserSendRecord;

/// Client token of a restart continuation, inside its runtime envelope token.
pub(crate) const TURN_RESUME_TOKEN: &str = "turn-resume:";

pub(super) fn resumes_interrupted_turn(record: &UserSendRecord) -> bool {
    record
        .client_token
        .as_deref()
        .and_then(|token| token.strip_prefix("runtime-envelope:"))
        .is_some_and(|token| token.starts_with(TURN_RESUME_TOKEN))
}

/// While recovery owns the runtime only its continuation may go: held sends follow the turn it resumes.
/// A limited peer's message that has to wait never holds up the owner's next one.
/// Owner messages batch with each other and may pass an older agent envelope at most once; once an
/// owner batch admitted after an envelope has been submitted (`envelope_priority_through`), the older
/// envelope batch goes next so a steady owner stream cannot starve envelopes.
pub(super) fn next_queued(
    records: Vec<UserSendRecord>,
    recovering: bool,
    limited_peers_wait: bool,
    completion_snapshot: Option<(u64, bool, bool)>,
    skip_owners_this_drain: bool,
    envelope_priority_through: Option<u64>,
) -> Option<UserSendRecord> {
    let mut eligible = records
        .into_iter()
        .filter(|record| !record.held_after_stop)
        .filter(|record| !limited_peers_wait || !limited_peer::waits(record))
        .filter(|record| !recovering || resumes_interrupted_turn(record))
        .filter(|record| {
            completion_snapshot.is_none_or(|(through, _, _)| record.acceptance_sequence <= through)
        })
        .collect::<Vec<_>>();
    if recovering {
        return eligible.into_iter().next();
    }
    let skip_owners = skip_owners_this_drain
        || completion_snapshot.is_some_and(|(_, owners_done, _)| owners_done);
    let skip_envelopes = completion_snapshot.is_some_and(|(_, _, envelopes_done)| envelopes_done);
    if let Some(record) = eligible.iter().find(|record| {
        record.released_agent_stop()
            && if record.is_person_message() {
                !skip_owners
            } else {
                !skip_envelopes
            }
    }) {
        return Some(record.clone());
    }
    if !skip_envelopes {
        if let Some(ceiling) = envelope_priority_through {
            if let Some(pos) = eligible.iter().position(|record| {
                !record.is_person_message() && record.acceptance_sequence <= ceiling
            }) {
                return Some(eligible.remove(pos));
            }
        }
    }
    if !skip_owners {
        if let Some(pos) = eligible.iter().position(UserSendRecord::is_person_message) {
            return Some(eligible.remove(pos));
        }
    }
    if !skip_envelopes {
        return eligible
            .into_iter()
            .find(|record| !record.is_person_message());
    }
    None
}

pub(super) fn update_envelope_priority(
    session: &Session,
    epoch: u64,
    submitted_person: bool,
    batch_max_seq: u64,
    envelope_priority_through: Option<u64>,
    limited_peers_wait: bool,
    remaining: &[UserSendRecord],
) {
    if submitted_person {
        if let Some(passed_ceiling) = remaining
            .iter()
            .filter(|item| {
                !item.held_after_stop
                    && !item.is_person_message()
                    && item.acceptance_sequence < batch_max_seq
                    && (!limited_peers_wait || !limited_peer::waits(item))
            })
            .map(|item| item.acceptance_sequence)
            .max()
        {
            session
                .state
                .lock()
                .tool_boundary
                .note_passed_envelopes(epoch, passed_ceiling);
        }
    } else if let Some(ceiling) = envelope_priority_through {
        let still_due = remaining.iter().any(|item| {
            !item.held_after_stop
                && !item.is_person_message()
                && item.acceptance_sequence <= ceiling
                && (!limited_peers_wait || !limited_peer::waits(item))
        });
        if !still_due {
            session
                .state
                .lock()
                .tool_boundary
                .clear_envelope_priority(epoch);
        }
    }
}
