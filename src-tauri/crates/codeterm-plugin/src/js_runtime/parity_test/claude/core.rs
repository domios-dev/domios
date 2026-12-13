//! Claude parity: detection, metadata, slash commands, launch, resume,
//! session-jsonl path resolution, and settings-json integration hooks.

use super::*;

fn integration_options() -> crate::provider::IntegrationInstallOptions {
    crate::provider::IntegrationInstallOptions {
        consent: true,
        repair: false,
    }
}

#[test]
fn detect_from_title_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let cases = [
        ("Claude Code", true),
        ("claude", true),
        ("✳ Claude Code", true),
        ("⠐ General coding session", true),
        ("◑ General coding session", true),
        ("◔ Not a spinner", false),
        ("Aider", false),
        ("PS C:\\>", false),
    ];
    for (input, expected) in cases {
        assert_eq!(n.detect_from_title(input), expected, "native: {input}");
        assert_eq!(j.detect_from_title(input), expected, "js: {input}");
    }
}

#[test]
fn detect_from_output_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let cases = [
        ("Do you want to proceed?", true),
        ("Cogitated for 3s", true),
        ("Brewed for 12s", true),
        ("Reasoned for 5s · $0.02 spent", true),
        ("random text", false),
        ("$ ls -la", false),
    ];
    for (input, expected) in cases {
        assert_eq!(n.detect_from_output(input), expected, "native: {input}");
        assert_eq!(j.detect_from_output(input), expected, "js: {input}");
    }
}

#[test]
fn screen_has_tui_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    for s in [
        "? for shortcuts here",
        "ctrl+l help",
        "esc to interrupt",
        "⏵⏵ auto mode on (shift+tab to cycle) · Bypass permissions mode was disabled by settings",
    ] {
        assert!(n.screen_has_tui(s), "native: {s}");
        assert!(j.screen_has_tui(s), "js: {s}");
    }
    for s in ["normal shell", "just a $ prompt"] {
        assert!(!n.screen_has_tui(s));
        assert!(!j.screen_has_tui(s));
    }
}

#[test]
fn is_output_noise_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let noisy = [
        "bypass permissions on",
        "shift+tab to cycle",
        "Update available! Run:",
        "esc to interrupt",
        "? for shortcuts",
        "─────────",
        "═════ ═════",
        "",
    ];
    for s in noisy {
        assert!(n.is_output_noise(s), "native should drop: {s:?}");
        assert!(j.is_output_noise(s), "js should drop: {s:?}");
    }
    for s in ["meaningful output", "$ pwd", "Reading file foo.rs"] {
        assert!(!n.is_output_noise(s), "native shouldn't drop: {s:?}");
        assert!(!j.is_output_noise(s), "js shouldn't drop: {s:?}");
    }
}

#[test]
fn extract_session_name_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let explicit = "  Session: vivid-bhabha-1234\n  cwd: /tmp\n";
    assert_eq!(
        n.extract_session_name(explicit).as_deref(),
        Some("vivid-bhabha-1234")
    );
    assert_eq!(
        j.extract_session_name(explicit).as_deref(),
        Some("vivid-bhabha-1234")
    );

    let bare = "Resuming previous session\n\n  brave-tiger-4242\n\nReady.";
    assert_eq!(
        n.extract_session_name(bare).as_deref(),
        Some("brave-tiger-4242")
    );
    assert_eq!(
        j.extract_session_name(bare).as_deref(),
        Some("brave-tiger-4242")
    );

    let prose = "we hit error-code-1234 while parsing — see error-code-5678";
    assert_eq!(n.extract_session_name(prose), None);
    assert_eq!(j.extract_session_name(prose), None);
}

#[test]
fn slash_commands_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    assert_eq!(n.compact_command(), j.compact_command());
    assert_eq!(n.exit_command(), j.exit_command());
    assert_eq!(n.model_switch(), j.model_switch());
    assert_eq!(n.auto_approve_flags(), j.auto_approve_flags());
}

#[test]
fn metadata_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    assert_eq!(n.id(), j.id());
    assert_eq!(n.display_name(), j.display_name());
    assert_eq!(n.binary_name(), j.binary_name());
    assert_eq!(n.cli_binary(), j.cli_binary());
    assert_eq!(n.has_hooks(), j.has_hooks());
    assert_eq!(n.supports_lazy_skills(), j.supports_lazy_skills());
    assert_eq!(n.status_bar_rows(), j.status_bar_rows());
}

#[test]
fn agent_state_status_reconciliation_capability_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    assert!(n.supports_agent_state_status_reconciliation());
    assert_eq!(
        n.supports_agent_state_status_reconciliation(),
        j.supports_agent_state_status_reconciliation()
    );
}

/// The JS path streams a session file to QuickJS in line-aligned chunks instead
/// of one whole-file read. A fixture larger than one chunk is the only shape
/// that exercises the seam, so parity is asserted there too — a chunk cut
/// mid-line would silently drop or duplicate messages on the JS side only.
#[test]
fn parse_session_messages_parity_across_chunk_boundary() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    // ~1 KiB per line × 6000 lines clears the 4 MiB per-call chunk budget.
    let filler = "y".repeat(1000);
    let mut jsonl = String::new();
    for i in 0..6000 {
        jsonl.push_str(&format!(
            "{{\"type\":\"user\",\"isMeta\":false,\"message\":{{\"role\":\"user\",\"content\":\"msg-{i}-{filler}\"}}}}\n"
        ));
    }
    assert!(jsonl.len() > 4 * 1024 * 1024, "fixture must span >1 chunk");

    let tmp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(tmp.path(), &jsonl).unwrap();

    let nm = n.parse_session_messages(tmp.path()).unwrap();
    let jm = j.parse_session_messages(tmp.path()).unwrap();
    let text = super::super::parsed_record_fixtures::text_sibling(&j);
    assert_eq!(
        serde_json::to_value(&jm).unwrap(),
        serde_json::to_value(text.parse_session_messages(tmp.path()).unwrap()).unwrap()
    );
    assert_eq!(nm.len(), 6000, "native must see every line");
    assert_eq!(jm.len(), nm.len(), "chunked JS read must not lose messages");
    for (i, (a, b)) in nm.iter().zip(jm.iter()).enumerate() {
        assert_eq!(a.text, b.text, "text @ {i}");
        assert_eq!(a.role, b.role, "role @ {i}");
    }
}

#[test]
fn parse_session_messages_parity_on_jsonl_fixture() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    // Realistic Claude JSONL snippet: assistant with array content, user with string content, plus a non-message line that must be dropped by both impls.
    let jsonl = "{\"type\":\"summary\",\"x\":1}\n\
            {\"type\":\"user\",\"isMeta\":false,\"message\":{\"role\":\"user\",\"content\":\"please refactor this\"},\"timestamp\":\"2026-05-01T10:00:00Z\"}\n\
            {\"type\":\"assistant\",\"isMeta\":false,\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Sure, I'll refactor it.\"},{\"type\":\"tool_use\",\"id\":\"x\"}]}}\n\
            {\"type\":\"user\",\"isMeta\":true,\"message\":{\"role\":\"user\",\"content\":\"<system reminder>\"}}\n";

    let tmp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(tmp.path(), jsonl).unwrap();

    let nm = n.parse_session_messages(tmp.path()).unwrap();
    let jm = j.parse_session_messages(tmp.path()).unwrap();
    let text = super::super::parsed_record_fixtures::text_sibling(&j);
    assert_eq!(
        serde_json::to_value(&jm).unwrap(),
        serde_json::to_value(text.parse_session_messages(tmp.path()).unwrap()).unwrap()
    );

    assert_eq!(nm.len(), jm.len(), "message count must match");
    for (i, (a, b)) in nm.iter().zip(jm.iter()).enumerate() {
        assert_eq!(a.role, b.role, "role @ {i}");
        assert_eq!(a.text, b.text, "text @ {i}");
        assert_eq!(a.is_meta, b.is_meta, "is_meta @ {i}");
        assert_eq!(a.ts, b.ts, "ts @ {i}");
    }
}

#[test]
fn resume_command_matches_native_provider() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    assert_eq!(
        super::context::settings_command(|| n
            .build_resume_command("abc-def-123-456", true)
            .unwrap()),
        super::context::settings_command(|| j
            .build_resume_command("abc-def-123-456", true)
            .unwrap())
    );
}

/// Native and JS must agree on the resume re-application capability. The
/// temp-file path differs per call, so parity is asserted on the declared
/// mechanism and on what the named file actually holds.
#[test]
fn resume_with_context_reapplies_the_prompt_on_both_paths() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let prompt = "## Composed identity\nparity-sentinel-91c3";
    let params = crate::provider::AgentResumeParams {
        cwd: None,
        context_files: None,
        tool_less_instructions_path: None,
        session_id: "abc-def-123-456".into(),
        skip_permissions: true,
        host_owned: Default::default(),
        agent_name: None,
        system_prompt: Some(prompt.into()),
        instance_id: None,
        args: vec!["--model".into(), "parity-model".into()],
    };

    for (label, command) in [
        (
            "native",
            n.build_resume_command_with_context(&params).unwrap(),
        ),
        ("js", j.build_resume_command_with_context(&params).unwrap()),
    ] {
        assert_eq!(command.matches("--resume").count(), 1, "{label}");
        assert_eq!(
            command.matches("--append-system-prompt-file").count(),
            1,
            "{label}"
        );
        assert!(command.contains("--model parity-model"), "{label}");
        assert!(
            !command.contains(prompt),
            "{label} must not inline the prompt"
        );
        let path = command
            .rsplit_once("--append-system-prompt-file ")
            .expect("declared flag carries a path")
            .1
            .trim()
            .trim_matches(['\'', '"']);
        let delivered = std::fs::read_to_string(path).expect("prompt file");
        assert!(delivered.trim_start_matches('\u{feff}').starts_with(prompt));
        let rule = crate::agent_claude::launch_prompt_rule().unwrap();
        assert_eq!(delivered.matches(rule.as_str()).count(), 1, "{label}");
        assert_eq!(delivered.matches(prompt).count(), 1, "{label}");
    }
}

#[test]
fn integration_install_creates_all_four_hooks_with_markers() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let provider = claude_in_temp(
        &dir.path().join("rule.md"),
        &dir.path().join("settings.json"),
    );

    // Before install: settings_exists=false.
    let pre = provider.check_integration();
    assert_eq!(pre["settings_exists"], false);
    assert_eq!(pre["hooks_installed"], false);
    assert_eq!(pre["integration_owned"], false);

    // Install.
    provider
        .install_integration(7686, &integration_options())
        .expect("install ok");
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join("settings.json")).unwrap())
            .unwrap();
    for key in ["PermissionRequest", "Notification", "Stop", "SessionStart"] {
        let arr = json["hooks"][key].as_array().expect(key);
        assert!(
            arr.iter().any(|e| {
                e["hooks"].as_array().map_or(false, |inner| {
                    inner.iter().any(|h| h["_source"] == "codeterm-hook-v3")
                })
            }),
            "missing v2 hook in {key}"
        );
        // Every Claude process routes through the URL and token injected by
        // the CodeTerm instance that owns that exact Tab.
        let any_cmd = arr
            .iter()
            .flat_map(|e| e["hooks"].as_array().cloned().unwrap_or_default())
            .find_map(|h| h["command"].as_str().map(String::from))
            .unwrap();
        assert!(
            any_cmd.contains("CODETERM_API_URL")
                && any_cmd.contains("CODETERM_API_TOKEN")
                && !any_cmd.contains("CODETERM_API_PORT")
                && !any_cmd.contains("NUL"),
            "{key} cmd: {any_cmd}"
        );
    }

    // checkIntegration now reports installed.
    let post = provider.check_integration();
    let native = crate::agent_claude::provider::integration::check_integration_at(
        &dir.path().join("settings.json"),
    );
    let native_settings = dir.path().join("native-settings.json");
    crate::agent_claude::provider::integration::install_integration_at(
        &native_settings,
        &integration_options(),
    )
    .expect("native install ok");
    let native_json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&native_settings).unwrap()).unwrap();
    for key in ["PermissionRequest", "Notification", "Stop", "SessionStart"] {
        let native_command = native_json
            .pointer(&format!("/hooks/{key}/0/hooks/0/command"))
            .and_then(serde_json::Value::as_str)
            .expect("native command");
        let js_command = json
            .pointer(&format!("/hooks/{key}/0/hooks/0/command"))
            .and_then(serde_json::Value::as_str)
            .expect("JS command");
        assert_eq!(native_command, js_command, "{key} hook command parity");
    }
    assert_eq!(post["settings_exists"], true);
    assert_eq!(post["hooks_installed"], true);
    assert_eq!(post["integration_owned"], true);
    assert_eq!(native["integration_owned"], post["integration_owned"]);
    assert_eq!(
        native["hook_contract_current"],
        post["hook_contract_current"]
    );
    assert_eq!(post["notification_hook"], true);
    assert_eq!(post["stop_hook"], true);
    assert!(post.get("precompact_hook").is_none());
    assert_eq!(post["session_start_hook"], true);
}

#[test]
fn bash_guard_hook_commands_are_stale_on_both_runtimes() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let settings = dir.path().join("settings.json");
    let stale_command = r#"if [ -n "${CODETERM_API_URL:-}" ] && [ -n "${CODETERM_API_TOKEN:-}" ] && [ -n "${CODETERM_TAB_ID:-}" ]; then curl -s -o /dev/null -X POST "$CODETERM_API_URL/api/tabs/$CODETERM_TAB_ID/hook/session_start" -H 'Content-Type: application/json' -H "Authorization: Bearer $CODETERM_API_TOKEN" -H "X-CodeTerm-Hook: codeterm-hook-v3" -H "X-CodeTerm-Binding-Nonce: ${CODETERM_SESSION_BINDING_NONCE}" --data-binary @- || true; fi"#;
    let mut value = serde_json::json!({"hooks": {}});
    for event in ["PermissionRequest", "Notification", "Stop", "SessionStart"] {
        value["hooks"][event] = serde_json::json!([{
            "matcher": "",
            "hooks": [{
                "type": "command",
                "command": stale_command,
                "_source": "codeterm-hook-v3"
            }]
        }]);
    }
    std::fs::write(&settings, serde_json::to_vec(&value).unwrap()).unwrap();

    let js = claude_in_temp(&dir.path().join("rule.md"), &settings).check_integration();
    let native = crate::agent_claude::provider::integration::check_integration_at(&settings);
    assert_eq!(js["hook_contract_current"], false);
    assert_eq!(native["hook_contract_current"], false);
    assert_eq!(js["hooks_installed"], false);
    assert_eq!(native["hooks_installed"], false);
}

#[test]
fn integration_install_preserves_unrelated_settings_fields() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let settings = dir.path().join("settings.json");
    let original =
        r#"{"theme":"dark","permissions":{"allow":["Bash"]},"hooks":{"Notification":[]}}"#;
    std::fs::write(&settings, original).unwrap();
    let provider = claude_in_temp(&dir.path().join("rule.md"), &settings);
    provider
        .install_integration(7686, &integration_options())
        .unwrap();
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
    // Unrelated fields untouched.
    assert_eq!(json["theme"], "dark");
    assert_eq!(json["permissions"]["allow"][0], "Bash");
    assert_eq!(
        std::fs::read_to_string(settings.with_file_name("settings.json.codeterm-backup")).unwrap(),
        original
    );
    provider.restore_integration().unwrap();
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), original);
}

#[test]
fn integration_rejects_malformed_non_object_and_empty_json_without_side_effects() {
    if require_plugins().is_none() {
        return;
    }
    for (name, fixture) in [
        ("malformed", "{not-json"),
        ("array", "[]"),
        ("null", "null"),
        ("empty", ""),
    ] {
        let native_dir = tempfile::tempdir().unwrap();
        let native_settings = native_dir.path().join("settings.json");
        std::fs::write(&native_settings, fixture).unwrap();
        let native_result = crate::agent_claude::provider::integration::install_integration_at(
            &native_settings,
            &integration_options(),
        );
        assert!(native_result.is_err(), "native accepted {name}");
        assert_eq!(std::fs::read_to_string(&native_settings).unwrap(), fixture);
        assert!(!native_dir
            .path()
            .join("settings.json.codeterm-backup")
            .exists());

        let js_dir = tempfile::tempdir().unwrap();
        let js_settings = js_dir.path().join("settings.json");
        std::fs::write(&js_settings, fixture).unwrap();
        let js = claude_in_temp(&js_dir.path().join("rule.md"), &js_settings);
        let js_result = js.install_integration(7686, &integration_options());
        assert!(js_result.is_err(), "JS accepted {name}");
        assert_eq!(std::fs::read_to_string(&js_settings).unwrap(), fixture);
        assert!(!js_dir.path().join("settings.json.codeterm-backup").exists());
    }
}

#[test]
fn integration_uninstall_rejects_invalid_json_shapes_without_side_effects() {
    if require_plugins().is_none() {
        return;
    }
    for (name, fixture) in [
        ("malformed", "{not-json"),
        ("non-object", "[]"),
        ("malformed hook array", r#"{"hooks":{"Stop":{}}}"#),
    ] {
        for use_js in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let settings = dir.path().join("settings.json");
            std::fs::write(&settings, fixture).unwrap();
            let result = if use_js {
                claude_in_temp(&dir.path().join("rule.md"), &settings).uninstall_integration()
            } else {
                crate::agent_claude::provider::integration::uninstall_integration_at(&settings)
            };
            assert!(
                result.is_err(),
                "{} accepted {name}",
                if use_js { "JS" } else { "native" }
            );
            assert_eq!(std::fs::read_to_string(&settings).unwrap(), fixture);
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }
}

#[test]
fn integration_backup_and_restore_preserve_exact_bytes_in_native_and_js() {
    if require_plugins().is_none() {
        return;
    }
    let original = "{\n  \"foreign\": true,\n  \"hooks\": {}\n}\n";
    for use_js in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let settings = dir.path().join("settings.json");
        std::fs::write(&settings, original).unwrap();
        if use_js {
            let provider = claude_in_temp(&dir.path().join("rule.md"), &settings);
            provider
                .install_integration(7686, &integration_options())
                .unwrap();
            provider.restore_integration().unwrap();
        } else {
            crate::agent_claude::provider::integration::install_integration_at(
                &settings,
                &integration_options(),
            )
            .unwrap();
            crate::agent_claude::provider::integration::restore_integration_at(&settings).unwrap();
        }
        assert_eq!(std::fs::read_to_string(&settings).unwrap(), original);
    }
}

#[test]
fn hook_contract_repair_ownership_covers_all_historical_generations() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let settings = dir.path().join("settings.json");
    // A user hook must survive while every historical CodeTerm generation is replaced.
    std::fs::write(
            &settings,
            r#"{
                "hooks":{
                    "Notification":[
                        {"matcher":"perm","hooks":[{"type":"command","command":"my-user-script","timeout":1}]},
                        {"matcher":"perm","hooks":[{"type":"command","command":"curl -s -X POST http://localhost:${CODETERM_API_PORT:-7685}/api/panes/$CODETERM_PANE_ID/hook/stop -H 'Content-Type: application/json' -d '{}' > /dev/null 2>&1 || true"}]},
                        {"matcher":"perm","hooks":[{"type":"command","command":"curl http://localhost:7686/api/tabs/$X/hook/permission","_source":"codeterm"}]},
                        {"matcher":"perm","hooks":[{"type":"command","command":"curl http://localhost:7686/api/tabs/$X/hook/permission","_source":"codeterm-hook-v2"}]}
                    ]
                }
            }"#,
        )
        .unwrap();
    let provider = claude_in_temp(&dir.path().join("rule.md"), &settings);
    provider
        .install_integration(7686, &integration_options())
        .unwrap();
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
    let arr = json["hooks"]["Notification"].as_array().unwrap();
    // Only the user hook and the current generation survive.
    assert_eq!(arr.len(), 2);
    assert!(
        arr.iter().any(|e| {
            e["hooks"][0]["command"]
                .as_str()
                .map_or(false, |s| s.contains("my-user-script"))
        }),
        "user hook must survive"
    );
    assert!(
        arr.iter().all(|e| {
            e["hooks"][0]["_source"]
                .as_str()
                .map_or(true, |s| s != "codeterm")
        }),
        "pre-marker stale entry must be dropped"
    );
    assert!(arr
        .iter()
        .any(|e| { e["hooks"][0]["_source"] == "codeterm-hook-v3" }));
}

#[test]
fn integration_uninstall_removes_every_codeterm_hook() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let provider = claude_in_temp(
        &dir.path().join("rule.md"),
        &dir.path().join("settings.json"),
    );
    provider
        .install_integration(7686, &integration_options())
        .unwrap();
    provider.uninstall_integration().unwrap();
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join("settings.json")).unwrap())
            .unwrap();
    let n = json["hooks"]["Notification"].as_array().unwrap();
    let s = json["hooks"]["Stop"].as_array().unwrap();
    let ss = json["hooks"]["SessionStart"].as_array().unwrap();
    assert!(n
        .iter()
        .all(|e| e["hooks"][0]["_source"] != "codeterm-hook-v3"));
    assert!(s
        .iter()
        .all(|e| e["hooks"][0]["_source"] != "codeterm-hook-v3"));
    assert!(json["hooks"]["PreCompact"].is_null());
    assert!(ss
        .iter()
        .all(|e| e["hooks"][0]["_source"] != "codeterm-hook-v3"));
}

#[test]
fn integration_ensure_on_startup_performs_no_write_before_consent() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let provider = claude_in_temp(
        &dir.path().join("rule.md"),
        &dir.path().join("settings.json"),
    );
    provider.ensure_integration_on_startup(7686);
    assert!(!dir.path().join("settings.json").exists());
}

#[test]
fn precompact_memory_export_is_not_installed() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let provider = claude_in_temp(&dir.path().join("rule.md"), &path);
    provider
        .install_integration(7686, &integration_options())
        .unwrap();
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert!(json["hooks"]["PreCompact"]
        .as_array()
        .map_or(true, |hooks| hooks.is_empty()));
}

#[test]
fn integration_install_is_identical_across_codeterm_instances() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let provider = claude_in_temp(&dir.path().join("rule.md"), &path);

    provider
        .install_integration(7685, &integration_options())
        .unwrap();
    let prod = std::fs::read_to_string(&path).unwrap();
    provider
        .install_integration(7686, &integration_options())
        .unwrap();
    let dev = std::fs::read_to_string(&path).unwrap();

    assert_eq!(prod, dev);
    assert!(dev.contains("CODETERM_API_URL"));
    assert!(dev.contains("CODETERM_API_TOKEN"));
    assert!(!dev.contains("CODETERM_API_PORT"));
    assert!(!dev.contains("> NUL"));
}

#[test]
fn bridge_rule_install_via_host_writes_file() {
    require_plugins().expect("bundled provider plugin is available");
    let (_, bundled) = pair();
    assert_eq!(
        bundled.manifest().rule.as_ref().unwrap().path,
        "~/.claude/rules/codeterm.md"
    );
    let native_dir = tempfile::tempdir().unwrap();
    let js_dir = tempfile::tempdir().unwrap();
    let native_rules = native_dir.path().join("rules");
    let rule_path = js_dir.path().join("rules").join("codeterm.md");
    let provider = claude_in_temp(&rule_path, &js_dir.path().join("settings.json"));
    let payload = "PROTOCOL PAYLOAD v1";

    install_native_rule(&native_rules, payload).expect("native install ok");
    provider
        .install_bridge_rule(payload)
        .expect("JS install ok");
    let native_written = std::fs::read_to_string(native_rules.join("codeterm.md"))
        .expect("native rule written at new path");
    let written = std::fs::read_to_string(&rule_path).expect("JS rule written at new path");
    assert_eq!(written, payload);
    let channel = if cfg!(debug_assertions) {
        "dev"
    } else {
        "prod"
    };
    assert_eq!(
        native_written,
        format!("{written}\n\n<!-- codeterm-owner -->\n<!-- codeterm-channel: {channel} -->\n")
    );
    assert!(!native_rules.join("domios.md").exists());
    assert!(!rule_path.parent().unwrap().join("domios.md").exists());

    provider.uninstall_bridge_rule().expect("uninstall ok");
    assert!(!rule_path.exists(), "uninstall removes the new file");
}

#[test]
fn launch_command_no_task_matches_native_shape() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let params = AgentLaunchParams {
        skip_permissions: true,
        ..Default::default()
    };
    let nat = super::context::settings_command(|| n.build_launch_command(&params));
    let js = super::context::settings_command(|| j.build_launch_command(&params));
    assert_eq!(nat, js, "native vs js launch and settings mismatch");
}

#[test]
fn launch_command_with_task_matches_native_shape() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let params = AgentLaunchParams {
        task: Some("line one\n<location>/repo</location>\n'quotes' \"double\" $HOME `whoami` --flag\nюникод".into()),
        skip_permissions: true,
        ..Default::default()
    };
    let nat = n.build_launch_command(&params);
    let js = j.build_launch_command(&params);
    for cmd in [&nat, &js] {
        // Interactive launch only: no -p/stream-json, task delivered as a positional after `--`.
        assert!(!cmd.contains(" -p"), "no headless -p: {cmd}");
        assert!(!cmd.contains("--output-format"), "no stream-json: {cmd}");
        assert!(cmd.contains(" -- "), "task after separator: {cmd}");
        assert!(cmd.contains(".ct-task-"));
        assert!(cmd.contains("--append-system-prompt-file"));
        assert!(!cmd.contains("$(cat "));
        assert!(!cmd.contains("<location>") && !cmd.contains("whoami") && !cmd.contains("юникод"));
        assert!(cmd.contains("--dangerously-skip-permissions"));
    }
}

#[test]
fn launch_command_session_id_injected_in_both() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    // Interactive launch always injects --session-id, with or without a task (the old -p path that dropped it is gone).
    for params in [
        AgentLaunchParams {
            session_id: Some("my-uuid".into()),
            skip_permissions: true,
            ..Default::default()
        },
        AgentLaunchParams {
            task: Some("x".into()),
            session_id: Some("my-uuid".into()),
            skip_permissions: true,
            ..Default::default()
        },
    ] {
        for cmd in [
            n.build_launch_command(&params),
            j.build_launch_command(&params),
        ] {
            assert!(cmd.contains("--session-id"), "must inject: {cmd}");
            assert!(cmd.contains("my-uuid"));
        }
    }
}

#[test]
fn session_jsonl_path_resolves_via_plugin() {
    if require_plugins().is_none() {
        return;
    }
    let j = load_js("claude");
    let p = j.session_jsonl_path("/Users/foo/work/proj", "sess-abc-123");
    assert!(p.is_some(), "should return Some(path)");
    let p = p.unwrap();
    let s = p.to_string_lossy();
    assert!(s.contains("sess-abc-123.jsonl"), "missing session id: {s}");
    // Dash-encoded cwd — non-alphanumerics become '-'
    assert!(
        s.contains("-Users-foo-work-proj"),
        "dash-encoded cwd missing: {s}"
    );
    assert!(
        s.contains(".claude") && s.contains("projects"),
        "must hit ~/.claude/projects: {s}"
    );
}

#[test]
fn session_jsonl_path_returns_none_for_empty_sid() {
    if require_plugins().is_none() {
        return;
    }
    let j = load_js("claude");
    assert!(
        j.session_jsonl_path("/proj", "").is_none(),
        "empty session id must return None"
    );
}

#[test]
fn usage_parser_waits_for_complete_reset_blocks_in_both_implementations() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let native_parser = native.usage_parser().expect("native Claude usage parser");
    let js_parser = js.usage_parser().expect("JS Claude usage parser");
    let incomplete = "Current session 100% usedResets 8:10p (Europe/Kiev)\n\
                      Current week (all models) 55% usedResets Jul 19, 8pm (Europe/Kiev)";
    assert!(native_parser.parse(incomplete).is_err());
    assert!(js_parser.parse(incomplete).is_err());

    let complete = "Current session 100% usedResets 8:10pm (Europe/Kiev)\n\
                    Current week (all models) 55% usedResets Jul 19, 8pm (Europe/Kiev)";
    for snapshot in [
        native_parser
            .parse(complete)
            .expect("native complete frame"),
        js_parser.parse(complete).expect("JS complete frame"),
    ] {
        assert_eq!(snapshot.session_pct, Some(100.0));
        assert_eq!(snapshot.weekly_pct, Some(55.0));
        assert!(snapshot.session_resets_at_ms.is_some());
        assert!(snapshot.weekly_resets_at_ms.is_some());
    }
}

#[test]
fn provider_allowance_capability_matches_native_and_js() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    assert_eq!(
        native.provider_allowance_capability(),
        js.provider_allowance_capability()
    );
}

/// #163: the tailer reads `session_jsonl_path`, so it must resolve to the
/// canonical project dir the agent actually writes to. Claude canonicalizes
/// the cwd (symlinks resolved) before encoding; if the host hands the JS
/// drop-in a raw symlinked cwd, the tailer watches a dir that never appears
/// (e.g. `/tmp` vs `/private/tmp` on macOS) and chat never streams live.
#[cfg(unix)]
#[test]
fn session_jsonl_path_canonicalizes_symlinked_cwd() {
    use std::os::unix::fs::symlink;
    if require_plugins().is_none() {
        return;
    }
    let base = std::env::temp_dir().join(format!("ct-w3-163-{}", std::process::id()));
    let real = base.join("real-target");
    let link = base.join("link-alias");
    std::fs::create_dir_all(&real).unwrap();
    let _ = std::fs::remove_file(&link);
    symlink(&real, &link).unwrap();

    let j = load_js("claude");
    let p = j
        .session_jsonl_path(link.to_str().unwrap(), "sess-xyz")
        .expect("should resolve a path");
    let s = p.to_string_lossy();
    // otherwise the tailer watches a directory claude never writes to.
    assert!(
        s.contains("real-target"),
        "path must encode the canonical symlink target: {s}"
    );
    assert!(
        !s.contains("link-alias"),
        "path must not encode the raw symlink alias: {s}"
    );

    std::fs::remove_dir_all(&base).ok();
}

#[test]
fn retired_precompact_export_cleanup_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let native_path = dir.path().join("native.json");
    let js_path = dir.path().join("settings.json");
    let foreign =
        serde_json::json!({"hooks":[{"type":"command","command":"foreign-fixture-command"}]});
    let owned = serde_json::json!({"hooks":[{"type":"command","command":"echo X-CodeTerm-Hook: codeterm-hook-v3"}]});
    let sibling = serde_json::json!({"matcher":"*","custom":"preserved","hooks":[owned["hooks"][0],foreign["hooks"][0]]});
    let retained =
        serde_json::json!({"matcher":"*","custom":"preserved","hooks":[foreign["hooks"][0]]});
    let input = serde_json::json!({"hooks":{"PreCompact":[owned,foreign.clone(),sibling]}});
    for path in [&native_path, &js_path] {
        std::fs::write(path, input.to_string()).unwrap();
    }
    let js = claude_in_temp(&dir.path().join("rule.md"), &js_path);
    let native_status =
        crate::agent_claude::provider::integration::check_integration_at(&native_path);
    let js_status = js.check_integration();
    assert_eq!(native_status["integration_owned"], true);
    assert_eq!(
        native_status["integration_owned"],
        js_status["integration_owned"]
    );
    assert_eq!(native_status["hook_contract_current"], false);
    assert_eq!(
        native_status["hook_contract_current"],
        js_status["hook_contract_current"]
    );
    crate::agent_claude::provider::integration::install_integration_at(
        &native_path,
        &integration_options(),
    )
    .unwrap();
    js.install_integration(7686, &integration_options())
        .unwrap();
    let native: serde_json::Value =
        serde_json::from_slice(&std::fs::read(native_path).unwrap()).unwrap();
    let installed: serde_json::Value =
        serde_json::from_slice(&std::fs::read(js_path).unwrap()).unwrap();
    assert_eq!(
        native["hooks"]["PreCompact"],
        installed["hooks"]["PreCompact"]
    );
    assert_eq!(
        installed["hooks"]["PreCompact"],
        serde_json::json!([foreign, retained])
    );
    for event in ["PermissionRequest", "Notification", "Stop", "SessionStart"] {
        assert_eq!(installed["hooks"][event].as_array().unwrap().len(), 1);
    }
    let native_stop = &native["hooks"]["Stop"][0]["hooks"][0]["command"];
    let js_stop = &installed["hooks"]["Stop"][0]["hooks"][0]["command"];
    assert_eq!(native_stop, js_stop);
    let command = js_stop.as_str().unwrap();
    assert!(command.contains("--data-binary \"@-\""));
    assert!(command.contains("CODETERM_SESSION_BINDING_NONCE"));
}

#[test]
fn prompt_answer_capability_native_js_parity() {
    let (native, js) = pair();
    assert!(!native.supports_prompt_answers());
    assert!(!js.supports_prompt_answers());
    assert!(!native.describe().supports_prompt_answers);
    assert!(!js.describe().supports_prompt_answers);
    assert!(!native.supports_structured_prompts());
    assert!(!js.supports_structured_prompts());
    assert!(load_js("codex").supports_prompt_answers());
}

#[test]
fn skill_mirror_dir_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let expected = native.skill_mirror_dir();
    assert!(expected.is_some());
    assert_eq!(js.skill_mirror_dir(), expected);
}

#[test]
fn agent_runtime_and_cli_login_capability_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let manifest_json =
        std::fs::read_to_string(plugin_fixture_root().join("plugin.json")).expect("plugin.json");
    let manifest = crate::js_runtime::PluginManifest::from_json_str(&manifest_json)
        .expect("valid provider manifest");
    let expected_runtime = manifest
        .capabilities
        .agent_runtime
        .expect("manifest agentRuntime");
    let expected_sdk = expected_runtime.sdk_runtime.expect("manifest sdkRuntime");
    let native_runtime = native.agent_runtime().expect("native agent_runtime");
    let js_runtime = js.agent_runtime().expect("js agent_runtime");
    assert_eq!(native_runtime, js_runtime);
    assert!(native_runtime.stored_history);
    assert!(js_runtime.stored_history);
    let sdk = native_runtime.sdk_runtime.expect("pinned sdk_runtime");
    assert_eq!(sdk, expected_sdk);
    assert!(sdk.sdk_package.starts_with("@anthropic-ai/"));
    assert_eq!(sdk.sdk_version, "0.3.321");
    assert_eq!(sdk.min_host_runtime_version, "18.14.0");
    assert_eq!(sdk.bundle_script, "sdk-host/index.mjs");
    assert!(sdk.native_local_owner_subscription);
    assert!(sdk.native_prompt_suggestions);
    assert!(sdk.prompt_cache_lifetime);
    assert!(sdk.live_mcp_controls);
    let required_cli = sdk
        .required_cli_binary
        .as_deref()
        .expect("required_cli_binary");
    assert_eq!(required_cli, native.id());
    assert_eq!(
        native_runtime.infrastructure_processes,
        expected_runtime.infrastructure_processes
    );
    assert_eq!(
        native_runtime.infrastructure_processes,
        vec![crate::agent_runtime::RuntimeInfrastructureProcess {
            executable: required_cli.into(),
            args_prefix: vec![
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
                "--input-format".into(),
                "stream-json".into(),
            ],
        }]
    );
    let control_methods = native_runtime
        .request_methods
        .get("control")
        .expect("control request methods");
    for method in [
        "session/mcpStatus",
        "session/mcpReconnect",
        "session/mcpToggle",
    ] {
        assert!(control_methods.iter().any(|entry| entry == method));
    }
    assert!(native_runtime
        .notification_methods
        .iter()
        .any(|method| method == "prompt/suggestion"));
    assert_eq!(native.cli_login(), js.cli_login());
    assert_eq!(
        native.cli_login().and_then(|c| c.logout_args),
        Some(vec!["auth".into(), "logout".into()])
    );
}

#[test]
fn runtime_stored_history_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let jsonl = concat!(
        "{\"type\":\"user\",\"sessionId\":\"sess-parity-1\",\"uuid\":\"u-1\",\"timestamp\":\"2026-05-01T10:00:00Z\",\"message\":{\"role\":\"user\",\"content\":\"Run checks\"}}\n",
        "{\"type\":\"assistant\",\"sessionId\":\"sess-parity-1\",\"uuid\":\"a-1\",\"timestamp\":\"2026-05-01T10:00:01Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"thinking\":\"Inspecting\"},{\"type\":\"tool_use\",\"id\":\"tu-1\",\"name\":\"Read\",\"input\":{\"file_path\":\"src/lib.rs\"}},{\"type\":\"tool_use\",\"id\":\"tu-agent\",\"name\":\"Agent\",\"input\":{\"description\":\"Subcheck\",\"model\":\"haiku\"}},{\"type\":\"text\",\"text\":\"Done.\"}]}}\n",
        "{\"type\":\"user\",\"sessionId\":\"sess-parity-1\",\"uuid\":\"u-res\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"tu-1\",\"content\":\"ok\",\"is_error\":false}]}}\n",
        "{\"type\":\"system\",\"subtype\":\"compact_boundary\",\"sessionId\":\"sess-parity-1\",\"uuid\":\"cmp-1\"}\n",
        "{\"type\":\"user\",\"isSidechain\":true,\"sessionId\":\"sess-parity-1\",\"uuid\":\"side-1\",\"message\":{\"role\":\"user\",\"content\":\"ignore\"}}\n"
    );
    let native_rows = native
        .runtime_stored_history("sess-parity-1", jsonl)
        .expect("native stored history");
    let js_rows = js
        .runtime_stored_history("sess-parity-1", jsonl)
        .expect("js stored history");
    assert_eq!(
        serde_json::to_value(&native_rows).unwrap(),
        serde_json::to_value(&js_rows).unwrap()
    );
    let ids: Vec<_> = native_rows.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "u-1",
            "a-1:thinking:0",
            "tu-1",
            "tu-agent",
            "a-1:text:3",
            "cmp-1"
        ]
    );
    assert!(native.runtime_stored_history("sess-other", jsonl).is_err());
    assert!(js.runtime_stored_history("sess-other", jsonl).is_err());
}

#[test]
fn runtime_stored_history_message_id_parity_matches_live_blocks() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let jsonl = concat!(
        "{\"type\":\"user\",\"sessionId\":\"sess-parity-2\",\"uuid\":\"u-1\",\"message\":{\"role\":\"user\",\"content\":\"Say Маяк47\"}}\n",
        "{\"type\":\"assistant\",\"sessionId\":\"sess-parity-2\",\"uuid\":\"a-1\",\"message\":{\"id\":\"msg-p1\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Маяк47\"}]}}\n",
        "{\"type\":\"assistant\",\"sessionId\":\"sess-parity-2\",\"uuid\":\"a-2a\",\"apiBlockIndex\":0,\"message\":{\"id\":\"msg-p2\",\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"thinking\":\"Мысль\"}]}}\n",
        "{\"type\":\"assistant\",\"sessionId\":\"sess-parity-2\",\"uuid\":\"a-2b\",\"apiBlockIndex\":1,\"message\":{\"id\":\"msg-p2\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Йоу. На связи! 🚀\"}]}}\n",
        "{\"type\":\"assistant\",\"sessionId\":\"sess-parity-2\",\"uuid\":\"a-3\",\"message\":{\"id\":\"msg-p3\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Маяк47\"}]}}\n"
    );
    let native_rows = native
        .runtime_stored_history("sess-parity-2", jsonl)
        .expect("native message-id stored history");
    let js_rows = js
        .runtime_stored_history("sess-parity-2", jsonl)
        .expect("js message-id stored history");
    assert_eq!(
        serde_json::to_value(&native_rows).unwrap(),
        serde_json::to_value(&js_rows).unwrap()
    );
    let ids: Vec<_> = native_rows.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "u-1",
            "msg-p1:text:0",
            "msg-p2:thinking:0",
            "msg-p2:text:1",
            "msg-p3:text:0"
        ]
    );
}
