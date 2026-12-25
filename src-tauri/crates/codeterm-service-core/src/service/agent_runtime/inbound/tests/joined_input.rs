//! Input that joins a running turn and stays open until its own proof.

use super::*;
use crate::service::chat_send_transaction::{
    RPC_KEPT_BY_AGENT, RPC_MAY_HAVE_READ, RPC_WITHDRAWN_UNREAD,
};
use crate::service::pending_delivery_payloads::user_sends::continuity::ReceiptState;
use codeterm_plugin::agent_runtime::RuntimeMidTurnReply;
use futures_util::FutureExt;

fn source() -> String {
    SOURCE.replace(
        "state:'idle'}",
        "state:'idle',...(reply.value.stopReason === 'cancelled' ? {detail:'interrupted'} : {})}",
    )
}

struct Agent(BufReader<DuplexStream>);

impl Agent {
    fn read(&mut self) -> Value {
        crate::async_runtime::block_on(async {
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(5), self.0.read_line(&mut line))
                .await
                .expect("the host writes the request")
                .unwrap();
            serde_json::from_str(&line).unwrap()
        })
    }

    fn answer(&mut self, request: &Value, stop: &str) {
        let reply = json!({"id":request["id"],"result":{"stopReason":stop}});
        crate::async_runtime::block_on(self.0.get_mut().write_all(format!("{reply}\n").as_bytes()))
            .unwrap();
    }

    fn refuse(&mut self, request: &Value, code: i64, message: &str) {
        let reply = json!({"id":request["id"],"error":{"code":code,"message":message}});
        crate::async_runtime::block_on(self.0.get_mut().write_all(format!("{reply}\n").as_bytes()))
            .unwrap();
    }

    fn write_raw(&mut self, line: &str) {
        crate::async_runtime::block_on(self.0.get_mut().write_all(format!("{line}\n").as_bytes()))
            .unwrap();
    }
}

fn until(session: &Session, what: &str, done: impl Fn() -> bool) {
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                changes.borrow_and_update();
                if done() {
                    return;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{what}"));
    });
}

fn accepted(session: &Session, record: &UserSendRecord) -> bool {
    // `until` calls this inside the runtime, where blocking again would panic.
    let window = turn_requests::stream_window(session, Vec::new())
        .now_or_never()
        .expect("a window without frames waits for no write");
    window.turn_requests.iter().any(|request| {
        request.send_id == record.send_id && request.accepted_after_sequence.is_some()
    })
}

fn open(session: &Session, record: &UserSendRecord) -> bool {
    session.turn_requests.lock().contains_key(&record.send_id)
}

fn join(svc: &ServiceContext, tab: &str, text: &str) -> UserSendRecord {
    let record = admit(svc, tab, text);
    assert!(matches!(
        user_delivery::drain(svc, tab).unwrap(),
        UserDrain::Idle
    ));
    assert_eq!(state(svc, &record), ChatSendState::Written);
    record
}

fn busy_prompt_turn(
    svc: &ServiceContext,
    tab: &str,
    peer: DuplexStream,
) -> (Arc<Session>, Agent, Value) {
    let session = submit_busy_turn(svc, tab);
    {
        let mut state = session.state.lock();
        state.mid_turn_input = true;
        state.mid_turn_reply = RuntimeMidTurnReply::Turn;
    }
    let mut agent = Agent(BufReader::new(peer));
    let busy = agent.read();
    (session, agent, busy)
}

fn prove(svc: &ServiceContext, session: &Arc<Session>, record: &UserSendRecord) {
    prove_turn(svc, session, record, "busy");
}

fn prove_turn(svc: &ServiceContext, session: &Arc<Session>, record: &UserSendRecord, turn: &str) {
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![AgentRuntimeEvent::SendEvidence {
            thread_id: thread,
            send_id: record.send_id.clone(),
            turn_id: turn.into(),
            item_id: None,
        }],
        now(),
    ))
    .unwrap();
}

#[test]
fn an_early_reply_never_ends_the_turn_and_joined_messages_stay_in_order() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);
    let completed = session.completions.lock().sequence();
    let first = join(svc, &tab, "opaque first");
    let second = join(svc, &tab, "opaque second");
    let first_prompt = agent.read();
    let second_prompt = agent.read();
    assert_eq!(first_prompt["params"]["sendId"], first.send_id.as_str());
    assert_eq!(second_prompt["params"]["sendId"], second.send_id.as_str());
    assert_eq!(second_prompt["params"]["text"], "opaque second");

    agent.answer(&busy, "end_turn");
    agent.answer(&first_prompt, "end_turn");
    until(&session, "the newer prompt takes the turn over", || {
        accepted(&session, &second)
    });
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("busy")
    );
    assert_eq!(session.completions.lock().sequence(), completed);
    for record in [&first, &second] {
        assert_eq!(
            state(svc, record),
            ChatSendState::Written,
            "an early reply proves acceptance, not reading"
        );
    }

    prove(svc, &session, &first);
    assert_delivered_row(svc, &session, &first, "opaque first");
    agent.answer(&second_prompt, "end_turn");
    until(&session, "the last reply ends the turn", || {
        session.turn_requests.lock().is_empty()
    });
    assert!(session.context.lock().active_turn_id.is_none());
    assert_delivered_row(svc, &session, &second, "opaque second");
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut agent.0);
}

#[test]
fn a_stopped_turn_keeps_its_unread_message_unconfirmed_and_sends_only_the_unwritten_one() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);
    let unread = join(svc, &tab, "opaque unread");
    let prompt = agent.read();
    agent.answer(&busy, "end_turn");
    until(&session, "the agent took the message in", || {
        accepted(&session, &unread)
    });

    session.prompts_cancelled.store(true, Ordering::Release);
    let later = admit(svc, &tab, "opaque later");
    user_delivery::drain(svc, &tab).unwrap();
    assert_eq!(queued(svc, &tab), [later.send_id.clone()]);
    agent.answer(&prompt, "cancelled");
    until(&session, "the stopped turn settles its message", || {
        !open(&session, &unread)
    });
    let status = svc.chat_send_ledger.status(&unread.send_id).unwrap();
    assert_eq!(status.state, ChatSendState::Unknown);
    assert!(status.error.unwrap().starts_with(RPC_MAY_HAVE_READ));

    let next = agent.read();
    assert_eq!(
        next["params"]["sendId"],
        later.send_id.as_str(),
        "only the message that was never written goes out"
    );
    assert_nothing_written(&mut agent.0);
}

#[test]
fn a_message_kept_from_a_stopped_turn_settles_on_the_next_turns_evidence_or_says_it_may_be_read() {
    for evidence in [true, false] {
        let source = source();
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
        let svc = &fixture.service;
        let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);
        let unread = join(svc, &tab, "opaque unread");
        let prompt = agent.read();
        agent.answer(&busy, "end_turn");
        until(&session, "the agent took the message in", || {
            accepted(&session, &unread)
        });
        agent.answer(&prompt, "cancelled");
        until(&session, "the stopped turn settles its message", || {
            !open(&session, &unread)
        });

        admit(svc, &tab, "opaque later");
        user_delivery::drain(svc, &tab).unwrap();
        let next = agent.read();
        assert!(
            accepted(&session, &unread),
            "the next turn's window still says when the agent took it in"
        );
        let kept = svc.chat_send_ledger.status(&unread.send_id).unwrap();
        assert!(
            kept.error.unwrap().starts_with(RPC_KEPT_BY_AGENT),
            "only the next turn's evidence or its end changes the verdict"
        );
        if evidence {
            prove(svc, &session, &unread);
        }
        agent.answer(&next, "end_turn");
        let noted = || {
            let status = svc.chat_send_ledger.status(&unread.send_id).unwrap();
            status.state == ChatSendState::Sent
                || status
                    .error
                    .is_some_and(|error| error.starts_with(RPC_MAY_HAVE_READ))
        };
        until(&session, "the next turn ends", || {
            noted() && session.turn_requests.lock().is_empty()
        });
        let receipt = svc
            .pending_delivery_payloads
            .user_sends
            .receipts(&tab)
            .unwrap()
            .into_iter()
            .find(|receipt| receipt.send_id == unread.send_id)
            .unwrap();
        if evidence {
            assert_eq!(state(svc, &unread), ChatSendState::Sent);
            assert_eq!(receipt.state, ReceiptState::Delivered);
        } else {
            assert_eq!(state(svc, &unread), ChatSendState::Unknown);
            assert!(receipt.reason.unwrap().starts_with(RPC_MAY_HAVE_READ));
        }
        assert_nothing_written(&mut agent.0);
    }
}

#[test]
fn a_dead_agent_leaves_each_joined_message_its_own_state() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);
    let read = join(svc, &tab, "opaque read");
    let unread = join(svc, &tab, "opaque unread");
    let read_prompt = agent.read();
    agent.read();
    agent.answer(&busy, "end_turn");
    agent.answer(&read_prompt, "end_turn");
    until(&session, "both messages were taken in", || {
        accepted(&session, &unread)
    });
    prove(svc, &session, &read);

    drop(agent);
    until(&session, "every open request settles", || {
        session.turn_requests.lock().is_empty()
    });
    assert_eq!(state(svc, &read), ChatSendState::Sent);
    let status = svc.chat_send_ledger.status(&unread.send_id).unwrap();
    assert_eq!(status.state, ChatSendState::Unknown);
    assert!(
        status.error.unwrap().starts_with(RPC_MAY_HAVE_READ),
        "a dead process keeps nothing, and the row drawn at the write proves no delivery"
    );
    assert!(queued(svc, &tab).is_empty());
}

#[test]
fn a_message_the_agent_takes_itself_never_rides_a_tool_result() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, _agent, _busy) = busy_prompt_turn(svc, &tab, peer);
    let nonce = session.context.lock().binding_nonce.clone();
    let record = admit(svc, &tab, "opaque");
    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, &nonce, "claim")
            .unwrap(),
        None
    );
    assert!(svc.chat_send_ledger.status(&record.send_id).is_some());
}

#[test]
fn a_queued_reply_proves_the_write_and_only_later_evidence_the_delivery() {
    for evidence in [true, false] {
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
        let svc = &fixture.service;
        let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
        mock.expect_steer("injected");
        {
            let mut state = session.state.lock();
            state.mid_turn_input = true;
            state.mid_turn_reply = RuntimeMidTurnReply::Queued;
        }
        let record = join(svc, &tab, "opaque queued");
        mock.joined();
        assert!(open(&session, &record));
        if evidence {
            prove(svc, &session, &record);
            assert_eq!(state(svc, &record), ChatSendState::Sent);
        }
        mock.end_busy();
        mock.finish(&fixture, &tab, &session);
        let status = svc.chat_send_ledger.status(&record.send_id).unwrap();
        assert_eq!(
            status.state,
            if evidence {
                ChatSendState::Sent
            } else {
                ChatSendState::Unknown
            }
        );
        assert!(status.error.is_none());
        assert!(queued(svc, &tab).is_empty());
    }
}

#[test]
fn input_the_agent_gave_back_unread_fails_durably_and_is_not_resent() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    mock.expect_steer("injected");
    {
        let mut state = session.state.lock();
        state.mid_turn_input = true;
        state.mid_turn_reply = RuntimeMidTurnReply::Queued;
    }
    let record = join(svc, &tab, "opaque withdrawn");
    mock.joined();
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        epoch,
        vec![AgentRuntimeEvent::SendWithdrawn {
            thread_id: thread,
            send_id: record.send_id.clone(),
            turn_id: "busy".into(),
        }],
        now(),
    ))
    .unwrap();
    mock.end_busy();
    mock.finish(&fixture, &tab, &session);
    let status = svc.chat_send_ledger.status(&record.send_id).unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    assert_eq!(status.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    assert!(session
        .context
        .lock()
        .claimed_sends
        .iter()
        .all(|claim| claim.send_id != record.send_id));
    let receipts = svc
        .pending_delivery_payloads
        .user_sends
        .receipts(&tab)
        .unwrap();
    assert!(receipts.iter().any(
        |receipt| receipt.send_id == record.send_id && receipt.state == ReceiptState::Withdrawn
    ));
    assert!(queued(svc, &tab).is_empty());
}

#[test]
fn queued_input_joins_a_turn_the_agent_started_itself_and_that_turns_end_settles_it() {
    for evidence in [true, false] {
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        {
            let mut state = session.state.lock();
            state.mid_turn_input = true;
            state.mid_turn_reply = RuntimeMidTurnReply::Queued;
        }
        publish_turn(svc, &session, "busy", RuntimeTurnState::Working);
        assert!(session.turn_requests.lock().is_empty());
        mock_turn::track_turn_tasks(&fixture);
        let server = crate::async_runtime::spawn(async move {
            let mut peer = BufReader::new(peer);
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let reply = json!({"id":request["id"],"result":{"outcome":"injected"}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            (peer, request)
        });
        let record = join(svc, &tab, "opaque self-started");
        let (mut peer, request) = crate::async_runtime::block_on(server).unwrap();
        assert_eq!(request["params"]["sendId"], record.send_id.as_str());
        if evidence {
            prove(svc, &session, &record);
        }
        publish_turn(svc, &session, "busy", RuntimeTurnState::Idle);
        mock_turn::settle_turn_tasks(&fixture, &tab, &session);
        assert_eq!(
            state(svc, &record),
            if evidence {
                ChatSendState::Sent
            } else {
                ChatSendState::Unknown
            }
        );
        assert!(queued(svc, &tab).is_empty());
        assert_nothing_written(&mut peer);
    }
}

fn interrupt_source() -> String {
    r#"
module.exports = {
  runtimePlan(ctx, op) {
    if (op.kind === 'interrupt') {
      return {action:{kind:'request',call:{method:'fixture/interrupt',params:{threadId:op.threadId}}},state:null};
    }
    const turn = op.activeTurnId || op.sendId;
    return {action:{kind:'request',call:{method:'fixture/submit',params:{threadId:op.threadId,sendId:op.sendId,text:op.input.text},target:{threadId:op.threadId,turnId:turn}}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'interrupt') return {kind:'complete',result:{kind:'done'},events:[]};
    if (reply.kind === 'error') return {kind:'refused',reason:{code:'provider_refused',message:reply.error.message},beforeAcceptance:false};
    const turn = op.activeTurnId || op.sendId;
    const events = [{kind:'turnState',threadId:op.threadId,turnId:turn,state:'idle',...(reply.value.stopReason === 'cancelled' ? {detail:'interrupted'} : {})}];
    return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:turn},events};
  },
  runtimeReduce(ctx, state, frames) { return {state,events:[]}; }
};
"#
    .into()
}

fn has_failure_stop_row(session: &Session) -> bool {
    session.cache.lock().rows().iter().any(|row| {
        row.system_subtype.as_deref() == Some("turn_stop_reason")
            && row
                .tool_input
                .as_ref()
                .and_then(|input| input.get("stopReason"))
                .and_then(Value::as_str)
                == Some("provider_refused")
    })
}

#[test]
fn a_refused_joined_prompt_does_not_fail_the_turn_and_is_written_once_after_the_turn() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);
    let completed = session.completions.lock().sequence();

    let first = join(svc, &tab, "opaque refused");
    let first_prompt = agent.read();
    assert_eq!(first_prompt["params"]["sendId"], first.send_id.as_str());

    // Non-standard JSON-RPC error code arriving while `busy` is still unanswered.
    agent.refuse(&first_prompt, -32000, "opaque busy permission refusal");
    until(&session, "the refused prompt returns to the queue", || {
        !open(&session, &first) && state(svc, &first) == ChatSendState::Pending
    });
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("busy"),
        "a refused joined prompt must never end the running turn"
    );
    assert_eq!(session.completions.lock().sequence(), completed);
    assert!(!has_failure_stop_row(&session));
    assert_eq!(queued(svc, &tab), [first.send_id.clone()]);
    assert!(
        session.cache.lock().get(&first.send_id).is_none(),
        "the premature written row is withdrawn while the send is held"
    );
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert_nothing_written(&mut agent.0);

    // Finish the running turn normally: the refused send must go out once as the next turn.
    agent.answer(&busy, "end_turn");
    let next_prompt = agent.read();
    assert_eq!(next_prompt["params"]["sendId"], first.send_id.as_str());
    assert_eq!(next_prompt["params"]["text"], "opaque refused");
    assert!(!has_failure_stop_row(&session));

    await_owner_idle(&fixture, &tab);
    prove_turn(svc, &session, &first, &first.send_id);
    agent.answer(&next_prompt, "end_turn");
    until(&session, "the follow-up turn settles", || {
        session.turn_requests.lock().is_empty() && state(svc, &first) == ChatSendState::Sent
    });
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut agent.0);
}

#[test]
fn an_error_from_a_joined_prompt_that_replaced_the_running_one_still_fails_the_turn_and_never_replays(
) {
    for code in [-32602, -32000] {
        let source = source();
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
        let svc = &fixture.service;
        let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);

        let replaced = join(svc, &tab, "opaque replaced");
        let replaced_prompt = agent.read();
        assert_eq!(
            replaced_prompt["params"]["sendId"],
            replaced.send_id.as_str()
        );

        // Agent answers the running prompt FIRST, proving `replaced` took over the turn, then fails it.
        agent.answer(&busy, "end_turn");
        agent.refuse(&replaced_prompt, code, "opaque failure after replacement");
        until(&session, "the failed turn settles", || {
            session.turn_requests.lock().is_empty()
                && session.context.lock().active_turn_id.is_none()
        });
        assert!(
            has_failure_stop_row(&session),
            "error from a prompt that replaced the running one (code {code}) must fail the turn"
        );
        assert_eq!(state(svc, &replaced), ChatSendState::Unknown);
        assert!(queued(svc, &tab).is_empty());
        assert_nothing_written(&mut agent.0);
    }
}

#[test]
fn a_middle_refused_joined_prompt_is_held_while_earlier_and_later_prompts_finish_the_turn() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);

    let first = join(svc, &tab, "opaque first");
    let middle = join(svc, &tab, "opaque middle");
    let third = join(svc, &tab, "opaque third");
    let first_prompt = agent.read();
    let middle_prompt = agent.read();
    let third_prompt = agent.read();

    // `first` replaces `busy`; then `middle` is refused while `first` is still unanswered.
    agent.answer(&busy, "end_turn");
    until(&session, "first takes over the turn", || {
        accepted(&session, &first)
    });
    agent.refuse(&middle_prompt, -32000, "opaque middle refusal");
    until(&session, "middle returns to queue", || {
        !open(&session, &middle) && state(svc, &middle) == ChatSendState::Pending
    });
    assert_eq!(queued(svc, &tab), [middle.send_id.clone()]);
    assert!(!has_failure_stop_row(&session));

    // `first` finishes and `third` replaces it, then `third` finishes the turn normally.
    prove(svc, &session, &first);
    agent.answer(&first_prompt, "end_turn");
    until(&session, "third takes over the turn", || {
        accepted(&session, &third)
    });
    agent.answer(&third_prompt, "end_turn");

    // Once the turn ends, `middle` is written once as the next turn.
    let resent = agent.read();
    assert_eq!(resent["params"]["sendId"], middle.send_id.as_str());
    assert_eq!(resent["params"]["text"], "opaque middle");
    assert!(!has_failure_stop_row(&session));
    assert_eq!(state(svc, &first), ChatSendState::Sent);
    assert_eq!(state(svc, &third), ChatSendState::Sent);

    await_owner_idle(&fixture, &tab);
    prove_turn(svc, &session, &middle, &middle.send_id);
    agent.answer(&resent, "end_turn");
    until(&session, "middle settles as delivered", || {
        session.turn_requests.lock().is_empty() && state(svc, &middle) == ChatSendState::Sent
    });
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut agent.0);
}

#[test]
fn stop_pressed_while_a_refused_joined_prompt_is_held_follows_stop_queue_policy() {
    // Person message held after refusal runs once after Stop interrupts the running turn.
    {
        let source = interrupt_source();
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
        let svc = &fixture.service;
        let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);

        let held = join(svc, &tab, "opaque person after refusal");
        let held_prompt = agent.read();
        agent.refuse(&held_prompt, -32000, "opaque refusal");
        until(&session, "person prompt returns to queue", || {
            !open(&session, &held) && state(svc, &held) == ChatSendState::Pending
        });
        assert_eq!(queued(svc, &tab), [held.send_id.clone()]);

        let stop = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || {
                crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
                    svc, tab,
                ))
                .unwrap()
            }
        });
        let interrupt_req = agent.read();
        assert_eq!(interrupt_req["method"], "fixture/interrupt");
        let reply = json!({"id": interrupt_req["id"], "result": {}});
        crate::async_runtime::block_on(
            agent.0.get_mut().write_all(format!("{reply}\n").as_bytes()),
        )
        .unwrap();
        agent.answer(&busy, "cancelled");
        assert_eq!(stop.join().unwrap()["stopped"], json!(true));

        let next = agent.read();
        assert_eq!(next["params"]["sendId"], held.send_id.as_str());
        assert_eq!(next["params"]["text"], "opaque person after refusal");
        await_owner_idle(&fixture, &tab);
        prove_turn(svc, &session, &held, &held.send_id);
        agent.answer(&next, "end_turn");
        until(&session, "held person message settles", || {
            session.turn_requests.lock().is_empty() && state(svc, &held) == ChatSendState::Sent
        });
        assert_nothing_written(&mut agent.0);
    }

    // Non-person envelope held after refusal stays parked after Stop (never wakes the stopped agent).
    {
        let source = interrupt_source();
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
        let svc = &fixture.service;
        let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);

        let frame = Messenger::from(MessageEnvelope::codeterm_reminder("fixture"))
            .framed_delivery("opaque envelope after refusal")
            .to_message();
        let env = admit_with_token(svc, &tab, &frame, Some("runtime-envelope:fixture"));
        assert!(matches!(
            user_delivery::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        let env_prompt = agent.read();
        agent.refuse(&env_prompt, -32000, "opaque refusal");
        until(&session, "envelope returns to queue", || {
            !open(&session, &env) && state(svc, &env) == ChatSendState::Pending
        });

        let stop = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || {
                crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
                    svc, tab,
                ))
                .unwrap()
            }
        });
        let interrupt_req = agent.read();
        assert_eq!(interrupt_req["method"], "fixture/interrupt");
        let reply = json!({"id": interrupt_req["id"], "result": {}});
        crate::async_runtime::block_on(
            agent.0.get_mut().write_all(format!("{reply}\n").as_bytes()),
        )
        .unwrap();
        agent.answer(&busy, "cancelled");
        assert_eq!(stop.join().unwrap()["stopped"], json!(true));
        await_owner_idle(&fixture, &tab);

        let status = svc.chat_send_ledger.status(&env.send_id).unwrap();
        assert_eq!(status.state, ChatSendState::Pending);
        assert_eq!(status.pending_reason.as_deref(), Some("stopped_by_person"));
        let records = svc
            .pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap();
        assert_eq!(records.len(), 1);
        assert!(records[0].held_after_stop);
        assert_nothing_written(&mut agent.0);
    }
}

#[test]
fn a_refusal_arriving_after_the_turn_ended_stays_uncertain_and_is_never_written_again() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, _busy) = busy_prompt_turn(svc, &tab, peer);

    let late = join(svc, &tab, "opaque late refusal");
    let late_prompt = agent.read();

    // End the turn externally before any refusal arrives.
    publish_turn(svc, &session, "busy", RuntimeTurnState::Idle);
    until(&session, "late joined prompt settles on turn end", || {
        !open(&session, &late)
    });
    agent.refuse(&late_prompt, -32000, "opaque late refusal");
    await_owner_idle(&fixture, &tab);

    assert_eq!(state(svc, &late), ChatSendState::Unknown);
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut agent.0);
}

#[test]
fn an_unreadable_reply_on_a_joined_prompt_stays_uncertain_and_is_never_written_again() {
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut agent, busy) = busy_prompt_turn(svc, &tab, peer);

    let damaged = join(svc, &tab, "opaque damaged reply");
    let damaged_prompt = agent.read();
    let id = &damaged_prompt["id"];

    // Send a malformed JSON line carrying the joined prompt's id BEFORE answering `busy`.
    agent.write_raw(&format!(r#"{{"id":{id},"result":{{"broken":"#));
    agent.answer(&busy, "end_turn");
    until(&session, "damaged joined prompt settles", || {
        session.turn_requests.lock().is_empty()
    });
    await_owner_idle(&fixture, &tab);

    assert_eq!(state(svc, &damaged), ChatSendState::Unknown);
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut agent.0);
}

#[test]
fn a_refused_joined_digest_holds_all_members_and_writes_them_once_after_the_turn() {
    use engine::test_support::{runtime_fixture_with_capabilities, FixtureCapabilities};

    let caps = FixtureCapabilities {
        turn_scoped: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("turn"),
        proves_withdrawal: false,
        ..Default::default()
    };
    let source = source();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_with_capabilities(&source, caps);
    let svc = &fixture.service;
    let session = submit_busy_turn(svc, &tab);
    let mut agent = Agent(BufReader::new(peer));
    let busy = agent.read();
    publish_turn(svc, &session, "busy", RuntimeTurnState::Working);

    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    let tool = |status: &str| AgentRuntimeEvent::ChatItem {
        thread_id: thread.clone(),
        item: ChatMsg {
            id: "tool-1".into(),
            kind: "tool_call".into(),
            tool_flow_id: Some("busy".into()),
            tool_status: Some(status.into()),
            ..Default::default()
        },
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        epoch,
        vec![tool("running")],
        now(),
    ))
    .unwrap();

    let m1 = hold_behind_turn(svc, &tab, "opaque digest one");
    let m2 = hold_behind_turn(svc, &tab, "opaque digest two");

    // Completing the tool flushes [m1, m2] together as one joined digest prompt.
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        epoch,
        vec![tool("completed")],
        now(),
    ))
    .unwrap();
    let digest_prompt = agent.read();
    assert_eq!(digest_prompt["params"]["sendId"], m1.send_id.as_str());
    let wire = digest_prompt["params"]["text"].as_str().unwrap();
    assert!(wire.contains("opaque digest one") && wire.contains("opaque digest two"));

    // Agent refuses the entire joined digest before answering `busy`.
    agent.refuse(&digest_prompt, -32000, "opaque digest refusal");
    until(&session, "both digest members return to the queue", || {
        !open(&session, &m1)
            && state(svc, &m1) == ChatSendState::Pending
            && state(svc, &m2) == ChatSendState::Pending
    });
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("busy")
    );
    assert!(!has_failure_stop_row(&session));
    assert_eq!(queued(svc, &tab), [m1.send_id.clone(), m2.send_id.clone()]);
    assert!(session.cache.lock().get(&m1.send_id).is_none());
    assert!(session.cache.lock().get(&m2.send_id).is_none());
    assert_nothing_written(&mut agent.0);

    // Finish `busy`: both messages go out together once in the next turn and settle together.
    agent.answer(&busy, "end_turn");
    let next_digest = agent.read();
    assert_eq!(next_digest["params"]["sendId"], m1.send_id.as_str());
    let next_wire = next_digest["params"]["text"].as_str().unwrap();
    assert!(next_wire.contains("opaque digest one") && next_wire.contains("opaque digest two"));

    await_owner_idle(&fixture, &tab);
    prove_turn(svc, &session, &m1, &m1.send_id);
    agent.answer(&next_digest, "end_turn");
    until(&session, "both digest members settle delivered", || {
        session.turn_requests.lock().is_empty()
            && state(svc, &m1) == ChatSendState::Sent
            && state(svc, &m2) == ChatSendState::Sent
    });
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut agent.0);
}
