use super::*;

#[test]
fn sentinel_lifecycle_packet_names_graph_reason_and_history_command() {
    let notice = StopNotice {
        sentinel_id: "sentinel_budget".into(),
        name: "Budget watch".into(),
        creator_tab_id: "creator".into(),
        reason: "transition_budget_exhausted".into(),
    };

    assert_eq!(
            lifecycle_packet(&notice),
            "Blueprint graph 'Budget watch' ended. Reason: transition_budget_exhausted.\nNext step: domios blueprint history sentinel_budget"
        );
}

#[test]
fn completed_blueprint_does_not_send_an_extra_lifecycle_message() {
    let (mut mux, creator) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&creator).unwrap().agent_type = Some("test-agent".into());
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let mut events = fixture.service.events.subscribe();
    for reason in ["source_finished", "stop_handler"] {
        notify_stop(
            &fixture.service,
            &StopNotice {
                sentinel_id: "watch".into(),
                name: "Watch".into(),
                creator_tab_id: creator.clone(),
                reason: reason.into(),
            },
        );
    }
    assert!(matches!(
        events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
}

#[test]
fn sentinel_escalate_packet_includes_next_steps() {
    let root = tempfile::tempdir().unwrap();
    let mut store = super::super::store::Store::new(
        root.path().join("sentinels.json"),
        codeterm_service_core::cron::clock::MockClock::starting_at(1000),
    );
    let job = store
            .create_document(
                serde_json::json!(codeterm_sentinel::test_support::watch(serde_json::json!("escalation-packet-watch"),serde_json::json!({"uses":"probe","with":{"command":{"lit":"status"}},"every":{"lit":"10s"}}),serde_json::json!({"with":{"question":{"lit":"state?"}},"buckets":["done"],"matches":{"done":{"lit":"done"}}}),serde_json::json!(null),serde_json::json!(null))),
                super::super::store::Owner {
                    creator_tab_id: "creator".into(),
                    team_id: None,
                    workspace_id: "workspace".into(),
                    cwd: "/tmp".into(),
                },
                false,
            )
            .unwrap();
    let packet: serde_json::Value =
        serde_json::from_str(&escalation_packet(&job, "transition_one")).unwrap();

    assert_eq!(packet["blueprint_id"], job.id);
    assert_eq!(packet["transition_id"], "transition_one");
    assert_eq!(
        packet["next_steps"],
        serde_json::json!([
            format!("inspect: domios blueprint history {}", job.id),
            format!(
                "resolve: domios blueprint escalation resolve {} transition_one",
                job.id
            )
        ])
    );
}

#[test]
fn sentinel_stop_notice_stays_out_of_the_bell() {
    let (mux, creator_tab_id) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let notice = StopNotice {
        sentinel_id: "sentinel_budget".into(),
        name: "budget watch".into(),
        creator_tab_id: creator_tab_id.clone(),
        reason: "transition_budget_exhausted".into(),
    };

    notify_stop(&fixture.service, &notice);

    let notification_store = fixture.service.notif.lock();
    let notifications = notification_store.list(false);
    assert!(notifications.is_empty());
}

#[test]
fn materialization_failure_notice_identifies_creator_action() {
    assert_eq!(materialization_failure_packet("blueprint_1", "jobs", "budget_exhausted"),
        "Blueprint blueprint_1 step jobs input materialization failed: budget_exhausted. Next step: domios blueprint history blueprint_1");
}

#[test]
fn materialization_failure_creates_visible_warning() {
    let (mux, creator) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&creator).unwrap();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let root = tempfile::tempdir().unwrap();
    let store = super::super::store::Store::new(
        root.path().join("jobs.json"),
        codeterm_service_core::cron::clock::MockClock::starting_at(1000),
    );
    let job = store.prepare_document(serde_json::json!({"schema_version":2,"kind":"pipeline","name":"watch","owner":"tab","trigger":{"type":"schedule","every":{"lit":"20s"}},"steps":[{"id":"jobs","run":{"lit":"echo"}}]}), super::super::store::Owner {creator_tab_id: creator, team_id: None, workspace_id: workspace, cwd: root.path().to_string_lossy().into_owned()}, true).unwrap();
    notify_materialization_failure(
        &fixture.service,
        &job,
        "jobs",
        Some(&codeterm_blueprint_types::blueprint_journal::JournalReason::BudgetExhausted),
    );
    notify_materialization_failure(
        &fixture.service,
        &job,
        "jobs",
        Some(&codeterm_blueprint_types::blueprint_journal::JournalReason::BudgetExhausted),
    );
    let notifications = fixture.service.notif.lock();
    let entries = notifications.list(false);
    assert_eq!(entries.len(), 1);
    drop(notifications);
    clear_materialization_failures(&fixture.service, &job, "jobs");
    assert!(fixture.service.notif.lock().list(false).is_empty());
    notify_materialization_failure(
        &fixture.service,
        &job,
        "jobs",
        Some(&codeterm_blueprint_types::blueprint_journal::JournalReason::BudgetExhausted),
    );
    assert_eq!(fixture.service.notif.lock().list(false).len(), 1);
}
