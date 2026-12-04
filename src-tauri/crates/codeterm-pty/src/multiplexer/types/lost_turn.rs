use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A turn that was in flight when its provider died. Clients decide from the transcript whether
/// it was answered; nothing replays the message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LostTurn {
    pub id: String,
    pub session_id: String,
    pub at_ms: u64,
}

impl LostTurn {
    /// `in_flight_session` is the dead provider's session only while it was mid-turn.
    pub fn at_provider_death(in_flight_session: Option<&str>, at_ms: u64) -> Option<Self> {
        in_flight_session.map(|session| Self {
            id: format!("{session}:{at_ms}"),
            session_id: session.to_string(),
            at_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_turn_in_flight_leaves_a_mark() {
        assert_eq!(LostTurn::at_provider_death(None, 7), None);
        let lost = LostTurn::at_provider_death(Some("own"), 7).expect("mid-turn death");
        assert_eq!((lost.session_id.as_str(), lost.at_ms), ("own", 7));
        assert_ne!(
            Some(lost),
            LostTurn::at_provider_death(Some("own"), 8),
            "a later death is a new card"
        );
    }
}
