use super::*;
use serde_json::json;

#[test]
fn parity_claude_mcp_config_lists_toggle_state_and_previews_project_repair() {
    if require_plugins().is_none() {
        return;
    }
    let js = load_js("claude");
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("workspace");
    let home = root.path().join("account");
    std::fs::create_dir(&cwd).unwrap();
    std::fs::create_dir(&home).unwrap();
    let canonical = std::fs::canonicalize(&cwd).unwrap();
    let key =
        codeterm_paths::strip_verbatim_prefix(&canonical.to_string_lossy()).replace('\\', "/");
    let config = home.join(".claude.json");
    std::fs::write(
        &config,
        json!({ "projects": { (key): { "disabledMcpServers": ["fixture"] } } }).to_string(),
    )
    .unwrap();
    std::fs::write(
        cwd.join(".mcp.json"),
        r#"{"mcpServers":{"fixture":{"command":"fixture"}}}"#,
    )
    .unwrap();

    let listed = js
        .mcp_config(&json!({ "op": "list", "cwd": cwd, "configHome": home }))
        .unwrap()
        .unwrap();
    assert_eq!(listed["toggle"], false, "{listed}");
    assert_eq!(listed["servers"][0]["name"], "fixture", "{listed}");
    assert_eq!(listed["servers"][0]["enabled"], false, "{listed}");

    let preview = js
        .mcp_config(&json!({
            "op": "plan", "cwd": cwd, "configHome": home,
            "change": {
                "kind": "put", "scope": "project", "name": "fixture", "create": false,
                "command": "repaired"
            }
        }))
        .unwrap()
        .unwrap();
    assert_eq!(preview["ok"], true, "{preview}");
    let after: serde_json::Value =
        serde_json::from_str(preview["after"].as_str().unwrap()).unwrap();
    assert_eq!(
        after,
        json!({ "fixture": { "type": "stdio", "command": "repaired", "args": [] } })
    );
}

#[test]
fn parity_claude_auth_probe_and_status() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    assert_eq!(native.auth_status_probe(), js.auth_status_probe());
    assert!(native.cli_login().is_some());
    assert_eq!(native.cli_login(), js.cli_login());
    assert_eq!(native.describe().cli_login, js.describe().cli_login);
    let capability = native.cli_login().unwrap();
    let pattern = regex::Regex::new(&capability.url_pattern).unwrap();
    let fixture: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(plugin_fixture_root().join("tests/fixtures/login-osc.json"))
            .unwrap(),
    )
    .unwrap();
    let screen = fixture["screen"].as_str().unwrap();
    assert_eq!(
        pattern.captures(screen).unwrap().get(1).unwrap().as_str(),
        fixture["url"].as_str().unwrap()
    );
    let section = serde_json::to_value(crate::provider::structured_signals_section()).unwrap();
    for schema in [native.settings_schema(), js.settings_schema()] {
        assert!(serde_json::to_value(schema)
            .unwrap()
            .as_array()
            .unwrap()
            .contains(&section));
    }
    for record in [
        json!({"loggedIn":true,"authMethod":"oauth","subscriptionType":"max","configDirectory":"fixture"}),
        json!({"loggedIn":false}),
        json!({"loggedIn":"true"}),
        json!({}),
        json!({"loggedIn":true,"authMethod":9}),
        json!({"loggedIn":true,"email":"alex@fixture.test"}),
        json!({"loggedIn":false,"email":"alex@fixture.test"}),
        json!({"loggedIn":true,"email":" alex@fixture.test"}),
        json!({"loggedIn":true,"apiProvider":"bedrock"}),
        json!({"loggedIn":true,"apiProvider":"gateway","email":"alex@fixture.test"}),
        json!({"loggedIn":true,"apiProvider":"firstParty","authMethod":"api_key_helper"}),
        json!({"loggedIn":true,"authMethod":"oauth_token"}),
    ] {
        assert_eq!(
            native.parse_auth_status(&record),
            js.parse_auth_status(&record)
        );
        assert_eq!(
            native.account_identity(Some(&record)),
            js.account_identity(Some(&record))
        );
    }
}

#[test]
fn parity_claude_background_work_and_fork_capabilities() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    assert!(native.tracks_background_work());
    let cwd = "/background-parity-fixture";
    let session = format!("background-parity-{}", uuid::Uuid::new_v4());
    assert_eq!(
        native.session_jsonl_path(cwd, &session),
        js.session_jsonl_path(cwd, &session)
    );
    assert_eq!(native.tracks_background_work(), js.tracks_background_work());
    assert_eq!(native.fork_session_args(), js.fork_session_args());
    assert_eq!(
        native.fork_session_args(),
        Some(vec!["--fork-session".into()])
    );
    for record in [
        json!({"toolUseResult":{"backgroundTaskId":"shell"}}),
        json!({"type":"system","subtype":"compact_boundary"}),
        json!({"type":"summary"}),
        json!({"type":"user","isCompactSummary":true}),
        json!({"type":"system","subtype":"init"}),
        json!({"type":"system","subtype":"resume"}),
        json!({"toolUseResult":{"agentId":"agent","status":"async_launched"}}),
        json!({"type":"user","isMeta":true,"message":{"content":"<task-notification><task-id>shell</task-id><status>completed</status></task-notification>"}}),
        json!({"type":"user","origin":{"kind":"task-notification","producer":"session-task"},"message":{"content":"<task-notification><task-id>shell</task-id><status>completed</status></task-notification>"}}),
        json!({"type":"user","origin":{"kind":"task-notification"},"message":{"content":"<task-notification><task-id>a</task-id><task-id>b</task-id><task-id>__orphan_summary__:shell</task-id><status>stopped</status></task-notification>"}}),
        json!({"type":"user","origin":{"kind":"human"},"message":{"content":"<task-notification><task-id>shell</task-id><status>completed</status></task-notification>"}}),
        json!({"type":"attachment","attachment":{"type":"queued_command","commandMode":"task-notification","prompt":"<task-notification><task-id>agent</task-id><status>killed</status></task-notification>"}}),
        json!({"type":"attachment","attachment":{"type":"queued_command","origin":{"kind":"task-notification"},"prompt":"<task-notification><task-id>agent</task-id><status>stopped</status></task-notification>"}}),
        json!({"type":"attachment","attachment":{"type":"queued_command","origin":{"kind":"human"},"prompt":"<task-notification><task-id>agent</task-id><status>completed</status></task-notification>"}}),
        json!({"toolUseResult":{"agentId":"agent","status":"opaque"}}),
        json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"opaque-call","name":"Bash","input":{"command":"opaque-cmd 900","run_in_background":true}},{"type":"tool_use","id":"opaque-agent-call","name":"Agent","input":{"prompt":"do work","description":"Inspect opaque"}}]}}),
        json!({"type":"user","sessionId":"opaque-own","toolUseResult":{"backgroundTaskId":"opaque-shell"},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"opaque-call","content":"ok","is_error":false}]}}),
    ] {
        assert_eq!(
            native.parse_background_work(&record),
            js.parse_background_work(&record)
        );
        assert_eq!(
            native.parse_background_tool_calls(&record),
            js.parse_background_tool_calls(&record)
        );
    }
    let fixture =
        std::fs::read_to_string(plugin_fixture_root().join("tests/fixtures/background-work.jsonl"))
            .unwrap();
    let mut native_roster = codeterm_types::agent::background_work::BackgroundRoster::default();
    let mut js_roster = native_roster.clone();
    let mut native_calls = std::collections::HashMap::new();
    let mut js_calls = std::collections::HashMap::new();
    for line in fixture.lines() {
        let value: serde_json::Value = serde_json::from_str(line).unwrap();
        for call in native.parse_background_tool_calls(&value) {
            native_calls.insert(call.id, call.label);
        }
        for call in js.parse_background_tool_calls(&value) {
            js_calls.insert(call.id, call.label);
        }
        for observation in native.parse_background_work(&value) {
            let label = observation
                .tool_use_id
                .as_deref()
                .and_then(|id| native_calls.get(id))
                .map(String::as_str)
                .unwrap_or("");
            native_roster.observe(&observation, label);
        }
        for observation in js.parse_background_work(&value) {
            let label = observation
                .tool_use_id
                .as_deref()
                .and_then(|id| js_calls.get(id))
                .map(String::as_str)
                .unwrap_or("");
            js_roster.observe(&observation, label);
        }
    }
    assert_eq!(native_calls, js_calls);
    assert_eq!(native_roster, js_roster);
    assert_eq!(
        native_roster
            .running
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["live", "opaque-named"]
    );
    assert_eq!(
        native_roster
            .running
            .get("opaque-named")
            .map(String::as_str),
        Some("opaque-cmd 900")
    );
    assert!(native_roster.unknown.contains_key("dropped"));
    assert!(native_roster.ended.contains_key("finished"));
    assert!(native_roster.ended.contains_key("user-done"));
    assert!(native_roster.ended.contains_key("orphan-a"));
    assert!(native_roster.ended.contains_key("orphan-b"));
    assert!(native_roster.ended.contains_key("opaque-stopped"));
    assert_eq!(
        native_roster.output_path("opaque-stopped"),
        Some(r"C:\Fixture\Temp\claude\opaque-project\opaque-own\tasks\opaque-stopped.output")
    );
    let stopped: serde_json::Value = serde_json::from_str(fixture.lines().last().unwrap()).unwrap();
    assert_eq!(
        native.parse_background_work(&stopped)[0].state,
        codeterm_types::agent::background_work::BackgroundWorkState::Killed
    );
    let replay: serde_json::Value = serde_json::from_str(fixture.lines().next().unwrap()).unwrap();
    for observation in native.parse_background_work(&replay) {
        native_roster.observe(&observation, "");
    }
    assert!(!native_roster.running.contains_key("dropped"));
}

#[test]
fn parity_claude_transcript_observations() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    assert_eq!(
        native
            .parse_session_observations(&json!({"permissionMode":"auto"}))
            .and_then(|observations| observations.permission_mode),
        Some(codeterm_provider_signals::PermissionMode::Auto)
    );
    for record in [
        json!({"isApiErrorMessage":true,"error":"rate_limit"}),
        json!({"isApiErrorMessage":true,"error":{"type":"authentication_error"}}),
        json!({"isApiErrorMessage":false,"error":"rate_limit"}),
        json!({"permissionMode":"plan"}),
        json!({"permissionMode":"auto"}),
        json!({"permissionMode":"opaque"}),
        json!({"type":"assistant","message":{}}),
        json!({}),
    ] {
        assert_eq!(
            native.parse_session_observations(&record),
            js.parse_session_observations(&record)
        );
    }
}

#[test]
fn parity_claude_initialize_capability_declaration() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    assert_eq!(
        native.capability_probe(),
        Some(crate::provider::CapabilityProbe::StreamJsonInitialize)
    );
    assert_eq!(native.capability_probe(), js.capability_probe());
}

#[test]
fn parity_transcript_retry_error_records() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let cases: Vec<serde_json::Value> = serde_json::from_str(
        &std::fs::read_to_string(plugin_fixture_root().join("tests/fixtures/retry.json")).unwrap(),
    )
    .unwrap();
    for case in cases {
        let expected = serde_json::from_value::<
            Option<codeterm_provider_signals::RuntimeErrorSignal>,
        >(case["signal"].clone())
        .unwrap();
        let record = &case["record"];
        let observation = native.parse_session_observations(record);
        assert_eq!(
            observation,
            js.parse_session_observations(record),
            "{}",
            case["name"]
        );
        assert_eq!(
            observation.and_then(|value| value.retry_error),
            expected,
            "{}",
            case["name"]
        );
    }
}
