use super::*;
use codeterm_types::agent::chat_types::ChatMsg;
use codeterm_types::pty::TimelineState;

fn turn(id: Option<&str>, state: RuntimeTurnState) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: "thread".into(),
        turn_id: id.map(str::to_string),
        parent_thread_id: None,
        state,
        detail: None,
        status_line: Some("opaque command".into()),
        started_at: None,
        completed_at: None,
    }
}

fn command(status: &str) -> AgentRuntimeEvent {
    AgentRuntimeEvent::ChatItem {
        thread_id: "thread".into(),
        item: ChatMsg {
            id: "command".into(),
            kind: "tool_call".into(),
            tool_flow_id: Some("first".into()),
            tool_status: Some(status.into()),
            ..Default::default()
        },
    }
}

async fn publish(scene: &fixtures::Scene, events: Vec<AgentRuntimeEvent>, at: u64) {
    let epoch = scene.session.context.lock().epoch;
    publish_events(&scene.fixture.service, &scene.session, epoch, events, at)
        .await
        .unwrap();
}

fn assert_idle(scene: &fixtures::Scene) {
    assert!(scene.session.state.lock().active_turn_flow_id.is_none());
    assert!(scene.session.context.lock().active_turn_id.is_none());
    assert!(scene.session.context.lock().active_turns.is_empty());
    assert!(scene
        .session
        .state
        .lock()
        .active_turn_started_at_ms
        .is_none());
    let tab = scene.session.context.lock().tab_id.clone();
    let mux = scene.fixture.service.mux.read();
    let target = mux.get_tab(&tab).unwrap();
    let live = target.agent_state.as_ref().unwrap();
    assert_eq!(live.state, TimelineState::Idle);
    assert!(live.status_line.is_none());
    assert!(target.agent_runtime_state.as_ref().unwrap()["active_turn_started_at_ms"].is_null());
    assert!(target.agent_runtime_state.as_ref().unwrap()["active_turn_flow_id"].is_null());
}

#[tokio::test]
async fn runtime_turn_start_and_completion_publish_tab_status() {
    use crate::agent::status::TabStatus;
    use crate::multiplexer::types::TabBacking;

    let scene = fixtures::scene();
    let tab_id = scene.session.context.lock().tab_id.clone();
    scene
        .fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .backing = TabBacking::ChatBackend {
        plugin_id: scene.session.provider.clone(),
        session_id: "thread".into(),
    };
    let (status_tx, mut status_rx) = tokio::sync::mpsc::unbounded_channel();
    let watched_tab = tab_id.clone();
    scene
        .fixture
        .ui
        .listen("tab-status-changed", move |payload| {
            if payload["tab_id"] == watched_tab {
                let _ = status_tx.send(payload["status"].clone());
            }
        });
    for (state, expected, at) in [
        (RuntimeTurnState::Working, TabStatus::Working, 10),
        (RuntimeTurnState::Idle, TabStatus::Idle, 20),
    ] {
        publish(&scene, vec![turn(Some("first"), state)], at).await;
        let svc = &scene.fixture.service;
        let snapshot = svc.snapshot_with_reconciled_status();
        assert_eq!(snapshot.tab_statuses.get(&tab_id), Some(&expected));
        let published = tokio::time::timeout(std::time::Duration::from_secs(2), status_rx.recv())
            .await
            .expect("tab status is published")
            .expect("tab status listener stays connected");
        assert_eq!(published, format!("{expected:?}"));
        let mux = svc.mux.read();
        let expected_flow = if expected == TabStatus::Working {
            Some("first")
        } else {
            None
        };
        assert_eq!(
            mux.get_tab(&tab_id)
                .unwrap()
                .agent_runtime_state
                .as_ref()
                .unwrap()["active_turn_flow_id"]
                .as_str(),
            expected_flow
        );
        assert_eq!(
            svc.resolved_tab_status(mux.get_tab(&tab_id).unwrap()),
            Some(expected)
        );
    }
}

#[tokio::test]
async fn begin_turn_to_settle_publishes_positive_last_turn_duration_ms() {
    let scene = fixtures::scene();
    let tab_id = scene.session.context.lock().tab_id.clone();
    scene.session.state.lock().working(false, 1_000, None);
    assert_eq!(
        scene.session.state.lock().active_turn_started_at_ms,
        Some(1_000)
    );
    publish(
        &scene,
        vec![turn(Some("first"), RuntimeTurnState::Working)],
        1_050,
    )
    .await;
    assert_eq!(
        scene.session.state.lock().active_turn_started_at_ms,
        Some(1_000),
        "Working must keep the begin_turn wall stamp"
    );
    publish(
        &scene,
        vec![turn(Some("first"), RuntimeTurnState::Idle)],
        1_800,
    )
    .await;
    assert_idle(&scene);
    assert_eq!(scene.session.state.lock().last_turn_duration_ms, Some(800));
    let mux = scene.fixture.service.mux.read();
    let published = mux
        .get_tab(&tab_id)
        .unwrap()
        .agent_runtime_state
        .as_ref()
        .unwrap();
    assert_eq!(published["last_turn_duration_ms"], 800);
    assert!(published["active_turn_started_at_ms"].is_null());
}

#[tokio::test]
async fn command_completion_after_a_new_turn_cannot_resurrect_the_previous_turn() {
    let scene = fixtures::scene();
    publish(
        &scene,
        vec![
            turn(Some("first"), RuntimeTurnState::Working),
            command("running"),
        ],
        10,
    )
    .await;
    publish(
        &scene,
        vec![turn(Some("first"), RuntimeTurnState::Idle)],
        20,
    )
    .await;
    publish(
        &scene,
        vec![turn(Some("next"), RuntimeTurnState::Working)],
        30,
    )
    .await;
    publish(
        &scene,
        vec![
            command("completed"),
            turn(Some("first"), RuntimeTurnState::Working),
        ],
        40,
    )
    .await;
    assert_eq!(
        scene.session.context.lock().active_turn_id.as_deref(),
        Some("next")
    );
    assert_eq!(
        scene.session.state.lock().active_turn_started_at_ms,
        Some(30)
    );
    publish(&scene, vec![turn(Some("next"), RuntimeTurnState::Idle)], 50).await;
    assert_idle(&scene);
    let row = scene.session.cache.lock().snapshot().pop().unwrap();
    assert_eq!(row.tool_status.as_deref(), Some("completed"));
}

#[tokio::test]
async fn a_later_turn_settles_after_a_lost_completion_and_late_command_update() {
    let scene = fixtures::scene();
    publish(
        &scene,
        vec![
            turn(Some("first"), RuntimeTurnState::Working),
            command("running"),
        ],
        10,
    )
    .await;
    publish(
        &scene,
        vec![turn(Some("next"), RuntimeTurnState::Working)],
        20,
    )
    .await;
    publish(
        &scene,
        vec![turn(Some("first"), RuntimeTurnState::Working)],
        30,
    )
    .await;
    publish(&scene, vec![turn(Some("next"), RuntimeTurnState::Idle)], 40).await;
    assert_idle(&scene);
    assert!(scene.session.completions.lock().contains("thread", "first"));
    let row = scene.session.cache.lock().snapshot().pop().unwrap();
    assert_eq!(row.tool_status.as_deref(), Some("abandoned"));
}

#[tokio::test]
async fn status_without_a_turn_preserves_live_identity_and_cannot_restart_idle() {
    let scene = fixtures::scene();
    publish(
        &scene,
        vec![turn(Some("first"), RuntimeTurnState::Working)],
        10,
    )
    .await;
    publish(&scene, vec![turn(None, RuntimeTurnState::Working)], 20).await;
    assert_eq!(
        scene.session.context.lock().active_turn_id.as_deref(),
        Some("first")
    );
    assert_eq!(
        scene.session.state.lock().active_turn_started_at_ms,
        Some(10)
    );
    publish(&scene, vec![turn(None, RuntimeTurnState::Idle)], 30).await;
    publish(
        &scene,
        vec![
            turn(None, RuntimeTurnState::Working),
            turn(Some("first"), RuntimeTurnState::Working),
        ],
        40,
    )
    .await;
    assert_idle(&scene);
}

#[tokio::test]
async fn terminal_turn_outcomes_settle_the_transcript_live_row() {
    use crate::service::agent_runtime::transport::host_read;
    use codeterm_types::host_transcript::{HostTranscriptCut, HostTranscriptRead};

    for detail in [
        None,
        Some(RuntimeTurnDetail::Interrupted),
        Some(RuntimeTurnDetail::Failed),
    ] {
        let scene = fixtures::scene();
        let _registered = engine::test_support::register_session(scene.session.clone());
        let tab = scene.session.context.lock().tab_id.clone();
        let HostTranscriptRead::Page { page: initial } =
            host_read(&scene.fixture.service, &tab, None).unwrap()
        else {
            panic!("the attached reader must receive its initial page")
        };
        assert!(initial.rows.is_empty());
        publish(
            &scene,
            vec![
                turn(Some("first"), RuntimeTurnState::Working),
                command("running"),
            ],
            10,
        )
        .await;
        let HostTranscriptRead::Page { page: running } =
            host_read(&scene.fixture.service, &tab, None).unwrap()
        else {
            panic!("the running command must be readable")
        };
        assert_eq!(running.epoch, initial.epoch);
        assert_eq!(running.rows.len(), 1);
        assert_eq!(running.rows[0].id, "command");
        assert_eq!(running.rows[0].tool_status.as_deref(), Some("running"));
        let running_cut = HostTranscriptCut {
            epoch: running.epoch.clone(),
            revision: running.revision,
        };
        let mut completed = turn(Some("first"), RuntimeTurnState::Idle);
        if let AgentRuntimeEvent::TurnState {
            detail: outcome, ..
        } = &mut completed
        {
            *outcome = detail;
        }
        publish(&scene, vec![completed], 20).await;
        assert_idle(&scene);
        let row = scene
            .session
            .cache
            .lock()
            .snapshot()
            .into_iter()
            .find(|row| row.id == "command")
            .unwrap();
        assert_eq!(row.tool_status.as_deref(), Some("interrupted"));
        assert_eq!(row.tool_completed_at_ms, Some(20));
        let changes: Vec<_> = scene
            .fixture
            .ui
            .0
            .lock()
            .iter()
            .filter(|(name, _)| name == &format!("tab-chat-msg-{tab}"))
            .map(|(_, payload)| payload["transcript_change"].clone())
            .collect();
        let running_wire = changes
            .iter()
            .flat_map(|change| change["upserts"].as_array().unwrap())
            .find(|row| row["id"] == "command" && row["toolStatus"] == "running")
            .expect("an attached window receives the running command");
        assert_eq!(
            running_wire,
            &serde_json::to_value(&running.rows[0]).unwrap()
        );
        let settled_changes: Vec<_> = changes
            .into_iter()
            .filter(|change| change["revision"].as_u64().unwrap() > running_cut.revision)
            .collect();
        let settled_rows: Vec<_> = settled_changes
            .iter()
            .flat_map(|change| change["upserts"].as_array().unwrap())
            .filter(|row| row["id"] == "command")
            .collect();
        assert_eq!(
            settled_rows.len(),
            1,
            "each outcome publishes one settlement"
        );
        let settled = settled_rows[0];
        assert_eq!(settled["toolStatus"], "interrupted");
        assert_eq!(settled, &serde_json::to_value(&row).unwrap());
        let HostTranscriptRead::Page { page } =
            host_read(&scene.fixture.service, &tab, None).unwrap()
        else {
            panic!("the settled command must remain readable")
        };
        assert_eq!(page.epoch, initial.epoch);
        let mut expected = vec![row];
        if detail == Some(RuntimeTurnDetail::Interrupted) {
            expected.push(ChatMsg {
                id: "turn-interrupted:first".into(),
                kind: "system".into(),
                seq: 1,
                timestamp: Some(
                    chrono::DateTime::from_timestamp_millis(20)
                        .unwrap()
                        .to_rfc3339(),
                ),
                tool_flow_id: Some("first".into()),
                system_subtype: Some("turn_interrupted".into()),
                ..Default::default()
            });
        } else if detail == Some(RuntimeTurnDetail::Failed) {
            use crate::service::agent_runtime::capacity_retry::{RecoveryLine, StopCause};
            let mut notice = RecoveryLine::Stopped {
                cause: StopCause::Unreported,
            }
            .chat_item("first", 20);
            notice.seq = 1;
            expected.push(notice);
        }
        assert_eq!(page.rows, expected);
        let published: Vec<_> = settled_changes
            .iter()
            .flat_map(|change| change["upserts"].as_array().unwrap().iter().cloned())
            .collect();
        assert_eq!(
            serde_json::to_value(published).unwrap(),
            serde_json::to_value(&expected).unwrap()
        );
        let HostTranscriptRead::Changes {
            epoch,
            revision,
            changes: replay,
        } = host_read(&scene.fixture.service, &tab, Some(&running_cut)).unwrap()
        else {
            panic!("the attached running cut must replay its settlement")
        };
        assert_eq!(epoch, page.epoch);
        assert_eq!(revision, page.revision);
        assert_eq!(
            serde_json::to_value(replay).unwrap(),
            serde_json::to_value(settled_changes).unwrap()
        );
    }
}

#[tokio::test]
async fn replayed_running_items_cannot_reopen_a_completed_command_or_turn() {
    let scene = fixtures::scene();
    publish(
        &scene,
        vec![
            turn(Some("first"), RuntimeTurnState::Working),
            command("completed"),
        ],
        10,
    )
    .await;
    publish(
        &scene,
        vec![turn(Some("first"), RuntimeTurnState::Idle)],
        20,
    )
    .await;
    publish(
        &scene,
        vec![
            command("running"),
            turn(Some("first"), RuntimeTurnState::Working),
        ],
        30,
    )
    .await;
    assert_idle(&scene);
    let row = scene.session.cache.lock().snapshot().pop().unwrap();
    assert_eq!(row.tool_status.as_deref(), Some("completed"));
}

fn tool_row(id: &str, flow: Option<&str>, status: Option<&str>) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "tool_call".into(),
        tool_flow_id: flow.map(str::to_string),
        tool_status: status.map(str::to_string),
        ..Default::default()
    }
}

#[test]
fn settle_filter_settles_ended_and_unscoped_rows_without_touching_other_turns() {
    let unscoped = tool_row("unscoped", None, Some("running"));
    let own = tool_row("own", Some("ended"), Some("running"));
    let other = tool_row("other", Some("live"), Some("running"));
    let completed = tool_row("done", None, Some("completed"));
    let interrupted = tool_row("stopped", Some("ended"), Some("interrupted"));
    let plain = tool_row("plain", None, None);

    assert!(turn_lifecycle::should_settle_tool(
        &unscoped,
        Some("ended"),
        true
    ));
    assert!(turn_lifecycle::should_settle_tool(
        &own,
        Some("ended"),
        true
    ));
    assert!(!turn_lifecycle::should_settle_tool(
        &other,
        Some("ended"),
        true
    ));

    assert!(!turn_lifecycle::should_settle_tool(
        &unscoped,
        Some("ended"),
        false
    ));
    assert!(turn_lifecycle::should_settle_tool(
        &own,
        Some("ended"),
        false
    ));
    assert!(!turn_lifecycle::should_settle_tool(
        &other,
        Some("ended"),
        false
    ));

    assert!(turn_lifecycle::should_settle_tool(&unscoped, None, false));
    assert!(turn_lifecycle::should_settle_tool(&other, None, false));

    for settled in [&completed, &interrupted, &plain] {
        assert!(!turn_lifecycle::should_settle_tool(
            settled,
            Some("ended"),
            true
        ));
        assert!(!turn_lifecycle::should_settle_tool(settled, None, true));
    }
}

#[tokio::test]
async fn lifecycle_interrupted_turn_settles_unscoped_running_tool_and_preserves_other_turn() {
    let scene = fixtures::scene();
    let item = |id: &str, flow: Option<&str>, status: &str| AgentRuntimeEvent::ChatItem {
        thread_id: "thread".into(),
        item: tool_row(id, flow, Some(status)),
    };
    publish(
        &scene,
        vec![
            turn(Some("first"), RuntimeTurnState::Working),
            item("unscoped", None, "running"),
            item("own", Some("first"), "running"),
            item("other", Some("other"), "running"),
        ],
        10,
    )
    .await;
    let mut ended = turn(Some("first"), RuntimeTurnState::Idle);
    if let AgentRuntimeEvent::TurnState { detail, .. } = &mut ended {
        *detail = Some(RuntimeTurnDetail::Interrupted);
    }
    publish(&scene, vec![ended], 20).await;
    assert_idle(&scene);
    let rows = scene.session.cache.lock().snapshot();
    for id in ["unscoped", "own"] {
        let row = rows.iter().find(|row| row.id == id).unwrap();
        assert_eq!(row.tool_status.as_deref(), Some("interrupted"));
        assert_eq!(row.tool_interrupted, Some(true));
        assert_eq!(row.tool_completed_at_ms, Some(20));
    }
    let other = rows.iter().find(|row| row.id == "other").unwrap();
    assert_eq!(other.tool_status.as_deref(), Some("running"));
    assert_eq!(other.tool_interrupted, None);
    assert_eq!(other.tool_completed_at_ms, None);

    publish(
        &scene,
        vec![
            turn(Some("live"), RuntimeTurnState::Working),
            item("live-unscoped", None, "running"),
        ],
        30,
    )
    .await;
    let mut stale = turn(Some("first"), RuntimeTurnState::Idle);
    if let AgentRuntimeEvent::TurnState { detail, .. } = &mut stale {
        *detail = Some(RuntimeTurnDetail::Interrupted);
    }
    publish(&scene, vec![stale], 40).await;
    assert_eq!(
        scene.session.context.lock().active_turn_id.as_deref(),
        Some("live")
    );
    let live_unscoped = scene
        .session
        .cache
        .lock()
        .snapshot()
        .into_iter()
        .find(|row| row.id == "live-unscoped")
        .unwrap();
    assert_eq!(live_unscoped.tool_status.as_deref(), Some("running"));
    assert_eq!(live_unscoped.tool_interrupted, None);
    assert_eq!(live_unscoped.tool_completed_at_ms, None);
}
