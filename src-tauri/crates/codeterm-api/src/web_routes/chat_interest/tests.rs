use super::super::{events_sse_filtered_with_scope, EventsStreamQuery};
use super::*;
use crate::events::EventBroadcaster;
use crate::stream_census::{StreamCensus, StreamScope};
use axum::{
    body::{to_bytes, Body},
    http::Request,
    response::IntoResponse,
    routing::{get, post, put},
    Router,
};
use codeterm_service_core::mesh::types::AccessLevel;
use codeterm_service_core::service::tab_credentials::TabCaller;
use futures_util::StreamExt;
use std::time::Duration;
use tower::ServiceExt;

const FRAME_TIMEOUT: Duration = Duration::from_secs(2);

fn chat_msg(tab_id: &str, seq_marker: &str) -> SystemEvent {
    SystemEvent::Generic {
        event_type: format!("tab-chat-msg-{tab_id}"),
        data: json!({ "tab_id": tab_id, "marker": seq_marker }),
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
fn parse_chat_tabs_query_handles_absent_empty_duplicates_and_cap() {
    assert!(parse_chat_tabs_query(None).is_none());
    assert_eq!(parse_chat_tabs_query(Some("")), Some(HashSet::new()));
    assert_eq!(parse_chat_tabs_query(Some(" , , ")), Some(HashSet::new()));
    assert_eq!(
        parse_chat_tabs_query(Some(" tab-a , , tab-b , tab-a ")),
        Some(HashSet::from(["tab-a".to_string(), "tab-b".to_string()]))
    );
    let many = (0..(MAX_INTEREST_TABS + 25))
        .map(|index| format!("t-{index}"))
        .collect::<Vec<_>>()
        .join(",");
    let parsed = parse_chat_tabs_query(Some(&many)).expect("parsed set");
    assert_eq!(parsed.len(), MAX_INTEREST_TABS);
}

#[tokio::test]
async fn stream_without_chat_tabs_query_delivers_all_chat_messages() {
    let events = Arc::new(EventBroadcaster::new());
    events.publish(chat_msg("a", "replay-a"));
    events.publish(chat_msg("b", "replay-b"));
    let census = StreamCensus::default();
    let registry = Arc::new(ChatInterestRegistry::default());
    let guard = registry.register(
        "s-unfiltered".into(),
        ChatInterestOwner::Local,
        parse_chat_tabs_query(None),
    );
    let sse = events_sse_filtered_with_scope(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: None,
            chat_tabs: None,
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
    assert_eq!(ready["data"]["stream_id"], "s-unfiltered");

    let r1 = next_frame(&mut body, "replay-a").await;
    let r2 = next_frame(&mut body, "replay-b").await;
    assert_eq!(r1["event_type"], "tab-chat-msg-a");
    assert_eq!(r2["event_type"], "tab-chat-msg-b");

    events.publish(chat_msg("c", "live-c"));
    let live = next_frame(&mut body, "live-c").await;
    assert_eq!(live["event_type"], "tab-chat-msg-c");
}

#[tokio::test]
async fn stream_with_chat_tabs_filters_replay_and_live_with_contiguous_prev_seq() {
    let events = Arc::new(EventBroadcaster::new());
    events.publish(chat_msg("b", "replay-b-skip")); // seq 1 (skipped)
    events.publish(chat_msg("a", "replay-a-keep")); // seq 2 (kept, prev_seq = 0)
    events.publish(chat_msg("b", "replay-b-skip-2")); // seq 3 (skipped)
    events.publish(SystemEvent::TabFocused { tab_id: "b".into() }); // seq 4 (non-chat, kept, prev_seq = 2)

    let census = StreamCensus::default();
    let registry = Arc::new(ChatInterestRegistry::default());
    let guard = registry.register(
        "s-filtered".into(),
        ChatInterestOwner::Local,
        parse_chat_tabs_query(Some("a")),
    );
    let sse = events_sse_filtered_with_scope(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: None,
            chat_tabs: Some("a".into()),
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

    let f1 = next_frame(&mut body, "replay-a").await;
    assert_eq!(f1["event_type"], "tab-chat-msg-a");
    assert_eq!(f1["seq"], 2);
    assert_eq!(f1["prev_seq"], 0);

    let f2 = next_frame(&mut body, "replay-focused").await;
    assert_eq!(f2["event_type"], "tab-focused");
    assert_eq!(f2["seq"], 4);
    assert_eq!(f2["prev_seq"], 2);

    // Live phase: skipped tab-chat-msg-b must not produce a prev_seq gap on the next visible frame.
    events.publish(chat_msg("b", "live-b-skip")); // seq 5 (skipped)
    events.publish(chat_msg("a", "live-a-keep")); // seq 6 (kept, prev_seq = 4)
    let f3 = next_frame(&mut body, "live-a").await;
    assert_eq!(f3["event_type"], "tab-chat-msg-a");
    assert_eq!(f3["seq"], 6);
    assert_eq!(f3["prev_seq"], 4);

    // Empty chat_tabs filters out all chat messages while keeping non-chat events.
    assert_eq!(
        registry.update(
            "s-filtered",
            &ChatInterestOwner::Local,
            1,
            Vec::<&str>::new()
        ),
        Ok(true)
    );
    events.publish(chat_msg("a", "live-a-now-skipped")); // seq 7 (skipped)
    events.publish(SystemEvent::TabFocused { tab_id: "a".into() }); // seq 8 (kept, prev_seq = 6)
    let f4 = next_frame(&mut body, "live-focused-after-clear").await;
    assert_eq!(f4["event_type"], "tab-focused");
    assert_eq!(f4["seq"], 8);
    assert_eq!(f4["prev_seq"], 6);
}

#[tokio::test]
async fn chat_start_applies_interest_and_late_older_put_does_not_turn_off_new_chat() {
    let (mux, tab_b) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let app = Router::new()
        .route("/api/events/stream", get(super::super::events_stream))
        .route(
            "/api/events/stream/{stream_id}/chat-tabs",
            put(update_stream_chat_tabs),
        )
        .route(
            "/api/tabs/{id}/chat-raw/start",
            post(crate::blocking_json::handler(super::super::chat_raw_start)),
        )
        .with_state(state.clone());

    let stream_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events/stream?chat_tabs=tab-a")
                .extension(CallerIdentity::Local)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream_response.status(), StatusCode::OK);
    let mut body = stream_response.into_body().into_data_stream();

    let ready = next_frame(&mut body, "stream-ready").await;
    assert_eq!(ready["event_type"], "placement-stream-ready");
    let stream_id = ready["data"]["stream_id"]
        .as_str()
        .expect("stream_id in ready frame")
        .to_string();

    // Open tab_b via chat_start carrying stream_id + set + version 2 (no prior PUT needed).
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
                        "subscriptionId": "sub-1",
                        "eventStreamId": &stream_id,
                        "chatTabs": [&tab_b],
                        "chatTabsVersion": 2,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(
        start_response.status() == StatusCode::OK
            || start_response.status() == StatusCode::CONFLICT,
        "unexpected chat_raw_start status: {}",
        start_response.status()
    );

    // Late PUT from leaving tab-a arrives out of order with version 1: must be ignored.
    let stale_put = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(
                    json!({ "tabIds": [], "version": 1 }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stale_put.status(), StatusCode::OK);
    let stale_json: Value =
        serde_json::from_slice(&to_bytes(stale_put.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(stale_json, json!({ "ok": true, "applied": false }));

    // Duplicate version 2 is also ignored.
    let dup_put = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(
                    json!({ "tabIds": [], "version": 2 }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(dup_put.status(), StatusCode::OK);
    let dup_json: Value =
        serde_json::from_slice(&to_bytes(dup_put.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(dup_json, json!({ "ok": true, "applied": false }));

    // tab-a is filtered out while tab_b stays active on the stream.
    state.events.publish(chat_msg("tab-a", "filtered-old"));
    state.events.publish(chat_msg(&tab_b, "delivered-new"));
    let frame = next_frame(&mut body, "tab-b-delivered").await;
    assert_eq!(frame["event_type"], format!("tab-chat-msg-{tab_b}"));
    assert_eq!(frame["data"]["marker"], "delivered-new");
}

#[tokio::test]
async fn two_open_chats_keep_remaining_tab_when_one_leaves() {
    let events = Arc::new(EventBroadcaster::new());
    let census = StreamCensus::default();
    let registry = Arc::new(ChatInterestRegistry::default());
    let guard = registry.register(
        "s-two".into(),
        ChatInterestOwner::Local,
        parse_chat_tabs_query(Some("a,b")),
    );
    let sse = events_sse_filtered_with_scope(
        events.clone(),
        EventsStreamQuery {
            since: None,
            tab_id: None,
            scope: None,
            chat_tabs: Some("a,b".into()),
        },
        &census,
        StreamScope::Local,
        None,
        Some(guard),
        false,
        |_| true,
    );
    let mut body = sse.into_response().into_body().into_data_stream();
    let _ready = next_frame(&mut body, "ready").await;

    events.publish(chat_msg("a", "both-a"));
    events.publish(chat_msg("b", "both-b"));
    assert_eq!(
        next_frame(&mut body, "both-a").await["event_type"],
        "tab-chat-msg-a"
    );
    assert_eq!(
        next_frame(&mut body, "both-b").await["event_type"],
        "tab-chat-msg-b"
    );

    // Leaving chat a keeps chat b subscribed.
    assert_eq!(
        registry.update("s-two", &ChatInterestOwner::Local, 1, ["b"]),
        Ok(true)
    );
    events.publish(chat_msg("a", "after-leave-a"));
    events.publish(chat_msg("b", "after-leave-b"));
    let frame = next_frame(&mut body, "only-b").await;
    assert_eq!(frame["event_type"], "tab-chat-msg-b");
    assert_eq!(frame["data"]["marker"], "after-leave-b");
}

#[tokio::test]
async fn wrong_owner_is_forbidden_and_closed_stream_returns_gone() {
    let (mux, tab_id) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let app = Router::new()
        .route("/api/events/stream", get(super::super::events_stream))
        .route(
            "/api/events/stream/{stream_id}/chat-tabs",
            put(update_stream_chat_tabs),
        )
        .with_state(state);

    let stream_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events/stream?chat_tabs=")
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

    // A different peer cannot modify a Local stream's interest.
    let peer_put = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Peer {
                    instance_id: "peer-other".into(),
                    access_level: AccessLevel::Full,
                    relay_protocol_version: 2,
                })
                .body(Body::from(
                    json!({ "tabIds": ["a"], "version": 1 }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(peer_put.status(), StatusCode::FORBIDDEN);

    // An agent tab caller cannot modify any stream's interest.
    let tab_put = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Tab(TabCaller {
                    tab_id,
                    binding_nonce: "nonce".into(),
                }))
                .body(Body::from(
                    json!({ "tabIds": ["a"], "version": 1 }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(tab_put.status(), StatusCode::FORBIDDEN);

    // Closing the SSE stream drops the RAII guard; subsequent updates get 410 Gone.
    drop(body);
    let gone_put = app
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/events/stream/{stream_id}/chat-tabs"))
                .header("content-type", "application/json")
                .extension(CallerIdentity::Local)
                .body(Body::from(
                    json!({ "tabIds": ["a"], "version": 1 }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gone_put.status(), StatusCode::GONE);
}
