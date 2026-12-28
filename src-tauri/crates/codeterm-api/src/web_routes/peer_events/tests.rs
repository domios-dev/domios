use super::*;
use axum::response::IntoResponse;
use futures_util::StreamExt;
use std::sync::Arc;

fn topic_allowed(
    access: &AccessLevel,
    event: &SystemEvent,
    owns_tab: impl FnOnce(&str) -> bool,
) -> bool {
    topic_scope(event).is_some_and(|scope| scope.allowed_with_owner(access, owns_tab))
}

fn status(tab: &str) -> SystemEvent {
    SystemEvent::Generic {
        event_type: "tab-status-changed".into(),
        data: serde_json::json!({"tab_id": tab, "status": "Working"}),
    }
}

#[test]
fn peer_plan_topics_follow_read_plan_grant() {
    for event_type in ["plan-changed", "plans-loaded"] {
        let event = SystemEvent::Generic {
            event_type: event_type.into(),
            data: serde_json::json!({"plan_id":"plan-B"}),
        };
        assert!(topic_allowed(&AccessLevel::Full, &event, |_| false));
        assert!(topic_allowed(&AccessLevel::ReadOnly, &event, |_| false));
        assert!(!topic_allowed(&AccessLevel::AgentIsolated, &event, |_| {
            true
        }));
        assert!(!topic_allowed(
            &AccessLevel::Custom(vec![
                codeterm_service_core::mesh::types::Permission::ReadTabs
            ]),
            &event,
            |_| true
        ));
    }
}

#[test]
fn peer_event_topics_follow_live_tab_and_mux_authority() {
    let owns = |tab: &str| tab == "owned";
    let own = status("owned");
    let foreign = status("foreign");
    let mux = SystemEvent::MuxStateChanged;
    let unrelated = SystemEvent::Generic {
        event_type: "notification-created".into(),
        data: serde_json::json!({"tab_id": "owned"}),
    };
    for access in [AccessLevel::Full, AccessLevel::ReadOnly] {
        assert!(topic_allowed(&access, &own, owns));
        assert!(topic_allowed(&access, &foreign, owns));
        assert!(topic_allowed(&access, &mux, owns));
        assert!(!topic_allowed(&access, &unrelated, owns));
    }
    let isolated = AccessLevel::AgentIsolated;
    assert!(topic_allowed(&isolated, &own, owns));
    assert!(!topic_allowed(&isolated, &foreign, owns));
    assert!(!topic_allowed(&isolated, &mux, owns));
    assert!(!topic_allowed(&isolated, &unrelated, owns));
    assert!(!topic_allowed(&AccessLevel::Custom(vec![]), &own, owns));
    let chat = SystemEvent::Generic {
        event_type: "chat-send-status".into(),
        data: serde_json::json!({"tab_id": "owned"}),
    };
    use codeterm_service_core::mesh::types::Permission;
    assert!(topic_allowed(&isolated, &chat, owns));
    assert!(!topic_allowed(&isolated, &chat, |_| false));
    assert!(topic_allowed(&AccessLevel::ReadOnly, &chat, owns));
    assert!(!topic_allowed(
        &AccessLevel::Custom(vec![Permission::ReadTabs]),
        &chat,
        owns,
    ));
}

#[tokio::test]
async fn peer_event_stream_replays_every_tab_then_marks_live_boundary() {
    let events = Arc::new(crate::events::EventBroadcaster::new());
    events.publish(status("first"));
    events.publish(status("second"));
    events.publish(SystemEvent::MuxStateChanged);
    let census = crate::stream_census::StreamCensus::default();
    let stream = super::super::events_sse_filtered(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: Some(PeerEventScope::Peer),
        },
        &census,
        |event| topic_allowed(&AccessLevel::Full, event, |_| false),
    );
    let mut body = stream.into_response().into_body().into_data_stream();
    events.publish(status("live"));
    events.publish(SystemEvent::Generic {
        event_type: "chat-send-status".into(),
        data: serde_json::json!({"tab_id": "live", "system_send": { "content": "x".repeat(100_000) }}),
    });
    for (kind, tab) in [
        ("tab-status-changed", Some("first")),
        ("tab-status-changed", Some("second")),
        ("mux-state-changed", None),
        ("peer-replay-complete", None),
        ("tab-status-changed", Some("live")),
        ("chat-send-status", Some("live")),
    ] {
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), body.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = std::str::from_utf8(&next).unwrap().trim();
        let frame: serde_json::Value =
            serde_json::from_str(text.strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(frame["event_type"], kind);
        assert_eq!(frame["data"]["tab_id"].as_str(), tab);
        if kind == "peer-replay-complete" {
            assert_eq!(frame["seq"], 3);
            assert_eq!(frame["boot"], events.boot_id());
        }
        if kind == "chat-send-status" {
            assert_eq!(frame["prev_seq"], 4);
            assert_eq!(frame["seq"], 5);
            assert_eq!(frame["data"], serde_json::json!({ "tab_id": "live" }));
        }
    }
    assert!(super::super::event_matches_tab(
        &status("first"),
        Some("first")
    ));
    assert!(!super::super::event_matches_tab(
        &status("second"),
        Some("first")
    ));
    assert!(!super::super::event_matches_tab(
        &SystemEvent::MuxStateChanged,
        Some("first")
    ));
}

#[test]
fn scoped_tab_topics_bind_topic_class_and_exact_tab() {
    use codeterm_service_core::mesh::types::Permission;
    let event = |name: &str| SystemEvent::Generic {
        event_type: name.into(),
        data: serde_json::json!({"tab_id": "owned"}),
    };
    let tabs = AccessLevel::Custom(vec![Permission::ReadTabs]);
    let output = AccessLevel::Custom(vec![Permission::ReadOutput]);
    let metadata = event("provider-switch-status");
    let chat = event("tab-chat-msg-owned");
    assert!(tab_topic(&metadata, "owned").unwrap().allowed(&tabs));
    assert!(!tab_topic(&metadata, "owned").unwrap().allowed(&output));
    assert!(tab_topic(&chat, "owned").unwrap().allowed(&output));
    assert!(!tab_topic(&chat, "owned").unwrap().allowed(&tabs));
    assert!(tab_topic(&chat, "other").is_none());
    let suggestion =
        event(codeterm_service_core::service::prompt_suggestions::PROMPT_SUGGESTION_CHANGED_EVENT);
    assert!(tab_topic(&suggestion, "owned").unwrap().allowed(&output));
    assert!(!tab_topic(&suggestion, "owned").unwrap().allowed(&tabs));
    assert!(tab_topic(&suggestion, "other").is_none());
    assert!(topic_allowed(&AccessLevel::Full, &suggestion, |_| false));
    assert!(topic_allowed(
        &AccessLevel::AgentIsolated,
        &suggestion,
        |id| id == "owned"
    ));
    assert!(!topic_allowed(
        &AccessLevel::AgentIsolated,
        &suggestion,
        |_| false
    ));
    assert!(tab_topic(&event("notification-created"), "owned").is_none());
}

#[tokio::test]
async fn peer_appearance_and_config_topics_follow_read_host_and_strip_bodies() {
    use codeterm_service_core::mesh::types::Permission;
    let commit = SystemEvent::Generic {
        event_type: "appearance-committed".into(),
        data: serde_json::json!({
            "event": "evt-1",
            "machine": "peer-a",
            "proposal": "prop-1",
            "undo": true,
            "look": { "theme": { "name": "Nord" }, "huge": "x".repeat(100_000) }
        }),
    };
    let config = SystemEvent::Generic {
        event_type: "config-changed".into(),
        data: serde_json::json!({ "theme": { "name": "Nord" }, "huge": "y".repeat(100_000) }),
    };
    for event in [&commit, &config] {
        assert!(topic_allowed(&AccessLevel::Full, event, |_| false));
        assert!(topic_allowed(&AccessLevel::ReadOnly, event, |_| false));
        assert!(!topic_allowed(&AccessLevel::AgentIsolated, event, |_| true));
        assert!(!topic_allowed(
            &AccessLevel::Custom(vec![Permission::ReadTabs]),
            event,
            |_| true,
        ));
    }

    let events = Arc::new(crate::events::EventBroadcaster::new());
    let census = crate::stream_census::StreamCensus::default();
    let stream = super::super::events_sse_filtered(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: Some(PeerEventScope::Peer),
        },
        &census,
        |event| topic_allowed(&AccessLevel::Full, event, |_| false),
    );
    let mut body = stream.into_response().into_body().into_data_stream();
    events.publish(commit);
    events.publish(config);

    let mut frames = Vec::new();
    for _ in 0..3 {
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), body.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = std::str::from_utf8(&next).unwrap().trim();
        let frame: serde_json::Value =
            serde_json::from_str(text.strip_prefix("data: ").unwrap()).unwrap();
        frames.push(frame);
    }
    assert_eq!(frames[0]["event_type"], "peer-replay-complete");
    assert_eq!(frames[1]["event_type"], "appearance-committed");
    assert_eq!(
        frames[1]["data"],
        serde_json::json!({
            "event": "evt-1",
            "machine": "peer-a",
            "proposal": "prop-1",
            "undo": true,
        })
    );
    assert_eq!(frames[2]["event_type"], "config-changed");
    assert_eq!(frames[2]["data"], serde_json::json!({}));
}

#[tokio::test]
async fn peer_provider_cli_topics_follow_read_host_and_strip_status_bodies() {
    use codeterm_service_core::mesh::types::Permission;
    let started = SystemEvent::Generic {
        event_type: "provider-cli-started".into(),
        data: serde_json::json!({ "provider": "fixture", "tab_id": "cli-tab" }),
    };
    let completed = SystemEvent::Generic {
        event_type: "provider-cli-completed".into(),
        data: serde_json::json!({
            "provider": "fixture",
            "operation": "install",
            "tab_id": "installer-tab",
            "success": true,
            "summary": "fixture CLI updated to 2.0.0",
            "status": { "searched": vec!["x".repeat(50_000)] },
        }),
    };
    let available = SystemEvent::Generic {
        event_type: "provider-cli-update-available".into(),
        data: serde_json::json!({ "provider": "fixture" }),
    };
    for event in [&started, &completed, &available] {
        assert!(topic_allowed(&AccessLevel::Full, event, |_| false));
        assert!(topic_allowed(&AccessLevel::ReadOnly, event, |_| false));
        assert!(!topic_allowed(&AccessLevel::AgentIsolated, event, |_| true));
        assert!(!topic_allowed(
            &AccessLevel::Custom(vec![Permission::ReadTabs]),
            event,
            |_| true,
        ));
    }

    let events = Arc::new(crate::events::EventBroadcaster::new());
    let census = crate::stream_census::StreamCensus::default();
    let stream = super::super::events_sse_filtered(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: Some(PeerEventScope::Peer),
        },
        &census,
        |event| topic_allowed(&AccessLevel::Full, event, |_| false),
    );
    let mut body = stream.into_response().into_body().into_data_stream();
    events.publish(started);
    events.publish(completed);
    events.publish(available);

    let mut frames = Vec::new();
    for _ in 0..4 {
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), body.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = std::str::from_utf8(&next).unwrap().trim();
        let frame: serde_json::Value =
            serde_json::from_str(text.strip_prefix("data: ").unwrap()).unwrap();
        frames.push(frame);
    }
    assert_eq!(frames[0]["event_type"], "peer-replay-complete");
    assert_eq!(frames[1]["event_type"], "provider-cli-started");
    assert_eq!(
        frames[1]["data"],
        serde_json::json!({ "provider": "fixture" })
    );
    assert_eq!(frames[2]["event_type"], "provider-cli-completed");
    assert_eq!(
        frames[2]["data"],
        serde_json::json!({
            "provider": "fixture",
            "operation": "install",
            "tab_id": "installer-tab",
            "summary": "fixture CLI updated to 2.0.0",
            "success": true,
        })
    );
    assert_eq!(frames[3]["event_type"], "provider-cli-update-available");
    assert_eq!(
        frames[3]["data"],
        serde_json::json!({ "provider": "fixture" })
    );
}

#[test]
fn peer_workspace_app_topics_require_full_access() {
    for event_type in [
        "workspace-apps-changed",
        "workspace-app-updated",
        "workspace-app-message",
        "workspace-app-placement",
        "workspace-app-open-link",
    ] {
        let event = SystemEvent::Generic {
            event_type: event_type.into(),
            data: serde_json::json!({"workspace_id": "ws-1", "app_id": "app-1"}),
        };
        assert!(topic_allowed(&AccessLevel::Full, &event, |_| false));
        assert!(!topic_allowed(&AccessLevel::ReadOnly, &event, |_| true));
        assert!(!topic_allowed(&AccessLevel::AgentIsolated, &event, |_| {
            true
        }));
        assert!(!topic_allowed(
            &AccessLevel::Custom(vec![
                codeterm_service_core::mesh::types::Permission::ReadTabs
            ]),
            &event,
            |_| true
        ));
    }
}

#[test]
fn secure_input_changed_event_is_visible_only_to_local_owner() {
    let (mux, tab) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let event = SystemEvent::Generic {
        event_type: codeterm_service_core::service::secure_input::SECURE_INPUT_CHANGED_EVENT.into(),
        data: serde_json::json!({}),
    };
    let tab_caller =
        CallerIdentity::Tab(codeterm_service_core::service::tab_credentials::TabCaller {
            tab_id: tab,
            binding_nonce: "nonce".into(),
        });
    assert!(visible(
        &state,
        Some(&CallerIdentity::Local),
        None,
        None,
        &event,
    ));
    assert!(!visible(&state, Some(&tab_caller), None, None, &event));
    assert!(!visible(&state, None, None, None, &event));
    assert!(!visible(
        &state,
        Some(&CallerIdentity::Peer {
            instance_id: "peer-1".into(),
            access_level: AccessLevel::Full,
            relay_protocol_version: 2,
        }),
        Some(PeerEventScope::Peer),
        None,
        &event,
    ));
}

#[tokio::test]
async fn peer_cron_topic_follows_read_cron_grant_and_strips_body() {
    use codeterm_service_core::mesh::types::Permission;
    let cron = SystemEvent::Generic {
        event_type: "cron-run-finished".into(),
        data: serde_json::json!({ "extra": "x".repeat(10_000) }),
    };
    assert!(topic_allowed(&AccessLevel::Full, &cron, |_| false));
    assert!(topic_allowed(&AccessLevel::ReadOnly, &cron, |_| false));
    assert!(topic_allowed(
        &AccessLevel::Custom(vec![Permission::ManageCrons]),
        &cron,
        |_| false,
    ));
    assert!(!topic_allowed(&AccessLevel::AgentIsolated, &cron, |_| true));
    assert!(!topic_allowed(
        &AccessLevel::Custom(vec![Permission::ReadTabs]),
        &cron,
        |_| true,
    ));

    let events = Arc::new(crate::events::EventBroadcaster::new());
    let census = crate::stream_census::StreamCensus::default();
    let stream = super::super::events_sse_filtered(
        events.clone(),
        EventsStreamQuery {
            since: Some(format!("{}:0", events.boot_id())),
            tab_id: None,
            scope: Some(PeerEventScope::Peer),
        },
        &census,
        |event| topic_allowed(&AccessLevel::ReadOnly, event, |_| false),
    );
    let mut body = stream.into_response().into_body().into_data_stream();
    events.publish(cron);

    let mut frames = Vec::new();
    for _ in 0..2 {
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), body.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = std::str::from_utf8(&next).unwrap().trim();
        let frame: serde_json::Value =
            serde_json::from_str(text.strip_prefix("data: ").unwrap()).unwrap();
        frames.push(frame);
    }
    assert_eq!(frames[0]["event_type"], "peer-replay-complete");
    assert_eq!(frames[1]["event_type"], "cron-run-finished");
    assert_eq!(frames[1]["data"], serde_json::json!({}));
}

#[test]
fn runtime_install_peer_event_requires_full_access_and_projects_contract() {
    let event = SystemEvent::Generic {
        event_type: "app-runtime-install".into(),
        data: serde_json::json!({ "operation_id": "operation", "runtime": "node", "phase": "failed", "error": "failed", "secret": "omit" }),
    };
    assert!(topic_allowed(&AccessLevel::Full, &event, |_| false));
    assert!(!topic_allowed(&AccessLevel::ReadOnly, &event, |_| false));
    let (name, payload) = peer_rail_frame(&event).unwrap();
    assert_eq!(name, "app-runtime-install");
    assert_eq!(payload["operation_id"], "operation");
    assert_eq!(payload["phase"], "failed");
    assert!(payload.get("secret").is_none());
    let invalid = SystemEvent::Generic {
        event_type: "app-runtime-install".into(),
        data: serde_json::json!({ "operation_id": "operation", "runtime": "other", "phase": "completed" }),
    };
    assert!(peer_rail_frame(&invalid).is_none());
}

#[test]
fn browser_install_peer_event_is_owner_scoped_and_filtered() {
    let event = SystemEvent::Generic {
        event_type: "browser-runtime-install".into(),
        data: serde_json::json!({"operation_id":"operation", "phase":"failed", "error":"retry", "secret":"omit"}),
    };
    assert!(topic_allowed(&AccessLevel::Full, &event, |_| false));
    assert!(!topic_allowed(&AccessLevel::ReadOnly, &event, |_| false));
    let (name, payload) = peer_rail_frame(&event).unwrap();
    assert_eq!(name, "browser-runtime-install");
    assert_eq!(payload["phase"], "failed");
    assert!(payload.get("secret").is_none());
}

#[test]
fn a_limited_peer_never_receives_the_account_in_a_live_event() {
    let data = serde_json::json!({"tab_id": "t", "state": {"authAuthority": {
        "accountLabel": "owner@example.test", "billingMode": "api", "cliAuth": "authenticated"}}});
    let frame = serde_json::json!({"seq": 7, "event_type": "agent-runtime-state", "data": data});
    let bytes = frame.to_string();
    let event = SeqEvent {
        seq: 7,
        event: SystemEvent::Generic {
            event_type: "agent-runtime-state".into(),
            data,
        },
        frame: std::sync::Arc::new(crate::events::EncodedFrame {
            seq: 7,
            event_type: "agent-runtime-state".into(),
            size: bytes.len(),
            bytes: std::sync::Arc::new(bytes),
        }),
        public: true,
    };
    assert!(shown(&event, false)
        .frame
        .bytes
        .contains("owner@example.test"));
    let limited = shown(&event, true);
    assert!(!limited.frame.bytes.contains("owner@example.test"));
    assert!(limited.frame.bytes.contains("\"seq\":7"));
    assert!(!format!("{:?}", limited.event).contains("owner@example.test"));
}

#[test]
fn a_read_output_peer_receives_sibling_login_status_without_the_owner_challenge() {
    use codeterm_service_core::{
        mesh::types::Permission,
        service::agent_runtime::{engine, login},
    };
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let other = {
        let mut mux = fixture.service.mux.write();
        let other = mux.create_tab_record();
        let target = mux.get_tab_mut(&other).unwrap();
        target.agent_type = Some(session.provider.clone());
        target.session_binding_nonce = Some("sibling-nonce".into());
        other
    };
    let mut events = fixture.service.events.subscribe();
    let epoch = session.context.lock().epoch;
    login::apply(
        &fixture.service,
        &session,
        epoch,
        serde_json::from_value(serde_json::json!({
            "status":"pending", "loginId":"owner-login", "method":"device",
            "url":"https://example.test/secret-owner-link", "userCode":"secret-device-code",
            "instructions":"secret-instructions", "codeInput":false
        }))
        .unwrap(),
    );
    let data = std::iter::from_fn(|| events.try_recv().ok())
        .find_map(|event| match event.event {
            SystemEvent::Generic { event_type, data }
                if event_type == "agent-runtime-state" && data["tab_id"] == other =>
            {
                Some(data)
            }
            _ => None,
        })
        .expect("the sibling receives its public login status");
    let event = SystemEvent::Generic {
        event_type: "agent-runtime-state".into(),
        data: data.clone(),
    };
    assert!(!topic_allowed(
        &AccessLevel::Custom(vec![Permission::ReadOutput]),
        &event,
        |_| false
    ));
    assert!(tab_topic(&event, &other)
        .unwrap()
        .allowed_with_owner(&AccessLevel::Custom(vec![Permission::ReadOutput]), |_| {
            false
        }));
    let bytes =
        serde_json::json!({"seq":8, "event_type":"agent-runtime-state", "data":data}).to_string();
    let event = SeqEvent {
        seq: 8,
        event,
        frame: Arc::new(crate::events::EncodedFrame {
            seq: 8,
            event_type: "agent-runtime-state".into(),
            size: bytes.len(),
            bytes: Arc::new(bytes),
        }),
        public: true,
    };
    let limited = shown(&event, true);
    assert!(limited.frame.bytes.contains("owner-login"));
    let stored = fixture
        .service
        .mux
        .read()
        .get_tab(&other)
        .unwrap()
        .agent_runtime_state
        .clone()
        .unwrap();
    for secret in [
        "secret-owner-link",
        "secret-device-code",
        "secret-instructions",
    ] {
        assert!(!limited.frame.bytes.contains(secret));
        assert!(!format!("{:?}", limited.event).contains(secret));
        assert!(!stored.to_string().contains(secret));
    }
    let private = login::show(&fixture.service, &other).unwrap();
    assert_eq!(private["login"]["userCode"], "secret-device-code");
    assert_eq!(private["loginBinding"]["tabId"], other);
}

#[test]
fn mux_tab_delta_event_hides_account_only_for_limited_peers() {
    let data = serde_json::json!({
        "generation": 12,
        "base_generation": 11,
        "tab_deltas": {
            "tab-1": {
                "fields": {
                    "agent_runtime_state": {
                        "state": "loaded",
                        "authAuthority": {
                            "cliAuth": "authenticated",
                            "accountLabel": "owner@example.test",
                            "organization": "Owner Org"
                        }
                    }
                }
            }
        }
    });
    let bytes = serde_json::json!({
        "seq": 9,
        "boot": "boot-1",
        "event_type": "mux-state-changed",
        "data": data,
    })
    .to_string();
    let event = crate::events::SeqEvent {
        seq: 9,
        event: SystemEvent::Generic {
            event_type: "mux-state-changed".into(),
            data,
        },
        frame: std::sync::Arc::new(crate::events::EncodedFrame {
            seq: 9,
            event_type: "mux-state-changed".into(),
            size: bytes.len(),
            bytes: std::sync::Arc::new(bytes),
        }),
        public: true,
    };
    assert!(shown(&event, false)
        .frame
        .bytes
        .contains("owner@example.test"));
    let limited = shown(&event, true);
    assert!(!limited.frame.bytes.contains("owner@example.test"));
    assert!(!limited.frame.bytes.contains("Owner Org"));
    assert!(limited.frame.bytes.contains("\"seq\":9"));
    assert!(!format!("{:?}", limited.event).contains("owner@example.test"));
}
