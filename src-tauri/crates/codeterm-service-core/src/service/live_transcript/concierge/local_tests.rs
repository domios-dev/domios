use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use codeterm_decision::{
    DecisionAnswer, DecisionEndpoint, DecisionError, DecisionMetadata, DecisionModel,
    DecisionModelInfo, DecisionPrimitives, DecisionRequest, TokenMode,
};
use mockito::{Matcher, Mock, Server};
use serde_json::Value;

use super::super::{BindingTarget, CursorStart};
use super::training_log::RoutingInput;
use super::*;
use crate::{
    multiplexer::state::MultiplexerState,
    service::test_fixture::{RecordedAgentDeliveries, ServiceFixture},
};

struct LocalAdapter {
    address: Option<String>,
    cached: bool,
}

impl DecisionModel for LocalAdapter {
    fn id(&self) -> &str {
        "test-local"
    }

    fn token_mode(&self) -> TokenMode {
        TokenMode::None
    }

    fn metadata(&self) -> DecisionMetadata {
        DecisionMetadata {
            server_address: self.address.clone(),
            ..Default::default()
        }
    }

    fn primitives(&self) -> DecisionPrimitives {
        DecisionPrimitives {
            choice: true,
            ..Default::default()
        }
    }

    fn cached_models(&self) -> Vec<DecisionModelInfo> {
        if self.cached {
            self.models()
        } else {
            Vec::new()
        }
    }

    fn models(&self) -> Vec<DecisionModelInfo> {
        ["Embedding-model", "first-chat", "second-chat"]
            .into_iter()
            .map(|id| DecisionModelInfo {
                id: id.into(),
                display_name: id.into(),
            })
            .collect()
    }

    fn decide(&self, _: &DecisionRequest, _: Instant) -> Result<DecisionAnswer, DecisionError> {
        panic!("Local routing must bypass the classification adapter")
    }
}

fn fixture() -> (ServiceFixture, String, String) {
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.create_workspace("Local Concierge".into(), None);
    let owner = mux.create_tab(&workspace.id).unwrap();
    let target = mux.create_tab(&workspace.id).unwrap();
    mux.get_tab_mut(&target).unwrap().title = "Report Target".into();
    (ServiceFixture::new(mux), owner, target)
}

fn register(svc: &ServiceContext, id: &str, address: Option<String>, cached: bool) {
    svc.supporter_models
        .register(id, Arc::new(LocalAdapter { address, cached }));
}

fn attach(
    svc: &ServiceContext,
    owner: &str,
    server: &Server,
    trigger: TranscriptTrigger,
) -> TranscriptStore {
    register(svc, "test-local", Some(server.url()), true);
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .live_transcript
        .provider = "local".into();
    let binding = svc
        .update_live_transcript_binding(owner, None, CursorStart::Beginning, Some(trigger))
        .unwrap();
    assert_eq!(binding.target, BindingTarget::Local);
    svc.open_live_transcript(owner).unwrap()
}

fn append(store: &TranscriptStore, owner: &str, at_ms: u64, text: &str) {
    store
        .append(
            owner,
            TranscriptInput {
                at_ms,
                content: TranscriptContent::Speech { text: text.into() },
            },
        )
        .unwrap();
}

fn mock_decision(server: &mut Server, body: &str) -> Mock {
    server
        .mock("POST", "/chat/completions")
        .match_body(Matcher::PartialJson(json!({
            "model": "first-chat", "temperature": 0.0, "max_tokens": 384,
            "response_format": {"type": "json_schema", "json_schema": {
                "strict": true,
                "schema": {"required": ["rationale", "action", "targetTabId", "message", "sourceRange"]}
            }}
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(json!({"choices": [{"message": {"content": body}}]}).to_string())
        .expect(1)
        .create()
}

fn summary(store: &TranscriptStore) -> Value {
    serde_json::to_value(store.training_log_summary(50).unwrap()).unwrap()
}

#[test]
fn discovers_active_http_supporter_and_filters_embedding_models() {
    let server = Server::new();
    let (fixture, _, _) = fixture();
    let svc = &fixture.service;
    register(
        svc,
        "alternate",
        Some("http://localhost:11434/v1".into()),
        true,
    );
    register(svc, "preferred", Some(server.url()), true);
    register(svc, "non-http", Some("unix:/tmp/supporter".into()), true);
    let config = svc.ext::<crate::config::ConfigState>();
    {
        let mut config = config.lock();
        config.supporter.adapter = Some("preferred".into());
        config
            .supporter
            .connections
            .entry("preferred".into())
            .or_default()
            .model = Some("configured-chat".into());
    }
    let setup = svc.live_transcript_setup();
    assert_eq!(setup["router"]["provider"], "local");
    assert_eq!(setup["router"]["model"], "configured-chat");
    let provider = &setup["router"]["providers"][0];
    assert_eq!(provider["id"], "local");
    assert_eq!(provider["models"], json!(["first-chat", "second-chat"]));
    assert_eq!(provider["displayName"], "Local (Supporter)");
    config
        .lock()
        .supporter
        .connections
        .get_mut("preferred")
        .unwrap()
        .model = Some("Text-Embed".into());
    assert_eq!(svc.live_transcript_setup()["router"]["model"], "first-chat");
    config.lock().supporter.adapter = Some("non-http".into());
    assert_eq!(
        svc.live_transcript_setup()["router"]["providers"][0]["displayName"],
        "Local (Ollama)"
    );
}

#[test]
fn binds_without_hidden_router_and_uses_the_attached_cursor() {
    let server = Server::new();
    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let count = svc.mux.read().all_tabs().count();
    let store = attach(svc, &owner, &server, TranscriptTrigger::Manual);
    assert_eq!(svc.mux.read().all_tabs().count(), count);
    assert!(!svc
        .mux
        .read()
        .all_tabs()
        .any(|tab| tab.is_transcript_router()));
    let status = svc.live_transcript_status(&owner).unwrap();
    assert!(matches!(status.concierge, ConciergeStatus::Ready));
    assert_eq!(status.router.unwrap().activity, RouterActivity::Idle);
    append(&store, &owner, 100, "Context");
    let cursor = store.ack(&status.binding, 1).unwrap();
    assert_eq!(cursor.consumer_key, format!("concierge:{owner}"));
    assert_eq!(store.attached_cursor().unwrap(), cursor);
}

#[test]
fn normalizes_blank_send_to_ignore_and_acknowledges_in_one_call() {
    let mut server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    let writes = fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::DirectBatch);
    append(&store, &owner, 100, "Thinking aloud");
    let endpoint = mock_decision(
        &mut server,
        &json!({
            "rationale": "No actionable request was addressed.",
            "action": "send", "targetTabId": target, "message": "  ",
        })
        .to_string(),
    );
    assert!(process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 1,
            to_seq: 1
        }
    )
    .unwrap());
    endpoint.assert();
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 1);
    assert_eq!(store.routing_state().unwrap().attempted_through, 1);
    assert!(store.forwards().unwrap().is_empty());
    assert!(writes.texts.lock().is_empty());
    assert!(!fixture.has_pending_agent_delivery(&target));
    let result = summary(&store);
    assert_eq!(result["ignoreCount"], 1);
    let sample = &result["recentSamples"][0];
    assert_eq!(sample["source"], "local_concierge");
    assert_eq!(sample["unreadRows"][0]["text"], "Thinking aloud");
    assert_eq!(sample["decision"]["action"], "ignore");
    assert!(sample["decision"]["targetTabId"].is_null());
    assert!(sample["decision"]["message"].is_null());
    assert!(store.inner.root.join("routing_samples.jsonl").is_file());
}

fn sent_fixture() -> (
    ServiceFixture,
    TranscriptStore,
    String,
    String,
    RecordedAgentDeliveries,
) {
    let mut server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    let writes = fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::Manual);
    append(&store, &owner, 100, "Report Target, please");
    store.ack(&store.binding(), 1).unwrap();
    append(&store, &owner, 1_000, "summarize yesterday's results");
    let endpoint = mock_decision(
        &mut server,
        &format!(
            "<think>analysis</think>\n\x60\x60\x60json\n{}\n\x60\x60\x60",
            json!({
                "rationale": "The addressed request completed across two speech chunks.",
                "action": "send", "targetTabId": "rEpOrT TaRgEt", "message": " Summarize yesterday's results. ",
            })
        ),
    );
    svc.route_live_transcript_manually(
        &owner,
        TranscriptRange {
            from_seq: 2,
            to_seq: 2,
        },
    )
    .unwrap();
    endpoint.assert();
    (fixture, store, owner, target, writes)
}

#[test]
fn sends_to_the_resolved_tab_and_persists_forward_and_action() {
    let (_fixture, store, _, target, writes) = sent_fixture();
    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 1);
    let forward = &forwards[0];
    assert_eq!(forward.target_tab_id, target);
    assert_eq!(
        forward.range,
        TranscriptRange {
            from_seq: 1,
            to_seq: 2
        }
    );
    assert_eq!(
        forward.rationale.as_deref(),
        Some("The addressed request completed across two speech chunks.")
    );
    assert_eq!(forward.epoch_id, None);
    assert_eq!(forward.sent_text, "Summarize yesterday's results.");
    assert_eq!(writes.texts.lock().len(), 1);
    assert!(writes.texts.lock()[0].contains(&forward.sent_text));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 2);
    let action = store.routed_action(&forward.forward_id).unwrap().unwrap();
    assert_eq!(action.action.destination, target);
    let result = summary(&store);
    assert_eq!(result["sendCount"], 1);
    let sample = &result["recentSamples"][0];
    assert_eq!(sample["forwardId"], forward.forward_id);
    assert_eq!(sample["decision"]["targetTabId"], target);
    assert_eq!(sample["contextRows"][0]["dtMs"], -900);
    assert_eq!(sample["unreadRows"][0]["seq"], 2);
}

#[test]
fn feedback_updates_the_forward_and_counts_the_latest_verdict() {
    let (fixture, store, owner, _, _writes) = sent_fixture();
    let forward = store.forwards().unwrap().pop().unwrap();
    let svc = &fixture.service;
    assert!(svc
        .record_live_transcript_feedback(&owner, &forward.forward_id, "bad", None)
        .is_err());
    let result = svc
        .record_live_transcript_feedback(
            &owner,
            &forward.forward_id,
            "wrong_send",
            Some("Wrong recipient".into()),
        )
        .unwrap();
    assert_eq!(result.feedback.as_deref(), Some("wrong_send"));
    assert_eq!(
        store.forwards().unwrap()[0].feedback.as_deref(),
        Some("wrong_send")
    );
    assert_eq!(summary(&store)["wrongSendCount"], 1);
    let log = std::fs::read_to_string(store.inner.root.join("routing_feedback.jsonl")).unwrap();
    let entry: Value = serde_json::from_str(log.trim()).unwrap();
    assert_eq!(entry["note"], "Wrong recipient");
    assert_eq!(entry["forwardId"], forward.forward_id);
    assert_eq!(entry["range"], json!(forward.range));
    svc.record_live_transcript_feedback(&owner, &forward.forward_id, "good_send", None)
        .unwrap();
    let result = summary(&store);
    assert_eq!(result["wrongSendCount"], 0);
    assert_eq!(result["goodSendCount"], 1);
}

#[test]
fn wake_word_reviews_the_whole_unread_batch_once() {
    let mut server = Server::new();
    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let store = attach(svc, &owner, &server, TranscriptTrigger::WakeWord);
    for at_ms in 1..=16 {
        append(&store, &owner, at_ms, "Thinking aloud");
    }
    assert!(!process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 1,
            to_seq: 16
        }
    )
    .unwrap());
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 0);
    append(
        &store,
        &owner,
        17,
        "Hey, Domios, I am testing my microphone.",
    );
    let endpoint = mock_decision(
        &mut server,
        &json!({
            "rationale": "Microphone commentary does not need routing.",
            "action": "ignore", "targetTabId": null, "message": null,
        })
        .to_string(),
    );
    assert!(process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 17,
            to_seq: 17
        }
    )
    .unwrap());
    endpoint.assert();
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 17);
    assert_eq!(
        summary(&store)["recentSamples"][0]["unreadRows"]
            .as_array()
            .unwrap()
            .len(),
        17
    );
}

#[test]
fn attached_cursor_carries_local_ack_and_keeps_cloud_sends_distinct_from_pure_acks() {
    use crate::multiplexer::types::TabAudience;

    let server = Server::new();
    let (fixture, owner, router) = fixture();
    let svc = &fixture.service;
    let store = attach(svc, &owner, &server, TranscriptTrigger::Manual);
    append(&store, &owner, 100, "Already reviewed locally");
    let local_cursor = store.ack(&store.binding(), 1).unwrap();
    let epoch = ConciergeEpoch {
        epoch_id: "cloud-epoch".into(),
        runtime_tab_id: router.clone(),
        session_id: "cloud-session".into(),
        binding_nonce: "cloud-nonce".into(),
        provider: "cloud-provider".into(),
        model: Some("cloud-model".into()),
        started_at_ms: 100,
    };
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&router).unwrap();
        tab.audience = TabAudience::TranscriptRouter;
        tab.spawned_by_tab_id = Some(owner.clone());
    }
    let revision = store.binding().revision;
    store.stage_epoch(revision, epoch.clone()).unwrap();
    let binding = store
        .set_binding(
            revision,
            BindingTarget::Attached {
                epoch_id: epoch.epoch_id,
            },
            CursorStart::Beginning,
        )
        .unwrap();
    assert_eq!(store.cursor(&binding).unwrap(), local_cursor);
    append(&store, &owner, 200, "Cloud ignore");
    svc.ack_transcript_and_log(&store, &binding, &owner, 2)
        .unwrap();
    append(&store, &owner, 300, "Cloud send");
    svc.record_live_transcript_forward(&router, &owner, "Cloud response");
    svc.ack_transcript_and_log(&store, &binding, &owner, 3)
        .unwrap();
    svc.ack_transcript_and_log(&store, &binding, &owner, 3)
        .unwrap();
    let result = summary(&store);
    assert_eq!(result["totalSamples"], 2);
    assert_eq!(result["sendCount"], 1);
    assert_eq!(result["ignoreCount"], 1);
    let send = &result["recentSamples"][0];
    let ignore = &result["recentSamples"][1];
    assert_eq!(send["source"], "cloud_concierge");
    assert_eq!(send["forwardId"], store.forwards().unwrap()[0].forward_id);
    assert_eq!(ignore["source"], "cloud_concierge");
    assert_eq!(ignore["range"], json!({"fromSeq": 2, "toSeq": 2}));
}

#[test]
fn local_context_stops_at_pause_boundary_and_stale_age() {
    let mut server = Server::new();
    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let store = attach(svc, &owner, &server, TranscriptTrigger::Manual);
    append(&store, &owner, 1_000, "Stale old request from earlier");
    store
        .append(
            &owner,
            TranscriptInput {
                at_ms: 2_000,
                content: TranscriptContent::Paused {
                    reason: "manual".into(),
                },
            },
        )
        .unwrap();
    append(&store, &owner, 200_000, "Fresh lead-in");
    store.ack(&store.binding(), 3).unwrap();
    append(&store, &owner, 205_000, "Microphone test 123");
    let endpoint = mock_decision(
        &mut server,
        &json!({
            "rationale": "Microphone test is ignored.",
            "action": "ignore", "targetTabId": null, "message": null,
        })
        .to_string(),
    );
    svc.route_live_transcript_manually(
        &owner,
        TranscriptRange {
            from_seq: 4,
            to_seq: 4,
        },
    )
    .unwrap();
    endpoint.assert();
    let context = summary(&store)["recentSamples"][0]["contextRows"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(context.len(), 1);
    assert_eq!(context[0]["seq"], 3);
    assert_eq!(context[0]["dtMs"], -5_000);
}

struct BlockingOfflineAdapter {
    address: String,
    gate: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
}

impl DecisionModel for BlockingOfflineAdapter {
    fn id(&self) -> &str {
        "offline-local"
    }

    fn token_mode(&self) -> TokenMode {
        TokenMode::None
    }

    fn metadata(&self) -> DecisionMetadata {
        DecisionMetadata {
            server_address: Some(self.address.clone()),
            ..Default::default()
        }
    }

    fn primitives(&self) -> DecisionPrimitives {
        DecisionPrimitives::default()
    }

    fn cached_models(&self) -> Vec<DecisionModelInfo> {
        Vec::new()
    }

    fn models(&self) -> Vec<DecisionModelInfo> {
        if let Some(rx) = self.gate.lock().unwrap().take() {
            let _ = rx.recv();
        }
        Vec::new()
    }

    fn decide(&self, _: &DecisionRequest, _: Instant) -> Result<DecisionAnswer, DecisionError> {
        Err(DecisionError::Deadline)
    }
}

#[test]
fn offline_local_adapter_does_not_block_reads_or_hijack_default_router() {
    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    svc.supporter_models.register(
        "offline-local",
        Arc::new(BlockingOfflineAdapter {
            address: "http://127.0.0.1:1234/v1".into(),
            gate: std::sync::Mutex::new(Some(release_rx)),
        }),
    );

    // Status and setup must return immediately without waiting on the blocked probe.
    let status = svc.live_transcript_status(&owner).unwrap();
    assert!(status.router.is_none());
    let setup = svc.live_transcript_setup();
    assert!(setup["router"].is_null());

    // Explicit local selection still honors the configured local provider even before models warm.
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .live_transcript
        .provider = "local".into();
    let explicit = svc.live_transcript_setup();
    assert_eq!(explicit["router"]["provider"], "local");
    assert_eq!(
        explicit["router"]["providers"][0]["displayName"],
        "Local (LM Studio)"
    );

    drop(release_tx);
}

#[test]
fn wait_retains_pending_thought_until_new_speech_and_explicit_send_marks_exact_range() {
    let mut server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    let store = attach(svc, &owner, &server, TranscriptTrigger::DirectBatch);
    append(&store, &owner, 1_000, "Pending addressed thought");
    let wait = mock_decision(
        &mut server,
        &json!({
            "rationale": "The request is unfinished.", "action": "wait",
            "sourceRange": null, "targetTabId": null, "message": null,
        })
        .to_string(),
    );
    assert!(process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 1,
            to_seq: 1
        }
    )
    .unwrap());
    wait.assert();
    wait.remove();
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 0);
    assert_eq!(store.routing_state().unwrap().attempted_through, 1);
    assert!(!process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 1,
            to_seq: 1
        }
    )
    .unwrap());
    assert!(store.forwards().unwrap().is_empty());
    assert_eq!(summary(&store)["waitCount"], 1);
    append(&store, &owner, 2_000, "Completion");
    let send = mock_decision(
        &mut server,
        &json!({
            "rationale": "The request is complete.", "action": "send",
            "sourceRange": {"fromSeq": 1, "toSeq": 2}, "targetTabId": target,
            "message": "Completed request",
        })
        .to_string(),
    );
    let writes = fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    assert!(process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 2,
            to_seq: 2
        }
    )
    .unwrap());
    send.assert();
    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 1);
    assert_eq!(writes.texts.lock().len(), 1);
    assert_eq!(
        forwards[0].source_range,
        TranscriptRange {
            from_seq: 1,
            to_seq: 2
        }
    );
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 2);
    let sample = &summary(&store)["recentSamples"][0];
    assert_eq!(sample["contextRows"][0]["seq"], 1);
    assert_eq!(sample["contextRows"][0]["dtMs"], -1_000);
    assert_eq!(sample["unreadRows"][0]["dtMs"], 0);
    append(&store, &owner, 3_000, "New speech");
    let next = RoutingInput::gather(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 3,
            to_seq: 3,
        },
        2,
        &forwards,
    )
    .unwrap();
    let next = serde_json::to_value(next).unwrap();
    assert_eq!(next["contextRows"][0]["sentTo"], target);
    assert_eq!(next["forwardedRanges"][0]["targetTabId"], target);
    assert_eq!(next["forwardedRanges"][0]["fromSeq"], 1);
    assert_eq!(next["forwardedRanges"][0]["toSeq"], 2);
}

#[test]
fn selected_range_clamps_falls_back_and_rejects_already_sent_speech() {
    let input: RoutingInput = serde_json::from_value(json!({
        "ownerTab": {"id": "owner", "title": "Game", "recentContext": "Dwarf Fortress"},
        "openTabs": [{"id": "owner", "title": "Game"}],
        "contextRows": [{"seq": 1, "dtMs": -1000, "text": "Sent", "sentTo": "owner"},
                        {"seq": 2, "dtMs": -500, "text": "Unsent"}],
        "unreadRows": [{"seq": 3, "dtMs": 0, "text": "Finish"}],
        "forwardedRanges": [{"fromSeq": 1, "toSeq": 1, "targetTabId": "owner", "targetTitle": "Game"}]
    })).unwrap();
    let fallback = TranscriptRange {
        from_seq: 2,
        to_seq: 3,
    };
    assert_eq!(
        input.select_range(
            Some(TranscriptRange {
                from_seq: 2,
                to_seq: 90
            }),
            fallback
        ),
        Some(fallback)
    );
    assert_eq!(
        input.select_range(
            Some(TranscriptRange {
                from_seq: 9,
                to_seq: 2
            }),
            fallback
        ),
        Some(fallback)
    );
    assert_eq!(input.select_range(None, fallback), Some(fallback));
    assert_eq!(
        input.select_range(
            Some(TranscriptRange {
                from_seq: 1,
                to_seq: 3
            }),
            fallback
        ),
        None
    );
    let invalid: super::training_log::Decision = serde_json::from_str(r#"{"rationale":"opaque","action":"send","message":"payload","targetTabId":null,"sourceRange":{"fromSeq":"bad"}}"#).unwrap();
    assert!(invalid.source_range.is_none());
}

fn mock_trigger_decision(server: &mut Server, body: &str) -> Mock {
    server
        .mock("POST", "/chat/completions")
        .match_body(Matcher::PartialJson(json!({
            "model": "first-chat", "temperature": 0.0, "max_tokens": 512,
            "response_format": {"type": "json_schema", "json_schema": {
                "strict": true,
                "schema": {"required": ["rationale", "action", "targetTabId", "sourceRange", "message"]}
            }}
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(json!({"choices": [{"message": {"content": body}}]}).to_string())
        .expect(1)
        .create()
}

#[test]
fn trigger_transcript_format_excludes_sent_rows_and_marks_unsent_context() {
    let input: RoutingInput = serde_json::from_value(json!({
        "ownerTab": {"id": "tab_owner", "title": "Main", "recentContext": "Active task"},
        "openTabs": [
            {"id": "tab_owner", "title": "Main"},
            {"id": "tab_other", "title": "Other"}
        ],
        "contextRows": [
            {"seq": 10, "dtMs": -4000, "text": "already-sent-token", "sentTo": "tab_owner"},
            {"seq": 11, "dtMs": -2000, "text": "unsent-context-token"}
        ],
        "unreadRows": [
            {"seq": 12, "dtMs": -1000, "text": "first-unread-token"},
            {"seq": 13, "dtMs": 0, "text": "second-unread-token"}
        ],
        "forwardedRanges": [
            {"fromSeq": 10, "toSeq": 10, "targetTabId": "tab_owner", "targetTitle": "Main"}
        ]
    }))
    .unwrap();
    let formatted = input.format_trigger_transcript();
    assert!(formatted.contains("Main (id: tab_owner)"));
    assert!(formatted.contains("Other=tab_other"));
    assert!(formatted.contains("Active task"));
    assert!(!formatted.contains("already-sent-token"));
    assert!(formatted.contains("[11] (earlier unsent) unsent-context-token"));
    assert!(formatted.contains("[12] first-unread-token"));
    assert!(formatted.contains("[13] second-unread-token"));
}

#[test]
fn explicit_trigger_extracts_unread_speech_and_coerces_wait() {
    let mut server = Server::new();
    let first = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Extracted actionable request after chatter",
            "action": "send",
            "targetTabId": null,
            "message": "check the deploy logs",
            "sourceRange": {"fromSeq": 2, "toSeq": 2},
        })
        .to_string(),
    );
    let (fixture, owner, _) = fixture();
    let writes = fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let store = attach(&fixture.service, &owner, &server, TranscriptTrigger::Manual);
    append(&store, &owner, 1_000, "hmm let me think");
    append(&store, &owner, 2_000, "check the deploy logs send this");

    let outcome = fixture.service.trigger_live_transcript(&owner).unwrap();
    first.assert();
    assert!(outcome.triggered);
    assert!(outcome.forwarded);
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 2);
    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 1);
    assert_eq!(
        forwards[0].source_range,
        TranscriptRange {
            from_seq: 2,
            to_seq: 2
        }
    );
    assert_eq!(forwards[0].sent_text, "check the deploy logs");
    assert_eq!(writes.texts.lock().len(), 1);
    assert!(writes.texts.lock()[0].contains("check the deploy logs"));

    let empty = fixture.service.trigger_live_transcript(&owner).unwrap();
    assert!(!empty.triggered);
    assert!(!empty.forwarded);
    assert_eq!(empty.reason.as_deref(), Some("no_unread_speech"));

    let wait_mock = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Still thinking",
            "action": "wait",
            "targetTabId": null,
            "message": null,
            "sourceRange": null,
        })
        .to_string(),
    );
    append(&store, &owner, 3_000, "just noise");
    let ignored = fixture.service.trigger_live_transcript(&owner).unwrap();
    wait_mock.assert();
    assert!(ignored.triggered);
    assert!(!ignored.forwarded);
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 3);
}

struct WakeableAdapter {
    initial_address: String,
    woken_endpoint: DecisionEndpoint,
    wakes: Arc<AtomicUsize>,
}

impl DecisionModel for WakeableAdapter {
    fn id(&self) -> &str {
        "wakeable-local"
    }

    fn token_mode(&self) -> TokenMode {
        TokenMode::None
    }

    fn metadata(&self) -> DecisionMetadata {
        DecisionMetadata {
            server_address: Some(self.initial_address.clone()),
            ..Default::default()
        }
    }

    fn ensure_endpoint(&self, deadline: Instant) -> Result<Option<DecisionEndpoint>, String> {
        assert!(deadline > Instant::now());
        self.wakes.fetch_add(1, Ordering::SeqCst);
        Ok(Some(self.woken_endpoint.clone()))
    }

    fn primitives(&self) -> DecisionPrimitives {
        DecisionPrimitives {
            choice: true,
            ..Default::default()
        }
    }

    fn cached_models(&self) -> Vec<DecisionModelInfo> {
        self.models()
    }

    fn models(&self) -> Vec<DecisionModelInfo> {
        vec![DecisionModelInfo {
            id: "first-chat".into(),
            display_name: "first-chat".into(),
        }]
    }

    fn decide(&self, _: &DecisionRequest, _: Instant) -> Result<DecisionAnswer, DecisionError> {
        panic!("Local routing must bypass the classification adapter")
    }
}

fn unreachable_loopback_url() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    format!("http://{addr}/v1")
}

#[test]
fn wakes_stopped_managed_runtime_and_succeeds_on_first_trigger() {
    let mut live_server = Server::new();
    let first_reply = live_server
        .mock("POST", "/chat/completions")
        .match_header("authorization", "Bearer wake-secret-token")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "choices": [{
                    "message": {
                        "content": json!({
                            "rationale": "Rows 1..1: actionable request after cold wake.",
                            "action": "send",
                            "targetTabId": null,
                            "message": "restart the staging worker",
                            "sourceRange": {"fromSeq": 1, "toSeq": 1},
                        }).to_string()
                    }
                }]
            })
            .to_string(),
        )
        .expect(1)
        .create();
    let second_reply = live_server
        .mock("POST", "/chat/completions")
        .match_header("authorization", "Bearer wake-secret-token")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "choices": [{
                    "message": {
                        "content": json!({
                            "rationale": "Rows 2..2: cached live endpoint handles follow-up.",
                            "action": "send",
                            "targetTabId": null,
                            "message": "check metrics now",
                            "sourceRange": {"fromSeq": 2, "toSeq": 2},
                        }).to_string()
                    }
                }]
            })
            .to_string(),
        )
        .expect(1)
        .create();

    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let wakes = Arc::new(AtomicUsize::new(0));
    svc.supporter_models.register(
        "wakeable-local",
        Arc::new(WakeableAdapter {
            initial_address: unreachable_loopback_url(),
            woken_endpoint: DecisionEndpoint {
                url: live_server.url(),
                bearer_token: Some("wake-secret-token".into()),
                model: Some("first-chat".into()),
            },
            wakes: Arc::clone(&wakes),
        }),
    );
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .live_transcript
        .provider = "local".into();
    let writes = fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let binding = svc
        .update_live_transcript_binding(
            &owner,
            None,
            CursorStart::Beginning,
            Some(TranscriptTrigger::Manual),
        )
        .unwrap();
    assert_eq!(binding.target, BindingTarget::Local);
    let store = svc.open_live_transcript(&owner).unwrap();

    append(&store, &owner, 1_000, "restart the staging worker");
    let outcome = svc.trigger_live_transcript(&owner).unwrap();
    first_reply.assert();
    assert!(outcome.triggered);
    assert!(outcome.forwarded);
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    assert_eq!(writes.texts.lock().len(), 1);
    assert!(writes.texts.lock()[0].contains("restart the staging worker"));

    // Second trigger uses the cached live URL + bearer token without waking again.
    append(&store, &owner, 2_000, "check metrics now");
    let second = svc.trigger_live_transcript(&owner).unwrap();
    second_reply.assert();
    assert!(second.forwarded);
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
}

#[test]
fn wakes_managed_runtime_on_unauthorized_and_retries_with_fresh_token() {
    let mut server = Server::new();
    let rejected = server
        .mock("POST", "/chat/completions")
        .match_header("authorization", Matcher::Missing)
        .with_status(401)
        .expect(1)
        .create();
    let accepted = server
        .mock("POST", "/chat/completions")
        .match_header("authorization", "Bearer refreshed-token")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "choices": [{
                    "message": {
                        "content": json!({
                            "rationale": "Rows 1..1: authorized after runtime wake.",
                            "action": "send",
                            "targetTabId": null,
                            "message": "run the smoke check",
                            "sourceRange": {"fromSeq": 1, "toSeq": 1},
                        }).to_string()
                    }
                }]
            })
            .to_string(),
        )
        .expect(1)
        .create();

    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let wakes = Arc::new(AtomicUsize::new(0));
    svc.supporter_models.register(
        "wakeable-local",
        Arc::new(WakeableAdapter {
            initial_address: server.url(),
            woken_endpoint: DecisionEndpoint {
                url: server.url(),
                bearer_token: Some("refreshed-token".into()),
                model: Some("first-chat".into()),
            },
            wakes: Arc::clone(&wakes),
        }),
    );
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .live_transcript
        .provider = "local".into();
    let writes = fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    svc.update_live_transcript_binding(
        &owner,
        None,
        CursorStart::Beginning,
        Some(TranscriptTrigger::Manual),
    )
    .unwrap();
    let store = svc.open_live_transcript(&owner).unwrap();

    append(&store, &owner, 1_000, "run the smoke check");
    let outcome = svc.trigger_live_transcript(&owner).unwrap();
    rejected.assert();
    accepted.assert();
    assert!(outcome.forwarded);
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    assert_eq!(writes.texts.lock().len(), 1);
}

struct FailingWakeAdapter {
    initial_address: String,
    wake_error: String,
}

impl DecisionModel for FailingWakeAdapter {
    fn id(&self) -> &str {
        "failing-wake-local"
    }

    fn token_mode(&self) -> TokenMode {
        TokenMode::None
    }

    fn metadata(&self) -> DecisionMetadata {
        DecisionMetadata {
            server_address: Some(self.initial_address.clone()),
            ..Default::default()
        }
    }

    fn ensure_endpoint(&self, _: Instant) -> Result<Option<DecisionEndpoint>, String> {
        Err(self.wake_error.clone())
    }

    fn primitives(&self) -> DecisionPrimitives {
        DecisionPrimitives {
            choice: true,
            ..Default::default()
        }
    }

    fn cached_models(&self) -> Vec<DecisionModelInfo> {
        self.models()
    }

    fn models(&self) -> Vec<DecisionModelInfo> {
        vec![DecisionModelInfo {
            id: "qwen2.5-3b-instruct-q4_k_m".into(),
            display_name: "qwen2.5-3b-instruct-q4_k_m".into(),
        }]
    }

    fn decide(&self, _: &DecisionRequest, _: Instant) -> Result<DecisionAnswer, DecisionError> {
        panic!("Local routing must bypass the classification adapter")
    }
}

#[test]
fn records_local_concierge_wake_failure_in_training_log_without_advancing_cursor() {
    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    svc.supporter_models.register(
        "failing-wake-local",
        Arc::new(FailingWakeAdapter {
            initial_address: unreachable_loopback_url(),
            wake_error: "managed runtime startup timed out while the local model was still loading"
                .into(),
        }),
    );
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .live_transcript
        .provider = "local".into();
    svc.update_live_transcript_binding(
        &owner,
        None,
        CursorStart::Beginning,
        Some(TranscriptTrigger::Manual),
    )
    .unwrap();
    let store = svc.open_live_transcript(&owner).unwrap();
    append(&store, &owner, 1_000, "check the Qwen runtime");

    let error = svc.trigger_live_transcript(&owner).unwrap_err();
    assert!(error.contains("managed runtime wake failed"));
    assert!(error.contains("still loading"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 0);

    let log = summary(&store);
    assert_eq!(log["totalSamples"], 1);
    assert_eq!(log["errorCount"], 1);
    let sample = &log["recentSamples"][0];
    assert_eq!(sample["model"], "qwen2.5-3b-instruct-q4_k_m");
    assert_eq!(sample["decision"]["action"], "error");
    assert_eq!(sample["unreadRows"][0]["text"], "check the Qwen runtime");
    assert!(sample["error"]
        .as_str()
        .is_some_and(|text| text.contains("still loading")));
}
