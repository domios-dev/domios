//! Marks a turn lost to provider death so the conversation can say it went unanswered.

use crate::multiplexer::types::{LostTurn, Tab};

use super::ServiceContext;

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

/// Call before the exit clears the tab's identity; an idle tab keeps its earlier mark.
pub(crate) fn note_provider_exit(tab: &mut Tab) {
    let session = super::turn_resume::working_session(tab);
    if let Some(lost) = LostTurn::at_provider_death(session, now_ms()) {
        tab.lost_turn = Some(lost);
    }
}

impl ServiceContext {
    /// A structured runtime that died with an active turn.
    pub(crate) fn record_lost_runtime_turn(&self, tab_id: &str, session_id: &str) {
        if crate::crash::shutdown::is_shutting_down() {
            return;
        }
        if let Some(tab) = self
            .mux
            .write()
            .get_tab_mut(tab_id)
            .filter(|tab| tab.agent_session_id.as_deref() == Some(session_id))
        {
            tab.lost_turn = LostTurn::at_provider_death(Some(session_id), now_ms());
        }
    }
}
