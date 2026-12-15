use super::super::{events_sse_filtered_with_scope, EventsStreamQuery};
use super::*;
use crate::events::EventBroadcaster;
use crate::stream_census::{StreamCensus, StreamScope};
use axum::{
    body::{to_bytes, Body},
    http::Request,
    response::IntoResponse,
    routing::{delete, get, post},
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
fn parse_chat_tabs_query_handles_absent_empty_duplicates_and_over_cap_falls_back_to_all() {
    assert!(parse_chat_tabs_query(None).is_none());
    assert_eq!(parse_chat_tabs_query(Some("")), Some(HashSet::new()));
    assert_eq!(parse_chat_tabs_query(Some(" , , ")), Some(HashSet::new()));
    assert_eq!(
        parse_chat_tabs_query(Some(" tab-a , , tab-b , tab-a ")),
        Some(HashSet::from(["tab-a".to_string(), "tab-b".to_string()]))
    );
    let many = (0..=MAX_INTEREST_TABS)
        .map(|index| format!("t-{index}"))
        .collect::<Vec<_>>()
        .join(",");
    assert!(parse_chat_tabs_query(Some(&many)).is_none());
}

#[tokio::test]
async fn stream_without_chat_tabs_delivers_all_until_first_chat_start_starts_filtering() {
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
    assert_eq!(
        next_frame(&mut body, "replay-a").await["event_type"],
        "tab-chat-msg-a"
    );
    assert_eq!(
        next_frame(&mut body, "replay-b").await["event_type"],
        "tab-chat-msg-b"
    );

    // Unfiltered delivers every chat until the first chat_start engages the filter.
    events.publish(chat_msg("c", "live-c-unfiltered"));
    assert_eq!(
        next_frame(&mut body, "live-c").await["event_type"],
        "tab-chat-msg-c"
    );

    // First chat_start transitions All -> Selected seeded with open tabs [a, b].
    assert_eq!(
        registry.add_tab(
            "s-unfiltered",
            &ChatInterestOwner::Local,
            "b",
            1,
            Some(vec!["a", "b"]),
        ),
        Ok(true)
    );
    events.publish(chat_msg("c", "live-c-filtered"));
    events.publish(chat_msg("a", "live-a-seeded"));
    events.publish(chat_msg("b", "live-b-added"));
    assert_eq!(
        next_frame(&mut body, "live-a-seeded").await["event_type"],
        "tab-chat-msg-a"
    );
    assert_eq!(
        next_frame(&mut body, "live-b-added").await["event_type"],
        "tab-chat-msg-b"
    );
}

#[tokio::test]
async fn stream_with_chat_tabs_filters_replay_and_live_with_contiguous_prev_seq() {
    let events = Arc::new(EventBroadcaster::new());
    events.publish(chat_msg("b", "replay-b-skip")); // seq 1
    events.publish(chat_msg("a", "replay-a-keep")); // seq 2 (prev_seq 0)
    events.publish(chat_msg("b", "replay-b-skip-2")); // seq 3
    events.publish(SystemEvent::TabFocused { tab_id: "b".into() }); // seq 4 (prev_seq 2)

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

    let _ready = next_frame(&mut body, "ready").await;

    let f1 = next_frame(&mut body, "replay-a").await;
    assert_eq!(f1["event_type"], "tab-chat-msg-a");
    assert_eq!(f1["seq"], 2);
    assert_eq!(f1["prev_seq"], 0);

    let f2 = next_frame(&mut body, "replay-focused").await;
    assert_eq!(f2["event_type"], "tab-focused");
    assert_eq!(f2["seq"], 4);
    assert_eq!(f2["prev_seq"], 2);

    events.publish(chat_msg("b", "live-b-skip")); // seq 5
    events.publish(chat_msg("a", "live-a-keep")); // seq 6 (prev_seq 4)
    let f3 = next_frame(&mut body, "live-a").await;
    assert_eq!(f3["event_type"], "tab-chat-msg-a");
    assert_eq!(f3["seq"], 6);
    assert_eq!(f3["prev_seq"], 4);

    // Leaving initial tab a (generation 0) stops tab-chat-msg-a while keeping non-chat events.
    assert_eq!(
        registry.leave_tab("s-filtered", &ChatInterestOwner::Local, "a", 0),
        Ok(true)
    );
    events.publish(chat_msg("a", "live-a-skipped")); // seq 7
    events.publish(SystemEvent::TabFocused { tab_id: "a".into() }); // seq 8 (prev_seq 6)
    let f4 = next_frame(&mut body, "live-focused-after-leave").await;
    assert_eq!(f4["event_type"], "tab-focused");
    assert_eq!(f4["seq"], 8);
    assert_eq!(f4["prev_seq"], 6);
}

#[tokio::test]
async fn chat_start_adds_even_with_follow_tail_false_and_late_leave_cannot_remove_reopened_chat() {
    let (mux, tab_b) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let app = Router::new()
        .route("/api/events/stream", get(super::super::events_stream))
        .route(
            "/api/events/stream/{stream_id}/chat-tabs/{tab_id}",
            delete(leave_stream_chat_tab),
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
    let stream_id = ready["data"]["stream_id"]
        .as_str()
        .expect("stream_id in ready frame")
        .to_string();

    // Open tab_b scrolled-up (followTail: false) with generation 1, then reopen with generation 2.
    for generation in [1_u64, 2_u64] {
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
                            "subscriptionId": format!("sub-{generation}"),
                            "followTail": false,
                            "eventStreamId": &stream_id,
                            "chatTabGeneration": generation,
                            "chatTabs": [&tab_b],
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
    }

    // Late leave for generation 1 arrives after reopen generation 2: must be ignored.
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

    // tab_b stays active (and tab-a was never dropped by adding tab_b).
    state.events.publish(chat_msg(&tab_b, "still-open"));
    let frame = next_frame(&mut body, "tab-b-delivered").await;
    assert_eq!(frame["event_type"], format!("tab-chat-msg-{tab_b}"));
    assert_eq!(frame["data"]["marker"], "still-open");

    // Leave matching current generation 2 removes tab_b cleanly.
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

    state
        .events
        .publish(chat_msg(&tab_b, "filtered-after-leave"));
    state.events.publish(chat_msg("tab-a", "tab-a-remains"));
    let frame = next_frame(&mut body, "tab-a-remains").await;
    assert_eq!(frame["event_type"], "tab-chat-msg-tab-a");
    assert_eq!(frame["data"]["marker"], "tab-a-remains");
}

#[tokio::test]
async fn two_open_chats_keep_remaining_tab_when_one_leaves_and_lost_leave_never_drops_text() {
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

    // Even if a leave for a is lost, adding c never drops b (or a).
    assert_eq!(
        registry.add_tab(
            "s-two",
            &ChatInterestOwner::Local,
            "c",
            1,
            None::<Vec<&str>>
        ),
        Ok(true)
    );
    events.publish(chat_msg("b", "still-b"));
    events.publish(chat_msg("c", "added-c"));
    assert_eq!(
        next_frame(&mut body, "still-b").await["event_type"],
        "tab-chat-msg-b"
    );
    assert_eq!(
        next_frame(&mut body, "added-c").await["event_type"],
        "tab-chat-msg-c"
    );

    // Leaving a keeps b and c subscribed.
    assert_eq!(
        registry.leave_tab("s-two", &ChatInterestOwner::Local, "a", 0),
        Ok(true)
    );
    events.publish(chat_msg("a", "filtered-a"));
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
            "/api/events/stream/{stream_id}/chat-tabs/{tab_id}",
            delete(leave_stream_chat_tab),
        )
        .with_state(state);

    let stream_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events/stream?chat_tabs=a")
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

    let peer_leave = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!(
                    "/api/events/stream/{stream_id}/chat-tabs/a?generation=0"
                ))
                .extension(CallerIdentity::Peer {
                    instance_id: "peer-other".into(),
                    access_level: AccessLevel::Full,
                    relay_protocol_version: 2,
                })
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(peer_leave.status(), StatusCode::FORBIDDEN);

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
