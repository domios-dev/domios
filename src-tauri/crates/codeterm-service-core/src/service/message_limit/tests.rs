use super::*;
use crate::agent::test_provider::MockProvider;
use crate::multiplexer::{state::MultiplexerState, types::AgentRole};
use crate::service::{
    agent_pad::AgentPad,
    delivery_error::{DeliveryError, SendOrigin},
    message_gateway::DeliveryClass,
    messenger::{MessageEnvelope, Messenger},
    test_fixture::ServiceFixture,
};
use serde_json::json;

fn runtime_capability(
    value: serde_json::Value,
) -> codeterm_plugin::agent_runtime::AgentRuntimeCapability {
    serde_json::from_value(value).unwrap()
}

#[test]
fn no_declared_limit_keeps_explicit_send_and_routed_delivery_byte_identical() {
    let (mut mux, sender) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&sender).unwrap();
    let recipient = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&recipient).unwrap().agent_type = Some("unlimited-provider".into());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(MockProvider::new("unlimited-provider")));

    assert_eq!(fixture.service.tab_max_message_bytes(&recipient), None);
    assert_eq!(fixture.service.routed_body_spill_limit(&recipient), None);

    let large = "x".repeat(250_000);
    assert!(fixture
        .service
        .check_message_limit(&recipient, large.len(), MessageLimitAdvice::CliSend)
        .is_ok());

    let (body, pad_file) = fixture
        .service
        .substitute_oversized_routed_body(&recipient, large.clone(), large.len())
        .unwrap();
    assert_eq!(body, large);
    assert!(pad_file.is_none());
}

#[test]
fn launch_profile_limit_resolves_over_runtime_and_provider_defaults() {
    let (mut mux, sender) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&sender).unwrap();
    let profiled = mux.create_tab(&workspace).unwrap();
    let fallback = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&profiled).unwrap();
        tab.agent_type = Some("runtime-provider".into());
        tab.agent_runtime_config = Some(json!({ "launchProfile": "capped" }));
    }
    {
        let tab = mux.get_tab_mut(&fallback).unwrap();
        tab.agent_type = Some("runtime-provider".into());
        tab.agent_runtime_config = Some(json!({ "launchProfile": "uncapped" }));
    }
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("runtime-provider")
            .with_max_message_bytes(4096)
            .with_agent_runtime(runtime_capability(json!({
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "agent", "args": [] },
                "maxMessageBytes": 2048,
                "launchProfiles": {
                    "capped": { "binary": "agent", "args": [], "maxMessageBytes": 1024 },
                    "uncapped": { "binary": "agent", "args": [] }
                },
                "requestMethods": { "initialize": ["init"] },
                "notificationMethods": []
            }))),
    ));

    assert_eq!(fixture.service.tab_max_message_bytes(&profiled), Some(1024));
    assert_eq!(fixture.service.tab_max_message_bytes(&fallback), Some(2048));
}

#[test]
fn explicit_send_refuses_pre_write_counting_domios_envelope_with_attach_advice() {
    let (mut mux, sender) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&sender).unwrap();
    let recipient = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&recipient).unwrap().agent_type = Some("limited-send-provider".into());
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("limited-send-provider").with_max_message_bytes(240),
    ));

    // Raw body (170 bytes) is below 240, but the <domios> envelope + reply tip pushes it over.
    let body = "a".repeat(170);
    let envelope = MessageEnvelope::tab("Sender", sender);
    let framed_bytes = fixture
        .service
        .delivered_routed_bytes(&recipient, &envelope, &body);
    assert!(framed_bytes > 240);

    let err = fixture
        .service
        .gateway_deliver_explicit_send(
            &recipient,
            envelope,
            &body,
            DeliveryClass::AgentTraffic,
            None,
        )
        .expect_err("explicit send over provider limit must be refused before writing");
    assert!(
        err.starts_with(PAYLOAD_TOO_LARGE_PREFIX),
        "expected payload_too_large prefix, got: {err}"
    );
    assert!(
        !err.starts_with("tab_busy_refused:"),
        "size refusal must never masquerade as tab_busy_refused: {err}"
    );
    assert!(
        err.contains("--attach <path>"),
        "missing attach advice: {err}"
    );
    assert!(
        AgentPad::open(fixture.temp.path(), &recipient).is_err(),
        "refused explicit send must not spill into recipient pad"
    );

    let delivery_error = DeliveryError::from_opaque(&recipient, err);
    assert_eq!(delivery_error.code(), "payload_too_large");
    assert_eq!(
        delivery_error.status(),
        axum::http::StatusCode::PAYLOAD_TOO_LARGE
    );
    assert!(!delivery_error.bytes_written());
    assert!(delivery_error.surfaces_as_failure(SendOrigin::User));
    assert!(delivery_error.surfaces_as_failure(SendOrigin::Programmatic));
    assert_eq!(
        delivery_error.to_json()["error"]["code"],
        "payload_too_large"
    );
    assert_eq!(
        delivery_error.to_json()["error"]["delivery_state"],
        "refused"
    );
    assert!(!delivery_error.to_string().contains("refused delivery"));
    assert!(
        crate::service::agent_runtime::transport::rejected_before_write(&delivery_error),
        "runtime send ledger must treat payload_too_large as permanent pre-write refusal"
    );
}

#[test]
fn agent_report_spills_into_recipient_pad_instead_of_refusing() {
    let (mut mux, sender) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&sender).unwrap();
    let recipient = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role(&recipient, AgentRole::Worker, Some(&sender))
        .unwrap();
    mux.get_tab_mut(&recipient).unwrap().agent_type = Some("limited-report-provider".into());
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("limited-report-provider").with_max_message_bytes(240),
    ));

    let report_body = "worker report body\n".repeat(40);
    let envelope = MessageEnvelope::report("Worker", sender);
    let err =
        Messenger::deliver_with_pad_file(&fixture.service, &recipient, envelope, &report_body)
            .expect_err("unbound test tab stops at PTY launch after pad spill");
    assert_eq!(err, "agent_unavailable: recipient has no active PTY launch");

    let pad = AgentPad::open(fixture.temp.path(), &recipient).unwrap();
    let files = pad.list().unwrap();
    assert!(
        files.iter().any(|file| pad
            .read_utf8(file)
            .is_ok_and(|content| content == report_body)),
        "oversized agent report must spill full body into recipient AgentPad inbox"
    );
}

#[test]
fn delayed_send_refuses_when_framed_reminder_exceeds_provider_limit() {
    let (mut mux, sender) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&sender).unwrap();
    let recipient = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&recipient).unwrap().agent_type = Some("limited-delayed-provider".into());
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("limited-delayed-provider").with_max_message_bytes(220),
    ));

    let body = "d".repeat(200);
    let err = crate::async_runtime::block_on(crate::delayed_send::create_message(
        &fixture.service,
        recipient.clone(),
        body,
        Some(u64::MAX / 2),
        Some(sender),
        None,
    ))
    .expect_err("oversized delayed message must be refused before enqueueing");
    assert!(
        err.starts_with(PAYLOAD_TOO_LARGE_PREFIX),
        "expected payload_too_large prefix, got: {err}"
    );
    assert!(err.contains("--attach <path>"), "unexpected error: {err}");
}
