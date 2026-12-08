impl super::Tab {
    pub fn record_activity(&mut self) {
        self.last_active_at_ms = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .min(u64::MAX as u128) as u64,
        );
    }

    /// Store a live agent state. Only a durable change is activity, so a ticking
    /// working status line neither moves the activity clock nor dirties the desk.
    pub fn store_agent_state(&mut self, next: codeterm_types::pty::AgentLiveState) {
        if self.agent_state.as_ref().map(|state| state.durable()) != Some(next.durable()) {
            self.record_activity();
        }
        self.agent_state = Some(next);
    }
}

#[cfg(test)]
mod tests {
    use crate::multiplexer::state::MultiplexerState;

    #[test]
    fn activation_records_activity_under_the_existing_mutation() {
        let (mut mux, tab_id) = MultiplexerState::new();
        let workspace = mux.list_workspaces()[0].id.clone();
        mux.get_tab_mut(&tab_id).unwrap().last_active_at_ms = None;
        mux.set_active_tab(&workspace, &tab_id).unwrap();
        assert!(mux.get_tab(&tab_id).unwrap().last_active_at_ms.is_some());
        let tab = mux.get_tab(&tab_id).unwrap();
        assert_eq!(tab.last_opened_at_ms, tab.last_active_at_ms);
    }

    #[test]
    fn working_ticker_is_not_activity_or_desk_state() {
        use codeterm_types::pty::{AgentLiveState, TabVerdict, TimelineState};

        let working = |line: &str, elapsed: u64| AgentLiveState {
            status_line: Some(line.into()),
            phase: Some("thinking".into()),
            elapsed_ms: Some(elapsed),
            ..TabVerdict {
                state: TimelineState::Working,
                subtype: None,
            }
            .into()
        };
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.store_agent_state(working("Working 1s", 1_000));
        tab.last_active_at_ms = Some(7);
        let desk_before = mux.to_session_snapshot();

        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.store_agent_state(working("Working 2s", 2_000));
        assert_eq!(tab.last_active_at_ms, Some(7));
        assert_eq!(tab.agent_state.as_ref().unwrap().elapsed_ms, Some(2_000));
        assert_eq!(
            serde_json::to_value(mux.to_session_snapshot().workspaces).unwrap(),
            serde_json::to_value(desk_before.workspaces).unwrap()
        );

        let mut idle: AgentLiveState = TabVerdict {
            state: TimelineState::Idle,
            subtype: None,
        }
        .into();
        idle.elapsed_ms = Some(2_000);
        idle.phase = Some("interrupted".into());
        idle.status_line = Some("Interrupted by user".into());
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.store_agent_state(idle.clone());
        assert_ne!(tab.last_active_at_ms, Some(7));
        assert_eq!(idle.durable(), idle);
    }

    #[test]
    fn activity_does_not_change_the_last_opened_clock() {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.last_opened_at_ms = Some(7);
        tab.record_activity();
        assert_eq!(tab.last_opened_at_ms, Some(7));
    }
}
