use super::super::super::engine::test_support::{
    runtime_fixture_with_capabilities, FixtureCapabilities,
};
use super::super::super::events::StopAdmissions;
use super::*;
use crate::service::messenger::WorkOrigin;
use codeterm_types::host_transcript::{HostTranscriptCut, HostTranscriptRead};
use codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const DIRECT_RPC_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {
      action: {
        kind: 'request',
        call: {
          method: op.activeTurnId ? 'fixture/steer' : 'fixture/submit',
          params: { threadId: op.threadId, sendId: op.sendId, text: op.input.text },
          ...(op.activeTurnId ? { target: { threadId: op.threadId, turnId: op.activeTurnId } } : {}),
        },
      },
      state: null,
    };
  },
  runtimeResponse(ctx, op, state, reply) {
    if (reply.kind === 'error') {
      return { kind: 'refused', reason: { code: 'provider_refused', message: reply.error.message }, beforeAcceptance: false };
    }
    const turn = (reply.value && reply.value.turnId) || op.activeTurnId || op.sendId;
    return {
      kind: 'complete',
      result: { kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId, turnId: turn },
      events: [],
    };
  },
  runtimeReduce(ctx, state, frames) { return { state, events: [] }; },
};
"#;

const OWNER_A: &str = "Owner A: first queued message";
const OWNER_C: &str = "Owner C: quoted literal frame below:\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">quoted example</domios>";
const PNG_1X1: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xB5, 0x1C, 0x0C,
    0x02, 0x00, 0x00, 0x00, 0x0B, 0x49, 0x44, 0x41, 0x54, 0x78, 0xDA, 0x63, 0xFC, 0xFF, 0x1F, 0x00,
    0x03, 0x03, 0x02, 0x00, 0xEE, 0xBA, 0x4D, 0xAB, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44,
    0xAE, 0x42, 0x60, 0x82,
];

#[derive(Clone, Copy)]
enum FlushTrigger {
    Stop,
    NaturalTurnEnd,
    ToolBoundary,
}

#[derive(Clone, Copy)]
enum EchoOrdering {
    EchoBeforeEvidence,
    EvidenceBeforeEcho,
    EchoRepeatedAtCompletion,
    EchoWithDifferentId,
}

fn admit_owner(svc: &ServiceContext, tab: &str, text: &str) -> UserSendRecord {
    let store = &svc.pending_delivery_payloads.user_sends;
    let reservation = store
        .reserve(svc.user_send_authority(tab).unwrap(), None, || {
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
}

fn capabilities() -> FixtureCapabilities {
    FixtureCapabilities {
        turn_scoped: false,
        holds_busy_sends: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("queued"),
        ..Default::default()
    }
}

fn live_echo(
    item_id: &str,
    wire: &str,
    attachments: &[codeterm_types::agent::chat_types::ChatAttachment],
) -> ChatMsg {
    ChatMsg {
        id: item_id.into(),
        kind: "user".into(),
        content: wire.into(),
        attachments: (!attachments.is_empty()).then(|| attachments.to_vec()),
        ..Default::default()
    }
}

fn emitted_chat_changes(
    fixture: &crate::service::test_fixture::ServiceFixture,
    tab: &str,
) -> Vec<Value> {
    let topic = format!("tab-chat-msg-{tab}");
    fixture
        .ui
        .0
        .lock()
        .iter()
        .filter(|(event, _)| event == &topic)
        .map(|(_, payload)| {
            assert!(payload.get("messages").is_none());
            assert!(payload.get("start_offset").is_none());
            payload
                .get("transcript_change")
                .expect("an owning change envelope")
                .clone()
        })
        .collect()
}

fn assert_no_raw_owner_digest(rows: &[Value], label: &str) {
    for row in rows {
        let content = row
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let from_context = row.get("fromContext").and_then(Value::as_str);
        let inbound_kind = row.get("inboundKind").and_then(Value::as_str);
        assert!(
            !content.contains("inbound-digest"),
            "{label}: raw inbound-digest leaked in content: {row}"
        );
        assert_ne!(
            from_context,
            Some("inbound-digest"),
            "{label}: raw inbound-digest leaked in fromContext: {row}"
        );
        assert_ne!(
            inbound_kind,
            Some("system"),
            "{label}: unexpected system inboundKind on owner batch row: {row}"
        );
    }
}

fn run_case(trigger: FlushTrigger, ordering: EchoOrdering) {
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(DIRECT_RPC_SOURCE, capabilities());
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let HostTranscriptRead::Page { page: initial } =
        super::super::super::transport::host_read(svc, &tab, None).unwrap()
    else {
        panic!("the live digest reader must attach before the first publication")
    };
    assert!(initial.rows.is_empty());
    let cut = HostTranscriptCut {
        epoch: initial.epoch,
        revision: initial.revision,
    };

    // Start an active turn so A, B, and C hold in the queue until the flush trigger fires.
    crate::async_runtime::block_on(subscriber::publish_live_events(
        svc,
        &session,
        context.epoch,
        vec![turn_state(&thread, "busy", RuntimeTurnState::Working)],
        now(),
    ))
    .unwrap();

    let image_path = fixture.temp.path().join("sample.png");
    std::fs::write(&image_path, PNG_1X1).unwrap();
    let owner_b = format!(
        r#"Owner B: second queued message <domios type="attachment" kind="image" path="{}" />"#,
        image_path.to_string_lossy().replace('\\', "/")
    );
    let a = admit_owner(svc, &tab, OWNER_A);
    let b = admit_owner(svc, &tab, &owner_b);
    let c = admit_owner(svc, &tab, OWNER_C);
    assert!(matches!(
        user_delivery::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert_eq!(
        queued(svc, &tab),
        vec![a.send_id.clone(), b.send_id.clone(), c.send_id.clone()]
    );

    let expected_turn = match trigger {
        FlushTrigger::ToolBoundary => "busy",
        FlushTrigger::Stop | FlushTrigger::NaturalTurnEnd => "turn-2",
    };

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        let bytes = tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for digest RPC")
            .unwrap();
        assert!(bytes > 0);
        let req: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({ "id": req["id"], "result": { "turnId": expected_turn } });
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        (peer, req)
    });

    match trigger {
        FlushTrigger::Stop => {
            let queued_records = svc
                .pending_delivery_payloads
                .user_sends
                .queued(&tab)
                .unwrap();
            let current = session.context.lock().clone();
            let admissions = StopAdmissions::capture(queued_records, &current.binding_nonce);
            session.maps.lock().mark_stop_batch(&current, admissions);
            crate::async_runtime::block_on(subscriber::publish_live_events(
                svc,
                &session,
                current.epoch,
                vec![AgentRuntimeEvent::TurnState {
                    thread_id: thread.clone(),
                    turn_id: Some("busy".into()),
                    parent_thread_id: None,
                    state: RuntimeTurnState::Idle,
                    detail: Some(RuntimeTurnDetail::Interrupted),
                    status_line: None,
                    started_at: None,
                    completed_at: None,
                }],
                now(),
            ))
            .unwrap();
        }
        FlushTrigger::NaturalTurnEnd => {
            crate::async_runtime::block_on(subscriber::publish_live_events(
                svc,
                &session,
                context.epoch,
                vec![turn_state(&thread, "busy", RuntimeTurnState::Idle)],
                now(),
            ))
            .unwrap();
        }
        FlushTrigger::ToolBoundary => {
            crate::async_runtime::block_on(subscriber::publish_live_events(
                svc,
                &session,
                context.epoch,
                vec![
                    AgentRuntimeEvent::ChatItem {
                        thread_id: thread.clone(),
                        item: ChatMsg {
                            id: "tool-1".into(),
                            kind: "tool_call".into(),
                            tool_id: Some("tool-1".into()),
                            tool_name: Some("read_file".into()),
                            tool_status: Some("running".into()),
                            ..Default::default()
                        },
                    },
                    AgentRuntimeEvent::ChatItem {
                        thread_id: thread.clone(),
                        item: ChatMsg {
                            id: "tool-1".into(),
                            kind: "tool_call".into(),
                            tool_id: Some("tool-1".into()),
                            tool_name: Some("read_file".into()),
                            tool_status: Some("completed".into()),
                            ..Default::default()
                        },
                    },
                ],
                now(),
            ))
            .unwrap();
        }
    }

    let (_peer, req) = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for digest server")
            .unwrap()
    });
    await_owner_idle(&fixture, &tab);

    assert_eq!(req["params"]["sendId"], a.send_id);
    let wire = req["params"]["text"].as_str().unwrap().to_owned();
    assert!(wire.contains("inbound-digest"));
    assert!(wire.contains(OWNER_A) && wire.contains(&owner_b) && wire.contains(OWNER_C));
    let wire_attachments = session
        .context
        .lock()
        .claimed_sends
        .iter()
        .find(|claim| claim.send_id == a.send_id)
        .map(|claim| claim.input.attachments.clone())
        .unwrap_or_default();

    let send_batch = |events: Vec<AgentRuntimeEvent>| {
        crate::async_runtime::block_on(subscriber::publish_live_events(
            svc,
            &session,
            context.epoch,
            events,
            now(),
        ))
        .unwrap();
    };

    match ordering {
        EchoOrdering::EchoBeforeEvidence => {
            send_batch(vec![AgentRuntimeEvent::ChatItem {
                thread_id: thread.clone(),
                item: live_echo("provider-echo-1", &wire, &wire_attachments),
            }]);
            send_batch(vec![
                AgentRuntimeEvent::ChatItem {
                    thread_id: thread.clone(),
                    item: live_echo("provider-echo-1", &wire, &wire_attachments),
                },
                AgentRuntimeEvent::SendEvidence {
                    thread_id: thread.clone(),
                    send_id: a.send_id.clone(),
                    turn_id: expected_turn.into(),
                    item_id: Some("provider-echo-1".into()),
                },
            ]);
        }
        EchoOrdering::EvidenceBeforeEcho => {
            send_batch(vec![AgentRuntimeEvent::SendEvidence {
                thread_id: thread.clone(),
                send_id: a.send_id.clone(),
                turn_id: expected_turn.into(),
                item_id: None,
            }]);
            send_batch(vec![AgentRuntimeEvent::ChatItem {
                thread_id: thread.clone(),
                item: live_echo("provider-echo-1", &wire, &wire_attachments),
            }]);
        }
        EchoOrdering::EchoRepeatedAtCompletion => {
            send_batch(vec![
                AgentRuntimeEvent::ChatItem {
                    thread_id: thread.clone(),
                    item: live_echo("provider-echo-1", &wire, &wire_attachments),
                },
                AgentRuntimeEvent::SendEvidence {
                    thread_id: thread.clone(),
                    send_id: a.send_id.clone(),
                    turn_id: expected_turn.into(),
                    item_id: Some("provider-echo-1".into()),
                },
            ]);
            send_batch(vec![AgentRuntimeEvent::ChatItem {
                thread_id: thread.clone(),
                item: live_echo("provider-echo-1", &wire, &wire_attachments),
            }]);
            send_batch(vec![turn_state(
                &thread,
                expected_turn,
                RuntimeTurnState::Idle,
            )]);
        }
        EchoOrdering::EchoWithDifferentId => {
            send_batch(vec![
                AgentRuntimeEvent::ChatItem {
                    thread_id: thread.clone(),
                    item: live_echo("provider-echo-1", &wire, &wire_attachments),
                },
                AgentRuntimeEvent::SendEvidence {
                    thread_id: thread.clone(),
                    send_id: a.send_id.clone(),
                    turn_id: expected_turn.into(),
                    item_id: Some("provider-echo-1".into()),
                },
            ]);
            send_batch(vec![AgentRuntimeEvent::ChatItem {
                thread_id: thread.clone(),
                item: live_echo("provider-echo-2", &wire, &wire_attachments),
            }]);
        }
    }

    let changes = emitted_chat_changes(&fixture, &tab);
    let emitted: Vec<_> = changes
        .iter()
        .flat_map(|change| {
            change["upserts"]
                .as_array()
                .expect("owning upserts")
                .iter()
                .cloned()
        })
        .collect();
    assert!(
        !emitted.is_empty(),
        "expected emitted tab-chat-msg payloads"
    );
    assert_no_raw_owner_digest(&emitted, "emitted");

    let HostTranscriptRead::Page { page } =
        super::super::super::transport::host_read(svc, &tab, None).unwrap()
    else {
        panic!("all digest members must be canonically readable")
    };
    assert_eq!(page.epoch, cut.epoch);
    let HostTranscriptRead::Changes {
        epoch,
        revision,
        changes: replay,
    } = super::super::super::transport::host_read(svc, &tab, Some(&cut)).unwrap()
    else {
        panic!("an attached reader must replay the complete live digest")
    };
    assert_eq!(epoch, page.epoch);
    assert_eq!(revision, page.revision);
    assert_eq!(
        serde_json::to_value(replay).unwrap(),
        serde_json::to_value(&changes).unwrap()
    );

    let mut painted = std::collections::BTreeMap::new();
    let mut previous = cut.revision;
    for change in &changes {
        assert_eq!(change["epoch"], cut.epoch);
        assert_eq!(
            change["revision"],
            previous + 1,
            "no read-replacement gap in this small digest"
        );
        previous += 1;
        assert!(
            change["appends"].as_array().unwrap().is_empty(),
            "owner input members are full upserts"
        );
        for id in change["removals"].as_array().unwrap() {
            painted.remove(id.as_str().unwrap());
        }
        for row in change["upserts"].as_array().unwrap() {
            if row["type"] == "user" {
                assert!(
                    [a.send_id.as_str(), b.send_id.as_str(), c.send_id.as_str()]
                        .contains(&row["id"].as_str().unwrap()),
                    "no stray provider input is painted"
                );
            }
            painted.insert(row["id"].as_str().unwrap().to_owned(), row.clone());
        }
    }
    let mut painted: Vec<_> = painted.into_values().collect();
    painted.sort_by_key(|row| row["seq"].as_i64().unwrap());
    assert_eq!(
        serde_json::to_value(&page.rows).unwrap(),
        serde_json::to_value(painted).unwrap()
    );

    let cached_rows = session.cache.lock().snapshot();
    assert_eq!(
        page.rows, cached_rows,
        "the attached window and canonical cache agree"
    );
    let cached_user_values: Vec<Value> = cached_rows
        .iter()
        .filter(|row| row.kind == "user")
        .map(|row| serde_json::to_value(row.clone().with_segments()).unwrap())
        .collect();
    assert_no_raw_owner_digest(&cached_user_values, "cache");

    let user_ids: Vec<&str> = cached_rows
        .iter()
        .filter(|row| row.kind == "user")
        .map(|row| row.id.as_str())
        .collect();
    assert_eq!(
        user_ids,
        vec![a.send_id.as_str(), b.send_id.as_str(), c.send_id.as_str()],
        "cache must contain only [A, B, C] in arrival order with no stray provider rows"
    );

    let row_a = cached_rows.iter().find(|row| row.id == a.send_id).unwrap();
    assert_eq!(row_a.content, OWNER_A);
    assert!(row_a.inbound_kind.is_none());
    assert!(row_a.attachments.as_ref().is_none_or(Vec::is_empty));
    assert_eq!(row_a.segments_version, Some(ENVELOPE_GRAMMAR_VERSION));

    let row_b = cached_rows.iter().find(|row| row.id == b.send_id).unwrap();
    assert_eq!(row_b.content, owner_b);
    assert!(row_b.inbound_kind.is_none());
    assert!(row_b.attachments.as_ref().is_none_or(Vec::is_empty));
    assert!(row_b
        .segments
        .as_deref()
        .unwrap_or_default()
        .iter()
        .any(|segment| matches!(
            segment,
            codeterm_wire::envelope::MessageSegment::Attachment { kind, path, .. }
                if kind == "image" && path == &image_path.to_string_lossy().replace('\\', "/")
        )));

    let row_c = cached_rows.iter().find(|row| row.id == c.send_id).unwrap();
    assert_eq!(row_c.content, OWNER_C);
    assert!(row_c.inbound_kind.is_none());
    assert_eq!(
        serde_json::to_value(&row_c.segments).unwrap(),
        json!([{ "type": "text", "text": OWNER_C }])
    );

    assert_eq!(
        state(svc, &a),
        ChatSendState::Sent,
        "a={:?} b={:?} c={:?}",
        svc.chat_send_ledger.status(&a.send_id),
        svc.chat_send_ledger.status(&b.send_id),
        svc.chat_send_ledger.status(&c.send_id),
    );
    assert_eq!(
        state(svc, &b),
        ChatSendState::Sent,
        "a={:?} b={:?} c={:?}",
        svc.chat_send_ledger.status(&a.send_id),
        svc.chat_send_ledger.status(&b.send_id),
        svc.chat_send_ledger.status(&c.send_id),
    );
    assert_eq!(
        state(svc, &c),
        ChatSendState::Sent,
        "a={:?} b={:?} c={:?}",
        svc.chat_send_ledger.status(&a.send_id),
        svc.chat_send_ledger.status(&b.send_id),
        svc.chat_send_ledger.status(&c.send_id),
    );
}

#[test]
fn stop_echo_before_evidence_never_emits_raw_owner_digest() {
    run_case(FlushTrigger::Stop, EchoOrdering::EchoBeforeEvidence);
}

#[test]
fn stop_evidence_before_echo_never_emits_raw_owner_digest() {
    run_case(FlushTrigger::Stop, EchoOrdering::EvidenceBeforeEcho);
}

#[test]
fn stop_echo_repeated_at_completion_never_emits_raw_owner_digest() {
    run_case(FlushTrigger::Stop, EchoOrdering::EchoRepeatedAtCompletion);
}

#[test]
fn stop_echo_with_different_id_never_emits_raw_owner_digest() {
    run_case(FlushTrigger::Stop, EchoOrdering::EchoWithDifferentId);
}

#[test]
fn natural_turn_end_echo_before_evidence_never_emits_raw_owner_digest() {
    run_case(
        FlushTrigger::NaturalTurnEnd,
        EchoOrdering::EchoBeforeEvidence,
    );
}

#[test]
fn natural_turn_end_evidence_before_echo_never_emits_raw_owner_digest() {
    run_case(
        FlushTrigger::NaturalTurnEnd,
        EchoOrdering::EvidenceBeforeEcho,
    );
}

#[test]
fn natural_turn_end_echo_repeated_at_completion_never_emits_raw_owner_digest() {
    run_case(
        FlushTrigger::NaturalTurnEnd,
        EchoOrdering::EchoRepeatedAtCompletion,
    );
}

#[test]
fn natural_turn_end_echo_with_different_id_never_emits_raw_owner_digest() {
    run_case(
        FlushTrigger::NaturalTurnEnd,
        EchoOrdering::EchoWithDifferentId,
    );
}

#[test]
fn tool_boundary_echo_before_evidence_never_emits_raw_owner_digest() {
    run_case(FlushTrigger::ToolBoundary, EchoOrdering::EchoBeforeEvidence);
}

#[test]
fn tool_boundary_evidence_before_echo_never_emits_raw_owner_digest() {
    run_case(FlushTrigger::ToolBoundary, EchoOrdering::EvidenceBeforeEcho);
}

#[test]
fn tool_boundary_echo_repeated_at_completion_never_emits_raw_owner_digest() {
    run_case(
        FlushTrigger::ToolBoundary,
        EchoOrdering::EchoRepeatedAtCompletion,
    );
}

#[test]
fn tool_boundary_echo_with_different_id_never_emits_raw_owner_digest() {
    run_case(
        FlushTrigger::ToolBoundary,
        EchoOrdering::EchoWithDifferentId,
    );
}

#[test]
fn real_agent_batch_keeps_its_card_without_owner_membership() {
    let (fixture, tab, _peer, _cleanup) =
        runtime_fixture_with_capabilities(DIRECT_RPC_SOURCE, capabilities());
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();

    // A genuine host-framed agent batch keeps its tab card, and an unregistered system
    // inbound-digest keeps its system card because live projection uses host membership only.
    let agent_digest_wire = "<domios from=\"system\" context=\"inbound-digest\">\nDomios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 1/2 id=agent-1 ---\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">peer note one</domios>\n\n--- message 2/2 id=agent-2 ---\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">peer note two</domios>\n</domios>";
    crate::async_runtime::block_on(subscriber::publish_live_events(
        svc,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: thread,
            item: ChatMsg {
                id: "agent-digest-row".into(),
                kind: "user".into(),
                content: agent_digest_wire.into(),
                ..Default::default()
            },
        }],
        now(),
    ))
    .unwrap();

    let row = session
        .cache
        .lock()
        .get("agent-digest-row")
        .expect("agent batch row kept")
        .clone()
        .with_segments();
    assert_eq!(row.content, agent_digest_wire);
    let segments = row.segments.expect("segments present");
    assert!(matches!(
        segments.as_slice(),
        [codeterm_wire::envelope::MessageSegment::Frame {
            kind: codeterm_wire::envelope::FrameKind::System,
            from,
            attrs,
            ..
        }] if from == "system" && attrs.get("context").map(String::as_str) == Some("inbound-digest")
    ));
}
