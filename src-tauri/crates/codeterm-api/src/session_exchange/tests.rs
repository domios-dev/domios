use super::capture_snapshot;
use super::import_target_allowed;
use codeterm_service_core::session::store::SessionSnapshot;
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::json;

pub(super) fn fixture_document() -> serde_json::Value {
    json!({"format":super::FORMAT,"sanitized":true,"plans":[],
        "snapshot":{"version":"3","timestamp":1,"active_workspace_id":"ws",
            "workspaces":[{"id":"ws","name":"Fixture","active_tab_id":"tab",
                "tabs":[{"id":"tab","title":"Fixture","split_tree":{"type":"Leaf","tab_id":"tab",
                    "cwd":"/sanitized","agent_type":"fixture-provider","agent_session_id":"history-session",
                    "agent_identity":{"session_binding_nonce":"launch-nonce","reported_session_binding_nonce":"launch-nonce",
                        "restorable_launch":{"identity_instructions":"opaque-identity"}}}}]}]}})
}

#[test]
fn sanitized_desk_retains_prior_binding_nonce_field_for_typed_import() {
    let mut document = fixture_document();
    let leaf = "/workspaces/0/tabs/0/split_tree";
    let identity = document["snapshot"]
        .pointer_mut(leaf)
        .unwrap()
        .get_mut("agent_identity")
        .unwrap();
    let nonce = "private-retired-binding";
    identity["prior_session_bindings"] = json!([{"session_id":"prior-session","nonce":nonce}]);
    let snapshot: SessionSnapshot = serde_json::from_value(document["snapshot"].clone()).unwrap();
    let (safe, _, measurements) = capture_snapshot(&snapshot, |_| Ok(Vec::new().into())).unwrap();
    let safe_leaf = safe.pointer(leaf).unwrap();
    assert_eq!(
        safe_leaf["agent_identity"]["prior_session_bindings"],
        json!([{"session_id":"prior-session","nonce":"x".repeat(nonce.len())}])
    );
    assert_eq!(
        measurements[0]["leaf_bytes"],
        serde_json::to_vec(safe_leaf).unwrap().len()
    );
    document["snapshot"] = safe;
    super::fixture_document(&document).unwrap();
}

#[test]
fn sanitized_full_desk_preserves_typed_schema_and_masks_opaque_payloads() {
    let mut document = fixture_document();
    let leaf_path = "/workspaces/0/tabs/0/split_tree";
    document["snapshot"]["workspaces"][0]["task_keys"] = json!({"prefix":"SECRET","next":42});
    document["snapshot"]["teams"] =
        json!([{"id":"team","created_at":10,"workspace_id":"ws","lifecycle":"active"}]);
    let leaf = document["snapshot"].pointer_mut(leaf_path).unwrap();
    leaf["chatbackend_plugin_id"] = json!("fixture-provider");
    leaf["chatbackend_session_id"] = json!("history-session");
    leaf["team_id"] = json!("team");
    leaf["ownership"] = json!({
        "controller_title":"private controller","controller_tab_id":"private controller tab",
        "peer_id":"private peer id","peer_name":"private peer",
        "team":{"id":"private team id","title":"private team"}
    });
    leaf["agent_identity"]["agent_runtime_config"] = json!({"systemPrompt":"private prompt","id":"private lookalike","settings":{"mode":"private mode"}});
    leaf["agent_identity"]["agent_runtime_state"] =
        json!({"state":"loaded","epoch":32,"reason":"private reason","id":"private lookalike"});
    leaf["agent_identity"]["agent_runtime_questions"] =
        json!([{"id":"private question","title":"private question title"}]);
    leaf["agent_identity"]["description_origin"] = json!("task");
    leaf["agent_identity"]["agent_state"] =
        json!({"state":"question","subtype":"permission","status_line":"private status"});
    leaf["agent_identity"]["prior_session_bindings"] =
        json!([{"session_id":"previous-session","nonce":"private binding"}]);
    leaf["agent_identity"]["turn_resume"] = json!({
        "session_id":"history-session","start_epoch":"private epoch",
        "sender":{"tab_id":"tab","label":"private sender"},
        "settled":{"start_epoch":"private epoch","outcome":{"skipped":"private diagnostic"}}
    });
    leaf["agent_identity"]["restorable_launch"] = json!({
        "selected_session_mode":"private mode",
        "runtime_launch_options":{"provider_id":"fixture-provider","binding_nonce":"private nonce",
            "mode":"private mode","additional_directories":["private folder"]},
        "context_files":{"edit":["private edit"],"read":["private read"]},
        "execution_sandbox":{"intent":"mutating","cwd":"private cwd","launch_args":["private argument"],
            "writable_roots":["private root"],"environment":{"id":"private environment"}},
        "worker_restart":{"attempt_id":"attempt","original_brief":"private brief","sender_tab":"tab"}
    });
    leaf["model_fallback"] = json!({
        "requested_model":"fixture-model","provider_resolved_model":"fixture-model","reason":"private fallback"
    });
    leaf["pending_delivery"] = json!({
        "record_id":"private record","content_digest":"private digest","channel":"system_prompt",
        "state":"pending","attempt_provenance":{"attempt_id":"attempt","started_at_ms":42}
    });
    let snapshot: SessionSnapshot = serde_json::from_value(document["snapshot"].clone()).unwrap();
    let (safe, histories, measurements) =
        capture_snapshot(&snapshot, |_| Ok(Vec::new().into())).unwrap();
    let raw = serde_json::to_value(snapshot).unwrap();
    assert_eq!(safe.to_string().len(), raw.to_string().len());
    assert!(!safe.to_string().contains("private"));
    let leaf = safe.pointer(leaf_path).unwrap();
    let identity = &leaf["agent_identity"];
    let launch = &identity["restorable_launch"];
    assert_eq!(leaf["chatbackend_plugin_id"], "fixture-provider");
    assert_eq!(leaf["agent_session_id"], "history-session");
    assert_eq!(
        leaf["ownership"]["team"]["id"],
        "x".repeat("private team id".len())
    );
    assert_eq!(identity["description_origin"], "task");
    assert_eq!(identity["agent_state"]["subtype"], "permission");
    assert_eq!(
        identity["agent_runtime_config"]["systemPrompt"],
        "x".repeat("private prompt".len())
    );
    assert!(identity["agent_runtime_config"]["id"].is_null());
    assert_eq!(identity["agent_runtime_state"]["state"], "loaded");
    assert!(identity["agent_runtime_questions"][0]["id"].is_null());
    assert_eq!(launch["execution_sandbox"]["intent"], "mutating");
    assert!(launch["execution_sandbox"]["environment"]["id"].is_null());
    assert_eq!(
        launch["selected_session_mode"],
        "x".repeat("private mode".len())
    );
    assert_eq!(
        launch["runtime_launch_options"]["binding_nonce"],
        "x".repeat("private nonce".len())
    );
    assert_eq!(histories[0]["transcript"]["status"], "captured");
    assert_eq!(measurements[0]["leaf_bytes"], leaf.to_string().len());
    document["snapshot"] = safe;
    super::fixture_document(&document).unwrap();

    let mut split = raw;
    let leaf = split.pointer_mut(leaf_path).unwrap();
    *leaf = json!({"type":"Split","orientation":"Horizontal","ratio":0.5,"children":[leaf.clone()],
        "private extra":{"id":"private extra id"}});
    let snapshot: SessionSnapshot = serde_json::from_value(split).unwrap();
    let (safe, _, _) = capture_snapshot(&snapshot, |_| Ok(Vec::new().into())).unwrap();
    assert_eq!(
        safe.to_string().len(),
        serde_json::to_vec(&snapshot).unwrap().len()
    );
    assert!(safe
        .pointer(leaf_path)
        .unwrap()
        .get("private extra")
        .is_none());
    assert!(!safe.to_string().contains("private"));
    let restored: SessionSnapshot = serde_json::from_value(safe).unwrap();
    assert_eq!(
        serde_json::to_value(restored)
            .unwrap()
            .pointer(leaf_path)
            .unwrap()["children"][0]["type"],
        "Leaf"
    );
}

#[test]
fn failed_role_pty_export_conserves_typed_failure_and_never_reads_a_session() {
    let mut document = fixture_document();
    let leaf = &mut document["snapshot"]["workspaces"][0]["tabs"][0]["split_tree"];
    leaf["agent_type"] = serde_json::Value::Null;
    leaf["agent_session_id"] = serde_json::Value::Null;
    leaf["role"] = json!("Orchestrator");
    leaf["role_profile"] = json!("orchestrator");
    leaf["team_id"] = json!("owned-team");
    leaf["parent_tab_id"] = json!("owned-parent");
    leaf["agent_identity"] = json!({"boot_stage":"spawn_failed",
        "boot_failure_reason":"StartupSupervisionFailed: Account tab has no harness"});
    let snapshot: SessionSnapshot = serde_json::from_value(document["snapshot"].clone()).unwrap();
    let (safe, histories, measurements) = capture_snapshot(&snapshot, |_| {
        panic!("failed launch has no live session authority")
    })
    .unwrap();
    let restored_leaf = &safe["workspaces"][0]["tabs"][0]["split_tree"];
    assert_eq!(restored_leaf["role"], "Orchestrator");
    assert_eq!(restored_leaf["role_profile"], "orchestrator");
    assert_eq!(restored_leaf["team_id"], "owned-team");
    assert_eq!(restored_leaf["parent_tab_id"], "owned-parent");
    assert!(restored_leaf["agent_type"].is_null());
    assert!(restored_leaf["agent_session_id"].is_null());
    assert_eq!(
        restored_leaf["agent_identity"]["boot_stage"],
        "spawn_failed"
    );
    let reason = restored_leaf["agent_identity"]["boot_failure_reason"].clone();
    assert_eq!(
        reason,
        json!(super::sanitize::filler(
            "StartupSupervisionFailed: Account tab has no harness"
        ))
    );
    assert_eq!(histories[0]["transcript"]["status"], "failed_launch");
    assert_eq!(histories[0]["transcript"]["backing_kind"], "pty");
    assert!(histories[0]["transcript"]["provider"].is_null());
    assert_eq!(
        histories[0]["transcript"]["failed_launch"]["boot_failure_reason"],
        reason
    );
    assert_eq!(histories[0]["shape"], json!([]));
    assert_eq!(measurements[0]["history_items"], 0);
    let safe_snapshot: SessionSnapshot = serde_json::from_value(safe).unwrap();
    let restored =
        codeterm_service_core::multiplexer::state::MultiplexerState::from_session_snapshot(
            &safe_snapshot,
        );
    let current = restored.get_tab("tab").unwrap();
    assert_eq!(
        current.boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
    assert_eq!(current.boot_failure_reason.as_deref(), reason.as_str());
    assert!(current.frozen && current.pty_id.is_none());
    assert!(!current.launch_session_authenticated());
    let mut contradictory = document;
    let leaf = &mut contradictory["snapshot"]["workspaces"][0]["tabs"][0]["split_tree"];
    leaf["agent_identity"]["session_binding_nonce"] = json!("contradictory-proof");
    leaf["agent_identity"]["reported_session_binding_nonce"] = json!("contradictory-proof");
    let snapshot: SessionSnapshot =
        serde_json::from_value(contradictory["snapshot"].clone()).unwrap();
    assert!(capture_snapshot(&snapshot, |_| panic!(
        "contradiction must refuse before session capture"
    ))
    .unwrap_err()
    .contains("contradicts reported session binding"));
    assert!(super::fixture_document(&contradictory)
        .unwrap_err()
        .contains("contradicts reported session binding"));
    let restored =
        codeterm_service_core::multiplexer::state::MultiplexerState::from_session_snapshot(
            &snapshot,
        );
    let current = restored.get_tab("tab").unwrap();
    assert!(!current.launch_session_authenticated());
    assert!(
        codeterm_service_core::service::lazy_restore::automatic_restore_refusal(current)
            .unwrap()
            .contains("contradictory")
    );
    assert!(
        capture_snapshot(&restored.to_session_snapshot(), |_| panic!(
            "restored refusal must not launder evidence"
        ))
        .is_err()
    );
}

#[test]
fn fixture_document_refuses_malformed_and_unpublishable_snapshots() {
    let valid = fixture_document();
    assert!(super::fixture_document(&valid).is_ok());
    let mut unsigned = valid.clone();
    unsigned["sanitized"] = json!(false);
    let mut wrong_format = valid.clone();
    wrong_format["format"] = json!("other");
    let mut missing_tab = valid.clone();
    missing_tab["snapshot"]["workspaces"][0]["active_tab_id"] = json!("missing");
    let mut orphan_team = valid.clone();
    orphan_team["snapshot"]["teams"] =
        json!([{"id":"team","workspace_id":"missing","created_at":1,"lifecycle":"active"}]);
    let mut malformed = valid.clone();
    malformed["plans"] = json!([{"id":"not-a-plan"}]);
    let mut mismatched_leaf = valid.clone();
    mismatched_leaf["snapshot"]["workspaces"][0]["tabs"][0]["split_tree"]["tab_id"] =
        json!("different");
    let mut incomplete_backend = valid.clone();
    incomplete_backend["snapshot"]["workspaces"][0]["tabs"][0]["split_tree"]
        ["chatbackend_plugin_id"] = json!("fixture-backend");
    let mut empty = valid.clone();
    empty["snapshot"]["workspaces"] = json!([]);
    empty["snapshot"]["active_workspace_id"] = serde_json::Value::Null;
    let mut split = valid.clone();
    let leaf = split["snapshot"]["workspaces"][0]["tabs"][0]["split_tree"].clone();
    split["snapshot"]["workspaces"][0]["tabs"][0]["split_tree"] = json!({"type":"Split","orientation":"Horizontal","ratio":0.5,"children":[leaf.clone(),leaf]});
    for document in [
        unsigned,
        wrong_format,
        missing_tab,
        orphan_team,
        malformed,
        mismatched_leaf,
        incomplete_backend,
        empty,
        split,
    ] {
        assert!(super::fixture_document(&document).is_err());
    }
}

#[test]
fn fixture_cwd_replay_preserves_history_and_launch_binding_identities() {
    let (mut snapshot, _) = super::fixture_document(&fixture_document()).unwrap();
    let leaf = &mut snapshot.workspaces[0].tabs[0].split_tree;
    super::replay_cwd(leaf, "/fixture/project");
    let value = serde_json::to_value(leaf).unwrap();
    assert_eq!(value["cwd"], "/fixture/project");
    assert_eq!(value["tab_id"], "tab");
    assert_eq!(value["agent_session_id"], "history-session");
    assert_eq!(
        value["agent_identity"]["session_binding_nonce"],
        "launch-nonce"
    );
    assert_eq!(
        value["agent_identity"]["reported_session_binding_nonce"],
        "launch-nonce"
    );
    assert_eq!(
        value["agent_identity"]["restorable_launch"]["identity_instructions"],
        "opaque-identity"
    );
}

#[tokio::test]
async fn fixture_import_auth_middleware_refuses_missing_and_wrong_tokens_without_mutation() {
    use axum::{body::Body, http::Request, routing::post, Router};
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    use tower::ServiceExt;
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let before = serde_json::to_value(fixture.service.mux.read().to_session_snapshot()).unwrap();
    let app = Router::new()
        .route("/api/session/backups/import", post(super::import))
        .with_state(state.clone())
        .layer(axum::middleware::from_fn_with_state(
            state,
            crate::auth::auth_middleware,
        ));
    for token in ["", "invalid-fixture-token"] {
        let request = Request::builder()
            .method("POST")
            .uri("/api/session/backups/import")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(fixture_document().to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::UNAUTHORIZED);
    }
    let mut after = serde_json::to_value(fixture.service.mux.read().to_session_snapshot()).unwrap();
    after["timestamp"] = before["timestamp"].clone();
    assert_eq!(after, before);
}

#[test]
fn populated_snapshot_exports_unavailable_leaf_and_remaining_histories() {
    let leaf = |id: &str, extra: serde_json::Value| {
        let mut value = json!({"type":"Leaf","tab_id":id,"cwd":"/private/project",
            "agent_type":"fixture-provider","agent_session_id":format!("session-{id}")});
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        value
    };
    let snapshot: SessionSnapshot = serde_json::from_value(json!({
        "version":"1","timestamp":1,"active_workspace_id":"workspace",
        "workspaces":[{"id":"workspace","name":"private desk","active_tab_id":"group",
            "tabs":[{"id":"group","title":"private group","split_tree":{
                "type":"Split","orientation":"Horizontal","ratio":0.5,"children":[
                    leaf("unavailable", json!({"chatbackend_plugin_id":"fixture-provider",
                        "chatbackend_session_id":"session-unavailable"})),
                    leaf("readable", json!({})),
                    leaf("empty", json!({})),
                    leaf("shell", json!({"agent_type":null,"agent_session_id":null}))
                ]}}]}]
    }))
    .unwrap();
    let mut visited = Vec::new();
    let (safe, histories, measurements) = capture_snapshot(&snapshot, |node| {
        let (_, session) = node.agent_session().unwrap();
        visited.push(session.to_owned());
        match session {
            "session-unavailable" => Err("private transcript path".into()),
            "session-readable" => Ok(vec![ChatMsg {
                id: "message-readable".into(),
                kind: "assistant".into(),
                content: "private message".into(),
                tool_flow_id: Some("turn-readable".into()),
                ..Default::default()
            }]
            .into()),
            "session-empty" => Ok(Vec::new().into()),
            _ => panic!("Non-agent leaf must not request a transcript"),
        }
    })
    .unwrap();
    let restored: SessionSnapshot = serde_json::from_value(safe.clone()).unwrap();
    assert_eq!(restored.workspaces[0].tabs.len(), 1);
    assert_eq!(
        safe["workspaces"][0]["tabs"][0]["split_tree"]["children"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    assert_eq!(
        visited,
        ["session-unavailable", "session-readable", "session-empty"]
    );
    assert_eq!(histories.as_array().unwrap().len(), 4);
    assert_eq!(histories[0]["tab_id"], "unavailable");
    assert_eq!(histories[0]["transcript"]["status"], "unavailable");
    assert_eq!(histories[0]["transcript"]["backing_kind"], "chat_backend");
    assert_eq!(histories[0]["transcript"]["provider"], "fixture-provider");
    assert_eq!(histories[0]["shape"], json!([]));
    assert_eq!(histories[1]["transcript"]["status"], "captured");
    assert_eq!(
        histories[1]["shape"],
        json!([{"kind":"assistant","group":0,"bytes":"private message".len()}])
    );
    assert_eq!(histories[2]["transcript"]["status"], "captured");
    assert_eq!(histories[2]["shape"], json!([]));
    assert_eq!(histories[3]["transcript"]["status"], "not_applicable");
    assert_eq!(histories[3]["transcript"]["backing_kind"], "pty");
    assert!(histories
        .as_array()
        .unwrap()
        .iter()
        .all(|history| history.get("messages").is_none()));
    assert_eq!(measurements.len(), 4);
    assert_eq!(measurements[1]["history_items"], 1);
    assert_eq!(
        measurements[1]["history_bytes"],
        serde_json::to_vec(&[ChatMsg {
            id: "message-readable".into(),
            kind: "assistant".into(),
            content: "private message".into(),
            tool_flow_id: Some("turn-readable".into()),
            ..Default::default()
        }])
        .unwrap()
        .len()
    );
    assert!(!histories.to_string().contains("message-readable"));
    assert!(!histories.to_string().contains("turn-readable"));
    assert!(!safe.to_string().contains("private"));
    assert!(!histories.to_string().contains("private"));
}

#[test]
fn legacy_bound_plugin_history_exports_only_shape_and_refuses_unproven_sources() {
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
        session::store::SessionStore,
    };
    use std::{collections::HashMap, fs};

    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let mut document = fixture_document();
    let leaf_path = "/workspaces/0/tabs/0/split_tree";
    let raw = &mut document["snapshot"];
    raw["version"] = json!("1.24.4");
    let leaf = raw.pointer_mut(leaf_path).unwrap();
    leaf["chatbackend_plugin_id"] = json!("fixture-provider");
    leaf["chatbackend_session_id"] = json!("history-session");
    let owners = HashMap::from([(
        ("fixture-provider".to_owned(), "history-session".to_owned()),
        1,
    )]);
    let session_dir = fixture.service.data_dir().join("sessions");
    fs::create_dir_all(session_dir.join("backups")).unwrap();
    let store = SessionStore::for_test_dir(session_dir.clone());
    let capture = |raw: &serde_json::Value| {
        fs::write(
            session_dir.join("backups/1.json"),
            serde_json::to_vec(raw).unwrap(),
        )
        .unwrap();
        let snapshot = store.load_backup("1").unwrap();
        capture_snapshot(&snapshot, |node| {
            super::capture_leaf(&fixture.service, node, &owners)
        })
        .unwrap()
    };
    let dir = fixture
        .service
        .data_dir()
        .join("chatbackend-sessions/fixture-provider");
    fs::create_dir_all(&dir).unwrap();
    let log = dir.join("history-session.jsonl");
    fs::write(dir.join("foreign-session.jsonl"), "{\"_meta\":{}}\n").unwrap();
    let (_, history, _) = capture(raw);
    assert_eq!(history[0]["transcript"]["failure_code"], "missing");

    let original = "{\"_meta\":{\"preset\":\"private configuration\"}}\n";
    fs::write(&log, original).unwrap();
    let (_, history, measurements) = capture(raw);
    assert_eq!(history[0]["shape"], json!([]));
    assert_eq!(history[0]["transcript"]["status"], "captured");
    assert_eq!(measurements[0]["history_bytes"], 2);

    let mut rows = [
        ChatMsg {
            id: "private-message-a".into(),
            kind: "user".into(),
            content: "réponse".into(),
            tool_flow_id: Some("private-flow".into()),
            ..Default::default()
        },
        ChatMsg {
            id: "private-message-b".into(),
            kind: "assistant".into(),
            content: "私".into(),
            tool_flow_id: Some("private-flow".into()),
            ..Default::default()
        },
    ];
    let first = serde_json::to_string(&rows[0]).unwrap() + "\n";
    let second = serde_json::to_string(&rows[1]).unwrap() + "\n";
    rows[1].content = "私話".into();
    let version = |base| {
        json!({"_version":{"id":rows[1].id, "base":base,
        "edits":[{"op":"set", "path":["content"], "value":rows[1].content}]}})
    };
    let base = original.len() + first.len();
    let bytes = format!("{original}{first}{second}{}\n", version(base));
    fs::write(&log, &bytes).unwrap();
    let (desk, history, measurements) = capture(raw);
    assert_eq!(
        history[0]["transcript"],
        json!({"status":"captured", "backing_kind":"chat_backend",
        "provider":"fixture-provider", "reason":null, "source":"host_chatbackend_log",
        "session_id":"history-session"})
    );
    assert_eq!(
        history[0]["shape"],
        json!([{"kind":"user","group":0,"bytes":8},
        {"kind":"assistant","group":0,"bytes":6}])
    );
    assert_eq!(measurements[0]["history_items"], 2);
    assert_eq!(measurements[0]["history_pages"], 1);
    assert_eq!(measurements[0]["normalized_turn_groups"], 1);
    assert_eq!(
        measurements[0]["history_bytes"],
        serde_json::to_vec(&rows.clone().map(ChatMsg::with_segments))
            .unwrap()
            .len()
    );
    let sanitized = json!([desk, history, measurements]).to_string();
    assert!(!sanitized.contains("private") && !sanitized.contains("réponse"));
    assert_eq!(fs::read_to_string(&log).unwrap(), bytes);

    let owner = fixture.service.data_dir().join("transcripts/fixture-owner");
    let reservations = owner.join("concierge_epochs");
    fs::create_dir_all(&reservations).unwrap();
    let reserved = reservations
        .join("session-0c25af3b5945d63897b2ad962b67fd2b7322ee7a0819f95a5e687afdaaea9883.json");
    fs::write(&reserved, "\"fixture-epoch\"").unwrap();
    let (_, history, _) = capture(raw);
    assert_eq!(history[0]["transcript"]["failure_code"], "invalid_binding");
    assert!(!owner.join("writer.lock").exists());
    fs::remove_file(reserved).unwrap();

    fs::write(&log, format!("{bytes}{{")).unwrap();
    let (_, history, _) = capture(raw);
    assert_eq!(history[0]["transcript"]["status"], "unavailable");
    assert_eq!(history[0]["transcript"]["failure_code"], "incomplete");
    fs::write(&log, format!("{bytes}{{}}\n")).unwrap();
    let (_, history, _) = capture(raw);
    assert_eq!(history[0]["transcript"]["failure_code"], "unreadable");
    fs::write(
        &log,
        format!("{original}{first}{second}{}\n", version(base + 1)),
    )
    .unwrap();
    let (_, history, _) = capture(raw);
    assert_eq!(history[0]["transcript"]["failure_code"], "unreadable");
    raw.pointer_mut(leaf_path).unwrap()["chatbackend_session_id"] = json!("foreign-session");
    let (_, history, _) = capture(raw);
    assert_eq!(history[0]["transcript"]["failure_code"], "invalid_binding");
    assert_eq!(history[0]["shape"], json!([]));
}

#[test]
fn legacy_bound_plugin_export_captures_a_complete_28_mib_log_beyond_the_display_window() {
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    use std::{
        collections::HashMap,
        fs,
        io::{BufWriter, Seek, Write},
    };

    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let mut document = fixture_document();
    let raw = &mut document["snapshot"];
    raw["version"] = json!("1.24.4");
    let leaf = raw.pointer_mut("/workspaces/0/tabs/0/split_tree").unwrap();
    leaf["chatbackend_plugin_id"] = json!("fixture-provider");
    leaf["chatbackend_session_id"] = json!("history-session");
    let snapshot: SessionSnapshot = serde_json::from_value(raw.clone()).unwrap();
    let owners = HashMap::from([(
        ("fixture-provider".to_owned(), "history-session".to_owned()),
        1,
    )]);
    let dir = fixture
        .service
        .data_dir()
        .join("chatbackend-sessions/fixture-provider");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("history-session.jsonl");
    let mut log = BufWriter::new(fs::File::create(&path).unwrap());
    writeln!(
        log,
        "{}",
        json!({"_meta":{"preset":"private synthetic source"}})
    )
    .unwrap();
    writeln!(
        log,
        "{}",
        json!({"id":"retired","type":"system","content":"private retired row"})
    )
    .unwrap();
    let first_offset = log.stream_position().unwrap();
    let mut expected = Vec::new();
    let rows = 160;
    let mut normalized_bytes = rows + 1;
    for i in 0..rows {
        let row = ChatMsg {
            id: format!("synthetic-{i}"),
            kind: "assistant".into(),
            content: "q".repeat(184 * 1024 + i),
            seq: i as i64 + 1,
            ..Default::default()
        };
        let encoded = serde_json::to_vec(&row).unwrap();
        log.write_all(&encoded).unwrap();
        writeln!(log).unwrap();
        normalized_bytes += encoded.len();
        expected.push(json!({"kind":"assistant","group":0,"bytes":row.content.len()}));
    }
    writeln!(
        log,
        "{}",
        json!({"_version":{"id":"synthetic-0", "base":first_offset,
        "edits":[{"op":"splice", "path":["content"], "start":0, "end":12, "insert":"é"}]}})
    )
    .unwrap();
    writeln!(log, "{}", json!({"_removed":"retired"})).unwrap();
    log.flush().unwrap();
    drop(log);
    expected[0]["bytes"] = json!(184 * 1024 - 10);
    assert!(fs::metadata(&path).unwrap().len() >= 28 * 1024 * 1024);
    let capture = || {
        capture_snapshot(&snapshot, |node| {
            super::capture_leaf(&fixture.service, node, &owners)
        })
        .unwrap()
    };
    let (_, history, measured) = capture();
    assert_eq!(history[0]["shape"], json!(expected));
    assert_eq!(history[0]["transcript"]["session_id"], "history-session");
    assert_eq!(measured[0]["history_items"], 160);
    assert_eq!(measured[0]["history_pages"], 2);
    assert_eq!(measured[0]["normalized_turn_groups"], 1);
    assert_eq!(measured[0]["history_bytes"], normalized_bytes - 10);
    assert!(history.to_string().len() < 16 * 1024);
    fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"{")
        .unwrap();
    let (_, history, _) = capture();
    assert_eq!(history[0]["transcript"]["failure_code"], "incomplete");
    assert_eq!(history[0]["shape"], json!([]));
}

#[test]
fn history_shape_keeps_restore_thresholds_at_a_size_independent_of_history_bytes() {
    use codeterm_types::agent::chat_types::ChatAttachment;
    let snapshot: SessionSnapshot = serde_json::from_value(json!({
        "version":"1","timestamp":1,"active_workspace_id":"workspace",
        "workspaces":[{"id":"workspace","name":"desk","active_tab_id":"long",
            "tabs":[{"id":"long","title":"long","split_tree":{"type":"Leaf","tab_id":"long",
                "cwd":"/private/project","agent_type":"opaque-agent","agent_session_id":"thread-long",
                "agent_identity":{"agent_runtime_config":{"systemPrompt":"p".repeat(70 * 1024)}}}}]}]
    }))
    .unwrap();
    let text = "private ".repeat(8 * 1024);
    let messages: Vec<ChatMsg> = (0..320)
        .map(|index| ChatMsg {
            id: format!("private-{index}"),
            kind: if index % 2 == 0 {
                "assistant"
            } else {
                "tool_call"
            }
            .into(),
            content: text.clone(),
            tool_flow_id: (index % 2 == 1).then(|| format!("private-flow-{}", index % 6)),
            tool_result: (index % 2 == 1).then(|| "private".into()),
            attachments: (index == 319).then(|| {
                vec![ChatAttachment {
                    id: "private-image".into(),
                    mime_type: "image/png".into(),
                    data: Some("i".repeat(16384)),
                    ..Default::default()
                }]
            }),
            ..Default::default()
        })
        .collect();
    let (safe, histories, measurements) =
        capture_snapshot(&snapshot, |_| Ok(messages.clone().into())).unwrap();
    let measure = &measurements[0];
    assert!(measure["leaf_bytes"].as_u64().unwrap() > 64 * 1024);
    assert_eq!(
        measure["leaf_bytes"],
        serde_json::to_vec(&safe["workspaces"][0]["tabs"][0]["split_tree"])
            .unwrap()
            .len()
    );
    assert_eq!(measure["history_items"], 320);
    assert_eq!(measure["history_pages"], 4);
    assert_eq!(measure["normalized_turn_groups"], 4);
    assert_eq!(measure["image_items"], 1);
    assert_eq!(measure["image_bytes"], 16384);
    let history_bytes = measure["history_bytes"].as_u64().unwrap();
    assert!(history_bytes > 16 * 1024 * 1024);
    let shape = histories[0]["shape"].as_array().unwrap();
    assert_eq!(shape.len(), 320);
    assert_eq!(
        shape[1],
        json!({"kind":"tool_call","group":1,"bytes":text.len(),"result_bytes":7})
    );
    assert_eq!(shape[319]["image_bytes"], json!([16384]));
    let first_page: u64 = shape[..100]
        .iter()
        .map(|row| row["bytes"].as_u64().unwrap())
        .sum();
    assert!(first_page > 256 * 1024);
    let exported = serde_json::to_vec(&histories).unwrap().len();
    assert!(exported < 64 * 1024, "shape export is {exported} bytes");
    assert!(!histories.to_string().contains("private"));
}

#[test]
fn fixture_import_cannot_reach_production_or_ordinary_dev() {
    assert!(!import_target_allowed(
        false,
        7686,
        "-upgrade-restore-fixture"
    ));
    assert!(!import_target_allowed(
        true,
        7685,
        "-upgrade-restore-fixture"
    ));
    assert!(!import_target_allowed(true, 7686, ""));
    assert!(!import_target_allowed(true, 7686, "-another-team"));
    assert!(import_target_allowed(
        true,
        17686,
        "-upgrade-restore-fixture"
    ));
}

#[test]
fn exported_plans_streams_every_plan_without_filling_the_cache() {
    use codeterm_service_core::service::plan::load_audit::{execution_plan, seed, start};
    let dir = tempfile::tempdir().unwrap();
    let store = codeterm_service_core::service::plan::PlanStore::new_for_test(dir.path());
    let first = seed(&store, execution_plan(dir.path(), "first", "owner", vec![]));
    let second = seed(
        &store,
        execution_plan(dir.path(), "second", "owner", vec![]),
    );
    start(&store);

    let exported = super::exported_plans(&store).unwrap();
    let mut ids: Vec<String> = exported
        .as_array()
        .unwrap()
        .iter()
        .map(|plan| plan["id"].as_str().unwrap().to_string())
        .collect();
    ids.sort();
    let mut expected = vec![first, second];
    expected.sort();
    assert_eq!(ids, expected);
    assert!(store.plan_loads_for_test().is_empty());
}

#[test]
fn exported_plans_with_tasks_attempts_and_agent_states_deserialize_for_import() {
    use codeterm_service_core::service::plan::load_audit::{attempt, execution_plan, start, task};
    use codeterm_types::plan::{CuratorAgentState, Plan, TaskStatus};

    let dir = tempfile::tempdir().unwrap();
    let store = codeterm_service_core::service::plan::PlanStore::new_for_test(dir.path());
    let mut worker = task("task-bound", TaskStatus::InProgress, Some("worker-tab"));
    worker.name = "private task".into();
    worker.execution_attempts = vec![attempt("attempt-bound", "worker-tab")];
    let mut plan = execution_plan(dir.path(), "private plan", "owner-tab", vec![worker]);
    for name in ["private-agent-a", "private-agent-b"] {
        plan.control_loop.agent_states.insert(
            name.into(),
            CuratorAgentState {
                state: "private state".into(),
                since: 12345,
            },
        );
    }
    plan.control_loop
        .task_states
        .insert("private-task".into(), "private status".into());
    plan.elements = serde_json::from_value(json!([{
        "id":"element-bound", "kind":"private kind",
        "content":{"state":"private content", "since":98765}
    }]))
    .unwrap();
    store.save(&mut plan, 1).unwrap();
    start(&store);

    let exported = super::exported_plans(&store).unwrap();
    let restored: Vec<Plan> = serde_json::from_value(exported.clone()).unwrap();
    assert_eq!(restored.len(), 1);
    let restored = &restored[0];
    assert_eq!(restored.id, plan.id);
    assert_eq!(restored.tasks[0].id, "task-bound");
    assert_eq!(restored.tasks[0].execution_attempts[0].id, "attempt-bound");
    assert_eq!(restored.control_loop.agent_states.len(), 2);
    for (key, state) in &restored.control_loop.agent_states {
        assert!(!key.contains("private"));
        assert_eq!(state.state, super::sanitize::filler("private state"));
        assert_eq!(state.since, 12345);
    }
    assert!(!exported.to_string().contains("private"));
    assert!(!exported.to_string().contains("98765"));
    assert_eq!(
        serde_json::to_vec(&exported[0]).unwrap().len(),
        serde_json::to_vec(&plan).unwrap().len()
    );
    let mut document = fixture_document();
    document["plans"] = exported;
    let (_, imported) = super::fixture_document(&document).unwrap();
    assert_eq!(serde_json::to_value(imported).unwrap(), document["plans"]);
    assert!(store.plan_loads_for_test().is_empty());
}
