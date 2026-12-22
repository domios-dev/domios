use super::super::engine::test_support::runtime_fixture_turn_scoped;
use super::*;
use crate::service::parked_user_delivery::test_support::await_owner_idle;
use crate::service::parked_user_delivery::UserDrain;
use serde_json::{json, Value};
use std::{
    pin::Pin,
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

mod drain;
mod joined_input;
mod mock_turn;
use mock_turn::MockTurn;

const SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const turn = op.activeTurnId || op.sendId;
    return {action:{kind:'request',call:{method:'fixture/submit',params:{threadId:op.threadId,sendId:op.sendId,text:op.input.text},target:{threadId:op.threadId,turnId:turn}}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (reply.kind === 'error') return {kind:'refused',reason:{code:'provider_refused',message:reply.error.message},beforeAcceptance:false};
    if (reply.value.outcome === 'promptRequired') return {kind:'refused',reason:{code:'provider_refused',message:'opaque'},beforeAcceptance:true};
    const turn = op.activeTurnId || op.sendId;
    const events = reply.value.outcome ? [] : [{kind:'turnState',threadId:op.threadId,turnId:turn,state:'idle'}];
    return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:turn},events};
  },
  runtimeReduce(ctx, state, frames) { return {state,events:[]}; }
};
"#;

fn turn_state(thread: &str, turn: &str, state: RuntimeTurnState) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: thread.into(),
        turn_id: Some(turn.into()),
        parent_thread_id: None,
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
    }
}

fn publish_turn(svc: &ServiceContext, session: &Arc<Session>, turn: &str, state: RuntimeTurnState) {
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![turn_state(&thread, turn, state)],
        now(),
    ))
    .unwrap();
}

fn running_turn(svc: &ServiceContext, tab: &str) -> (Arc<Session>, String) {
    svc.bind_user_send_owner();
    let session = engine::for_tab(tab).unwrap();
    publish_turn(svc, &session, "running", RuntimeTurnState::Working);
    let nonce = session.context.lock().binding_nonce.clone();
    (session, nonce)
}

fn admit(svc: &ServiceContext, tab: &str, text: &str) -> UserSendRecord {
    admit_with_token(svc, tab, text, None)
}

fn admit_with_token(
    svc: &ServiceContext,
    tab: &str,
    text: &str,
    token: Option<&str>,
) -> UserSendRecord {
    let store = &svc.pending_delivery_payloads.user_sends;
    let reservation = store
        .reserve(
            svc.user_send_authority(tab).unwrap(),
            token.map(str::to_owned),
            || svc.chat_send_ledger.reserve_identity(),
        )
        .unwrap();
    let record = store.admit(&reservation, text, text, None).unwrap();
    drop(reservation);
    svc.chat_send_ledger.admit_user(&record);
    record
}

fn state(svc: &ServiceContext, record: &UserSendRecord) -> ChatSendState {
    svc.chat_send_ledger.status(&record.send_id).unwrap().state
}

fn assert_delivered_row(
    svc: &ServiceContext,
    session: &Session,
    record: &UserSendRecord,
    content: &str,
) {
    use crate::service::chat_send_transaction::SourceRecord;

    let thread = session.context.lock().thread_id.clone().unwrap();
    let cache = session.cache.lock();
    let item = cache.get(&record.send_id).expect("delivered user row");
    assert_eq!(item.content, content);
    assert!(chrono::DateTime::parse_from_rfc3339(item.timestamp.as_deref().unwrap()).is_ok());
    let status = svc.chat_send_ledger.status(&record.send_id).unwrap();
    assert_eq!(status.state, ChatSendState::Sent);
    assert_eq!(status.correlation_id, record.client_token);
    let source = status.matched_row.expect("exact delivered row").source;
    assert_eq!(source.source_session_id, thread);
    assert_eq!(
        source.record,
        SourceRecord::Structured {
            thread_id: thread,
            item_id: item.id.clone()
        }
    );
}

fn queued(svc: &ServiceContext, tab: &str) -> Vec<String> {
    svc.pending_delivery_payloads
        .user_sends
        .queued(tab)
        .unwrap()
        .into_iter()
        .map(|record| record.send_id)
        .collect()
}

fn assert_nothing_written(peer: &mut BufReader<DuplexStream>) {
    assert!(matches!(
        Pin::new(peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));
}

#[test]
fn a_tool_result_carries_held_messages_in_order_once_and_only_its_ack_delivers_them() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, nonce) = running_turn(svc, &tab);
    let first = admit(svc, &tab, "opaque first");
    let frame = Messenger::from(MessageEnvelope::codeterm_reminder("fixture"))
        .framed_delivery("opaque second")
        .to_message();
    let second = admit_with_token(svc, &tab, &frame, Some("runtime-envelope:fixture"));

    let text = svc
        .claim_inbound_tool_messages(&tab, &nonce, "claim")
        .unwrap()
        .expect("held input rides the tool result");
    assert!(text.find("opaque first").unwrap() < text.find("opaque second").unwrap());
    assert!(text.contains(&first.send_id) && text.contains(&second.send_id));

    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, &nonce, "other")
            .unwrap(),
        None,
        "claimed input is never offered to a second tool result"
    );
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert!(queued(svc, &tab).is_empty());
    for record in [&first, &second] {
        assert_ne!(
            state(svc, record),
            ChatSendState::Sent,
            "a claim alone proves nothing reached the agent"
        );
    }

    svc.settle_inbound_tool_messages(&tab, &nonce, "claim", true)
        .unwrap();
    assert_delivered_row(svc, &session, &first, "opaque first");
    assert_delivered_row(svc, &session, &second, "opaque second");
    svc.settle_inbound_tool_messages(&tab, &nonce, "claim", true)
        .unwrap();
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    let mut peer = BufReader::new(peer);
    assert_nothing_written(&mut peer);
}

#[test]
fn claims_belong_to_this_launchs_running_turn() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, nonce) = running_turn(svc, &tab);
    let record = admit(svc, &tab, "opaque");

    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, "foreign", "foreign")
            .unwrap(),
        None
    );
    session.prompts_cancelled.store(true, Ordering::Release);
    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, &nonce, "cancelling")
            .unwrap(),
        None,
        "an interrupted agent may discard the tool result"
    );
    session.prompts_cancelled.store(false, Ordering::Release);
    // Drive the owner explicitly so Idle does not drain the queued send before the idle-claim check.
    svc.pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .running
        .store(true, Ordering::Release);
    publish_turn(svc, &session, "running", RuntimeTurnState::Idle);
    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, &nonce, "idle")
            .unwrap(),
        None,
        "with no turn running the ordinary prompt owns the send"
    );
    assert_eq!(queued(svc, &tab), [record.send_id]);
}

#[test]
fn a_claim_stops_at_the_first_send_that_cannot_ride_a_tool_result() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (_session, nonce) = running_turn(svc, &tab);
    admit(svc, &tab, "opaque text");
    let command = admit(svc, &tab, "/opaque-command");
    let after = admit(svc, &tab, "opaque after");

    let text = svc
        .claim_inbound_tool_messages(&tab, &nonce, "claim")
        .unwrap()
        .unwrap();
    assert!(text.contains("opaque text"));
    assert!(!text.contains("opaque-command") && !text.contains("opaque after"));
    assert_eq!(
        queued(svc, &tab),
        [command.send_id, after.send_id],
        "order is kept: nothing overtakes the command"
    );
}

#[test]
fn a_message_too_long_for_a_tool_result_stays_held_for_the_turn_end() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (_session, nonce) = running_turn(svc, &tab);
    let long = admit(svc, &tab, &"x".repeat(TOOL_BUDGET_BYTES + 1));
    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, &nonce, "claim")
            .unwrap(),
        None
    );
    assert_eq!(queued(svc, &tab), [long.send_id]);
}

#[test]
fn a_claim_whose_text_never_reached_the_tool_server_returns_to_the_queue_in_order() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (_session, nonce) = running_turn(svc, &tab);
    let first = admit(svc, &tab, "opaque first");
    let second = admit(svc, &tab, "opaque second");
    svc.claim_inbound_tool_messages(&tab, &nonce, "lost-reply")
        .unwrap()
        .unwrap();
    svc.settle_inbound_tool_messages(&tab, &nonce, "lost-reply", false)
        .unwrap();
    assert_eq!(
        queued(svc, &tab),
        [first.send_id.clone(), second.send_id.clone()]
    );
    assert_eq!(state(svc, &first), ChatSendState::Pending);
    // The release wakes the user owner, whose drain holds the queue until it settles.
    await_owner_idle(&fixture, &tab);

    let again = svc
        .claim_inbound_tool_messages(&tab, &nonce, "next")
        .unwrap()
        .expect("a proven unwritten claim can be claimed once more");
    assert!(again.contains(&first.send_id) && again.contains(&second.send_id));
    svc.settle_inbound_tool_messages(&tab, &nonce, "next", true)
        .unwrap();
    assert_eq!(state(svc, &first), ChatSendState::Sent);
}

#[test]
fn an_unacknowledged_claim_is_uncertain_when_the_turn_ends_and_is_never_replayed() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, nonce) = running_turn(svc, &tab);
    let record = admit(svc, &tab, "opaque");
    svc.claim_inbound_tool_messages(&tab, &nonce, "unacknowledged")
        .unwrap()
        .unwrap();

    publish_turn(svc, &session, "running", RuntimeTurnState::Idle);
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert_eq!(state(svc, &record), ChatSendState::Unknown);
    assert!(queued(svc, &tab).is_empty());
    let mut peer = BufReader::new(peer);
    assert_nothing_written(&mut peer);

    svc.settle_inbound_tool_messages(&tab, &nonce, "unacknowledged", true)
        .unwrap();
    assert_eq!(
        state(svc, &record),
        ChatSendState::Sent,
        "a late acknowledgement is still exact evidence"
    );
}

#[test]
fn a_new_turn_in_the_same_launch_cannot_keep_an_old_tool_claim_alive() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, nonce) = running_turn(svc, &tab);
    svc.pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .running
        .store(true, Ordering::Release);
    let record = admit(svc, &tab, "opaque previous turn");
    svc.claim_inbound_tool_messages(&tab, &nonce, "previous-turn")
        .unwrap()
        .unwrap();
    publish_turn(svc, &session, "running", RuntimeTurnState::Idle);
    publish_turn(svc, &session, "next", RuntimeTurnState::Working);

    settle_abandoned_tool_claims(svc, &tab);
    assert_eq!(state(svc, &record), ChatSendState::Unknown);
    assert!(queued(svc, &tab).is_empty());
    assert_eq!(
        svc.claim_inbound_tool_messages(&tab, &nonce, "new-tool")
            .unwrap(),
        None
    );
    svc.settle_inbound_tool_messages(&tab, &nonce, "previous-turn", false)
        .unwrap();
    assert_eq!(state(svc, &record), ChatSendState::Unknown);
    assert!(queued(svc, &tab).is_empty());
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("next")
    );
    let mut peer = BufReader::new(peer);
    assert_nothing_written(&mut peer);
}

fn submit_busy_turn(svc: &ServiceContext, tab: &str) -> Arc<Session> {
    svc.bind_user_send_owner();
    let session = engine::for_tab(tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let operation = {
        let context = session.context.lock();
        RuntimeOperation::SubmitTurn {
            thread_id: context.thread_id.clone().unwrap(),
            active_turn_id: None,
            send_id: "busy".into(),
            input: TurnInput {
                text: "opaque busy".into(),
                attachments: Vec::new(),
            },
            settings: RuntimeSettings::default(),
        }
    };
    let (_, written) =
        crate::async_runtime::block_on(engine::run_submit(svc, &session, &process, operation));
    assert!(written);
    session
}

fn hold_behind_turn(svc: &ServiceContext, tab: &str, text: &str) -> UserSendRecord {
    let record = admit(svc, tab, text);
    assert!(matches!(
        user_delivery::drain(svc, tab).unwrap(),
        UserDrain::Idle
    ));
    assert_eq!(state(svc, &record), ChatSendState::Pending);
    record
}

#[test]
fn messages_held_at_turn_end_go_out_as_one_framed_digest_in_order_and_settle_together() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let held = ["opaque first", "opaque second", "opaque third"]
        .map(|text| hold_behind_turn(svc, &tab, text));

    mock.end_busy();
    let digest = mock.next();
    assert_eq!(digest["params"]["sendId"], held[0].send_id.as_str());
    let wire = digest["params"]["text"].as_str().unwrap();
    let frame = codeterm_wire::domios::parse_message(wire).expect("one complete leading frame");
    assert_eq!(frame.attr("context"), Some(DIGEST_CONTEXT));
    let mut from = 0;
    for (record, text) in held
        .iter()
        .zip(["opaque first", "opaque second", "opaque third"])
    {
        let id = wire
            .find(&record.send_id)
            .expect("each message is identified");
        let body = wire.find(text).unwrap();
        assert!(from <= id && id < body, "arrival order is preserved");
        from = body;
    }
    // Wait for the writer receipt and digest member handoff before injecting direct evidence.
    await_owner_idle(&fixture, &tab);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        epoch,
        vec![AgentRuntimeEvent::SendEvidence {
            thread_id: thread,
            send_id: held[0].send_id.clone(),
            turn_id: held[0].send_id.clone(),
            item_id: None,
        }],
        now(),
    ))
    .unwrap();
    mock.accept(&digest);
    mock.finish(&fixture, &tab, &session);
    assert_eq!(state(svc, &held[0]), ChatSendState::Sent);
    assert_delivered_row(svc, &session, &held[1], "opaque second");
    assert_delivered_row(svc, &session, &held[2], "opaque third");
}

#[test]
fn a_digest_never_folds_past_a_send_that_needs_its_own_prompt() {
    let (fixture, tab, peer, cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let epoch = session.context.lock().epoch;
    hold_behind_turn(svc, &tab, "opaque first");
    let command = hold_behind_turn(svc, &tab, "/opaque-command");

    mock.end_busy();
    let first = mock.next();
    assert_eq!(
        first["params"]["text"], "opaque first",
        "a lone message keeps its own wire text"
    );
    assert_eq!(queued(svc, &tab), [command.send_id.clone()]);

    mock.accept(&first);
    let request = mock.next();
    assert_eq!(request["params"]["sendId"], command.send_id);
    assert_eq!(request["params"]["text"], "/opaque-command");
    mock.accept(&request);
    mock.finish(&fixture, &tab, &session);
    assert!(Arc::ptr_eq(&session, &engine::for_tab(&tab).unwrap()));
    assert_eq!(session.context.lock().epoch, epoch);
    drop(cleanup);
}

fn claimed_head(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
) -> (UserSendRecord, UserSendRecord, RuntimeContext) {
    svc.bind_user_send_owner();
    let head = admit(svc, tab, "opaque head");
    let member = admit(svc, tab, "opaque member");
    let context = session.context.lock().clone();
    let store = &svc.pending_delivery_payloads.user_sends;
    assert!(store.claim(&head, context.thread_id.as_deref()).unwrap());
    assert!(svc.chat_send_ledger.begin_user_handoff(
        &head,
        "opaque head",
        svc.chat_send_anchor(tab)
    ));
    (head, member, context)
}

#[test]
fn a_digest_that_never_reached_the_writer_returns_every_member_to_the_queue() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let (head, member, context) = claimed_head(svc, &tab, &session);
    let digest = begin_digest(svc, &tab, &session, &head, "opaque head", &context).unwrap();
    assert!(queued(svc, &tab).is_empty());

    finish_digest(svc, &tab, &session, digest, true, Err("opaque".into()));
    assert_eq!(queued(svc, &tab), [member.send_id.clone()]);
    assert_eq!(state(svc, &member), ChatSendState::Pending);
    assert!(!svc.chat_send_ledger.has_rpc_handoff(&member.send_id));
}

#[test]
fn a_digest_with_an_uncertain_write_leaves_every_member_uncertain_and_never_replays() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let (head, member, context) = claimed_head(svc, &tab, &session);
    let digest = begin_digest(svc, &tab, &session, &head, "opaque head", &context).unwrap();

    finish_digest(
        svc,
        &tab,
        &session,
        digest,
        false,
        Err("submit_unconfirmed: opaque".into()),
    );
    assert!(queued(svc, &tab).is_empty());
    assert_eq!(state(svc, &member), ChatSendState::Unknown);
}

#[test]
fn an_agent_that_declared_it_takes_a_send_into_its_running_turn_without_waiting_for_the_end() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    mock.expect_steer("injected");
    session.state.lock().mid_turn_input = true;

    let record = admit(svc, &tab, "opaque steer");
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    let steer = mock.joined();
    assert_eq!(steer["params"]["sendId"], record.send_id.as_str());
    assert_eq!(state(svc, &record), ChatSendState::Sent);
    assert!(queued(svc, &tab).is_empty());
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("busy"),
        "the running turn still owns its end"
    );
    assert!(!session.turn_requests.lock().contains_key(&record.send_id));

    mock.end_busy();
    mock.finish(&fixture, &tab, &session);
}

#[test]
fn input_the_agent_declined_stays_held_and_is_written_once_when_the_turn_ends() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    mock.expect_steer("promptRequired");
    session.state.lock().mid_turn_input = true;

    let record = admit(svc, &tab, "opaque declined");
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::ZeroWriteRefusal { .. }
    ));
    mock.joined();
    assert_eq!(state(svc, &record), ChatSendState::Pending);
    assert_eq!(queued(svc, &tab), [record.send_id.clone()]);
    assert!(!svc.chat_send_ledger.has_rpc_handoff(&record.send_id));

    mock.end_busy();
    let prompt = mock.next();
    assert_eq!(prompt["params"]["sendId"], record.send_id.as_str());
    mock.accept(&prompt);
    mock.finish(&fixture, &tab, &session);
}

#[test]
fn a_command_waits_for_the_turn_even_when_the_agent_takes_input_into_it() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    session.state.lock().mid_turn_input = true;

    let command = hold_behind_turn(svc, &tab, "/opaque-command");
    assert_eq!(
        svc.chat_send_ledger
            .status(&command.send_id)
            .unwrap()
            .pending_reason
            .as_deref(),
        Some(turn_requests::ACTIVE_TURN_HOLD)
    );
    assert_eq!(queued(svc, &tab), [command.send_id.clone()]);
    mock.end_busy();
    let prompt = mock.next();
    assert_eq!(prompt["params"]["sendId"], command.send_id);
    mock.accept(&prompt);
    mock.finish(&fixture, &tab, &session);
}

fn persist_trace(
    events: Vec<codeterm_types::trace::Event>,
    send_id: &str,
) -> Vec<codeterm_types::trace::Event> {
    let dir = tempfile::tempdir().unwrap();
    let mut sink = codeterm_types::trace::Sink::open(dir.path(), true).unwrap();
    for event in events {
        sink.append(&event).unwrap();
    }
    drop(sink);
    codeterm_types::trace::select(
        &codeterm_types::trace::read(dir.path()).unwrap(),
        send_id,
        0,
    )
}

#[test]
fn stage_trace_separates_active_turn_hold_tool_claim_write_ack_evidence_and_response() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, nonce) = running_turn(svc, &tab);
    let (thread, provider) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), session.provider.clone())
    };
    let payload = "opaque-tool-stage-payload";
    let mut send_id = String::new();
    let events = crate::flow_trace::test_capture::capture(|| {
        let record = admit(svc, &tab, payload);
        send_id = record.send_id.clone();
        assert!(matches!(
            user_delivery::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        let text = svc
            .claim_inbound_tool_messages(&tab, &nonce, "claim")
            .unwrap()
            .expect("held send claimed for tool result");
        assert!(text.contains(&send_id));
        assert_eq!(state(svc, &record), ChatSendState::Pending);
        svc.settle_inbound_tool_messages(&tab, &nonce, "claim", true)
            .unwrap();
        assert_eq!(state(svc, &record), ChatSendState::Sent);
        crate::flow_trace::SourceCursor::rpc(
            &tab,
            &provider,
            &thread,
            Some(&nonce),
            &ChatMsg {
                id: "assistant-tool-reply".into(),
                kind: "assistant".into(),
                tool_flow_id: Some("running".into()),
                content: "opaque reply".into(),
                ..Default::default()
            },
        );
    });
    let mut peer = BufReader::new(peer);
    assert_nothing_written(&mut peer);

    let chain = persist_trace(events, &send_id);
    let positions: Vec<usize> = [
        ("send.started", "accepted"),
        ("send.held", "active_turn"),
        ("send.claimed", "tool_result"),
        ("send.written", "rpc"),
        ("trace.link", "protocol_turn"),
        ("send.delivered", "exact_turn"),
        ("transcript.append", "own_user_turn"),
        ("transcript.assistant", "protocol_turn"),
    ]
    .into_iter()
    .map(|(stage, outcome)| {
        chain
            .iter()
            .position(|event| event.stage == stage && event.outcome == outcome)
            .unwrap_or_else(|| panic!("missing stage {stage} ({outcome}) in {chain:?}"))
    })
    .collect();
    assert!(positions.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(codeterm_types::trace::gaps(&chain).is_empty());
    assert!(chain
        .iter()
        .all(|event| !event.detail.contains(payload) && !event.outcome.contains(payload)));
}

#[test]
fn digest_and_abandoned_claim_traces_distinguish_zero_write_release_from_postwrite_uncertainty() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let (head, member, context) = claimed_head(svc, &tab, &session);
    let digest_events = crate::flow_trace::test_capture::capture(|| {
        let digest = begin_digest(svc, &tab, &session, &head, "opaque head", &context).unwrap();
        finish_digest(svc, &tab, &session, digest, true, Err("opaque".into()));
        let digest = begin_digest(svc, &tab, &session, &head, "opaque head", &context).unwrap();
        finish_digest(
            svc,
            &tab,
            &session,
            digest,
            false,
            Err("submit_unconfirmed: opaque".into()),
        );
    });
    let member_stages: Vec<(&str, &str)> = digest_events
        .iter()
        .filter(|event| event.trace_id == member.send_id)
        .map(|event| (event.stage.as_str(), event.outcome.as_str()))
        .collect();
    assert_eq!(
        member_stages,
        vec![
            ("send.claimed", "digest_member"),
            ("send.released", "zero_write_digest"),
            ("send.claimed", "digest_member"),
            ("send.uncertain", "postwrite_digest"),
        ]
    );

    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, nonce) = running_turn(svc, &tab);
    // Drive the owner explicitly so abandoned-claim settlement runs inside the thread-local capture.
    svc.pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .running
        .store(true, Ordering::Release);
    let mut abandoned_id = String::new();
    let abandoned_events = crate::flow_trace::test_capture::capture(|| {
        let record = admit(svc, &tab, "opaque abandoned");
        abandoned_id = record.send_id.clone();
        svc.claim_inbound_tool_messages(&tab, &nonce, "unacknowledged")
            .unwrap()
            .unwrap();
        publish_turn(svc, &session, "running", RuntimeTurnState::Idle);
        assert!(matches!(
            user_delivery::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        assert_eq!(state(svc, &record), ChatSendState::Unknown);
    });
    let abandoned_stages: Vec<(&str, &str)> = abandoned_events
        .iter()
        .filter(|event| event.trace_id == abandoned_id)
        .map(|event| (event.stage.as_str(), event.outcome.as_str()))
        .collect();
    assert_eq!(
        abandoned_stages,
        vec![
            ("send.started", "accepted"),
            ("send.claimed", "tool_result"),
            ("send.uncertain", "abandoned_tool_claim"),
        ]
    );
}

#[test]
fn begin_digest_keeps_owner_and_envelope_classes_separate_while_folding_each_class() {
    // Part 1: [env1, m_requeued, env2] never mixes owner text and agent envelopes in one frame;
    // the owner message runs first and the envelopes batch together in their own arrival order.
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let (thread, nonce) = {
        let context = session.context.lock();
        (
            context.thread_id.clone().unwrap(),
            context.binding_nonce.clone(),
        )
    };
    let env1_text = "<domios from=\"tab\" label=\"Worker\">first envelope</domios>";
    let env2_text = "<domios from=\"tab\" label=\"Worker\">second envelope</domios>";
    let env1 = admit_with_token(svc, &tab, env1_text, Some("runtime-envelope:fifo-1"));
    let m_requeued = admit_with_token(svc, &tab, "requeued person", Some("corr-requeued"));
    let env2 = admit_with_token(svc, &tab, env2_text, Some("runtime-envelope:fifo-2"));

    let store = &svc.pending_delivery_payloads.user_sends;
    assert!(store.claim(&m_requeued, Some(thread.as_str())).unwrap());
    store.finish_handoff(&m_requeued, false).unwrap();
    assert!(matches!(
        store
            .commit_withdrawn_requeue(&tab, &m_requeued.send_id, &nonce)
            .unwrap(),
        crate::service::pending_delivery_payloads::user_sends::continuity::WithdrawnRequeue::PersonNextTurn(_)
    ));
    let queued = store.queued(&tab).unwrap();
    assert_eq!(
        queued
            .iter()
            .map(|r| r.send_id.as_str())
            .collect::<Vec<_>>(),
        vec![
            env1.send_id.as_str(),
            m_requeued.send_id.as_str(),
            env2.send_id.as_str()
        ]
    );
    assert!(queued[1].requeued_after_stop);

    let (env1_id, mr_id) = (env1.send_id.clone(), m_requeued.send_id.clone());
    mock_turn::track_turn_tasks(&fixture);
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut seen = Vec::new();
        for idx in 1..=2 {
            let mut line = String::new();
            let bytes = tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
                .await
                .unwrap_or_else(|_| panic!("timed out waiting for mixed-class submit #{idx}"))
                .unwrap();
            assert!(
                bytes > 0,
                "unexpected peer EOF before mixed-class submit #{idx}"
            );
            let req: Value = serde_json::from_str(&line).unwrap();
            seen.push((
                req["params"]["sendId"].as_str().unwrap().to_owned(),
                req["params"]["text"].as_str().unwrap().to_owned(),
            ));
            let reply = json!({"id": req["id"], "result": {}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        (peer, seen)
    });

    svc.wake_user_owner_on_state_change(&tab);
    let (mut peer, seen) = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for mixed-class drain server")
            .unwrap()
    });
    mock_turn::settle_turn_tasks(&fixture, &tab, &session);
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0], (mr_id, "requeued person".to_owned()));
    assert_eq!(seen[1].0, env1_id);
    assert!(!seen[1].1.contains("requeued person"));
    let first_pos = seen[1].1.find("first envelope").expect("env1 in digest");
    let second_pos = seen[1].1.find("second envelope").expect("env2 in digest");
    assert!(first_pos < second_pos);
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));

    // Part 2: [env1, env2] with no intervening requeued_after_stop still folds into one digest.
    let (fixture2, tab2, _peer2, _cleanup2) = runtime_fixture_turn_scoped(SOURCE);
    let svc2 = &fixture2.service;
    svc2.bind_user_send_owner();
    let session2 = engine::for_tab(&tab2).unwrap();
    let context2 = session2.context.lock().clone();
    let a = admit_with_token(svc2, &tab2, env1_text, Some("runtime-envelope:fold-1"));
    let b = admit_with_token(svc2, &tab2, env2_text, Some("runtime-envelope:fold-2"));
    let digest = begin_digest(svc2, &tab2, &session2, &a, env1_text, &context2)
        .expect("adjacent envelopes without requeued_after_stop still fold into one digest");
    assert_eq!(digest.members.len(), 1);
    assert_eq!(digest.members[0].0.send_id, b.send_id);
}

#[test]
fn digest_head_row_survives_sync_active_turn_so_member_is_not_shown_twice() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let head = admit_with_token(
        svc,
        &tab,
        "<domios from=\"cli\">first cli message</domios>",
        Some("runtime-envelope:cli-1"),
    );
    let member = admit_with_token(
        svc,
        &tab,
        "<domios from=\"cli\">second cli message</domios>",
        Some("runtime-envelope:cli-2"),
    );

    mock_turn::track_turn_tasks(&fixture);
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        let bytes = tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for digest submit")
            .unwrap();
        assert!(bytes > 0);
        let req: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({"id": req["id"], "result": {}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        (peer, req)
    });

    svc.wake_user_owner_on_state_change(&tab);
    let (mut peer, req) = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for digest server")
            .unwrap()
    });
    mock_turn::settle_turn_tasks(&fixture, &tab, &session);
    assert_eq!(req["params"]["sendId"], head.send_id);
    assert!(req["params"]["text"]
        .as_str()
        .unwrap()
        .contains("inbound-digest"));
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));

    let rows = session.cache.lock().snapshot();
    let head_row = rows
        .iter()
        .find(|row| row.id == head.send_id)
        .expect("head row published");
    assert_eq!(head_row.content, "first cli message");
    assert_ne!(head_row.from_context.as_deref(), Some("inbound-digest"));
    assert!(!head_row.content.contains("second cli message"));

    let member_row = rows
        .iter()
        .find(|row| row.id == member.send_id)
        .expect("member row published");
    assert_eq!(member_row.content, "second cli message");

    let member_mentions = rows
        .iter()
        .filter(|row| row.content.contains("second cli message"))
        .count();
    assert_eq!(member_mentions, 1);
}

#[test]
fn digest_budget_respects_provider_max_message_bytes() {
    assert_eq!(digest_budget_bytes(None), DIGEST_BUDGET_BYTES);
    assert_eq!(digest_budget_bytes(Some(180_000)), 180_000);
    assert_eq!(
        digest_budget_bytes(Some(DIGEST_BUDGET_BYTES * 2)),
        DIGEST_BUDGET_BYTES
    );
}

#[test]
fn owner_digest_combines_requeued_and_unwritten_input_with_media_in_admission_order() {
    use crate::service::messenger::WorkOrigin;
    use crate::service::pending_delivery_payloads::user_sends::continuity::WithdrawnRequeue;

    let (fixture, tab, _peer, _cleanup) =
        super::super::engine::test_support::runtime_fixture_with(SOURCE);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let store = &svc.pending_delivery_payloads.user_sends;
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.as_deref().unwrap();
    let admit_owner = |text| {
        let reservation = store
            .reserve(svc.user_send_authority(&tab).unwrap(), None, || {
                svc.chat_send_ledger.reserve_identity()
            })
            .unwrap();
        let record = store
            .admit_with_follow_up_deferred_with_origin(
                &reservation,
                text,
                text,
                None,
                None,
                false,
                false,
                WorkOrigin::DirectOwner,
            )
            .unwrap();
        svc.chat_send_ledger.admit_user(&record);
        record
    };
    let first = r#"opaque first <domios type="attachment" kind="image" path="/images/a.png" />"#;
    let next = r#"opaque second <domios type="attachment" kind="voice" path="/audio/b.wav" />"#;
    let head = admit_owner(first);
    let member = admit_owner(next);
    let admissions = super::super::events::StopAdmissions::capture(
        store.records(&tab).unwrap(),
        &context.binding_nonce,
    );
    session.maps.lock().mark_stop_batch(&context, admissions);
    let later = admit_owner("opaque later");
    assert!(store.claim(&head, Some(thread)).unwrap());
    store.finish_handoff(&head, false).unwrap();
    let WithdrawnRequeue::PersonNextTurn(head) = store
        .commit_withdrawn_requeue(&tab, &head.send_id, &context.binding_nonce)
        .unwrap()
    else {
        panic!("proven unread owner input must rejoin the queue");
    };
    assert!(store.claim(&head, Some(thread)).unwrap());
    let digest = begin_digest(svc, &tab, &session, &head, first, &context).unwrap();
    assert_eq!(digest.input.work_origin(), WorkOrigin::DirectOwner);
    assert_eq!(digest.members.len(), 1);
    assert_eq!(digest.members[0].0.send_id, member.send_id);
    let input = super::super::transport::runtime_input(&digest.input).unwrap();
    assert!(input.text.find(first).unwrap() < input.text.find(next).unwrap());
    let paths = input
        .attachments
        .iter()
        .map(|attachment| attachment.path.as_deref().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(paths, ["/images/a.png", "/audio/b.wav"]);
    let displayed_head = session.maps.lock().written_input_row(
        &head.send_id,
        thread,
        &input.text,
        &input.attachments,
    );
    assert_eq!(displayed_head.content, first);
    assert_eq!(displayed_head.attachments.unwrap(), input.attachments[..1]);
    assert_eq!(queued(svc, &tab), [later.send_id]);
}

#[test]
fn owner_digest_live_cache_and_serialized_events_keep_quoted_frames_literal_while_routed_keeps_card(
) {
    use crate::service::agent_runtime::model::WorkOrigin;
    use codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION;

    let (fixture, tab, session) = ready_session();
    let svc = &fixture.service;
    let store = &svc.pending_delivery_payloads.user_sends;
    let context = session.context.lock().clone();
    let thread = context.thread_id.as_deref().unwrap();
    let admit_owner = |text: &str| {
        let reservation = store
            .reserve(svc.user_send_authority(&tab).unwrap(), None, || {
                svc.chat_send_ledger.reserve_identity()
            })
            .unwrap();
        let record = store
            .admit_with_follow_up_deferred_with_origin(
                &reservation,
                text,
                text,
                None,
                None,
                false,
                false,
                WorkOrigin::DirectOwner,
            )
            .unwrap();
        svc.chat_send_ledger.admit_user(&record);
        record
    };

    let frame_only = r#"<domios from="tab" label="Peer" tab="a1b2c3d4">frame-only</domios>"#;
    let preface_own_line = "Include this marker too. The quoted example is literal owner text:\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">example</domios>";
    let head = admit_owner(frame_only);
    let member = admit_owner(preface_own_line);
    assert!(store.claim(&head, Some(thread)).unwrap());

    let digest = begin_digest(svc, &tab, &session, &head, frame_only, &context).unwrap();
    let input = super::super::transport::runtime_input(&digest.input).unwrap();
    let mut head_row = session.maps.lock().written_input_row(
        &head.send_id,
        thread,
        &input.text,
        &input.attachments,
    );
    head_row.id = super::super::events::RuntimeMaps::written_input_id(thread, &head.send_id);
    session.cache.lock().reconcile(head_row);
    settle_digest(svc, &tab, &session, digest, Ok(()), false, false);

    // Exact live-cache reload path (`runtime_stored::start_runtime` reads `session.cache.tail(200)`
    // and normalizes each row with `ChatMsg::with_segments` before serializing `tab-chat-msg`).
    let emitted: Vec<serde_json::Value> = session
        .cache
        .lock()
        .tail(200)
        .into_iter()
        .map(|row| serde_json::to_value(row.with_segments()).unwrap())
        .collect();
    for (id, expected_text) in [
        (&head.send_id, frame_only),
        (&member.send_id, preface_own_line),
    ] {
        let row = emitted
            .iter()
            .find(|row| row["id"].as_str() == Some(id.as_str()))
            .expect("owner batch row in live cache");
        assert_eq!(row["type"], "user");
        assert_eq!(row["content"], expected_text);
        assert!(row.get("inboundKind").is_none());
        assert_eq!(row["segmentsVersion"], ENVELOPE_GRAMMAR_VERSION);
        assert_eq!(
            row["segments"],
            serde_json::json!([{ "type": "text", "text": expected_text }])
        );
    }

    // Genuine host-framed routed batch keeps its sender card (`inboundKind` and `frame` segment).
    let (fixture2, tab2, session2) = ready_session();
    let svc2 = &fixture2.service;
    let store2 = &svc2.pending_delivery_payloads.user_sends;
    let context2 = session2.context.lock().clone();
    let thread2 = context2.thread_id.as_deref().unwrap();
    let admit_routed = |body: &str, token: &str| {
        let wire = Messenger::from(MessageEnvelope::tab_message("Peer", "a1b2c3d4"))
            .framed_delivery(body)
            .to_message();
        let reservation = store2
            .reserve(
                svc2.user_send_authority(&tab2).unwrap(),
                Some(token),
                || svc2.chat_send_ledger.reserve_identity(),
            )
            .unwrap();
        let record = store2
            .admit_with_follow_up_deferred(&reservation, &wire, &wire, None, None, false, false)
            .unwrap();
        svc2.chat_send_ledger.admit_user(&record);
        (record, wire)
    };
    let (routed_head, routed_head_wire) = admit_routed("real peer one", "runtime-envelope:1");
    let (routed_member, _) = admit_routed("real peer two", "runtime-envelope:2");
    assert!(store2.claim(&routed_head, Some(thread2)).unwrap());
    let routed_digest = begin_digest(
        svc2,
        &tab2,
        &session2,
        &routed_head,
        &routed_head_wire,
        &context2,
    )
    .unwrap();
    settle_digest(svc2, &tab2, &session2, routed_digest, Ok(()), false, false);
    let routed_row = session2
        .cache
        .lock()
        .get(&routed_member.send_id)
        .expect("routed member row in live cache")
        .clone()
        .with_segments();
    assert_eq!(routed_row.inbound_kind.as_deref(), Some("tab"));
    assert_eq!(routed_row.from_label.as_deref(), Some("Peer"));
}
