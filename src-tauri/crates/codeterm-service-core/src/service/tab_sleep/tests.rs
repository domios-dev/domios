use std::sync::Arc;

use codeterm_types::pty::{AgentLiveState, BootStage, PendingPrompt, TimelineState};

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{
    AgentRole, SleepReason, SurfaceBacking, TabBacking, TabType, TaskBinding,
};
use crate::service::lazy_restore::test_boundary::Boundary;
use crate::service::test_fixture::ServiceFixture;

fn idle_worker_fixture() -> (ServiceFixture, String) {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = false;
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("own-session".into());
    tab.session_binding_nonce = Some("own-nonce".into());
    tab.reported_session_binding_nonce = Some("own-nonce".into());
    tab.cwd = Some("/repo/lane".into());
    tab.team_id = Some("team-1".into());
    tab.role = Some(AgentRole::Worker);
    tab.task_binding = Some(TaskBinding {
        plan_id: Some("pl_1".into()),
        task_id: Some("task_1".into()),
        attempt_id: Some("att_1".into()),
        spawn_handle: None,
        bound_at: 100,
    });
    tab.pty_id = Some("pty-live-1".into());
    tab.boot_stage = Some(BootStage::AgentReady);
    tab.agent_booting = false;
    tab.frozen = false;
    (ServiceFixture::new(mux), id)
}

#[test]
fn sleep_tab_freezes_idle_pty_agent_preserves_identity_and_wakes_same_session() {
    let (fixture, id) = idle_worker_fixture();

    let outcome = fixture.service.sleep_tab(&id).unwrap();
    assert_eq!(outcome.tab_id, id);
    assert!(outcome.frozen);
    assert!(outcome.slept_at_ms > 0);
    assert_eq!(outcome.session_id.as_deref(), Some("own-session"));

    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        assert!(tab.frozen);
        assert!(tab.restored_from_snapshot);
        assert_eq!(tab.slept_at_ms, Some(outcome.slept_at_ms));
        assert_eq!(tab.sleep_reason, Some(SleepReason::Idle));
        assert!(tab.pty_id.is_none());
        assert_eq!(tab.boot_stage, Some(BootStage::PtyStarting));
        assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
        assert_eq!(tab.session_binding_nonce.as_deref(), Some("own-nonce"));
        assert_eq!(tab.cwd.as_deref(), Some("/repo/lane"));
        assert_eq!(tab.team_id.as_deref(), Some("team-1"));
        assert_eq!(tab.role, Some(AgentRole::Worker));
        assert_eq!(
            tab.task_binding
                .as_ref()
                .and_then(|binding| binding.task_id.as_deref()),
            Some("task_1")
        );
        assert!(!codeterm_pty::dispatch::asleep_projection(tab).is_null());
    }

    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::AlreadyAsleep(_))
    ));

    let _boundary = Boundary::install(&id, Arc::new(|| Ok(())));
    fixture.service.wake_tab_on_open(&id).unwrap();
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(!tab.frozen);
    assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
    assert_eq!(tab.session_binding_nonce.as_deref(), Some("own-nonce"));
    assert_eq!(tab.team_id.as_deref(), Some("team-1"));
}

#[test]
fn sleep_tab_refuses_protected_and_general_agent_tabs() {
    let (fixture, id) = idle_worker_fixture();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .protected = true;
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Protected(_))
    ));
    assert!(!fixture.service.mux.read().get_tab(&id).unwrap().frozen);

    let (fixture, id) = idle_worker_fixture();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .role_profile = Some(builtins::GENERAL_AGENT.into());
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Protected(_))
    ));
    assert!(!fixture.service.mux.read().get_tab(&id).unwrap().frozen);
}

#[test]
fn sleep_tab_refuses_non_agent_utility_choice_and_surface_tabs() {
    let (mut mux, id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.agent_type = None;
        tab.backing = TabBacking::Pty;
    }
    let fixture = ServiceFixture::new(mux);
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::NotAgent(_))
    ));

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .backing = TabBacking::Surface(SurfaceBacking {
        plugin_id: "browser".into(),
        surface_id: "view".into(),
        instance_id: "inst-1".into(),
        owner_label: false,
        resume_url: None,
        resume_profile: None,
    });
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::NotAgent(_))
    ));

    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.backing = TabBacking::Pty;
        tab.agent_type = Some("fixture".into());
        tab.tab_type = TabType::Choice;
    }
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::NotAgent(_))
    ));
}

#[test]
fn sleep_tab_refuses_busy_booting_prompting_failed_and_missing_tabs() {
    let (fixture, id) = idle_worker_fixture();

    assert!(matches!(
        fixture.service.sleep_tab("missing-tab"),
        Err(TabSleepError::NotFound(_))
    ));

    // Busy via live agent_state
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_state = Some(AgentLiveState {
        state: TimelineState::Working,
        subtype: None,
        status_line: None,
        phase: None,
        elapsed_ms: None,
        last_turn_summary: None,
        question: None,
    });
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Busy(_))
    ));

    // Busy via agent_tracker
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_state = None;
    fixture
        .service
        .agent_tracker
        .lock()
        .set_working("pty-live-1");
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Busy(_))
    ));
    fixture.service.agent_tracker.lock().set_idle("pty-live-1");

    // Booting
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_booting = true;
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Busy(_))
    ));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_booting = false;

    // Pending prompt
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .pending_prompt = Some(PendingPrompt {
        request_id: None,
        question: "Continue?".into(),
        options: Vec::new(),
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    });
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Busy(_))
    ));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .pending_prompt = None;

    // Active runtime turn
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_runtime_state = Some(serde_json::json!({
        "state": "loaded",
        "active_turn_started_at_ms": 12345
    }));
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Busy(_))
    ));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_runtime_state = None;

    // Failed launch
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .boot_stage = Some(BootStage::SpawnFailed);
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Conflict(_))
    ));
}

#[test]
fn sleep_tab_refuses_concurrent_lifecycle_transition() {
    let (fixture, id) = idle_worker_fixture();
    let claim = sleep_transition::claim(fixture.service.ext::<RestartTracker>(), &id).unwrap();
    assert!(matches!(
        fixture.service.sleep_tab(&id),
        Err(TabSleepError::Conflict(_))
    ));
    claim.finish(Ok(()));
}

#[tokio::test(flavor = "current_thread")]
async fn sleep_tab_async_freezes_chatbackend_tab_and_preserves_session() {
    let (mut mux, id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.agent_type = Some("runtime-provider".into());
        tab.agent_session_id = Some("thread-42".into());
        tab.session_binding_nonce = Some("nonce-42".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "runtime-provider".into(),
            session_id: "thread-42".into(),
        };
        tab.boot_stage = Some(BootStage::AgentReady);
        tab.agent_runtime_state = Some(serde_json::json!({ "state": "loaded" }));
    }
    let fixture = ServiceFixture::new(mux);

    let outcome = fixture.service.sleep_tab_async(&id).await.unwrap();
    assert!(outcome.frozen);
    assert_eq!(outcome.session_id.as_deref(), Some("thread-42"));

    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert!(tab.frozen);
    assert!(tab.restored_from_snapshot);
    assert_eq!(tab.boot_stage, Some(BootStage::AgentLaunching));
    assert!(tab.agent_runtime_state.is_none());
    assert_eq!(tab.agent_session_id.as_deref(), Some("thread-42"));
    assert_eq!(
        tab.backing,
        TabBacking::ChatBackend {
            plugin_id: "runtime-provider".into(),
            session_id: "thread-42".into(),
        }
    );
}
