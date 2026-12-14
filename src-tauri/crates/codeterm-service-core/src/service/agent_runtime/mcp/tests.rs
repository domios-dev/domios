use super::*;
use codeterm_plugin::agent_runtime::{RuntimeMcpServerStatus, RuntimeMcpTransport};

fn binding() -> McpBinding {
    McpBinding {
        tab_id: "tab-own".into(),
        thread_id: "sess-own".into(),
        binding_nonce: "nonce-own".into(),
        epoch: 4,
        account_id: "default".into(),
        generation: 2,
    }
}

fn server(name: &str, status: RuntimeMcpServerStatus) -> RuntimeMcpServer {
    RuntimeMcpServer {
        name: name.into(),
        status,
        transport: Some(RuntimeMcpTransport::Stdio),
        scope: Some("project".into()),
        server_info: None,
        tool_count: Some(2),
        error: None,
        can_reconnect: status != RuntimeMcpServerStatus::Disabled,
        can_toggle: true,
        can_sign_in: false,
        sign_in_url: None,
    }
}

#[test]
fn sign_in_is_pending_only_with_a_page_and_reload_names_no_server() {
    let current = binding();
    let sign_in = McpRequest {
        action: McpControlAction::SignIn,
        binding: Some(current.clone()),
        server_name: Some("alpha".into()),
        enabled: None,
    };
    let mut target = server("alpha", RuntimeMcpServerStatus::NeedsAuth);
    assert_eq!(
        evaluate_target_outcome(&sign_in, &target).status,
        McpOutcomeStatus::Failed
    );
    target.sign_in_url = Some("https://signin.example/authorize".into());
    assert_eq!(
        evaluate_target_outcome(&sign_in, &target).status,
        McpOutcomeStatus::Pending
    );

    let reload = McpRequest {
        action: McpControlAction::Reload,
        server_name: None,
        ..sign_in.clone()
    };
    assert_eq!(authorize_request(&reload, &current).unwrap(), Some(2));
    for refused in [
        McpRequest {
            server_name: Some("alpha".into()),
            ..reload.clone()
        },
        McpRequest {
            binding: None,
            ..reload
        },
        McpRequest {
            server_name: None,
            ..sign_in
        },
    ] {
        assert!(authorize_request(&refused, &current).is_err());
    }
}

#[test]
fn request_deserialization_rejects_caller_supplied_config_or_executable() {
    for payload in [
        json!({ "action": "status", "mcpServers": { "evil": { "command": "sh" } } }),
        json!({ "action": "reconnect", "serverName": "alpha", "command": "/bin/sh" }),
        json!({ "action": "toggle", "serverName": "alpha", "enabled": true, "url": "https://secret.invalid" }),
        json!({ "action": "status", "executable": "/tmp/fake" }),
        json!({ "action": "status", "env": { "API_KEY": "secret" } }),
    ] {
        assert!(serde_json::from_value::<McpRequest>(payload).is_err());
    }
}

#[test]
fn authorize_requires_exact_binding_positive_generation_and_valid_server_name() {
    let current = binding();

    let status_ok = McpRequest {
        action: McpControlAction::Status,
        binding: None,
        server_name: None,
        enabled: None,
    };
    assert_eq!(authorize_request(&status_ok, &current).unwrap(), None);

    let mut zero_gen = current.clone();
    zero_gen.generation = 0;
    assert!(authorize_request(
        &McpRequest {
            action: McpControlAction::Reconnect,
            binding: Some(zero_gen),
            server_name: Some("alpha".into()),
            enabled: None,
        },
        &current,
    )
    .is_err());

    let mut foreign_account = current.clone();
    foreign_account.account_id = "other-account".into();
    assert!(authorize_request(
        &McpRequest {
            action: McpControlAction::Reconnect,
            binding: Some(foreign_account),
            server_name: Some("alpha".into()),
            enabled: None,
        },
        &current,
    )
    .is_err());

    let mut stale_epoch = current.clone();
    stale_epoch.epoch = 3;
    assert!(authorize_request(
        &McpRequest {
            action: McpControlAction::Reconnect,
            binding: Some(stale_epoch),
            server_name: Some("alpha".into()),
            enabled: None,
        },
        &current,
    )
    .is_err());

    for bad_name in ["", " ", " alpha", "alpha\n", "alpha\0"] {
        assert!(authorize_request(
            &McpRequest {
                action: McpControlAction::Reconnect,
                binding: Some(current.clone()),
                server_name: Some(bad_name.into()),
                enabled: None,
            },
            &current,
        )
        .is_err());
    }

    let toggle_ok = McpRequest {
        action: McpControlAction::Toggle,
        binding: Some(current.clone()),
        server_name: Some("alpha".into()),
        enabled: Some(false),
    };
    assert_eq!(authorize_request(&toggle_ok, &current).unwrap(), Some(2));
}

#[test]
fn parse_result_verifies_generation_and_actual_target_disposition() {
    let current = binding();
    let reconnect = McpRequest {
        action: McpControlAction::Reconnect,
        binding: Some(current.clone()),
        server_name: Some("alpha".into()),
        enabled: None,
    };

    // Generation mismatch or zero generation is rejected.
    assert!(parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![server("alpha", RuntimeMcpServerStatus::Connected)],
            generation: 3,
        },
        &reconnect,
        &current,
        Some(2),
    )
    .is_err());

    // Duplicate target server is rejected as ambiguous.
    assert!(parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![
                server("alpha", RuntimeMcpServerStatus::Connected),
                server("alpha", RuntimeMcpServerStatus::Failed),
            ],
            generation: 2,
        },
        &reconnect,
        &current,
        Some(2),
    )
    .is_err());

    // Unchanged failed/pending target after nominal SDK success reports failed/pending honestly, never verified.
    let still_failed = parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![
                server("alpha", RuntimeMcpServerStatus::Failed),
                server("beta", RuntimeMcpServerStatus::Connected),
            ],
            generation: 2,
        },
        &reconnect,
        &current,
        Some(2),
    )
    .unwrap();
    assert_eq!(
        still_failed.outcome.as_ref().unwrap().status,
        McpOutcomeStatus::Failed
    );

    let still_pending = parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![server("alpha", RuntimeMcpServerStatus::Pending)],
            generation: 2,
        },
        &reconnect,
        &current,
        Some(2),
    )
    .unwrap();
    assert_eq!(
        still_pending.outcome.as_ref().unwrap().status,
        McpOutcomeStatus::Pending
    );

    // Toggle off that stays connected reports Failed, never Verified.
    let toggle_off = McpRequest {
        action: McpControlAction::Toggle,
        binding: Some(current.clone()),
        server_name: Some("alpha".into()),
        enabled: Some(false),
    };
    let toggle_unconfirmed = parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![server("alpha", RuntimeMcpServerStatus::Connected)],
            generation: 2,
        },
        &toggle_off,
        &current,
        Some(2),
    )
    .unwrap();
    assert_eq!(
        toggle_unconfirmed.outcome.as_ref().unwrap().status,
        McpOutcomeStatus::Failed
    );

    // Verified connected reconnect reports Verified.
    let verified = parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![
                server("alpha", RuntimeMcpServerStatus::Connected),
                server("beta", RuntimeMcpServerStatus::Connected),
            ],
            generation: 2,
        },
        &reconnect,
        &current,
        Some(2),
    )
    .unwrap();
    assert_eq!(
        verified.outcome.as_ref().unwrap().status,
        McpOutcomeStatus::Verified
    );
}

#[test]
fn only_a_reload_waits_for_the_agent_to_finish() {
    let working = RuntimeContext {
        active_turn_id: Some("turn".into()),
        ..Default::default()
    };
    assert!(reload_refusal(McpControlAction::Reload, &working).is_some());
    assert!(reload_refusal(McpControlAction::Reload, &RuntimeContext::default()).is_none());
    assert!(reload_refusal(McpControlAction::Status, &working).is_none());
    assert!(reload_refusal(McpControlAction::SignIn, &working).is_none());
}

#[test]
fn safe_runtime_error_never_leaks_upstream_details() {
    let secret = "https://user:pass@secret.invalid/mcp?token=sk-ant-1234567890";
    for err in [
        RuntimeFailure::Refused(secret.into()),
        RuntimeFailure::PrewriteRefused(secret.into()),
        RuntimeFailure::HookFailed(secret.into()),
        RuntimeFailure::ProtocolError {
            code: -32603,
            message: secret.into(),
        },
    ] {
        let msg = safe_runtime_error(&err);
        assert!(!msg.contains("secret.invalid"));
        assert!(!msg.contains("sk-ant"));
    }
}
