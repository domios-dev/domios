use super::*;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

fn adapter(completion_events: bool, source: &str) -> Arc<JsProvider> {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/runtime-http-sse.json"
    )))
    .unwrap();
    let capability = fixture["capability"].clone();
    let mut manifest = json!({"id":"sync-send-fixture","version":"1.0.0","displayName":"Fixture","capabilities":{"agentProvider":true,"chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},"agentRuntime":capability},"permissions":{"subprocess":{"allow":[capability["command"]["binary"]]}}});
    manifest["capabilities"]["agentRuntime"]["httpSse"]["completionEvents"] =
        json!(completion_events);
    for alternative in manifest["capabilities"]["agentRuntime"]["httpSse"]["alternatives"]
        .as_array_mut()
        .unwrap()
    {
        alternative["completionEvents"] = json!(completion_events);
    }
    let manifest = PluginManifest::from_json_str(&manifest.to_string()).unwrap();
    Arc::new(JsProvider::new(
        manifest,
        Arc::new(PluginVm::from_source("sync-send-fixture", source.into()).unwrap()),
    ))
}

#[test]
fn acknowledged_http_requests_keep_event_completed_turns_interruptible() {
    for completion_events in [false, true] {
        let (_fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
        let session = engine::for_tab(&tab).unwrap();
        let epoch = session.context.lock().epoch;
        *session.adapter.lock() = Some(adapter(completion_events, SOURCE));
        assert!(!waiting(&session, epoch));
        assert_eq!(no_provider_turn(&session, epoch), !completion_events);
    }
}

const ACK_SOURCE: &str = r#"
module.exports = {
 runtimePlan(ctx,op) {return {action:{kind:'request',call:{method:'v2.session.prompt',params:{},target:{threadId:op.threadId,turnId:'turn'}}},state:null};},
 runtimeResponse(ctx,op,state,reply) {
  if(reply.kind === 'error') return {kind:'refused',reason:{code:'provider_refused',message:'opaque'},beforeAcceptance:false};
  return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:'turn'}};
 },
 runtimeReduce(ctx,state,frames) {return {state,events:[]};}
};
"#;

#[tokio::test]
async fn http_ack_keeps_written_evidence_window_until_own_completion_event() {
    receipt_leaves_the_turn_open(r#","result":{}}"#).await;
}

#[tokio::test]
async fn an_unreadable_receipt_leaves_the_turn_to_its_completion_event() {
    receipt_leaves_the_turn_open(r#","result":{"cut":"#).await;
}

async fn receipt_leaves_the_turn_open(receipt: &str) {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(ACK_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    *session.adapter.lock() = Some(adapter(true, ACK_SOURCE));
    let process = session.process.lock().clone().unwrap();
    let op = operation(&session.context.lock());
    let submit = async {
        let (result, written) = engine::run_submit(&fixture.service, &session, &process, op).await;
        assert!(written);
        assert!(matches!(
            result,
            Ok(RuntimeResult::TurnAccepted { .. }) | Err(RuntimeFailure::WrittenAwaitingEvidence)
        ));
    };
    let server = async {
        let mut changes = session.control_changes.subscribe();
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        peer.get_mut()
            .write_all(format!("{{\"id\":{}{receipt}\n", request["id"]).as_bytes())
            .await
            .unwrap();
        loop {
            changes.borrow_and_update();
            let acknowledged = session
                .turn_requests
                .lock()
                .get("send")
                .is_some_and(|pending| pending.outcome.borrow().is_some());
            if acknowledged {
                break;
            }
            changes.changed().await.unwrap();
        }
        let epoch = session.context.lock().epoch;
        assert!(waiting(&session, epoch));
        assert!(!no_provider_turn(&session, epoch));
        let window = stream_window(&session, vec![1]).await;
        assert_eq!(window.turn_requests.len(), 1);
        assert!(window.turn_requests[0].written);
        accept(&fixture.service, &session).await;
        let thread = session.context.lock().thread_id.clone().unwrap();
        subscriber::publish_events(
            &fixture.service,
            &session,
            epoch,
            vec![AgentRuntimeEvent::TurnState {
                thread_id: thread,
                turn_id: Some("turn".into()),
                state: RuntimeTurnState::Idle,
                detail: None,
                status_line: None,
                started_at: None,
                completed_at: Some(now()),
                parent_thread_id: None,
            }],
            now(),
        )
        .await
        .unwrap();
        completed(&session).await;
        assert!(!waiting(&session, epoch));
        peer
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        let ((), _peer) = tokio::join!(submit, server);
    })
    .await
    .unwrap();
}

fn handed_off_turn(session: &Session) -> Arc<PendingTurn> {
    let witness = Arc::new(rpc::WriteWitness::default());
    witness.hand_off_for_test(4);
    let pending = Arc::new(PendingTurn {
        context: session.context.lock().clone(),
        send_id: "send".into(),
        settled: AtomicBool::new(false),
        refused: AtomicBool::new(false),
        observed: AtomicBool::new(false),
        had_predecessor: false,
        input_only: false,
        joined: false,
        link: Default::default(),
        started_at: now(),
        order: 1,
        activity: tokio::sync::OnceCell::new(),
        written_input: tokio::sync::OnceCell::new(),
        turn: "turn".into(),
        witness,
        outcome: watch::channel(None).0,
        cancelled: watch::channel(false).0,
    });
    session
        .turn_requests
        .lock()
        .insert("send".into(), pending.clone());
    pending
}

#[test]
fn settled_turn_accepts_evidence_only_from_its_own_settling_reply() {
    let (_fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let earlier_request = handed_off_turn(&session);
    let pending = handed_off_turn(&session);
    let thread = session.context.lock().thread_id.clone().unwrap();
    pending.settled.store(true, Ordering::Release);

    assert!(!evidence(&session, "send", &thread, "turn"));
    assert!(!evidence_with_reply(
        &session,
        "send",
        &thread,
        "turn",
        Some(&earlier_request),
    ));
    assert!(!evidence_with_reply(
        &session,
        "send",
        "foreign-thread",
        "turn",
        Some(&pending),
    ));
    assert!(pending.witness.handed_off());

    assert!(evidence_with_reply(
        &session,
        "send",
        &thread,
        "turn",
        Some(&pending),
    ));
    assert!(pending.witness.written());
    assert!(pending.observed.load(Ordering::Acquire));
}

#[tokio::test]
async fn a_handed_off_prompt_reaches_the_reducer_and_only_its_exact_echo_admits_it() {
    let (_fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let pending = handed_off_turn(&session);
    let window = tokio::time::timeout(Duration::from_secs(5), stream_window(&session, vec![5]))
        .await
        .expect("the stream window must not wait on an unproven handoff");
    let witness = &window.turn_requests[0];
    assert_eq!(witness.after_sequence, Some(4));
    assert!(witness.handed_off && !witness.written);
    let thread = session.context.lock().thread_id.clone().unwrap();
    assert!(!evidence(&session, "send", &thread, "foreign-turn"));
    assert!(!evidence(&session, "send", "foreign-thread", "turn"));
    assert!(
        pending.witness.handed_off(),
        "foreign evidence admits nothing"
    );
    assert!(evidence(&session, "send", &thread, "turn"));
    assert!(pending.witness.written());
    assert!(matches!(
        pending.outcome.borrow().clone(),
        Some(Ok(RuntimeResult::TurnAccepted { .. }))
    ));
    let window = stream_window(&session, vec![6]).await;
    assert!(window.turn_requests[0].written && !window.turn_requests[0].handed_off);
}

fn input_turn(thread: &str, turn: &str, state: RuntimeTurnState) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: thread.into(),
        turn_id: Some(turn.into()),
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
    }
}

#[tokio::test]
async fn cancellation_timeout_belongs_to_the_primary_and_never_its_joined_inputs() {
    for primary_present in [false, true] {
        let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(ACK_SOURCE);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let epoch = session.context.lock().epoch;
        let thread = session.context.lock().thread_id.clone().unwrap();
        subscriber::publish_events(
            svc,
            &session,
            epoch,
            vec![input_turn(&thread, "turn", RuntimeTurnState::Working)],
            1,
        )
        .await
        .unwrap();
        let mut joined = handed_off_turn(&session);
        session.turn_requests.lock().remove("send");
        let joined_mut = Arc::get_mut(&mut joined).unwrap();
        joined_mut.input_only = true;
        joined_mut.send_id = "steer".into();
        session.context.lock().claimed_sends.push(ClaimedSend {
            send_id: "steer".into(),
            thread_id: thread.clone(),
            input: TurnInput {
                text: "opaque steer".into(),
                attachments: Vec::new(),
            },
        });
        session
            .turn_requests
            .lock()
            .insert("steer".into(), joined.clone());
        let primary = primary_present.then(|| handed_off_turn(&session));
        assert_eq!(
            cancel_timed_out(svc, &session, epoch).await.unwrap(),
            primary_present
        );
        assert!(
            !*joined.cancelled.borrow(),
            "joined input cannot own foreground cancellation"
        );
        if let Some(primary) = primary {
            assert!(*primary.cancelled.borrow());
            assert!(session.context.lock().active_turn_id.is_none());
            let process = session.process.lock().clone().unwrap();
            wait_for_completion(svc, &session, &process, &joined)
                .await
                .unwrap();
            assert!(joined.settled.load(Ordering::Acquire));
            assert_eq!(late::window(&session, &session.context.lock()).len(), 1);
        } else {
            assert_eq!(
                session.context.lock().active_turn_id.as_deref(),
                Some("turn")
            );
            assert!(!joined.settled.load(Ordering::Acquire));
            assert!(late::window(&session, &session.context.lock()).is_empty());
        }
    }
}

#[tokio::test]
async fn joined_http_input_retains_its_witness_through_ack_or_error_and_successor_promotion() {
    for uncertain_response in [false, true] {
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(ACK_SOURCE);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        *session.adapter.lock() = Some(adapter(true, ACK_SOURCE));
        session.state.lock().mid_turn_input = true;
        let (thread, epoch) = {
            let mut context = session.context.lock();
            let thread = context.thread_id.clone().unwrap();
            context.claimed_sends.push(ClaimedSend {
                send_id: "send".into(),
                thread_id: thread.clone(),
                input: TurnInput {
                    text: "opaque prompt".into(),
                    attachments: Vec::new(),
                },
            });
            (thread, context.epoch)
        };
        subscriber::publish_events(
            svc,
            &session,
            epoch,
            vec![input_turn(&thread, "turn", RuntimeTurnState::Working)],
            1,
        )
        .await
        .unwrap();
        let process = session.process.lock().clone().unwrap();
        let mut op = operation(&session.context.lock());
        if let RuntimeOperation::SubmitTurn { active_turn_id, .. } = &mut op {
            *active_turn_id = Some("turn".into());
        }
        let submit = async {
            let (result, written) = engine::run_submit(svc, &session, &process, op).await;
            assert!(written);
            assert!(
                matches!(
                    &result,
                    Ok(RuntimeResult::TurnAccepted { .. })
                        | Err(RuntimeFailure::WrittenAwaitingEvidence)
                ) || uncertain_response && matches!(&result, Err(RuntimeFailure::Refused(_)))
            );
        };
        let server = async {
            let mut changes = session.control_changes.subscribe();
            let mut peer = BufReader::new(peer);
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let reply = if uncertain_response {
                json!({"id":request["id"],"error":{"code":-32603,"message":"opaque"}})
            } else {
                json!({"id":request["id"],"result":{}})
            };
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            loop {
                changes.borrow_and_update();
                if session
                    .turn_requests
                    .lock()
                    .get("send")
                    .is_some_and(|pending| pending.outcome.borrow().is_some())
                {
                    break;
                }
                changes.changed().await.unwrap();
            }
            assert!(
                !waiting(&session, epoch),
                "input owns no foreground request"
            );
            assert_eq!(
                session.context.lock().active_turn_id.as_deref(),
                Some("turn")
            );
            let pending = session.turn_requests.lock().get("send").cloned().unwrap();
            assert!(pending.input_only);
            assert!(
                !pending.observed.load(Ordering::Acquire),
                "HTTP success is no promotion evidence"
            );
            assert_eq!(
                stream_window(&session, vec![1]).await.turn_requests.len(),
                1
            );

            subscriber::publish_events(
                svc,
                &session,
                epoch,
                vec![input_turn(&thread, "turn", RuntimeTurnState::Idle)],
                2,
            )
            .await
            .unwrap();
            assert!(session.context.lock().active_turn_id.is_none());
            assert!(!waiting(&session, epoch));
            loop {
                changes.borrow_and_update();
                if !session.turn_requests.lock().contains_key("send") {
                    break;
                }
                changes.changed().await.unwrap();
            }
            assert_eq!(
                stream_window(&session, vec![2]).await.turn_requests.len(),
                1,
                "terminal foreground state does not erase uncertain input"
            );
            assert!(!evidence(&session, "send", "foreign", "turn"));
            assert!(!evidence(&session, "send", &thread, "unobserved-successor"));
            subscriber::publish_events(
                svc,
                &session,
                epoch,
                vec![
                    input_turn(&thread, "successor", RuntimeTurnState::Working),
                    AgentRuntimeEvent::ChatItem {
                        thread_id: thread.clone(),
                        item: ChatMsg {
                            id: "promoted-user".into(),
                            kind: "user".into(),
                            content: "opaque prompt".into(),
                            ..Default::default()
                        },
                    },
                    AgentRuntimeEvent::SendEvidence {
                        thread_id: thread.clone(),
                        send_id: "send".into(),
                        turn_id: "successor".into(),
                        item_id: Some("promoted-user".into()),
                    },
                ],
                3,
            )
            .await
            .unwrap();
            assert!(
                !session.turn_requests.lock().contains_key("send"),
                "late proof needs no live request task"
            );
            assert_eq!(
                session.context.lock().active_turn_id.as_deref(),
                Some("successor")
            );
            assert!(stream_window(&session, vec![3])
                .await
                .turn_requests
                .is_empty());
            assert_eq!(
                session
                    .cache
                    .lock()
                    .snapshot()
                    .iter()
                    .filter(|row| row.kind == "user")
                    .count(),
                1
            );
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(submit, server);
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn confirmed_and_unconfirmed_joins_release_slots_for_a_same_session_primary() {
    let source = ACK_SOURCE.replace("turnId:'turn'", "turnId:op.activeTurnId||op.sendId");
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    *session.adapter.lock() = Some(adapter(true, &source));
    session.state.lock().mid_turn_input = true;
    let process = session.process.lock().clone().unwrap();
    let thread = session.context.lock().thread_id.clone().unwrap();
    let epoch = session.context.lock().epoch;
    let (finished, keep_peer) = tokio::sync::oneshot::channel();
    let exchange = async {
        let mut changes = session.control_changes.subscribe();
        subscriber::publish_events(
            svc,
            &session,
            epoch,
            vec![input_turn(
                &thread,
                "confirmed-run",
                RuntimeTurnState::Working,
            )],
            1,
        )
        .await
        .unwrap();
        for index in 0..40u64 {
            let send = format!("confirmed-{index}");
            let op = RuntimeOperation::SubmitTurn {
                thread_id: thread.clone(),
                send_id: send.clone(),
                active_turn_id: Some("confirmed-run".into()),
                input: TurnInput {
                    text: format!("opaque-confirmed-{index}"),
                    attachments: Vec::new(),
                },
                settings: session.context.lock().settings.clone(),
            };
            let (_, written) = engine::run_submit(svc, &session, &process, op).await;
            assert!(written);
            let mut observed = session.control_changes.subscribe();
            assert!(evidence(&session, &send, &thread, "confirmed-run"));
            assert!(
                observed.has_changed().unwrap(),
                "exact evidence wakes the outstanding request"
            );
            observed.borrow_and_update();
            loop {
                changes.borrow_and_update();
                if session.turn_requests.lock().is_empty() {
                    break;
                }
                changes.changed().await.unwrap();
            }
            assert_eq!(
                session.context.lock().active_turn_id.as_deref(),
                Some("confirmed-run"),
                "confirmed input owns no foreground completion"
            );
        }
        subscriber::publish_events(
            svc,
            &session,
            epoch,
            vec![input_turn(&thread, "confirmed-run", RuntimeTurnState::Idle)],
            2,
        )
        .await
        .unwrap();
        for index in 0..40u64 {
            let turn = format!("original-{index}");
            let send = format!("uncertain-{index}");
            let input = TurnInput {
                text: format!("opaque-{index}"),
                attachments: Vec::new(),
            };
            subscriber::publish_events(
                svc,
                &session,
                epoch,
                vec![input_turn(&thread, &turn, RuntimeTurnState::Working)],
                index * 2 + 1,
            )
            .await
            .unwrap();
            session.context.lock().claimed_sends.push(ClaimedSend {
                send_id: send.clone(),
                thread_id: thread.clone(),
                input: input.clone(),
            });
            let op = RuntimeOperation::SubmitTurn {
                thread_id: thread.clone(),
                send_id: send.clone(),
                active_turn_id: Some(turn.clone()),
                input,
                settings: session.context.lock().settings.clone(),
            };
            let (_, written) = engine::run_submit(svc, &session, &process, op).await;
            assert!(written);
            subscriber::publish_events(
                svc,
                &session,
                epoch,
                vec![input_turn(&thread, &turn, RuntimeTurnState::Idle)],
                index * 2 + 2,
            )
            .await
            .unwrap();
            loop {
                changes.borrow_and_update();
                if session.turn_requests.lock().is_empty() {
                    break;
                }
                changes.changed().await.unwrap();
            }
            assert!(stream_window(&session, vec![]).await.turn_requests.len() <= 8);
            assert!(session.context.lock().claimed_sends.len() <= 8);
            assert!(!waiting(&session, epoch));
        }
        let input = TurnInput {
            text: "opaque primary".into(),
            attachments: Vec::new(),
        };
        session.context.lock().claimed_sends.push(ClaimedSend {
            send_id: "primary".into(),
            thread_id: thread.clone(),
            input: input.clone(),
        });
        let op = RuntimeOperation::SubmitTurn {
            thread_id: thread.clone(),
            send_id: "primary".into(),
            active_turn_id: None,
            input,
            settings: session.context.lock().settings.clone(),
        };
        let (_, written) = engine::run_submit(svc, &session, &process, op).await;
        assert!(
            written,
            "uncertain retired inputs do not exhaust shared admission"
        );
        subscriber::publish_events(
            svc,
            &session,
            epoch,
            vec![input_turn(&thread, "primary", RuntimeTurnState::Idle)],
            100,
        )
        .await
        .unwrap();
        let _ = finished.send(());
    };
    let server = async {
        let mut peer = BufReader::new(peer);
        for _ in 0..81 {
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            // Every response is lost: authoritative foreground completion retires the wait.
            assert_eq!(request["method"], "v2.session.prompt");
        }
        let _ = keep_peer.await;
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(exchange, server);
    })
    .await
    .unwrap();
}
