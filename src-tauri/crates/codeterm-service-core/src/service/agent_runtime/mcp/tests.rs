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
fn authorize_requires_exact_binding_and_valid_server_name() {
    let current = binding();

    let status_ok = McpRequest {
        action: McpControlAction::Status,
        binding: None,
        server_name: None,
        enabled: None,
    };
    assert_eq!(authorize_request(&status_ok, &current).unwrap(), None);

    let status_with_server = McpRequest {
        action: McpControlAction::Status,
        binding: None,
        server_name: Some("alpha".into()),
        enabled: None,
    };
    assert!(authorize_request(&status_with_server, &current).is_err());

    let reconnect_no_binding = McpRequest {
        action: McpControlAction::Reconnect,
        binding: None,
        server_name: Some("alpha".into()),
        enabled: None,
    };
    assert!(authorize_request(&reconnect_no_binding, &current).is_err());

    let mut foreign_account = current.clone();
    foreign_account.account_id = "other-account".into();
    let reconnect_foreign = McpRequest {
        action: McpControlAction::Reconnect,
        binding: Some(foreign_account),
        server_name: Some("alpha".into()),
        enabled: None,
    };
    assert!(authorize_request(&reconnect_foreign, &current).is_err());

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
fn parse_result_verifies_thread_ownership_and_confirmed_target_server() {
    let current = binding();
    let reconnect = McpRequest {
        action: McpControlAction::Reconnect,
        binding: Some(current.clone()),
        server_name: Some("alpha".into()),
        enabled: None,
    };

    assert!(parse_result(RuntimeResult::Done, &reconnect, &current).is_err());
    assert!(parse_result(
        RuntimeResult::McpServers {
            thread_id: "foreign".into(),
            available: true,
            reason: None,
            servers: vec![server("alpha", RuntimeMcpServerStatus::Connected)],
            generation: 2,
        },
        &reconnect,
        &current,
    )
    .is_err());

    assert!(parse_result(
        RuntimeResult::McpServers {
            thread_id: "sess-own".into(),
            available: true,
            reason: None,
            servers: vec![server("beta", RuntimeMcpServerStatus::Connected)],
            generation: 2,
        },
        &reconnect,
        &current,
    )
    .is_err());

    let snapshot = parse_result(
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
    )
    .unwrap();
    assert!(snapshot.supported);
    assert!(snapshot.available);
    assert_eq!(snapshot.servers.len(), 2);
    assert_eq!(snapshot.binding.unwrap().generation, 2);
}
