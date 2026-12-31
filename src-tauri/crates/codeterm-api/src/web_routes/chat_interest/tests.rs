use super::super::{events_sse_filtered_with_scope, EventsStreamQuery};
use super::*;
use crate::events::EventBroadcaster;
use crate::stream_census::{StreamCensus, StreamScope};
use axum::{
    body::{to_bytes, Body},
    http::Request,
    response::IntoResponse,
    routing::{get, post},
    Router,
};
use codeterm_service_core::mesh::types::AccessLevel;
use codeterm_service_core::service::tab_credentials::TabCaller;
use futures_util::StreamExt;
use std::time::Duration;
use tower::ServiceExt;

const FRAME_TIMEOUT: Duration = Duration::from_secs(2);

fn chat_msg(tab_id: &str, marker: &str) -> SystemEvent {
    SystemEvent::Generic {
        event_type: format!("tab-chat-msg-{tab_id}"),
        data: json!({ "tab_id": tab_id, "marker": marker }),
    }
}

async fn next_frame<S, E>(stream: &mut S, label: &str) -> Value
where
    S: futures_util::Stream<Item = Result<axum::body::Bytes, E>> + Unpin,
    E: std::fmt::Debug,
{
    let raw = tokio::time::timeout(FRAME_TIMEOUT, stream.next())
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for SSE frame ({label})"))
        .unwrap_or_else(|| panic!("SSE stream ended before frame ({label})"))
        .unwrap_or_else(|err| panic!("SSE stream error ({label}): {err:?}"));
    let text = std::str::from_utf8(&raw).expect("valid utf-8 SSE frame");
    let json_line = text
        .lines()
        .find_map(|line| line.strip_prefix("data: "))
        .unwrap_or_else(|| panic!("expected data frame for {label}, got: {text:?}"));
    serde_json::from_str(json_line).expect("valid JSON SSE frame")
}

#[test]
fn over_cap_narrow_leaves_stream_unfiltered_instead_of_dropping_chats() {
    let registry = Arc::new(ChatInterestRegistry::default());
    let _guard = registry.register("s-cap".into(), ChatInterestOwner::Local);
    let many: Vec<String> = (0..=MAX_INTEREST_TABS).map(|i| format!("t-{i}")).collect();
    assert_eq!(
        registry.narrow("s-cap", &ChatInterestOwner::Local, many),
        Ok(false)
    );
    assert!(registry.allows_tab("s-cap", "any-tab"));
}

#[test]
fn lost_narrow_stays_unfiltered_until_chat_start_and_narrow_before_chat_start_keeps_both() {
    let registry = Arc::new(ChatInterestRegistry::default());
    let _lost = registry.register("s-lost".into(), ChatInterestOwner::Local);
    // Lost narrow -> stream stays unfiltered ("everything") until the first chat_start seeds it.
    assert!(registry.allows_tab("s-lost", "hidden"));
    assert_eq!(
        registry.add_tab(
            "s-lost",
            &ChatInterestOwner::Local,
            "b",
            1,
            Some(vec!["a", "b"]),
        ),
        Ok(true)
    );
    assert!(registry.allows_tab("s-lost", "a"));
    assert!(registry.allows_tab("s-lost", "b"));
    assert!(!registry.allows_tab("s-lost", "hidden"));

    // Moment 2: narrow(["a"]) arrives before chat_start("b") -> both a and b are allowed.
    let _m2 = registry.register("s-m2".into(), ChatInterestOwner::Local);
    assert_eq!(
        registry.narrow("s-m2", &ChatInterestOwner::Local, ["a"]),
        Ok(true)
    );
    assert_eq!(
        registry.add_tab(
            "s-m2",
            &ChatInterestOwner::Local,
            "b",
            1,
            Some(vec!["a", "b"])
        ),
        Ok(true)
    );
    assert!(registry.allows_tab("s-m2", "a"));
    assert!(registry.allows_tab("s-m2", "b"));
    assert!(!registry.allows_tab("s-m2", "hidden"));
}

#[tokio::test]
async fn stream_starts_unfiltered_for_replay_then_narrows_with_contiguous_prev_seq() {
    let events = Arc::new(EventBroadcaster::new());
    events.publish(chat_msg("a", "replay-a")); // seq 1
    events.publish(chat_msg("b", "replay-b")); // seq 2
    let census = StreamCensus::default();
    let registry = Arc::new(ChatInterestRegistry::default());
    let guard = registry.register("s-1".into(), ChatInterestOwner::Local);
    let sse = events_sse_filtered_with_scope(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: None,
        },
        &census,
        StreamScope::Local,
        None,
        Some(guard),
        false,
        |_| true,
    );
    let mut body = sse.into_response().into_body().into_data_stream();

    let ready = next_frame(&mut body, "ready").await;
    assert_eq!(ready["event_type"], "placement-stream-ready");
    assert_eq!(ready["data"]["stream_id"], "s-1");

    // Replay delivers everything unfiltered (chat opened before ready loses nothing).
    let r1 = next_frame(&mut body, "replay-a").await;
    let r2 = next_frame(&mut body, "replay-b").await;
    assert_eq!(r1["event_type"], "tab-chat-msg-a");
    assert_eq!(r2["event_type"], "tab-chat-msg-b");
    assert_eq!(r2["seq"], 2);

    // Narrow to ["a"]: tab-b is filtered in live mode with contiguous prev_seq.
    assert_eq!(
        registry.narrow("s-1", &ChatInterestOwner::Local, ["a"]),
        Ok(true)
    );
    events.publish(chat_msg("b", "live-b-skip")); // seq 3 (skipped)
    events.publish(chat_msg("a", "live-a-keep")); // seq 4 (prev_seq 2)
    let f3 = next_frame(&mut body, "live-a").await;
    assert_eq!(f3["event_type"], "tab-chat-msg-a");
    assert_eq!(f3["seq"], 4);
    assert_eq!(f3["prev_seq"], 2);

    // Leaving tab a stops tab-a while keeping non-chat events with contiguous prev_seq.
    assert_eq!(
        registry.leave_tab("s-1", &ChatInterestOwner::Local, "a", 0),
        Ok(true)
    );
    events.publish(chat_msg("a", "live-a-skip")); // seq 5 (skipped)
    events.publish(SystemEvent::TabFocused { tab_id: "a".into() }); // seq 6 (prev_seq 4)
    let f4 = next_frame(&mut body, "focused").await;
    assert_eq!(f4["event_type"], "tab-focused");
    assert_eq!(f4["seq"], 6);
    assert_eq!(f4["prev_seq"], 4);
}

#[tokio::test]
async fn narrow_arriving_after_newer_chat_start_keeps_new_chat_and_late_leave_cannot_remove_reopen()
{
    let (mux, tab_b) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let app = Router::new()
        .route("/api/events/stream", get(super::super::events_stream))
        .merge(router())
        .route(
            "/api/tabs/{id}/chat-raw/start",
            post(crate::blocking_json::handler(super::super::chat_raw_start)),
        )
        .route(
            "/api/tabs/{id}/chat-raw/resume",
            post(crate::blocking_json::handler(super::super::chat_raw_resume)),
        )
        .with_state(state.clone());

    let stream_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events/stream")
                .extension(CallerIdentity::Local)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream_response.status(), StatusCode::OK);
    let mut body = stream_response.into_body().into_data_stream();

    let ready = next_frame(&mut body, "stream-ready").await;
    let stream_id = ready["data"]["stream_id"]
        .as_str()
        .expect("stream_id in ready frame")
        .to_string();

    // Moment 3: chat_start(tab_b, followTail: false, gen=1) arrives BEFORE delayed narrow(["tab-a"]).
    let start_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/tabs/{tab_b}/chat-raw/start"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(
                    json!({
                        "host_transcript": true,
                        "subscriptionId": "sub-1",
                        "followTail": false,
                        "eventStreamId": &stream_id,
                        "chatTabGeneration": 1,
                        "chatTabs": [&tab_b],
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        start_response.status(),
        StatusCode::OK,
        "unexpected chat_raw_start status: {}",
        start_response.status()
    );
    let started: Value = serde_json::from_slice(
        &to_bytes(start_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(started["pending"], true);
    assert_eq!(started["transcript"]["kind"], "page");
    let pending_page = &started["transcript"]["page"];
    assert_eq!(pending_page["rows"], json!([]));
    assert_eq!(pending_page["older"], "complete");
    assert_eq!(pending_page["revision"], 1);
    assert!(pending_page["epoch"]
        .as_str()
        .is_some_and(|epoch| !epoch.is_empty()));
    let initialized = next_frame(&mut body, "pending-owner-initialization").await;
    assert_eq!(initialized["event_type"], format!("tab-chat-msg-{tab_b}"));
    assert_eq!(
        initialized["data"],
        json!({
            "tab_id": &tab_b,
            "transcript_change": {
                "epoch": pending_page["epoch"], "revision": pending_page["revision"],
                "upserts": [], "removals": [], "appends": [],
            },
        })
    );

    // Delayed narrow(["tab-a"]) arrives AFTER chat_start(tab_b): must NEVER remove tab_b.
    let late_narrow = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs/narrow"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(json!({ "tabIds": ["tab-a"] }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(late_narrow.status(), StatusCode::OK);

    // Hidden tab-c is filtered out, while tab_b (from newer chat_start) stays delivered!
    state.events.publish(chat_msg("tab-c", "filtered-c"));
    state.events.publish(chat_msg(&tab_b, "kept-b"));
    let frame = next_frame(&mut body, "kept-b").await;
    assert_eq!(frame["event_type"], format!("tab-chat-msg-{tab_b}"));
    assert_eq!(frame["data"]["marker"], "kept-b");

    // chat_resume also adds/bumps generation (gen=2) before reading deltas; late leave gen=1 is ignored.
    let resume_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/tabs/{tab_b}/chat-raw/resume"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(
                    json!({
                        "host_transcript": true,
                        "cursor": "opaque-cursor",
                        "eventStreamId": &stream_id,
                        "chatTabGeneration": 2,
                        "chatTabs": [&tab_b],
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(
        resume_response.status() == StatusCode::OK
            || resume_response.status() == StatusCode::CONFLICT,
        "unexpected chat_raw_resume status: {}",
        resume_response.status()
    );

    let late_leave = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!(
                    "/api/events/stream/{stream_id}/chat-tabs/{tab_b}?generation=1"
                ))
                .extension(CallerIdentity::Local)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(late_leave.status(), StatusCode::OK);
    let late_json: Value =
        serde_json::from_slice(&to_bytes(late_leave.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(late_json, json!({ "ok": true, "applied": false }));

    state.events.publish(chat_msg(&tab_b, "after-late-leave"));
    let frame = next_frame(&mut body, "after-late-leave").await;
    assert_eq!(frame["event_type"], format!("tab-chat-msg-{tab_b}"));
    assert_eq!(frame["data"]["marker"], "after-late-leave");

    // Leave matching generation=2 removes tab_b while keeping tab-a.
    let current_leave = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!(
                    "/api/events/stream/{stream_id}/chat-tabs/{tab_b}?generation=2"
                ))
                .extension(CallerIdentity::Local)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(current_leave.status(), StatusCode::OK);
    let current_json: Value = serde_json::from_slice(
        &to_bytes(current_leave.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(current_json, json!({ "ok": true, "applied": true }));

    state.events.publish(chat_msg(&tab_b, "filtered-b"));
    state.events.publish(chat_msg("tab-a", "kept-a"));
    let frame = next_frame(&mut body, "kept-a").await;
    assert_eq!(frame["event_type"], "tab-chat-msg-tab-a");
    assert_eq!(frame["data"]["marker"], "kept-a");
}

#[tokio::test]
async fn wrong_owner_is_forbidden_and_closed_stream_returns_gone() {
    let (mux, tab_id) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let app = Router::new()
        .route("/api/events/stream", get(super::super::events_stream))
        .merge(router())
        .with_state(state);

    let stream_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events/stream")
                .extension(CallerIdentity::Local)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let mut body = stream_response.into_body().into_data_stream();
    let ready = next_frame(&mut body, "ready").await;
    let stream_id = ready["data"]["stream_id"]
        .as_str()
        .expect("stream_id")
        .to_string();

    let peer_narrow = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs/narrow"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Peer {
                    instance_id: "peer-other".into(),
                    access_level: AccessLevel::Full,
                    relay_protocol_version: 2,
                })
                .body(Body::from(json!({ "tabIds": ["a"] }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(peer_narrow.status(), StatusCode::FORBIDDEN);

    let tab_leave = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!(
                    "/api/events/stream/{stream_id}/chat-tabs/a?generation=0"
                ))
                .extension(CallerIdentity::Tab(TabCaller {
                    tab_id,
                    binding_nonce: "nonce".into(),
                }))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(tab_leave.status(), StatusCode::FORBIDDEN);

    drop(body);
    let gone_narrow = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs/narrow"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(json!({ "tabIds": ["a"] }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gone_narrow.status(), StatusCode::GONE);

    let gone_leave = app
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!(
                    "/api/events/stream/{stream_id}/chat-tabs/a?generation=0"
                ))
                .extension(CallerIdentity::Local)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gone_leave.status(), StatusCode::GONE);
}
