use super::{RuntimeFailure, RuntimeFailureCode, MAX_RUNTIME_BATCH};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeStreamWindow {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frame_sequences: Vec<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub turn_requests: Vec<RuntimeTurnRequestWitness>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeTurnRequestWitness {
    pub send_id: String,
    pub turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub written: bool,
    /// The request left the host but its admission is unproven: only an exact own-message echo
    /// may count as evidence for it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub handed_off: bool,
    /// This joined prompt replaced the running one before any frame after this sequence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub accepted_after_sequence: Option<u64>,
}
/// The meaning of the reply to a submit that joined a running turn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeMidTurnReply {
    /// The agent took the input in: the reply is the delivery evidence.
    #[default]
    Delivered,
    /// The agent queued the input: the reply proves the write, later send evidence the delivery.
    Queued,
    /// The input is a prompt that replaces the running one: the last such reply ends the turn,
    /// and none of them alone proves the input was read.
    Turn,
}

impl RuntimeMidTurnReply {
    pub fn is_delivered(&self) -> bool {
        *self == Self::Delivered
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

pub(super) fn validate(
    window: Option<&RuntimeStreamWindow>,
    identifier: impl Fn(&str) -> bool,
) -> Result<(), RuntimeFailure> {
    let Some(window) = window else {
        return Ok(());
    };
    let mut sends = std::collections::HashSet::new();
    if window.frame_sequences.len() > MAX_RUNTIME_BATCH
        || window.turn_requests.len() > 32
        || window
            .frame_sequences
            .iter()
            .any(|sequence| *sequence == 0 || *sequence > 9_007_199_254_740_991)
        || window
            .frame_sequences
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
        || window.turn_requests.iter().any(|request| {
            !identifier(&request.send_id)
                || !identifier(&request.turn_id)
                || !sends.insert(&request.send_id)
                || request
                    .after_sequence
                    .is_some_and(|sequence| sequence > 9_007_199_254_740_991)
                || request
                    .accepted_after_sequence
                    .is_some_and(|sequence| sequence > 9_007_199_254_740_991)
                || (request.written || request.handed_off) && request.after_sequence.is_none()
        })
    {
        return Err(RuntimeFailure::new(
            RuntimeFailureCode::InvalidSchema,
            "Invalid runtime stream window",
        ));
    }
    Ok(())
}
