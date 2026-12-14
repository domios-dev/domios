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
            turn_id: "busy".into(),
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
    assert!(status.error.unwrap().starts_with(RPC_KEPT_BY_AGENT));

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
        let (release, joined, _next, _server) = steering_turn_server(peer, json!("injected"));
        let session = submit_busy_turn(svc, &tab);
        {
            let mut state = session.state.lock();
            state.mid_turn_input = true;
            state.mid_turn_reply = RuntimeMidTurnReply::Queued;
        }
        let record = join(svc, &tab, "opaque queued");
        crate::async_runtime::block_on(joined).unwrap();
        assert!(open(&session, &record));
        if evidence {
            prove(svc, &session, &record);
            assert_eq!(state(svc, &record), ChatSendState::Sent);
        }
        release.send(()).unwrap();
        until(&session, "the turn end settles the queued input", || {
            session.turn_requests.lock().is_empty()
        });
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
    let (release, joined, _next, _server) = steering_turn_server(peer, json!("injected"));
    let session = submit_busy_turn(svc, &tab);
    {
        let mut state = session.state.lock();
        state.mid_turn_input = true;
        state.mid_turn_reply = RuntimeMidTurnReply::Queued;
    }
    let record = join(svc, &tab, "opaque withdrawn");
    crate::async_runtime::block_on(joined).unwrap();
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
    release.send(()).unwrap();
    until(
        &session,
        "the turn end leaves the withdrawn send alone",
        || session.turn_requests.lock().is_empty(),
    );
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
        until(&session, "the turn end settles the input", || {
            session.turn_requests.lock().is_empty()
        });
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
