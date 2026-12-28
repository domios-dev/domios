use super::*;
use serde_json::json;

#[test]
fn native_compaction_operation_claims_survive_uncertainty_until_the_epoch_changes() {
    let mut state = CompactionState::default();
    assert!(state.claim_request(1, "operation").is_ok());
    assert!(state.claim_request(1, "operation").is_err());
    assert!(state.claim_request(2, "operation").is_ok());
}

#[test]
fn crash_diagnostic_compaction_evidence_is_scoped_to_its_epoch() {
    let mut state = CompactionState::default();
    assert!(!state.observed(1));
    assert!(state.claim(1, "opaque-item"));
    state.finish(1, false);
    assert!(state.observed(1));
    assert!(!state.observed(2));
}

fn restore_value(instructions: Option<&str>) -> Value {
    crate::service::agent_runtime::owned_context::restore_value(
        &json!({"systemPrompt":instructions}),
        "thread",
    )
}

#[test]
fn restores_abort_notice_alongside_composed_role_and_task_context() {
    let context =
        crate::service::agent_runtime::abort_provenance::abort_note_context("opaque-cause");
    let config = json!({
        "systemPrompt":"opaque-role-and-task-fragments",
        "ownedContext":{"threadId":"thread","entries":context["additionalContext"]}
    });
    let value = crate::service::agent_runtime::owned_context::restore_value(&config, "thread");
    assert_eq!(value["instructions"], config["systemPrompt"]);
    assert_eq!(value["additionalContext"], context["additionalContext"]);
    assert_eq!(
        crate::service::agent_runtime::owned_context::restore_value(&config, "foreign")
            ["additionalContext"],
        json!([])
    );
}

#[test]
fn restore_requires_content_and_exact_epoch_tab_thread_and_binding() {
    let expected = RuntimeContext {
        restricted_cli: None,
        host_owned: Default::default(),
        epoch: 3,
        tab_id: "own".into(),
        binding_nonce: "nonce".into(),
        thread_id: Some("thread".into()),
        ..Default::default()
    };
    assert!(should_restore(&expected, &expected, true, true));
    assert!(!should_restore(&expected, &expected, false, true));
    assert!(!should_restore(&expected, &expected, true, false));
    for current in [
        RuntimeContext {
            restricted_cli: None,
            epoch: 4,
            ..expected.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            tab_id: "other".into(),
            ..expected.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            binding_nonce: "new".into(),
            ..expected.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            thread_id: Some("other".into()),
            ..expected.clone()
        },
        RuntimeContext {
            restricted_cli: None,
            thread_id: None,
            ..expected.clone()
        },
    ] {
        assert!(!should_restore(&expected, &current, true, true));
    }
}

#[test]
fn compaction_claims_once_and_failure_holds_only_its_epoch() {
    let mut state = CompactionState::default();
    assert!(state.claim(3, "item"));
    assert!(!state.claim(3, "item"));
    state.finish(3, true);
    assert!(state.held(3));
    assert!(!state.held(4));
    state.finish(2, false);
    assert!(state.held(3));
    assert!(state.claim(3, "next"));
    state.finish(3, false);
    assert!(!state.held(3));
    state.finish(3, true);
    assert!(state.claim(4, "item"));
    assert!(state.held(4));
    state.finish(4, false);
    assert!(!state.held(4));
}

#[test]
fn restore_payload_preserves_opaque_instructions() {
    assert_eq!(
        restore_value(Some("opaque")),
        json!({"instructions":"opaque","additionalContext":[]})
    );
    assert_eq!(
        restore_value(None),
        json!({"instructions":null,"additionalContext":[]})
    );
}

#[tokio::test]
async fn mock_runtime_restores_once_off_reader_and_holds_failed_restoration() {
    use super::super::{fixtures, start};
    let mut scene = fixtures::scene();
    let session = scene.session.clone();
    let epoch = session.context.lock().epoch;
    let process = session.process.lock().clone().unwrap();
    start(
        scene.fixture.service.clone(),
        session.provider.clone(),
        session.clone(),
        process.clone(),
    );
    let notice =
        crate::service::agent_runtime::abort_provenance::abort_note_context("opaque-cause");
    let operation = RuntimeOperation::Control {
        thread_id: Some("thread".into()),
        action: "restoreContext".into(),
        value: notice.clone(),
    };
    let owner = scene.fixture.service.clone();
    let target = session.clone();
    let child = process.clone();
    let injection = crate::async_runtime::spawn(async move {
        engine::run(&owner, &target.provider, &target, &child, operation).await
    });
    let request = fixtures::read(&mut scene.peer).await;
    assert_eq!(request["params"], notice);
    let tab = session.context.lock().tab_id.clone();
    assert!(scene
        .fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_config
        .as_ref()
        .unwrap()["ownedContext"]
        .is_null());
    fixtures::write(&mut scene.peer, json!({"id":request["id"],"result":{}})).await;
    assert!(matches!(
        injection.await.unwrap().unwrap(),
        RuntimeResult::Done
    ));
    let task = schedule(&scene.fixture.service, &session, epoch, "thread", "item").unwrap();
    let request = fixtures::read(&mut scene.peer).await;
    assert_eq!(request["method"], "fixture/restore");
    assert_eq!(
        request["params"],
        json!({"instructions":"opaque instructions","additionalContext":notice["additionalContext"]})
    );
    assert!(schedule(&scene.fixture.service, &session, epoch, "thread", "item").is_none());
    assert!(session.compaction.lock().held(epoch));
    fixtures::write(
        &mut scene.peer,
        json!({"id":"server-request","method":"fixture/unmapped","params":{}}),
    )
    .await;
    let reply = fixtures::read(&mut scene.peer).await;
    assert_eq!(reply["id"], "server-request");
    assert_eq!(reply["error"]["code"], -32601);
    fixtures::write(&mut scene.peer, json!({"id":request["id"],"result":{}})).await;
    tokio::time::timeout(std::time::Duration::from_millis(500), task)
        .await
        .unwrap()
        .unwrap();
    assert!(!session.compaction.lock().held(epoch));

    scene
        .fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_runtime_config
        .as_mut()
        .unwrap()["systemPrompt"] = Value::Null;
    let task = schedule(&scene.fixture.service, &session, epoch, "thread", "next").unwrap();
    let request = fixtures::read(&mut scene.peer).await;
    assert_eq!(
        request["params"],
        json!({"instructions":null,"additionalContext":notice["additionalContext"]})
    );
    fixtures::write(
        &mut scene.peer,
        json!({"id":request["id"],"error":{"code":-32000,"message":"opaque failure"}}),
    )
    .await;
    tokio::time::timeout(std::time::Duration::from_millis(500), task)
        .await
        .unwrap()
        .unwrap();
    assert!(session.compaction.lock().held(epoch));
    assert!(matches!(
        session.state.lock().phase,
        crate::service::agent_runtime::model::RuntimePhase::Degraded { .. }
    ));

    let tab = session.context.lock().tab_id.clone();
    let pending = scene
        .fixture
        .service
        .chat_send_ledger
        .try_start(&tab, "opaque input", None)
        .unwrap();
    let refused = crate::service::agent_runtime::transport::submit_loaded(
        &scene.fixture.service,
        &session,
        &process,
        &pending.send_id,
        crate::service::messenger::AgentInput::Human(
            crate::service::messenger::HumanInput::composer("opaque input"),
        ),
    )
    .await;
    assert!(matches!(
        refused,
        Err(crate::service::delivery_error::DeliveryError::TabBusyRefused { .. })
    ));
    assert!(!scene
        .fixture
        .service
        .chat_send_ledger
        .has_rpc_handoff(&pending.send_id));

    let permit = session.gate.acquire().await.unwrap();
    let task = schedule(
        &scene.fixture.service,
        &session,
        epoch,
        "thread",
        "superseded",
    )
    .unwrap();
    session.context.lock().epoch += 1;
    drop(permit);
    tokio::time::timeout(std::time::Duration::from_millis(500), task)
        .await
        .unwrap()
        .unwrap();
    assert!(!session.compaction.lock().held(epoch + 1));
    assert!(scene.peer.buffer().is_empty());
    process.client.close(RuntimeFailure::Superseded);
}

#[tokio::test]
async fn late_finish_and_stale_stop_of_compaction_a_never_clear_compaction_b() {
    use crate::service::agent_runtime::engine::sync_fixture;
    use codeterm_types::pty::TimelineState;

    let (fixture, tab, _peer, _cleanup) = sync_fixture::runtime_fixture();
    let svc = fixture.service.clone();
    let session = engine::for_tab(&tab).unwrap();
    let epoch = session.context.lock().epoch;

    let gen_a = begin_compacting_live(&svc, &session, epoch, None, None).expect("gen A");
    assert!(!session.compaction.lock().has_deadline_watchdog(epoch));
    assert!(finish_compacting_generation(
        &svc,
        &session,
        epoch,
        Some(gen_a),
        None
    ));

    let gen_b = begin_compacting_live(&svc, &session, epoch, None, None).expect("gen B");
    assert_ne!(gen_a, gen_b);

    // Late finish and stale note_stopping from compaction A must not clear or relabel compaction B.
    session.compaction.lock().note_stopping(epoch, Some(gen_a));
    assert!(!finish_compacting_generation(
        &svc,
        &session,
        epoch,
        Some(gen_a),
        Some(RuntimeTurnDetail::Failed)
    ));
    assert_eq!(
        session.compaction.lock().compacting_generation(epoch),
        Some(gen_b)
    );
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Working);
        assert_eq!(live.phase.as_deref(), Some("compacting"));
    }

    // Finishing compaction B with Failed stays Failed (stale gen_a note_stopping was ignored).
    assert!(finish_compacting_generation(
        &svc,
        &session,
        epoch,
        Some(gen_b),
        Some(RuntimeTurnDetail::Failed)
    ));
    assert_eq!(session.compaction.lock().compacting_generation(epoch), None);
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Idle);
        assert_eq!(live.phase.as_deref(), Some("failed"));
    }
}

#[tokio::test]
async fn async_compaction_arms_deadline_watchdog_while_sync_does_not() {
    use crate::service::agent_runtime::engine::sync_fixture;

    let (fixture, tab, _peer, _cleanup) = sync_fixture::runtime_fixture();
    let svc = fixture.service.clone();
    let session = engine::for_tab(&tab).unwrap();
    let epoch = session.context.lock().epoch;

    let sync_gen = begin_compacting_live(&svc, &session, epoch, None, None).expect("sync gen");
    assert!(!session.compaction.lock().has_deadline_watchdog(epoch));
    assert!(finish_compacting_generation(
        &svc,
        &session,
        epoch,
        Some(sync_gen),
        None
    ));

    let async_gen =
        begin_compacting_live(&svc, &session, epoch, None, Some(COMPACTION_HOLD_DEADLINE))
            .expect("async gen");
    assert!(session.compaction.lock().has_deadline_watchdog(epoch));
    assert!(finish_compacting_generation(
        &svc,
        &session,
        epoch,
        Some(async_gen),
        None
    ));
}

#[tokio::test]
async fn live_compaction_phase_is_transient_and_provider_boundary_is_independent_of_request() {
    use crate::service::agent_runtime::engine::sync_fixture;
    use codeterm_plugin::agent_runtime::AgentRuntimeEvent;
    use serde_json::json;
    for requested in [false, true] {
        let (fixture, tab, _peer, _cleanup) = sync_fixture::runtime_fixture();
        let session = engine::for_tab(&tab).unwrap();
        let epoch = session.context.lock().epoch;
        let published = || {
            fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .agent_runtime_state
                .as_ref()
                .unwrap()["compaction"]
                .clone()
        };
        if requested {
            begin_compacting_live(&fixture.service, &session, epoch, None, None).unwrap();
            assert!(published().is_object());
            assert!(session.cache.lock().snapshot().is_empty());
        }
        for event in [
            json!({"kind":"turnState","threadId":"own-thread","turnId":"compact-turn","state":"working"}),
            json!({"kind":"turnState","threadId":"own-thread","turnId":"compact-turn","state":"working","detail":"compacting"}),
        ] {
            super::super::publish_events(
                &fixture.service,
                &session,
                epoch,
                vec![serde_json::from_value::<AgentRuntimeEvent>(event).unwrap()],
                10,
            )
            .await
            .unwrap();
        }
        assert!(published().is_object());
        assert!(session.cache.lock().snapshot().is_empty());
        let boundary = json!({"kind":"chatItem","threadId":"own-thread","item":{
            "id":"native-boundary","type":"system","content":"Opaque provider summary.",
            "isCompactSummary":true,"timelineMarker":{"kind":"context_compaction"}
        }});
        for _ in 0..2 {
            super::super::publish_events(
                &fixture.service,
                &session,
                epoch,
                vec![
                    serde_json::from_value::<AgentRuntimeEvent>(boundary.clone()).unwrap(),
                    AgentRuntimeEvent::ContextCompacted {
                        thread_id: "own-thread".into(),
                        item_id: "native-boundary".into(),
                    },
                ],
                20,
            )
            .await
            .unwrap();
        }
        assert!(published().is_null());
        let transcript = session.cache.lock().snapshot();
        assert_eq!(transcript.len(), 1);
        assert_eq!(transcript[0].id, "native-boundary");
        assert_eq!(transcript[0].content, "Opaque provider summary.");
        assert!(matches!(
            transcript[0].timeline_marker.as_ref(),
            Some(codeterm_agent_model::agent::chat_types::ChatTimelineMarker::ContextCompaction)
        ));
    }
}
