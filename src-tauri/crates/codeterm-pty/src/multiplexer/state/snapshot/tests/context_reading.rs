use super::*;
use crate::multiplexer::types::TabBacking;
use codeterm_types::agent::context::TurnContext;

fn reading() -> TurnContext {
    TurnContext {
        used_tokens: 113_663,
        window_tokens: 1_000_000,
        compaction_threshold_tokens: Some(367_000),
        cost_usd: None,
        tokens_per_sec: None,
        source: "agent-runtime".into(),
        observation: None,
    }
}

#[test]
fn idle_context_restores_as_last_known_with_its_original_time_and_no_runtime() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("thread".into());
    tab.agent_session_model = Some("model".into());
    tab.cwd = Some(r"\\?\C:\repo".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "thread".into(),
    };
    assert!(tab.record_context_reading(reading(), 1234));
    assert!(!tab.record_context_reading(reading(), 2345));
    let persisted = serde_json::to_value(mux.to_session_snapshot()).unwrap();
    let snapshot = serde_json::from_value(persisted).unwrap();
    let restored = MultiplexerState::from_session_snapshot(&snapshot);
    let tab = restored.get_tab(&id).unwrap();
    let context = tab.context.as_ref().unwrap();
    assert_eq!(context.used_tokens, 113_663);
    assert_eq!(context.window_tokens, 1_000_000);
    assert_eq!(context.compaction_threshold_tokens, Some(367_000));
    let observation = context.observation.as_ref().unwrap();
    assert_eq!(observation.captured_at_ms, 1234);
    assert!(observation.last_known);
    assert_eq!(observation.cwd.as_deref(), Some(r"C:\repo"));
    assert_eq!(tab.cwd.as_deref(), Some(r"C:\repo"));
    assert!(tab.pty_id.is_none());
    assert!(tab.fresh_context_reading().is_none());
    let again = MultiplexerState::from_session_snapshot(&restored.to_session_snapshot());
    assert_eq!(again.get_tab(&id).unwrap().context, tab.context);
}

#[test]
fn saved_context_rejects_changed_identity_and_a_context_reset() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("thread".into());
    tab.agent_session_model = Some("model".into());
    tab.record_context_reading(reading(), 1234);
    let saved = tab.saved_context_reading().unwrap();
    for changed in 0..6 {
        let mut target = tab.clone();
        match changed {
            0 => target.agent_type = Some("other".into()),
            1 => target.agent_session_id = Some("other".into()),
            2 => target.agent_session_model = Some("other".into()),
            3 => target.restorable_launch.account_id = Some("other".into()),
            4 => target.restorable_launch.account_namespace = Some("other".into()),
            _ => target.cwd = Some("other".into()),
        }
        target.restore_context_reading(Some(saved.clone()));
        assert!(target.context.is_none(), "identity field {changed}");
    }
    tab.archive_empty_context_epoch("fixture", "thread");
    assert!(tab.context.is_none());
    assert!(tab.saved_context_reading().is_none());
}
