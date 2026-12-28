use super::super::super::{
    compact as compact_mod, environment as environment_mod, user_delivery as user_delivery_mod,
};
use super::super::engine::test_support::{runtime_fixture_with_capabilities, FixtureCapabilities};
use super::*;

mod edges;
mod review_bounce;
mod review_bounce_r2;
use crate::service::{
    chat_send_transaction::{
        ChatSendState, RPC_AWAITS_READ, RPC_KEPT_BY_AGENT, RPC_MAY_HAVE_READ, RPC_QUEUED_IN_TURN,
    },
    parked_user_delivery::UserDrain,
    pending_delivery_payloads::user_sends::{UserSendAuthority, UserSendRecord, UserSendStore},
};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnDetail, RuntimeTurnState};
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn boundary_source(caps: FixtureCapabilities) -> String {
    let turn_scoped = if caps.turn_scoped { "true" } else { "false" };
    BOUNDARY_SOURCE.replace("__TURN_SCOPED__", turn_scoped)
}

const BOUNDARY_SOURCE: &str = r#"
const TURN_SCOPED = __TURN_SCOPED__;
module.exports = {
  runtimePlan(ctx, op) {
    if (op.kind === 'interrupt') {
      return {
        action: {
          kind: 'request',
          call: {
            method: 'fixture/interrupt',
            params: { threadId: op.threadId, turnId: op.activeTurnId ?? null },
            target: op.activeTurnId
              ? { threadId: op.threadId, turnId: op.activeTurnId }
              : { threadId: op.threadId }
          }
        },
        state: null
      };
    }
    if (op.kind === 'control' && op.action === 'compact') {
      return {
        action: {
          kind: 'request',
          call: { method: 'fixture/compact', params: { threadId: op.threadId } }
        },
        state: null
      };
    }
    const method = op.activeTurnId ? 'fixture/steer' : 'fixture/submit';
    const target = op.activeTurnId
      ? { threadId: op.threadId, turnId: op.activeTurnId }
      : (TURN_SCOPED ? { threadId: op.threadId, turnId: op.sendId } : undefined);
    return {
      action: {
        kind: 'request',
        call: {
          method,
          params: {
            threadId: op.threadId,
            activeTurnId: op.activeTurnId ?? null,
            sendId: op.sendId,
            text: op.input.text,
            attachments: op.input.attachments || []
          },
          ...(target ? { target } : {})
        }
      },
      state: null
    };
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'interrupt') return { kind: 'complete', result: { kind: 'done' } };
    if (op.kind === 'control') return { kind: 'complete', result: { kind: 'done' } };
    if (reply.kind === 'error') {
      if (op.activeTurnId && reply.error.data?.steerRefused === true) {
        return {
          kind: 'continue',
          beforeAcceptance: true,
          plan: {
            action: {
              kind: 'request',
              call: {
                method: 'fixture/submit',
                params: {
                  threadId: op.threadId,
                  activeTurnId: null,
                  sendId: op.sendId,
                  text: op.input.text,
                  attachments: op.input.attachments || []
                }
              }
            },
            state: { fallbackStart: true }
          }
        };
      }
      return {
        kind: 'refused',
        reason: { code: reply.error.code || 'provider_refused', message: reply.error.message },
        beforeAcceptance: reply.error.data?.beforeAcceptance === true
      };
    }
    if (op.activeTurnId && !state?.fallbackStart) {
      return {
        kind: 'complete',
        result: { kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId, turnId: op.activeTurnId },
        events: []
      };
    }
    const events = reply.value?.idle
      ? [{
          kind: 'turnState',
          threadId: op.threadId,
          turnId: op.sendId,
          state: 'idle',
          ...(reply.value.interrupted ? { detail: 'interrupted' } : {})
        }]
      : [];
    return {
      kind: 'complete',
      result: { kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId, turnId: op.sendId },
      events
    };
  },
  runtimeReduce(ctx, state, frames) { return { state, events: [] }; }
};
"#;

fn admit_person(svc: &ServiceContext, tab: &str, text: &str) -> UserSendRecord {
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(tab).unwrap();
    let token = format!("tok-{}", uuid::Uuid::new_v4());
    let reservation = store
        .reserve(authority, Some(token), || {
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
            crate::service::messenger::WorkOrigin::Owner,
        )
        .unwrap();
    drop(reservation);
    svc.chat_send_ledger.admit_user(&record);
    if user_delivery_mod::waits_behind_active_turn_on_admission(svc, &record, text) {
        let _ = svc
            .chat_send_ledger
            .set_user_pending_reason(&record.send_id, Some(ACTIVE_TURN_HOLD));
    }
    record
}

fn admit_envelope(svc: &ServiceContext, tab: &str, id: &str, text: &str) -> UserSendRecord {
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(tab).unwrap();
    let reservation = store
        .reserve(authority, Some(format!("runtime-envelope:{id}")), || {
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
            crate::service::messenger::WorkOrigin::Owner,
        )
        .unwrap();
    drop(reservation);
    svc.chat_send_ledger.admit_user(&record);
    record
}

async fn publish_working(svc: &ServiceContext, session: &Arc<Session>, turn_id: &str) {
    let context = session.context.lock().clone();
    subscriber::publish_events(
        svc,
        session,
        context.epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: context.thread_id.unwrap(),
            turn_id: Some(turn_id.into()),
            parent_thread_id: None,
            state: RuntimeTurnState::Working,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        now(),
    )
    .await
    .unwrap();
}

async fn publish_idle(
    svc: &ServiceContext,
    session: &Arc<Session>,
    turn_id: Option<&str>,
    detail: Option<RuntimeTurnDetail>,
) {
    let context = session.context.lock().clone();
    subscriber::publish_events(
        svc,
        session,
        context.epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: context.thread_id.unwrap(),
            turn_id: turn_id.map(str::to_owned),
            parent_thread_id: None,
            state: RuntimeTurnState::Idle,
            detail,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        now(),
    )
    .await
    .unwrap();
}

async fn publish_tool(
    svc: &ServiceContext,
    session: &Arc<Session>,
    turn_id: &str,
    tool_id: &str,
    status: &str,
    backgrounded: bool,
) {
    let context = session.context.lock().clone();
    let mut item = ChatMsg {
        id: tool_id.into(),
        kind: "tool_call".into(),
        tool_id: Some(tool_id.into()),
        tool_name: Some("bash".into()),
        tool_status: Some(status.into()),
        tool_flow_id: Some(turn_id.into()),
        ..Default::default()
    };
    if backgrounded {
        item.tool_input = Some(json!({ "background_is_backgrounded": true }));
    }
    subscriber::publish_events(
        svc,
        session,
        context.epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: context.thread_id.unwrap(),
            item,
        }],
        now(),
    )
    .await
    .unwrap();
}

async fn read_rpc(peer: &mut BufReader<tokio::io::DuplexStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
        .await
        .expect("timed out waiting for RPC request")
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

async fn reply_ok(peer: &mut BufReader<tokio::io::DuplexStream>, id: &Value, result: Value) {
    let msg = json!({ "id": id, "result": result });
    peer.get_mut()
        .write_all(format!("{msg}\n").as_bytes())
        .await
        .unwrap();
}

fn assert_no_pending_rpc(peer: &mut BufReader<tokio::io::DuplexStream>) {
    use std::{
        pin::Pin,
        task::{Context, Poll, Waker},
    };
    use tokio::io::AsyncBufRead;
    assert!(
        matches!(
            Pin::new(peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "unexpected RPC written while queue should remain held"
    );
}

#[test]
fn capability_table_flushes_at_declared_tool_boundary_and_merges_parallel_and_long_tools() {
    #[derive(Clone, Copy)]
    enum FlushPoint {
        ToolStart,
        LastToolCompletion,
        TurnEndOnly,
    }
    let cases = [
        (
            "proves_withdrawal_flushes_on_tool_start",
            FixtureCapabilities {
                holds_busy_sends: true,
                tool_boundary: true,
                mid_turn_input: true,
                mid_turn_reply: Some("queued"),
                proves_withdrawal: true,
                ..Default::default()
            },
            FlushPoint::ToolStart,
        ),
        (
            "no_withdrawal_flushes_once_on_last_tool_completion",
            FixtureCapabilities {
                holds_busy_sends: true,
                tool_boundary: true,
                mid_turn_input: true,
                mid_turn_reply: Some("queued"),
                proves_withdrawal: false,
                ..Default::default()
            },
            FlushPoint::LastToolCompletion,
        ),
        (
            "no_mid_turn_input_holds_until_turn_end",
            FixtureCapabilities {
                turn_scoped: true,
                tool_boundary: true,
                mid_turn_input: false,
                ..Default::default()
            },
            FlushPoint::TurnEndOnly,
        ),
    ];

    for (label, caps, expected) in cases {
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);

        // Turn 1 is actively sampling with no open tool.
        crate::async_runtime::block_on(publish_working(svc, &session, "turn-1"));

        // Queue two owner messages while sampling.
        let m1 = admit_person(svc, &tab, "ALPHA_ONE");
        let m2 = admit_person(svc, &tab, "ALPHA_TWO");
        assert!(
            matches!(
                user_delivery_mod::drain(svc, &tab).unwrap(),
                UserDrain::Idle
            ),
            "{label}: sampling must hold queued messages on host"
        );
        for send in [&m1, &m2] {
            let st = svc.chat_send_ledger.status(&send.send_id).unwrap();
            assert_eq!(st.state, ChatSendState::Pending, "{label}");
            assert_eq!(
                st.pending_reason.as_deref(),
                Some(ACTIVE_TURN_HOLD),
                "{label}"
            );
        }
        assert_no_pending_rpc(&mut peer);

        // Two parallel foreground tools start + one backgrounded tool.
        crate::async_runtime::block_on(publish_tool(
            svc, &session, "turn-1", "t1", "running", false,
        ));
        crate::async_runtime::block_on(publish_tool(
            svc, &session, "turn-1", "t2", "running", false,
        ));
        crate::async_runtime::block_on(publish_tool(
            svc, &session, "turn-1", "bg", "running", true,
        ));

        match expected {
            FlushPoint::ToolStart => {
                // Start-of-tool flush sends [M1, M2] together as ONE mid-turn digest!
                let drain = std::thread::spawn({
                    let svc = svc.clone();
                    let tab = tab.clone();
                    move || user_delivery_mod::drain(&svc, &tab).unwrap()
                });
                let req = crate::async_runtime::block_on(read_rpc(&mut peer));
                assert_eq!(req["method"], "fixture/steer", "{label}");
                let text = req["params"]["text"].as_str().unwrap();
                assert!(
                    text.contains("ALPHA_ONE") && text.contains("ALPHA_TWO"),
                    "{label}: {text}"
                );
                assert!(text.find("ALPHA_ONE").unwrap() < text.find("ALPHA_TWO").unwrap());
                crate::async_runtime::block_on(reply_ok(&mut peer, &req["id"], json!({})));
                drain.join().unwrap();

                // Both head and folded member report queued_in_turn (still counted on Stop!).
                for send in [&m1, &m2] {
                    let st = svc.chat_send_ledger.status(&send.send_id).unwrap();
                    assert_eq!(st.state, ChatSendState::Written, "{label}");
                    assert_eq!(
                        st.pending_reason.as_deref(),
                        Some(RPC_QUEUED_IN_TURN),
                        "{label}"
                    );
                }

                // Arrival while foreground tool is still open flushes immediately too.
                let m3 = admit_person(svc, &tab, "ALPHA_THREE");
                let drain2 = std::thread::spawn({
                    let svc = svc.clone();
                    let tab = tab.clone();
                    move || user_delivery_mod::drain(&svc, &tab).unwrap()
                });
                let req3 = crate::async_runtime::block_on(read_rpc(&mut peer));
                assert_eq!(req3["method"], "fixture/steer", "{label}");
                assert!(req3["params"]["text"]
                    .as_str()
                    .unwrap()
                    .contains("ALPHA_THREE"));
                crate::async_runtime::block_on(reply_ok(&mut peer, &req3["id"], json!({})));
                drain2.join().unwrap();
                assert_eq!(
                    svc.chat_send_ledger
                        .status(&m3.send_id)
                        .unwrap()
                        .pending_reason
                        .as_deref(),
                    Some(RPC_QUEUED_IN_TURN)
                );

                // Once both foreground tools finish, sampling resumes -> new message stays held!
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-1",
                    "t1",
                    "completed",
                    false,
                ));
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-1",
                    "t2",
                    "completed",
                    false,
                ));
                let m4 = admit_person(svc, &tab, "ALPHA_FOUR");
                assert!(matches!(
                    user_delivery_mod::drain(svc, &tab).unwrap(),
                    UserDrain::Idle
                ));
                assert_eq!(
                    svc.chat_send_ledger
                        .status(&m4.send_id)
                        .unwrap()
                        .pending_reason
                        .as_deref(),
                    Some(ACTIVE_TURN_HOLD)
                );
                assert_no_pending_rpc(&mut peer);
            }
            FlushPoint::LastToolCompletion => {
                // While tools run, everything stays held on host (even a 3rd message arriving mid-tool).
                let m3 = admit_person(svc, &tab, "ALPHA_THREE");
                assert!(matches!(
                    user_delivery_mod::drain(svc, &tab).unwrap(),
                    UserDrain::Idle
                ));
                assert_no_pending_rpc(&mut peer);

                // Completing only 1 of 2 parallel tools MUST NOT flush!
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-1",
                    "t1",
                    "completed",
                    false,
                ));
                assert!(matches!(
                    user_delivery_mod::drain(svc, &tab).unwrap(),
                    UserDrain::Idle
                ));
                assert_no_pending_rpc(&mut peer);

                // Completing the last foreground tool (open: 1 -> 0) flushes ALL 3 as ONE steer batch!
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-1",
                    "t2",
                    "completed",
                    false,
                ));
                let drain = std::thread::spawn({
                    let svc = svc.clone();
                    let tab = tab.clone();
                    move || user_delivery_mod::drain(&svc, &tab).unwrap()
                });
                let req = crate::async_runtime::block_on(read_rpc(&mut peer));
                assert_eq!(req["method"], "fixture/steer", "{label}");
                let text = req["params"]["text"].as_str().unwrap();
                assert!(
                    text.contains("ALPHA_ONE")
                        && text.contains("ALPHA_TWO")
                        && text.contains("ALPHA_THREE"),
                    "{label}: {text}"
                );
                assert!(text.find("ALPHA_ONE").unwrap() < text.find("ALPHA_TWO").unwrap());
                assert!(text.find("ALPHA_TWO").unwrap() < text.find("ALPHA_THREE").unwrap());
                crate::async_runtime::block_on(reply_ok(&mut peer, &req["id"], json!({})));
                drain.join().unwrap();

                // One-shot flush consumed; every member awaits agent read (NOT queued_in_turn!).
                for send in [&m1, &m2, &m3] {
                    let st = svc.chat_send_ledger.status(&send.send_id).unwrap();
                    assert_eq!(st.state, ChatSendState::Written, "{label}");
                    assert_eq!(
                        st.pending_reason.as_deref(),
                        Some(RPC_AWAITS_READ),
                        "{label}"
                    );
                }
                let m4 = admit_person(svc, &tab, "ALPHA_FOUR");
                assert!(matches!(
                    user_delivery_mod::drain(svc, &tab).unwrap(),
                    UserDrain::Idle
                ));
                assert_eq!(
                    svc.chat_send_ledger
                        .status(&m4.send_id)
                        .unwrap()
                        .pending_reason
                        .as_deref(),
                    Some(ACTIVE_TURN_HOLD)
                );
                assert_no_pending_rpc(&mut peer);
            }
            FlushPoint::TurnEndOnly => {
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-1",
                    "t1",
                    "completed",
                    false,
                ));
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-1",
                    "t2",
                    "completed",
                    false,
                ));
                assert!(matches!(
                    user_delivery_mod::drain(svc, &tab).unwrap(),
                    UserDrain::Idle
                ));
                assert_no_pending_rpc(&mut peer);

                // Natural turn end merges both into ONE submit turn.
                crate::async_runtime::block_on(publish_idle(svc, &session, Some("turn-1"), None));
                let drain = std::thread::spawn({
                    let svc = svc.clone();
                    let tab = tab.clone();
                    move || user_delivery_mod::drain(&svc, &tab).unwrap()
                });
                let req = crate::async_runtime::block_on(read_rpc(&mut peer));
                assert_eq!(req["method"], "fixture/submit", "{label}");
                let text = req["params"]["text"].as_str().unwrap();
                assert!(
                    text.contains("ALPHA_ONE") && text.contains("ALPHA_TWO"),
                    "{label}: {text}"
                );
                crate::async_runtime::block_on(reply_ok(
                    &mut peer,
                    &req["id"],
                    json!({ "idle": true }),
                ));
                drain.join().unwrap();
            }
        }
    }
}

#[test]
fn no_tool_turn_holds_all_sends_and_merges_on_natural_end_or_stop() {
    for proves_withdrawal in [true, false] {
        for via_stop in [false, true] {
            let caps = FixtureCapabilities {
                holds_busy_sends: true,
                tool_boundary: true,
                mid_turn_input: true,
                mid_turn_reply: Some("queued"),
                proves_withdrawal,
                ..Default::default()
            };
            let (fixture, tab, peer, _cleanup) =
                runtime_fixture_with_capabilities(&boundary_source(caps), caps);
            let svc = &fixture.service;
            svc.bind_user_send_owner();
            let session = engine::for_tab(&tab).unwrap();
            let mut peer = BufReader::new(peer);

            crate::async_runtime::block_on(publish_working(svc, &session, "turn-notool"));
            let m1 = admit_person(svc, &tab, "NOTOOL_1");
            let m2 = admit_person(svc, &tab, "NOTOOL_2");
            let m3 = admit_person(svc, &tab, "NOTOOL_3");
            assert!(matches!(
                user_delivery_mod::drain(svc, &tab).unwrap(),
                UserDrain::Idle
            ));
            for send in [&m1, &m2, &m3] {
                assert_eq!(
                    svc.chat_send_ledger
                        .status(&send.send_id)
                        .unwrap()
                        .pending_reason
                        .as_deref(),
                    Some(ACTIVE_TURN_HOLD)
                );
            }
            assert_no_pending_rpc(&mut peer);

            if via_stop {
                let server = crate::async_runtime::spawn({
                    let svc = svc.clone();
                    let session = session.clone();
                    async move {
                        let req = read_rpc(&mut peer).await;
                        assert_eq!(req["method"], "fixture/interrupt");
                        reply_ok(&mut peer, &req["id"], json!({})).await;
                        publish_idle(
                            &svc,
                            &session,
                            Some("turn-notool"),
                            Some(RuntimeTurnDetail::Interrupted),
                        )
                        .await;
                        let merged = read_rpc(&mut peer).await;
                        reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
                        (peer, merged)
                    }
                });
                let stopped = crate::async_runtime::block_on(
                    crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone()),
                )
                .unwrap();
                assert_eq!(stopped["stopped"], json!(true));
                let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap_or_else(|e| {
                    panic!(
                        "natural end failed (proves_withdrawal={proves_withdrawal}): active={:?} queued={:?} m1={:?} err={e}",
                        session.context.lock().active_turn_id,
                        svc.pending_delivery_payloads.user_sends.queued(&tab).map(|v| v.len()),
                        svc.chat_send_ledger.status(&m1.send_id),
                    )
                });
                assert_eq!(merged["method"], "fixture/submit");
                let text = merged["params"]["text"].as_str().unwrap();
                assert!(
                    text.contains("NOTOOL_1")
                        && text.contains("NOTOOL_2")
                        && text.contains("NOTOOL_3")
                );
                assert!(text.find("NOTOOL_1").unwrap() < text.find("NOTOOL_2").unwrap());
                assert!(text.find("NOTOOL_2").unwrap() < text.find("NOTOOL_3").unwrap());
                assert_no_pending_rpc(&mut peer);
            } else {
                let server = crate::async_runtime::spawn(async move {
                    let merged = read_rpc(&mut peer).await;
                    reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
                    (peer, merged)
                });
                crate::async_runtime::block_on(publish_idle(
                    svc,
                    &session,
                    Some("turn-notool"),
                    None,
                ));
                let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap_or_else(|e| {
                    panic!(
                        "natural end failed (proves_withdrawal={proves_withdrawal}): active={:?} queued={:?} m1={:?} err={e}",
                        session.context.lock().active_turn_id,
                        svc.pending_delivery_payloads.user_sends.queued(&tab).map(|v| v.len()),
                        svc.chat_send_ledger.status(&m1.send_id),
                    )
                });
                assert_eq!(merged["method"], "fixture/submit");
                let text = merged["params"]["text"].as_str().unwrap();
                assert!(
                    text.contains("NOTOOL_1")
                        && text.contains("NOTOOL_2")
                        && text.contains("NOTOOL_3")
                );
                assert_no_pending_rpc(&mut peer);
            }
            crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        }
    }
}

#[test]
fn stop_with_proven_withdrawal_requeues_entire_mid_turn_digest_and_merges_with_host_held() {
    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("queued"),
        proves_withdrawal: true,
        ..Default::default()
    };
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(&boundary_source(caps), caps);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let mut peer = BufReader::new(peer);

    crate::async_runtime::block_on(publish_working(svc, &session, "turn-w"));
    let m1 = admit_person(svc, &tab, "WITHDRAW_1");
    let m2 = admit_person(svc, &tab, "WITHDRAW_2");
    crate::async_runtime::block_on(publish_tool(
        svc, &session, "turn-w", "t1", "running", false,
    ));

    let steer = crate::async_runtime::block_on(read_rpc(&mut peer));
    assert_eq!(steer["method"], "fixture/steer");
    crate::async_runtime::block_on(reply_ok(&mut peer, &steer["id"], json!({})));
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

    // Tool finishes (back to sampling), then M3 arrives and stays held on host.
    crate::async_runtime::block_on(publish_tool(
        svc,
        &session,
        "turn-w",
        "t1",
        "completed",
        false,
    ));
    let m3 = admit_person(svc, &tab, "WITHDRAW_3");
    assert_eq!(
        svc.chat_send_ledger
            .status(&m3.send_id)
            .unwrap()
            .pending_reason
            .as_deref(),
        Some(ACTIVE_TURN_HOLD)
    );

    // Stop fires: provider withdraws digest head (m1) unread, then ends turn-w.
    let server = crate::async_runtime::spawn({
        let svc = svc.clone();
        let session = session.clone();
        let head_id = m1.send_id.clone();
        async move {
            let stop_req = read_rpc(&mut peer).await;
            assert_eq!(stop_req["method"], "fixture/interrupt");
            let ctx = session.context.lock().clone();
            subscriber::publish_events(
                &svc,
                &session,
                ctx.epoch,
                vec![AgentRuntimeEvent::SendWithdrawn {
                    thread_id: ctx.thread_id.unwrap(),
                    send_id: head_id,
                    turn_id: "turn-w".into(),
                }],
                now(),
            )
            .await
            .unwrap();
            reply_ok(&mut peer, &stop_req["id"], json!({})).await;
            publish_idle(
                &svc,
                &session,
                Some("turn-w"),
                Some(RuntimeTurnDetail::Interrupted),
            )
            .await;

            // ALL THREE (m1 + folded m2 + host-held m3) must go out as ONE single turn!
            let merged = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
            (peer, merged)
        }
    });

    let stopped = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
        svc.clone(),
        tab.clone(),
    ))
    .unwrap();
    assert_eq!(stopped["stopped"], json!(true));
    let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

    assert_eq!(merged["method"], "fixture/submit");
    let text = merged["params"]["text"].as_str().unwrap();
    assert!(
        text.contains("WITHDRAW_1") && text.contains("WITHDRAW_2") && text.contains("WITHDRAW_3"),
        "expected all 3 merged in one turn, got: {text}"
    );
    assert!(text.find("WITHDRAW_1").unwrap() < text.find("WITHDRAW_2").unwrap());
    assert!(text.find("WITHDRAW_2").unwrap() < text.find("WITHDRAW_3").unwrap());
    assert_no_pending_rpc(&mut peer);
    let _ = m2;
}

#[test]
fn stop_after_unwithdrawable_flush_propagates_honest_outcome_to_every_digest_member() {
    // Case A: queued steering without withdrawal proof settles members to agent_may_have_read.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            proves_withdrawal: false,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-c"));
        let m1 = admit_person(svc, &tab, "STEER_1");
        let m2 = admit_person(svc, &tab, "STEER_2");
        crate::async_runtime::block_on(publish_tool(
            svc, &session, "turn-c", "t1", "running", false,
        ));
        crate::async_runtime::block_on(publish_tool(
            svc,
            &session,
            "turn-c",
            "t1",
            "completed",
            false,
        ));

        let steer = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(steer["method"], "fixture/steer");
        crate::async_runtime::block_on(reply_ok(&mut peer, &steer["id"], json!({})));
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

        // Admit M3 after the flush: M3 stays held on host and DOES run after Stop.
        let m3 = admit_person(svc, &tab, "STEER_3_HELD");

        let server = crate::async_runtime::spawn({
            let svc = svc.clone();
            let session = session.clone();
            async move {
                let stop_req = read_rpc(&mut peer).await;
                assert_eq!(stop_req["method"], "fixture/interrupt");
                reply_ok(&mut peer, &stop_req["id"], json!({})).await;
                publish_idle(
                    &svc,
                    &session,
                    Some("turn-c"),
                    Some(RuntimeTurnDetail::Interrupted),
                )
                .await;
                let next_turn = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &next_turn["id"], json!({ "idle": true })).await;
                (peer, next_turn)
            }
        });
        let stopped = crate::async_runtime::block_on(
            crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone()),
        )
        .unwrap();
        assert_eq!(stopped["stopped"], json!(true));
        let (mut peer, next_turn) = crate::async_runtime::block_on(server).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

        // M1 & M2 must NEVER be replayed in next_turn; both are honestly agent_may_have_read.
        let next_text = next_turn["params"]["text"].as_str().unwrap();
        assert!(next_text.contains("STEER_3_HELD"));
        assert!(!next_text.contains("STEER_1") && !next_text.contains("STEER_2"));
        for send in [&m1, &m2] {
            let st = svc.chat_send_ledger.status(&send.send_id).unwrap();
            assert_eq!(st.state, ChatSendState::Unknown);
            assert!(
                st.error
                    .as_deref()
                    .is_some_and(|e| e.starts_with(RPC_MAY_HAVE_READ)),
                "expected agent_may_have_read for {}, got {:?}",
                send.send_id,
                st.error
            );
        }
        assert_no_pending_rpc(&mut peer);
        let _ = m3;
    }

    // Case B: midTurnReply="turn" (Antigravity model) -> Stop marks all digest members agent_kept_unread,
    // then next turn's normal completion confirms ALL members (or unproven end releases ALL to agent_may_have_read).
    for next_turn_proves in [true, false] {
        let caps = FixtureCapabilities {
            turn_scoped: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("turn"),
            proves_withdrawal: false,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let process = session.process.lock().clone().unwrap();
        let mut peer = BufReader::new(peer);

        // Start busy turn-scoped turn 1.
        let mut busy = operation(&session.context.lock());
        if let RuntimeOperation::SubmitTurn { send_id, .. } = &mut busy {
            *send_id = "busy-ag".into();
        }
        let busy_req = crate::async_runtime::spawn({
            let svc = svc.clone();
            let session = session.clone();
            async move { engine::run_submit(&svc, &session, &process, busy).await }
        });
        let first = crate::async_runtime::block_on(read_rpc(&mut peer));
        crate::async_runtime::block_on(publish_working(svc, &session, "busy-ag"));

        // Queue M1 & M2, then finish a tool to flush them together as one mid-turn digest.
        let m1 = admit_person(svc, &tab, "AG_KEPT_1");
        let m2 = admit_person(svc, &tab, "AG_KEPT_2");
        crate::async_runtime::block_on(publish_tool(
            svc, &session, "busy-ag", "t1", "running", false,
        ));
        crate::async_runtime::block_on(publish_tool(
            svc,
            &session,
            "busy-ag",
            "t1",
            "completed",
            false,
        ));

        let drain = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || user_delivery_mod::drain(&svc, &tab).unwrap()
        });
        let steer = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(steer["method"], "fixture/steer");
        // Stop hits: both busy-ag and the joined steer return cancelled!
        crate::async_runtime::block_on(reply_ok(
            &mut peer,
            &first["id"],
            json!({ "idle": true, "interrupted": true }),
        ));
        crate::async_runtime::block_on(reply_ok(
            &mut peer,
            &steer["id"],
            json!({ "idle": true, "interrupted": true }),
        ));
        drain.join().unwrap();
        let _ = crate::async_runtime::block_on(busy_req).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        crate::async_runtime::block_on(async {
            let mut changes = session.control_changes.subscribe();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    changes.borrow_and_update();
                    if session.turn_requests.lock().is_empty() {
                        return;
                    }
                    changes.changed().await.unwrap();
                }
            })
            .await
            .expect("stopped joined prompt and digest members settle");
        });

        // Both M1 and folded M2 must show agent_kept_unread (neither resent nor lost!).
        for send in [&m1, &m2] {
            let st = svc.chat_send_ledger.status(&send.send_id).unwrap();
            assert_eq!(st.state, ChatSendState::Unknown);
            assert!(
                st.error
                    .as_deref()
                    .is_some_and(|e| e.starts_with(RPC_KEPT_BY_AGENT)),
                "expected agent_kept_unread for {}, got {:?}",
                send.send_id,
                st.error
            );
        }

        // Next turn runs on the same process:
        // - next_turn_proves=true: agent emits SendEvidence for the kept digest head -> confirms ALL members.
        // - next_turn_proves=false: next turn completes without proof -> note_worked_on releases ALL to agent_may_have_read.
        let m3 = admit_person(svc, &tab, "AG_NEXT");
        let drain_next = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || user_delivery_mod::drain(&svc, &tab).unwrap()
        });
        let next = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(next["method"], "fixture/submit");
        assert!(!next["params"]["text"]
            .as_str()
            .unwrap()
            .contains("AG_KEPT_1"));
        if next_turn_proves {
            // Wait until the next turn's own activity event binds `active_turn_id` before emitting SendEvidence.
            crate::async_runtime::block_on(async {
                let mut changes = session.control_changes.subscribe();
                tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        changes.borrow_and_update();
                        if session.context.lock().active_turn_id.as_deref()
                            == Some(m3.send_id.as_str())
                        {
                            return;
                        }
                        let _ = changes.changed().await;
                    }
                })
                .await
                .expect("next turn binds active_turn_id");
            });
            let ctx = session.context.lock().clone();
            crate::async_runtime::block_on(subscriber::publish_events(
                svc,
                &session,
                ctx.epoch,
                vec![AgentRuntimeEvent::SendEvidence {
                    thread_id: ctx.thread_id.unwrap(),
                    send_id: m1.send_id.clone(),
                    turn_id: m3.send_id.clone(),
                    item_id: None,
                }],
                now(),
            ))
            .unwrap();
        }
        crate::async_runtime::block_on(reply_ok(&mut peer, &next["id"], json!({ "idle": true })));
        drain_next.join().unwrap();
        crate::async_runtime::block_on(async {
            let mut changes = session.control_changes.subscribe();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    changes.borrow_and_update();
                    if session.turn_requests.lock().is_empty() {
                        return;
                    }
                    let _ = changes.changed().await;
                }
            })
            .await
            .expect("next turn request settles");
        });

        for send in [&m1, &m2] {
            let st = svc.chat_send_ledger.status(&send.send_id).unwrap();
            if next_turn_proves {
                assert_eq!(
                    st.state,
                    ChatSendState::Sent,
                    "next turn must confirm kept digest member {}",
                    send.send_id
                );
            } else {
                assert_eq!(st.state, ChatSendState::Unknown);
                assert!(
                    st.error.as_deref().is_some_and(|e| e.starts_with(RPC_MAY_HAVE_READ)),
                    "unproven next turn must release kept member {} to agent_may_have_read, got {:?}",
                    send.send_id,
                    st.error
                );
            }
        }
        let _ = m3;
    }
}
