use std::collections::{HashSet, VecDeque};

#[derive(Default)]
pub(super) struct Completions {
    sequence: u64,
    turns: VecDeque<(String, String)>,
    natural_turns: VecDeque<(String, String)>,
    applied_turns: VecDeque<(String, String)>,
    transcript_turns: Option<(String, HashSet<String>)>,
}
impl Completions {
    pub fn track_transcript_thread(&mut self, thread: &str) {
        self.transcript_turns = Some((thread.into(), HashSet::new()));
    }

    pub fn transcript_count(&self, thread: &str) -> Option<usize> {
        let (tracked, turns) = self.transcript_turns.as_ref()?;
        (tracked == thread).then_some(turns.len())
    }
    pub fn contains(&self, thread: &str, turn: &str) -> bool {
        self.turns
            .iter()
            .any(|(known_thread, known_turn)| known_thread == thread && known_turn == turn)
    }
    pub fn contains_natural(&self, thread: &str, turn: &str) -> bool {
        self.natural_turns
            .iter()
            .any(|(known_thread, known_turn)| known_thread == thread && known_turn == turn)
    }
    pub fn has_thread(&self, thread: &str) -> bool {
        self.turns
            .iter()
            .any(|(known_thread, _)| known_thread == thread)
            || self.transcript_count(thread).is_some_and(|count| count > 0)
    }
    pub fn latest_is(&self, thread: &str, turn: &str) -> bool {
        self.turns
            .back()
            .is_some_and(|(known_thread, known_turn)| known_thread == thread && known_turn == turn)
    }
    pub fn sequence(&self) -> u64 {
        self.sequence
    }
    /// Several observers report one turn end; only the first of them advances the sequence.
    /// Generic completion stays separate from verified natural completion (`record_with_detail(..., true)`).
    pub fn record(&mut self, thread: &str, turn: &str) {
        self.record_with_detail(thread, turn, false);
    }
    pub fn record_with_detail(&mut self, thread: &str, turn: &str, natural: bool) {
        if let Some((tracked, turns)) = &mut self.transcript_turns {
            if tracked == thread && turns.len() < 128 {
                turns.insert(turn.into());
            }
        }
        if natural && !self.contains_natural(thread, turn) {
            self.natural_turns.push_back((thread.into(), turn.into()));
            if self.natural_turns.len() > 128 {
                self.natural_turns.pop_front();
            }
        }
        if self.contains(thread, turn) {
            return;
        }
        self.sequence = self.sequence.saturating_add(1);
        self.turns.push_back((thread.into(), turn.into()));
        if self.turns.len() > 128 {
            self.turns.pop_front();
        }
    }
    /// Claims the single live `apply()` completion for `(thread, turn)` under one guard,
    /// independent of earlier `record_completed_turn` observations in `controls::observe_event`.
    pub fn claim_applied_completion(&mut self, thread: &str, turn: &str, natural: bool) -> bool {
        self.record_with_detail(thread, turn, natural);
        if self
            .applied_turns
            .iter()
            .any(|(known_thread, known_turn)| known_thread == thread && known_turn == turn)
        {
            return false;
        }
        self.applied_turns.push_back((thread.into(), turn.into()));
        if self.applied_turns.len() > 128 {
            self.applied_turns.pop_front();
        }
        true
    }
    pub fn permits_receipt(
        &self,
        thread: &str,
        turn: &str,
        current: Option<&str>,
        submitted: Option<&str>,
        before: u64,
    ) -> bool {
        if self
            .turns
            .iter()
            .any(|(known_thread, known_turn)| known_thread == thread && known_turn == turn)
        {
            return false;
        }
        match current {
            Some(current) => current == turn || Some(current) == submitted,
            None => self.sequence == before,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn completed_or_newer_goal_turn_cannot_be_resurrected_by_a_late_receipt() {
        let mut completions = Completions::default();
        assert!(completions.permits_receipt("thread", "new", None, None, 0));
        completions.record("thread", "old");
        assert!(!completions.permits_receipt("thread", "old", None, None, 0));
        assert!(!completions.permits_receipt("thread", "old", Some("goal-next"), None, 0));
        assert!(completions.permits_receipt("thread", "goal-next", Some("goal-next"), None, 0));
    }
    #[test]
    fn a_repeated_report_of_one_turn_end_does_not_block_the_next_receipt() {
        let mut completions = Completions::default();
        completions.record("thread", "old");
        let before = completions.sequence();
        assert!(completions.claim_applied_completion("thread", "old", true));
        assert!(!completions.claim_applied_completion("thread", "old", true));
        assert!(completions.permits_receipt("thread", "new", None, None, before));
        assert!(completions.claim_applied_completion("thread", "other", false));
        assert!(!completions.claim_applied_completion("thread", "other", true));
        assert!(!completions.permits_receipt("thread", "new", None, None, before));
    }
    #[test]
    fn bounded_completion_history_retains_the_receipt_barrier_after_eviction() {
        let mut completions = Completions::default();
        for number in 0..200 {
            completions.record("thread", &number.to_string());
        }
        assert_eq!(completions.turns.len(), 128);
        assert!(!completions.permits_receipt("thread", "0", None, None, 0));
        assert!(completions.permits_receipt("thread", "fresh", None, None, completions.sequence()));
    }
}
