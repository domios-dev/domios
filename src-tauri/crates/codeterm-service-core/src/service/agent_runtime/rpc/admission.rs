//! Turn-request admission: when a prompt the host sent counts as written.
//!
//! A transport that hands a request off before it can prove admission (HTTP) sits in `HandedOff`
//! until the first proof arrives: its own write receipt or HTTP 2xx, or an exact own-session echo
//! of the prompt. Whichever comes first wins; later results are no-ops.

use super::super::model::RuntimeFailure;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq)]
pub(in crate::service::agent_runtime) enum Admission {
    Pending,
    HandedOff,
    Written,
    Failed(RuntimeFailure),
}

#[derive(Clone, Debug, PartialEq)]
pub(in crate::service::agent_runtime) enum AdmissionInput {
    HandOff,
    Receipt,
    OwnEcho,
    Failed(RuntimeFailure),
}

/// The next admission state, or `None` when the input changes nothing.
pub(in crate::service::agent_runtime) fn admit(
    current: &Admission,
    input: AdmissionInput,
) -> Option<Admission> {
    match (current, input) {
        (Admission::Written, _) => None,
        (Admission::Pending, AdmissionInput::HandOff) => Some(Admission::HandedOff),
        (_, AdmissionInput::HandOff) => None,
        // An echo is evidence only for a request that actually left the host.
        (Admission::Pending, AdmissionInput::OwnEcho) => None,
        // Late proof upgrades an earlier failure: a written prompt is never claimed unsent.
        (_, AdmissionInput::Receipt | AdmissionInput::OwnEcho) => Some(Admission::Written),
        (Admission::Failed(_), AdmissionInput::Failed(_)) => None,
        (_, AdmissionInput::Failed(reason)) => Some(Admission::Failed(reason)),
    }
}

const WARM_ADMISSION_BOUND: Duration = Duration::from_secs(15);
/// The first prompt of a launch may wait on the runtime's own first-session setup
/// (catalogue fetch, provider install, first network call) before it answers or echoes.
pub(in crate::service::agent_runtime) const COLD_ADMISSION_BOUND: Duration =
    Duration::from_secs(90);

/// How long a turn request may stay without a response and without an echo. A failure bound only.
pub(in crate::service::agent_runtime) fn admission_bound(warm: bool) -> Duration {
    if warm {
        WARM_ADMISSION_BOUND
    } else {
        COLD_ADMISSION_BOUND
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::service::agent_runtime) enum ColdStartNotice {
    Show,
    Clear,
    Keep,
}

/// The cold-start notice shows while the launch's first prompt is handed off without evidence.
pub(in crate::service::agent_runtime) fn cold_start_notice(
    admission: &Admission,
    warm: bool,
    shown: bool,
) -> ColdStartNotice {
    match (admission, shown) {
        (Admission::HandedOff, false) if !warm => ColdStartNotice::Show,
        (Admission::HandedOff | Admission::Pending, _) => ColdStartNotice::Keep,
        (_, true) => ColdStartNotice::Clear,
        (_, false) => ColdStartNotice::Keep,
    }
}

#[cfg(test)]
mod tests;
