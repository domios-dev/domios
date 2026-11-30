use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use codeterm_decision::{
    DecisionAnswer, DecisionEndpoint, DecisionError, DecisionMetadata, DecisionModel,
    DecisionModelInfo, DecisionPrimitives, DecisionRequest, TokenMode,
};
use mockito::{Matcher, Server};

use super::*;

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
            Some(TranscriptTrigger::DirectBatch),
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
        Some(TranscriptTrigger::DirectBatch),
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
        Some(TranscriptTrigger::DirectBatch),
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
