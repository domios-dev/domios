use super::*;
use crate::service::agent_runtime::engine::{
    sync_fixture::attach_runtime_peer,
    test_support::{runtime_fixture_with_capabilities, FixtureCapabilities},
};
use crate::service::agent_runtime::model::RuntimeFailure;

fn terminal_source() -> String {
    source()
        .replace(
            "module.exports = {",
            "module.exports = { runtimeReplyEndsTurn(ctx,op,state,reply) { return reply.kind === 'success' && reply.value.stopReason === 'fixture_limit' && globalThis.replyText === 'opaque terminal'; },",
        )
        .replace(
            "state:'idle',",
            "state:'idle',...(reply.value.stopReason === 'fixture_limit' ? {detail:'failed'} : {}),",
        )
        .replace(
            "return {state,events:[]};",
            "for (const frame of frames) globalThis.replyText=frame.params.text; return {state:{text:globalThis.replyText ?? null},events:[]};",
        )
}

fn update(text: &str) -> Value {
    json!({"method":"fixture/update","params":{"text":text}})
}

fn late_output() -> String {
    (0..20)
        .map(|index| {
            format!(
                "{}\n",
                update(&format!(
                    "opaque late {} {index}",
                    if index % 2 == 0 { "A" } else { "B" }
                ))
            )
        })
        .collect()
}

fn terminal_reply(restart: bool, control_in_flight: bool) {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_with_capabilities(
        &terminal_source(),
        FixtureCapabilities {
            turn_scoped: true,
            mid_turn_input: true,
            mid_turn_reply: Some("turn"),
            notifications: &["fixture/update"],
            ..Default::default()
        },
    );
    mock_turn::track_turn_tasks(&fixture);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);
    let process = session.process.lock().clone().unwrap();
    let subscriber = subscriber::start(
        svc.clone(),
        session.provider.clone(),
        session.clone(),
        process.clone(),
    );
    let unread = join(svc, &tab, "opaque unread");
    let joined = agent.read();
    assert_eq!(joined["params"]["sendId"], unread.send_id);
    let (control, control_reply) = if control_in_flight {
        let owner = session.clone();
        let client = process.client.clone();
        let (held, holding) = tokio::sync::oneshot::channel();
        let task = crate::async_runtime::spawn(async move {
            let _gate = owner.gate.acquire().await.unwrap();
            held.send(()).unwrap();
            client
                .request_with_timeout(
                    &RpcCall {
                        method: "fixture/control".into(),
                        params: Value::Null,
                        target: None,
                    },
                    Duration::from_secs(5),
                )
                .await
                .unwrap()
        });
        crate::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_secs(5), holding)
                .await
                .unwrap()
                .unwrap();
        });
        let request = agent.read();
        assert_eq!(request["method"], "fixture/control");
        (
            Some(task),
            format!("{}\n", json!({"id":request["id"],"result":{}})),
        )
    } else {
        (None, String::new())
    };
    agent.write_raw(&format!(
        "{}\n{}\n{}\n{}{}{}",
        update("opaque prefix"),
        update("opaque terminal"),
        json!({"id":busy["id"],"result":{"stopReason":"fixture_limit"}}),
        late_output(),
        control_reply,
        json!({"id":joined["id"],"result":{"stopReason":"end_turn"}}),
    ));
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        let retired = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                changes.borrow_and_update();
                if process.stop_requested() {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await;
        assert!(
            retired.is_ok(),
            "terminal retirement: progress={} hook_state={} active={:?} gate_permits={} ended={:?}",
            *session.stream_progress.borrow(),
            session.hook_state.lock(),
            session.context.lock().active_turn_id,
            session.gate.available_permits(),
            process.client.ended().borrow().as_ref()
        );
    });
    mock_turn::settle_turn_tasks(&fixture, &tab, &session);
    if let Some(task) = control {
        crate::async_runtime::block_on(async {
            let reply = tokio::time::timeout(Duration::from_secs(5), task)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(reply.unwrap(), json!({}));
        });
    }
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(!session.thread_loaded.load(Ordering::Acquire));
    assert!(process.client.ended().borrow().is_some());
    assert!(matches!(
        process.client.ended().borrow().as_ref(),
        Some(
            RuntimeFailure::Superseded
                | RuntimeFailure::ProcessExited {
                    requested: true,
                    ..
                }
        )
    ));
    assert!(matches!(
        session.state.lock().phase,
        crate::service::agent_runtime::model::RuntimePhase::Unloaded { reason: None }
    ));
    assert!(process.stop_requested());
    assert_eq!(state(svc, &unread), ChatSendState::Unknown);
    assert!(queued(svc, &tab).is_empty());

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), subscriber)
            .await
            .unwrap()
            .unwrap();
    });

    if restart {
        crate::async_runtime::block_on(async {
            tokio::time::timeout(
                Duration::from_secs(5),
                process.client.wait_for_subscriber_exit_for_test(),
            )
            .await
            .unwrap();
        });
        let old_epoch = session.context.lock().epoch;
        let (peer, _next_cleanup) = attach_runtime_peer(&fixture, &tab);
        let next = engine::for_tab(&tab).unwrap();
        let thread = next.context.lock().thread_id.clone().unwrap();
        let epoch = {
            let mut state = next.state.lock();
            while state.epoch <= old_epoch {
                state.begin();
            }
            let epoch = state.epoch;
            assert!(state.load(epoch, &thread));
            epoch
        };
        next.context.lock().epoch = epoch;
        let (next, mut next_agent, fresh) = busy_prompt_turn(svc, &tab, peer);
        assert!(next.context.lock().epoch > old_epoch);
        let _ =
            crate::async_runtime::block_on(agent.0.get_mut().write_all(late_output().as_bytes()));
        assert!(next.hook_state.lock().is_null());
        assert_eq!(next.context.lock().active_turn_id.as_deref(), Some("busy"));
        assert_eq!(state(svc, &unread), ChatSendState::Unknown);
        assert!(queued(svc, &tab).is_empty());
        assert_nothing_written(&mut next_agent.0);
        next_agent.answer(&fresh, "end_turn");
        mock_turn::settle_turn_tasks(&fixture, &tab, &next);
    }
    match Pin::new(&mut agent.0).poll_fill_buf(&mut Context::from_waker(Waker::noop())) {
        Poll::Pending => {}
        Poll::Ready(Ok(bytes)) => assert!(bytes.is_empty(), "the payload never replays"),
        Poll::Ready(Err(error)) => panic!("unexpected transport error: {error}"),
    }
}

#[test]
fn an_owner_reply_captures_its_evidence_before_more_than_eight_late_frames() {
    terminal_reply(false, false);
}

#[test]
fn terminal_retirement_keeps_joined_input_uncertain_and_late_output_out_of_a_restarted_turn() {
    terminal_reply(true, false);
}

#[test]
fn a_terminal_reply_releases_ingress_before_waiting_for_a_control_reply_and_gate() {
    terminal_reply(false, true);
}
