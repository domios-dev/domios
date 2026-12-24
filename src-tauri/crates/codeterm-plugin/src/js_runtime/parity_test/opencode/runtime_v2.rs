use crate::{agent_runtime::*, provider::AgentProvider};
use serde_json::{json, Value};

fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/runtime-http-sse.json"
    )))
    .unwrap()
}

fn native_input_frame(fixture: &Value, event: &str, seq: u64, data: Value) -> RuntimeFrame {
    let mut frame = fixture["frames"]
        .as_array()
        .unwrap()
        .iter()
        .find(|frame| frame["params"]["type"] == event)
        .unwrap()
        .clone();
    frame["params"]["id"] = json!(format!("native-{seq}-{event}"));
    frame["params"]["durable"] = json!({"aggregateID":"ses_owned","seq":seq,"version":1});
    frame["params"]["data"] = data;
    serde_json::from_value(frame).unwrap()
}

#[tokio::test]
async fn opencode_v2_native_input_promotion_and_successor_identity_match_quickjs() {
    for successor in [false, true] {
        let fixture = fixture();
        let provider = super::opencode();
        let mut context: RuntimeContext =
            serde_json::from_value(fixture["context"].clone()).unwrap();
        initialize(&provider, &context, &fixture).await;
        let resume = RuntimeOperation::ResumeThread {
            thread_id: "ses_owned".into(),
            instructions: "opaque".into(),
            settings: context.settings.clone(),
        };
        let mut plan = provider.runtime_plan(&context, &resume).await.unwrap();
        for body in [fixture["session"].clone(), Value::Null, Value::Null] {
            if let RuntimeStep::Continue { plan: next, .. } =
                response(&provider, &context, &resume, &plan.state, body).await
            {
                plan = next;
            }
        }
        context.active_turn_id = Some("running".into());
        let started = native_input_frame(
            &fixture,
            "session.execution.started",
            2,
            json!({"sessionID":"ses_owned"}),
        );
        let mut state = provider
            .runtime_reduce(&context, &Value::Null, &[started])
            .await
            .unwrap()
            .state;
        context.claimed_sends.clear();
        let mut enqueued = Vec::new();
        let mut delivered = Vec::new();
        let mut witnesses = Vec::new();
        for index in 0..2u64 {
            let send = format!("steer-{index}");
            let input = TurnInput {
                text: format!("opaque-{index}"),
                attachments: Vec::new(),
            };
            context.claimed_sends.push(ClaimedSend {
                send_id: send.clone(),
                thread_id: "ses_owned".into(),
                input: input.clone(),
            });
            let op = RuntimeOperation::SubmitTurn {
                thread_id: "ses_owned".into(),
                active_turn_id: Some("running".into()),
                send_id: send.clone(),
                input: input.clone(),
                settings: context.settings.clone(),
            };
            let plan = provider.runtime_plan(&context, &op).await.unwrap();
            let RuntimeAction::Request { call } = &plan.action else {
                panic!("native inbox request required");
            };
            assert_eq!(call.params["body"]["delivery"], "steer");
            assert_eq!(
                call.target.as_ref().unwrap().turn_id.as_deref(),
                Some("running")
            );
            let id = call.params["body"]["id"].as_str().unwrap();
            let receipt = response(&provider, &context, &op, &plan.state, json!({"data":{"id":id,"sessionID":"ses_owned","type":"user","delivery":"steer","payload":{"text":input.text}}})).await;
            assert!(matches!(
                receipt,
                RuntimeStep::Complete { events: None, .. }
            ));
            enqueued.push(native_input_frame(&fixture, "session.inbox.enqueued", 4+index, json!({"sessionID":"ses_owned","inboxID":id,"item":{"type":"user","delivery":"steer","payload":{"text":input.text}}})));
            delivered.push(native_input_frame(
                &fixture,
                "session.inbox.delivered",
                10 + index,
                json!({"sessionID":"ses_owned","inboxID":id}),
            ));
            witnesses.push(RuntimeTurnRequestWitness {
                send_id: send,
                turn_id: "running".into(),
                after_sequence: Some(100),
                written: !successor,
                handed_off: successor,
                accepted_after_sequence: None,
            });
        }
        enqueued.insert(
            0,
            native_input_frame(
                &fixture,
                "session.instructions.updated",
                3,
                json!({"sessionID":"ses_owned"}),
            ),
        );
        context.stream_window = Some(RuntimeStreamWindow {
            frame_sequences: (200..200 + enqueued.len() as u64).collect(),
            turn_requests: witnesses,
        });
        let admitted = provider
            .runtime_reduce(&context, &state, &enqueued)
            .await
            .unwrap();
        assert!(admitted
            .events
            .iter()
            .all(|event| !matches!(event, AgentRuntimeEvent::SendEvidence { .. })));
        state = admitted.state;
        let actual = if successor {
            let transitions = vec![
                native_input_frame(
                    &fixture,
                    "session.execution.succeeded",
                    6,
                    json!({"sessionID":"ses_owned"}),
                ),
                native_input_frame(
                    &fixture,
                    "session.execution.started",
                    7,
                    json!({"sessionID":"ses_owned"}),
                ),
            ];
            context.stream_window.as_mut().unwrap().frame_sequences =
                (203..203 + transitions.len() as u64).collect();
            let next = provider
                .runtime_reduce(&context, &state, &transitions)
                .await
                .unwrap();
            validate_runtime_reduction(&context, &next).unwrap();
            state = next.state;
            "ses_owned:execution:native-7-session.execution.started"
        } else {
            "running"
        };
        let mut coverage: Vec<_> = (if successor { 8 } else { 6 }..10)
            .map(|seq| {
                native_input_frame(
                    &fixture,
                    "session.instructions.updated",
                    seq,
                    json!({"sessionID":"ses_owned"}),
                )
            })
            .collect();
        coverage.extend(delivered.clone());
        context.stream_window.as_mut().unwrap().frame_sequences = (0..coverage.len())
            .map(|index| 210 + index as u64)
            .collect();
        let promoted = provider
            .runtime_reduce(&context, &state, &coverage)
            .await
            .unwrap();
        validate_runtime_reduction(&context, &promoted).unwrap();
        let evidence: Vec<_> = promoted
            .events
            .iter()
            .filter_map(|event| match event {
                AgentRuntimeEvent::SendEvidence {
                    send_id, turn_id, ..
                } => Some((send_id.as_str(), turn_id.as_str())),
                _ => None,
            })
            .collect();
        assert_eq!(evidence, vec![("steer-0", actual), ("steer-1", actual)]);
        let replay_start = 210 + coverage.len() as u64;
        context.stream_window.as_mut().unwrap().frame_sequences =
            (replay_start..replay_start + delivered.len() as u64).collect();
        assert!(provider
            .runtime_reduce(&context, &promoted.state, &delivered)
            .await
            .unwrap()
            .events
            .is_empty());
    }
}

async fn response(
    provider: &dyn AgentProvider,
    context: &RuntimeContext,
    operation: &RuntimeOperation,
    state: &Value,
    body: Value,
) -> RuntimeStep {
    let reply = RpcReply::Success {
        value: json!({"body":body,"headers":{}}),
    };
    let step = provider
        .runtime_response(context, operation, state, &reply)
        .await
        .unwrap();
    validate_runtime_step(
        &provider.agent_runtime().unwrap(),
        context,
        operation,
        &reply,
        &step,
    )
    .unwrap();
    step
}

async fn initialize(provider: &dyn AgentProvider, context: &RuntimeContext, fixture: &Value) {
    let operation = RuntimeOperation::Initialize;
    let mut plan = provider.runtime_plan(context, &operation).await.unwrap();
    for field in ["health", "providers", "integrations", "models"] {
        let step = response(
            provider,
            context,
            &operation,
            &plan.state,
            fixture[field].clone(),
        )
        .await;
        match step {
            RuntimeStep::Continue { plan: next, .. } => plan = next,
            RuntimeStep::Complete {
                result: RuntimeResult::Initialized { mid_turn_input, .. },
                ..
            } => {
                assert_eq!(field, "models");
                assert!(mid_turn_input);
            }
            _ => panic!("initialization must verify the selected protocol and catalogue"),
        }
    }
}

async fn history_and_active(
    provider: &dyn AgentProvider,
    context: &RuntimeContext,
    body: Value,
    active: Value,
) -> (
    Vec<codeterm_types::agent::chat_types::ChatMsg>,
    Vec<AgentRuntimeEvent>,
) {
    let operation = RuntimeOperation::ReadHistory {
        thread_id: context.thread_id.clone().unwrap(),
        cursor: None,
        order: Some(HistoryOrder::Desc),
    };
    let plan = provider.runtime_plan(context, &operation).await.unwrap();
    let RuntimeStep::Continue {
        plan,
        history: Some(RuntimeResult::HistoryPage { items, .. }),
        ..
    } = response(provider, context, &operation, &plan.state, body).await
    else {
        panic!("history chunk and status request required");
    };
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("active sessions request required");
    };
    assert_eq!(call.method, "v2.session.active");
    let RuntimeStep::Complete {
        result: RuntimeResult::HistoryPage { .. },
        events,
        ..
    } = response(provider, context, &operation, &plan.state, active).await
    else {
        panic!("history completion required");
    };
    (items, events.unwrap_or_default())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opencode_v2_recorded_tool_permission_text_and_history_match_quickjs() {
    let mut fixture = fixture();
    fixture["models"] =
        json!({"data":[{"id":"fixture","providerID":"fixture","capabilities":{"input":["text"]}}]});
    let provider = super::opencode();
    let mut context: RuntimeContext = serde_json::from_value(fixture["context"].clone()).unwrap();
    let original_text = context.claimed_sends[0].input.text.clone();
    let tagged = format!(
        "<domios type=\"attachment\" kind=\"image\" path=\"/tmp/shot.png\" label=\"shot.png\" />\n{original_text}"
    );
    context.claimed_sends[0].input.text = tagged.clone();
    context.claimed_sends[0].input.attachments.clear();
    assert_eq!(
        provider.usage_accounting(),
        crate::token_usage::UsageAccounting::Transcript
    );
    assert_eq!(
        provider.runtime_usage_accounting(&context),
        crate::token_usage::UsageAccounting::Unreported
    );
    initialize(&provider, &context, &fixture).await;
    let resume = RuntimeOperation::ResumeThread {
        thread_id: "ses_owned".into(),
        instructions: "opaque instructions".into(),
        settings: context.settings.clone(),
    };
    let mut plan = provider.runtime_plan(&context, &resume).await.unwrap();
    for body in [fixture["session"].clone(), Value::Null, Value::Null] {
        let step = response(&provider, &context, &resume, &plan.state, body).await;
        match step {
            RuntimeStep::Continue { plan: next, .. } => plan = next,
            RuntimeStep::Complete {
                result: RuntimeResult::ThreadLoaded { thread_id, .. },
                ..
            } => assert_eq!(thread_id, "ses_owned"),
            _ => {
                panic!("resume must verify the exact session and reapply settings and instructions")
            }
        }
    }
    assert_eq!(
        provider.runtime_usage_accounting(&context),
        crate::token_usage::UsageAccounting::RuntimeTurn
    );
    assert_eq!(
        provider.usage_accounting(),
        crate::token_usage::UsageAccounting::Transcript
    );
    for field in ["tab", "nonce", "epoch", "thread"] {
        let mut stale = context.clone();
        match field {
            "tab" => stale.tab_id = "foreign-tab".into(),
            "nonce" => stale.binding_nonce = "foreign-nonce".into(),
            "epoch" => stale.epoch += 1,
            _ => stale.thread_id = Some("foreign-session".into()),
        }
        assert_eq!(
            provider.runtime_usage_accounting(&stale),
            crate::token_usage::UsageAccounting::Unreported,
            "{field}"
        );
    }
    let submit = RuntimeOperation::SubmitTurn {
        thread_id: "ses_owned".into(),
        active_turn_id: None,
        send_id: "send-owned".into(),
        input: context.claimed_sends[0].input.clone(),
        settings: context.settings.clone(),
    };
    let plan = provider.runtime_plan(&context, &submit).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("request required")
    };
    assert_eq!(call.method, "v2.session.prompt");
    assert_eq!(call.params["body"]["text"], tagged);
    assert_eq!(call.params["body"]["files"], json!([]));
    let message = call.params["body"]["id"].as_str().unwrap();
    let orig_json = serde_json::to_string(&original_text).unwrap();
    let tagged_json = serde_json::to_string(&tagged).unwrap();
    let frames_json = fixture["frames"]
        .to_string()
        .replace("@message", message)
        .replace(&orig_json, &tagged_json);
    let frames: Vec<RuntimeFrame> = serde_json::from_str(&frames_json).unwrap();
    context.stream_window = Some(RuntimeStreamWindow {
        frame_sequences: (101..101 + frames.len() as u64).collect(),
        turn_requests: vec![RuntimeTurnRequestWitness {
            send_id: "send-owned".into(),
            turn_id: message.into(),
            after_sequence: Some(100),
            written: true,
            handed_off: false,
            accepted_after_sequence: None,
        }],
    });
    let reduction = provider
        .runtime_reduce(&context, &Value::Null, &frames)
        .await
        .unwrap();
    validate_runtime_reduction(&context, &reduction).unwrap();
    let events = serde_json::to_value(&reduction.events).unwrap();
    let events = events.as_array().unwrap();
    let users: Vec<_> = events
        .iter()
        .filter(|event| event["kind"] == "chatItem" && event["item"]["type"] == "user")
        .collect();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0]["item"]["content"], tagged);
    assert!(users[0]["item"]["attachments"].is_null());
    assert!(!events.iter().any(|event| event["item"]["id"]
        .as_str()
        .is_some_and(|id| id.ends_with(":attachments"))));
    for (kind, count) in [("sendEvidence", 1), ("usage", 2), ("prompt", 2)] {
        assert_eq!(
            events.iter().filter(|event| event["kind"] == kind).count(),
            count,
            "{kind}"
        );
    }
    assert!(events
        .iter()
        .any(|event| event["item"]["toolName"] == "bash"
            && event["item"]["toolStatus"] == "completed"));
    assert!(events
        .iter()
        .any(|event| event["item"]["content"] == "Fixture tool turn complete."));
    assert!(events
        .iter()
        .filter(|event| matches!(
            event["item"]["type"].as_str(),
            Some("assistant" | "thinking")
        ))
        .all(|event| event["kind"] == "chatItem"));
    assert!(provider
        .runtime_reduce(&context, &reduction.state, &frames)
        .await
        .unwrap()
        .events
        .is_empty());
    let receipt_json = fixture["receipt"]
        .to_string()
        .replace("@message", message)
        .replace(&orig_json, &tagged_json);
    let receipt: Value = serde_json::from_str(&receipt_json).unwrap();
    let reply = response(&provider, &context, &submit, &plan.state, receipt).await;
    assert!(matches!(
        reply,
        RuntimeStep::Complete {
            result: RuntimeResult::TurnAccepted { .. },
            ..
        }
    ));
    context.settings.effort = Some("default".into());
    context.claimed_sends[0].send_id = "second-send".into();
    let second = RuntimeOperation::SubmitTurn {
        thread_id: "ses_owned".into(),
        active_turn_id: None,
        send_id: "second-send".into(),
        input: context.claimed_sends[0].input.clone(),
        settings: context.settings.clone(),
    };
    let RuntimeAction::Request { call } = provider
        .runtime_plan(&context, &second)
        .await
        .unwrap()
        .action
    else {
        panic!("second default-effort turn must send a plain prompt")
    };
    assert_eq!(call.method, "v2.session.prompt");
    assert_eq!(call.params["path"], json!({"sessionID":"ses_owned"}));
    assert_eq!(
        call.params["body"]["text"],
        context.claimed_sends[0].input.text
    );
    assert!(call.params["body"].get("model").is_none());
    for frame in frames
        .iter()
        .filter(|frame| matches!(frame, RuntimeFrame::Request { .. }))
    {
        let RuntimeFrame::Request {
            request_id,
            method,
            params,
        } = frame
        else {
            unreachable!()
        };
        context.pending_request = Some(PendingRuntimeRequest {
            request_id: request_id.clone(),
            method: method.clone(),
            params: params.clone(),
        });
        let permission = method == "permission.asked";
        let answer = RuntimeOperation::Answer {
            request_id: request_id.clone(),
            answer: PromptAnswer::Choice {
                values: vec![if permission { "once" } else { "0:1" }.into()],
            },
        };
        let plan = provider.runtime_plan(&context, &answer).await.unwrap();
        let RuntimeAction::Reply {
            result: RpcReply::Success { value },
            ..
        } = plan.action
        else {
            panic!("owned reply required")
        };
        assert_eq!(
            value,
            if permission {
                json!({"decision":"once"})
            } else {
                json!({"answer":{"choice":"beta"}})
            }
        );
    }
    let (items, _) = history_and_active(
        &provider,
        &context,
        fixture["history"].clone(),
        json!({"data": {}}),
    )
    .await;
    assert_eq!(items.first().unwrap().id, "@message");
    assert_eq!(items.last().unwrap().content, "Fixture tool turn complete.");
}

#[tokio::test]
async fn opencode_v2_recorded_same_ordinal_fragments_match_resumed_history() {
    let fixture = fixture();
    let provider = super::opencode();
    let mut context: RuntimeContext = serde_json::from_value(fixture["context"].clone()).unwrap();
    initialize(&provider, &context, &fixture).await;
    context.active_turn_id = Some("resumed-turn".into());
    let capture = &fixture["sameMessageFragments"];
    let frames: Vec<RuntimeFrame> = serde_json::from_value(capture["frames"].clone()).unwrap();
    let mut state = Value::Null;
    let mut events = Vec::new();
    for frame in frames {
        let reduction = provider
            .runtime_reduce(&context, &state, &[frame])
            .await
            .unwrap();
        validate_runtime_reduction(&context, &reduction).unwrap();
        state = reduction.state;
        events.extend(reduction.events);
    }
    let events = serde_json::to_value(events).unwrap();
    let events = events.as_array().unwrap();
    assert_eq!(events.last().unwrap()["state"], "idle");
    let live: Vec<_> = events
        .iter()
        .filter(|event| event["kind"] == "chatItem" && event["item"]["content"] != "")
        .map(|event| &event["item"])
        .collect();
    assert_eq!(live.len(), 2);
    assert_eq!(live[0]["content"], "Fixture reasoning.");
    assert_eq!(live[1]["content"], "Fixture final.");
    assert_ne!(live[0]["id"], live[1]["id"]);

    let (items, _) = history_and_active(
        &provider,
        &context,
        capture["history"].clone(),
        json!({"data": {}}),
    )
    .await;
    assert_eq!(items.len(), 3);
    for (row, streamed) in items.iter().skip(1).zip(live) {
        assert_eq!(streamed["id"], row.id);
        assert_eq!(streamed["type"], row.kind);
        assert_eq!(streamed["content"], row.content);
    }
}

#[tokio::test]
async fn opencode_v2_restore_recovers_an_interrupted_tool_without_the_previous_reducer() {
    let fixture = fixture();
    let capture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/opencode-v2-abort.json"
    )))
    .unwrap();
    let provider = super::opencode();
    let context: RuntimeContext = serde_json::from_value(fixture["context"].clone()).unwrap();
    initialize(&provider, &context, &fixture).await;
    let frames: Vec<RuntimeFrame> = serde_json::from_value(capture["frames"].clone()).unwrap();
    let reduction = provider
        .runtime_reduce(&context, &Value::Null, &frames)
        .await
        .unwrap();
    validate_runtime_reduction(&context, &reduction).unwrap();
    assert!(reduction.events.iter().any(|event| matches!(
        event,
        AgentRuntimeEvent::ChatItem { item, .. } if item.id == "msg_restore:tool:call_restore"
            && item.tool_completed_at_ms == Some(1795071728671)
    )));
    let (items, events) = history_and_active(
        &provider,
        &context,
        capture["history"].clone(),
        json!({"data": {"ses_foreign": {"type": "running"}}}),
    )
    .await;
    assert_eq!(items.last().unwrap().id, "msg_restore:tool:call_restore");
    assert!(matches!(
        &events[..],
        [AgentRuntimeEvent::TurnState {
            state: RuntimeTurnState::Idle,
            detail: Some(RuntimeTurnDetail::Interrupted),
            ..
        }]
    ));
}

#[tokio::test]
async fn opencode_v2_context_limits_and_post_compaction_drop_match_quickjs() {
    let mut fixture = fixture();
    fixture["models"] = json!({
        "data": [{
            "id": "fixture",
            "providerID": "fixture",
            "capabilities": { "input": ["text"] },
            "limit": { "context": 131072, "output": 16384 }
        }]
    });
    let provider = super::opencode();
    let context: RuntimeContext = serde_json::from_value(fixture["context"].clone()).unwrap();
    initialize(&provider, &context, &fixture).await;

    let step_frames: Vec<RuntimeFrame> = serde_json::from_value(json!([
        {
            "kind": "notification",
            "method": "http/event",
            "params": {
                "id": "evt-step-start-1",
                "type": "session.step.started",
                "created": 1,
                "data": {
                    "sessionID": "ses_owned",
                    "assistantMessageID": "msg_1",
                    "model": { "providerID": "fixture", "id": "fixture" }
                }
            }
        },
        {
            "kind": "notification",
            "method": "http/event",
            "params": {
                "id": "evt-step-end-1",
                "type": "session.step.ended",
                "created": 2,
                "data": {
                    "sessionID": "ses_owned",
                    "assistantMessageID": "msg_1",
                    "tokens": { "input": 5000, "output": 400, "reasoning": 0, "cache": { "read": 40000, "write": 500 } },
                    "cost": 0
                }
            }
        }
    ]))
    .unwrap();
    let step1 = provider
        .runtime_reduce(&context, &Value::Null, &step_frames)
        .await
        .unwrap();
    validate_runtime_reduction(&context, &step1).unwrap();
    assert!(step1.events.iter().any(|event| matches!(
        event,
        AgentRuntimeEvent::Usage { usage, .. }
            if usage.input_tokens == 45_500
                && usage.cache_read_tokens == Some(40_000)
                && usage.cache_write_tokens == Some(500)
                && usage.used_tokens == Some(45_500)
                && usage.window_tokens == Some(131_072)
                && usage.compaction_threshold_tokens == Some(114_688)
    )));

    let compact_frames: Vec<RuntimeFrame> = serde_json::from_value(json!([
        {
            "kind": "notification",
            "method": "http/event",
            "params": {
                "id": "evt-compact-start",
                "type": "session.compaction.started",
                "created": 3,
                "data": { "sessionID": "ses_owned", "reason": "manual" }
            }
        },
        {
            "kind": "notification",
            "method": "http/event",
            "params": {
                "id": "evt-compact-end",
                "type": "session.compaction.ended",
                "created": 4,
                "data": {
                    "sessionID": "ses_owned",
                    "reason": "manual",
                    "model": { "providerID": "fixture", "id": "fixture" },
                    "tokens": { "input": 5000, "output": 600, "reasoning": 0, "cache": { "read": 40000, "write": 0 } }
                }
            }
        }
    ]))
    .unwrap();
    let compacted = provider
        .runtime_reduce(&context, &step1.state, &compact_frames)
        .await
        .unwrap();
    validate_runtime_reduction(&context, &compacted).unwrap();
    assert!(compacted.events.iter().any(|event| matches!(
        event,
        AgentRuntimeEvent::Context {
            used_tokens: 600,
            window_tokens: 131_072,
            compaction_threshold_tokens: Some(114_688),
            ..
        }
    )));

    let post_frames: Vec<RuntimeFrame> = serde_json::from_value(json!([
        {
            "kind": "notification",
            "method": "http/event",
            "params": {
                "id": "evt-step-end-2",
                "type": "session.step.ended",
                "created": 5,
                "data": {
                    "sessionID": "ses_owned",
                    "assistantMessageID": "msg_2",
                    "tokens": { "input": 2200, "output": 180, "reasoning": 0, "cache": { "read": 1000, "write": 0 } },
                    "cost": 0
                }
            }
        }
    ]))
    .unwrap();
    let step2 = provider
        .runtime_reduce(&context, &compacted.state, &post_frames)
        .await
        .unwrap();
    validate_runtime_reduction(&context, &step2).unwrap();
    assert!(step2.events.iter().any(|event| matches!(
        event,
        AgentRuntimeEvent::Usage { usage, .. }
            if usage.used_tokens == Some(3_200)
                && usage.window_tokens == Some(131_072)
                && usage.compaction_threshold_tokens == Some(114_688)
    )));
}
