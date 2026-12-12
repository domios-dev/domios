use super::{
    analyze_send_text_response, classify_tab_kind, decide_send_eligibility, find_target_record,
    guard_against_shell_mangle, key_action_bytes, pad_file_path, parse_actions_spec,
    parse_tab_targets, resolve_send_text_input, SendActionSpec, SendEligibility, SendTextOutcome,
    TabKind,
};

const AUTHORED_FRAGMENT: &str = "q`v $w \"x\" 'y'\nr8\n";
mod neighbor_refusal;

#[test]
fn ease_retained_send_refusal_prints_the_exact_inspection_command() {
    use clap::Parser;
    let parsed =
        crate::Cli::try_parse_from(["domios", "tab", "send-status", "retained-1"]).unwrap();
    assert!(matches!(parsed.command, crate::Commands::Tab {
        action: crate::TabAction::SendStatus { send_id }
    } if send_id == "retained-1"));
    let outcome = analyze_send_text_response(&serde_json::json!({
        "ok":true, "bytes_written":false, "send_id":"retained-1"
    }));
    let SendTextOutcome::Held { msg, .. } = outcome else {
        panic!("expected retained refusal")
    };
    assert!(msg.contains("domios tab send-status retained-1"));
}

#[test]
fn held_agent_send_exposes_cancellation_and_clap_accepts_its_opaque_id() {
    use clap::Parser;
    let id = "agent-pty:b3du:00000000-0000-4000-8000-000000000001";
    let parsed = crate::Cli::try_parse_from(["domios", "tab", "send-cancel", id]).unwrap();
    assert!(matches!(parsed.command, crate::Commands::Tab {
        action: crate::TabAction::SendCancel { send_id }
    } if send_id == id));
    let outcome = analyze_send_text_response(&serde_json::json!({
        "ok": true, "bytes_written": false, "send_id": id,
    }));
    let SendTextOutcome::Held { msg, .. } = outcome else {
        panic!("held send must not report written");
    };
    assert!(msg.contains(&format!("domios tab send-cancel {id}")));
}

#[test]
fn send_result_exposes_supplied_pad_file_path() {
    let token = "runtime/agent-pads/tab/inbox/123-token.md";
    let response = serde_json::json!({"ok": true, "delivery": "sent", "pad_file": token});
    assert_eq!(pad_file_path(&response), Some(token));
}

#[test]
fn send_after_adopt_delivers_prose_as_agent_not_shell() {
    let adopted = serde_json::json!({"id": "t1", "agent_type": "mock-pty", "backing_kind": "pty"});
    assert_eq!(classify_tab_kind(&adopted), TabKind::Agent);
    assert_eq!(
        decide_send_eligibility(TabKind::Agent, AUTHORED_FRAGMENT, false, false),
        SendEligibility::Allow
    );
    match decide_send_eligibility(TabKind::RawShell, AUTHORED_FRAGMENT, false, false) {
        SendEligibility::Refuse(msg) => assert!(msg.contains("--to-shell")),
        other => panic!("raw shell must still refuse prose, got {other:?}"),
    }
}

#[test]
fn classify_raw_shell_when_pty_without_agent() {
    let record = serde_json::json!({"id": "t1", "agent_type": null, "backing_kind": "pty"});
    assert_eq!(classify_tab_kind(&record), TabKind::RawShell);
    let empty = serde_json::json!({"id": "t1", "agent_type": "", "backing_kind": "pty"});
    assert_eq!(classify_tab_kind(&empty), TabKind::RawShell);
}

#[test]
fn classify_chat_backend_and_unknown() {
    let chat = serde_json::json!({"id": "t1", "backing_kind": "chat_backend"});
    assert_eq!(classify_tab_kind(&chat), TabKind::ChatBackend);
    let unknown = serde_json::json!({"id": "t1"});
    assert_eq!(classify_tab_kind(&unknown), TabKind::Unknown);
    let surface = serde_json::json!({"id": "t1", "backing_kind": "surface"});
    assert_eq!(classify_tab_kind(&surface), TabKind::Surface);
}

#[test]
fn surface_targets_refuse_text_even_with_to_shell() {
    for to_shell in [false, true] {
        assert!(matches!(
            decide_send_eligibility(TabKind::Surface, "git status", false, to_shell),
            SendEligibility::Refuse(_)
        ));
    }
}

#[test]
fn raw_shell_refuses_prose_by_default() {
    match decide_send_eligibility(TabKind::RawShell, AUTHORED_FRAGMENT, false, false) {
        SendEligibility::Refuse(msg) => {
            assert!(msg.contains("raw shell"));
            assert!(msg.contains("--to-shell"));
        }
        other => panic!("expected Refuse, got {:?}", other),
    }
}

#[test]
fn raw_shell_allows_short_command() {
    assert_eq!(
        decide_send_eligibility(TabKind::RawShell, "git status", false, false),
        SendEligibility::Allow
    );
}

#[test]
fn to_shell_override_allows_prose_to_shell() {
    assert_eq!(
        decide_send_eligibility(TabKind::RawShell, AUTHORED_FRAGMENT, false, true),
        SendEligibility::Allow
    );
}

#[test]
fn require_agent_refuses_non_agent_targets() {
    for kind in [TabKind::RawShell, TabKind::ChatBackend, TabKind::Unknown] {
        assert!(
            matches!(
                decide_send_eligibility(kind, "git status", true, false),
                SendEligibility::Refuse(_)
            ),
            "require_agent must refuse {:?}",
            kind
        );
    }
    assert_eq!(
        decide_send_eligibility(TabKind::Agent, "git status", true, false),
        SendEligibility::Allow
    );
}

#[test]
fn chat_backend_allows_prose_by_default() {
    assert_eq!(
        decide_send_eligibility(TabKind::ChatBackend, AUTHORED_FRAGMENT, false, false),
        SendEligibility::Allow
    );
}

#[test]
fn send_reports_pending_or_refused_never_sent_when_nothing_written() {
    let v = serde_json::json!({ "ok": true });
    match analyze_send_text_response(&v) {
        SendTextOutcome::Pending {
            message,
            bytes_written,
        } => {
            assert_eq!(message, "OK (pending)");
            assert!(!bytes_written);
        }
        other => panic!("expected Pending, got {:?}", other),
    }

    let refusal = serde_json::json!({
        "ok": false,
        "error": { "code": "tab_busy_refused", "message": "nothing was written" }
    });
    match analyze_send_text_response(&refusal) {
        SendTextOutcome::Error { msg, exit_code } => {
            assert_eq!(exit_code, crate::cmd::print::CLI_ERROR_EXIT_CODE);
            assert_eq!(msg, "nothing was written");
        }
        other => panic!("expected explicit refusal, got {:?}", other),
    }

    let sent = serde_json::json!({ "ok": true, "delivery": "sent" });
    assert_eq!(
        analyze_send_text_response(&sent),
        SendTextOutcome::Success("OK (sent)".into()),
    );
}

#[test]
fn retained_zero_write_route_exits_nonzero() {
    let pending = serde_json::json!({
        "ok": true,
        "delivery": "pending",
        "bytes_written": false
    });
    assert!(matches!(
        analyze_send_text_response(&pending),
        SendTextOutcome::Error { exit_code: 1, .. }
    ));
}

#[test]
fn written_pending_succeeds_but_explicit_failure_exits_nonzero() {
    let pending = serde_json::json!({
        "ok": true,
        "delivery": "pending",
        "bytes_written": true
    });
    assert_eq!(
        analyze_send_text_response(&pending),
        SendTextOutcome::Pending {
            message: "OK (written; submit unconfirmed)".into(),
            bytes_written: true,
        },
    );

    let unconfirmed = serde_json::json!({
        "ok": false,
        "error": { "code": "submit_unconfirmed", "bytes_written": true }
    });
    assert!(matches!(
        analyze_send_text_response(&unconfirmed),
        SendTextOutcome::Error { exit_code: 1, .. }
    ));
}

#[test]
fn explicit_error_field_exits_nonzero() {
    let v = serde_json::json!({
        "ok": false,
        "error": "PTY closed mid-write",
    });
    match analyze_send_text_response(&v) {
        SendTextOutcome::Error { msg, exit_code } => {
            assert_eq!(exit_code, crate::cmd::print::CLI_ERROR_EXIT_CODE);
            assert!(msg.contains("PTY closed"));
        }
        other => panic!("expected Error, got {:?}", other),
    }
}

#[test]
fn legitimate_text_passes() {
    assert!(guard_against_shell_mangle("hello world").is_ok());
    assert!(guard_against_shell_mangle("PR #28 — looks fine").is_ok());
    assert!(guard_against_shell_mangle("status code: 200").is_ok());
}

#[test]
fn bash_command_not_found_rejected() {
    let payload = "/usr/bin/bash: line 3: mesh: command not found\nactual content";
    assert!(guard_against_shell_mangle(payload).is_err());
}

#[test]
fn bare_command_not_found_rejected() {
    let payload = "mesh: command not found\nfollowed by intended message";
    assert!(guard_against_shell_mangle(payload).is_err());
}

#[test]
fn syntax_error_rejected() {
    let payload = "bash: -c: line 1: syntax error near unexpected token `('";
    assert!(guard_against_shell_mangle(payload).is_err());
}

#[test]
fn guard_ignores_marker_inside_fenced_code_block() {
    let payload = "Here is the repro:\n```\npunset: command not found\n```\nEnd.";
    assert!(guard_against_shell_mangle(payload).is_ok());
}

#[test]
fn guard_still_fires_on_marker_outside_code_block() {
    let payload = "this is just /usr/bin/bash: line 5: foo not in a code block";
    assert!(guard_against_shell_mangle(payload).is_err());
}

#[test]
fn guard_handles_unterminated_fence_safely() {
    // Unterminated fence treats the rest as code-block — better to skip a potentially-spurious guard than reject legitimate content.
    let payload = "```\n: command not found\nstill open\n";
    assert!(guard_against_shell_mangle(payload).is_ok());
}

#[test]
fn guard_with_multiple_fences_strips_only_inside() {
    let payload =
        "outside ok\n```\n: command not found\n```\nbetween\n```\nbash: line 1: x\n```\ntrailing";
    assert!(guard_against_shell_mangle(payload).is_ok());
}

#[test]
fn stdin_resolution_preserves_quotes_and_trailing_newline() {
    let input = AUTHORED_FRAGMENT;
    let mut stdin = input.as_bytes();
    let (text, source) = resolve_send_text_input(None, None, None, true, &mut stdin).unwrap();
    assert_eq!(source, "--stdin");
    assert_eq!(text, input);
}

#[test]
fn action_parser_accepts_keys_delays_and_repeats() {
    let parsed = parse_actions_spec("esc,delay:200ms,down*3,enter").unwrap();
    assert_eq!(
        parsed,
        vec![
            SendActionSpec::Key("esc".into()),
            SendActionSpec::Delay(200),
            SendActionSpec::Key("down".into()),
            SendActionSpec::Key("down".into()),
            SendActionSpec::Key("down".into()),
            SendActionSpec::Key("enter".into()),
        ]
    );
}

#[test]
fn action_parser_accepts_ctrl_keys() {
    assert_eq!(key_action_bytes("ctrl-c").unwrap(), vec![3]);
    assert_eq!(
        parse_actions_spec("ctrl-c").unwrap(),
        vec![SendActionSpec::Key("ctrl-c".into())]
    );
}

#[test]
fn actions_parser_accepts_literal_character_keys() {
    assert_eq!(
        parse_actions_spec("y,n,A").unwrap(),
        vec![
            SendActionSpec::Key("y".into()),
            SendActionSpec::Key("n".into()),
            SendActionSpec::Key("A".into()),
        ]
    );
}

#[test]
fn action_parser_rejects_unknown_keys() {
    assert!(parse_actions_spec("launch-missiles").is_err());
}

#[test]
fn composite_tab_id_routes_over_mesh() {
    use crate::cmd::tab::remote_target::parse_remote_tab_id;
    assert_eq!(
        parse_remote_tab_id("mesh:BLACKSTAR/0e39ec9e"),
        Some(("BLACKSTAR".into(), "0e39ec9e".into()))
    );
    assert!(parse_remote_tab_id("0e39ec9e").is_none());
}

#[test]
fn remote_send_body_carries_text_and_source() {
    let body = super::remote_send_body("deliver this", None, Some("af5919cb"));
    assert_eq!(body["text"], serde_json::json!("deliver this"));
    assert_eq!(body["source_tab"], serde_json::json!("af5919cb"));
    assert!(body.get("actions").is_none());
}

#[test]
fn remote_send_body_omits_empty_text_and_blank_source() {
    let actions = parse_actions_spec("enter").unwrap();
    let body = super::remote_send_body("", Some(&actions), Some(""));
    assert!(body.get("text").is_none());
    assert!(body.get("source_tab").is_none());
    assert_eq!(body["actions"], super::actions_to_json(&actions));
}

/// The resolver is the single seam every coordination send shares, so the
/// refusal has to land there, before a tab id is even resolved.
#[test]
fn quoted_handoff_inline_payload_is_refused_by_the_send_resolver() {
    let authored = AUTHORED_FRAGMENT;
    let err = resolve_send_text_input(
        Some(authored.to_string()),
        None,
        None,
        false,
        &mut std::io::empty(),
    )
    .expect_err("an inline authored send is refused");
    assert!(err.starts_with(crate::cmd::quoted_handoff::REFUSAL_CODE));
    assert!(err.contains("--from-pad"));
}

#[test]
fn quoted_handoff_scalar_send_and_staged_sources_still_resolve() {
    let (text, source) = resolve_send_text_input(
        Some("status?".to_string()),
        None,
        None,
        false,
        &mut std::io::empty(),
    )
    .expect("a scalar argument stays inline");
    assert_eq!((text.as_str(), source), ("status?", "positional"));

    let staged = AUTHORED_FRAGMENT;
    let (text, source) = resolve_send_text_input(
        None,
        None,
        None,
        true,
        &mut std::io::Cursor::new(staged.as_bytes().to_vec()),
    )
    .expect("a staged payload is never refused for its shape");
    assert_eq!((text.as_str(), source), (staged, "--stdin"));
}

#[test]
fn multi_tab_send_parses_trims_and_dedupes_in_order() {
    assert_eq!(
        parse_tab_targets(" a , b ,a, c ").expect("list parses"),
        vec!["a".to_string(), "b".to_string(), "c".to_string()],
        "entries trim, duplicates collapse, first-seen order survives"
    );
}

#[test]
fn multi_tab_send_single_id_yields_exactly_one_target() {
    assert_eq!(
        parse_tab_targets("solo").expect("single id parses"),
        vec!["solo".to_string()],
        "a comma-less value must stay a one-target list so the single-tab path is unchanged"
    );
}

#[test]
fn multi_tab_send_rejects_empty_entries() {
    for spec in ["a,,b", "a,", ",b", " , "] {
        let err = parse_tab_targets(spec).expect_err("empty entry must be refused");
        assert!(
            err.contains("empty entry"),
            "refusal names the defect for {spec}: {err}"
        );
    }
}

#[test]
fn require_agent_probe_resolves_the_general_agent_alias() {
    let tabs = vec![
        serde_json::json!({"id": "aaaa1111", "backing_kind": "pty"}),
        serde_json::json!({"id": "004c7c5c", "role_profile": "general_agent", "agent_type": "codex", "backing_kind": "pty"}),
    ];
    for alias in ["main", "general", "MAIN"] {
        let record = find_target_record(&tabs, alias).expect("alias resolves to the General Agent");
        assert_eq!(record["id"], "004c7c5c");
    }
    assert_eq!(
        find_target_record(&tabs, "aaaa1111").unwrap()["id"],
        "aaaa1111"
    );
    assert!(find_target_record(&tabs, "zzzz9999").is_none());
}

#[test]
fn send_failure_mapping_covers_flags_and_flat_refusal_details() {
    for result in [
        serde_json::json!({"ok": false}),
        serde_json::json!({"ok": false, "bytes_written": true}),
        serde_json::json!({"ok": true, "bytes_written": false}),
        serde_json::json!({"ok": true, "delivery": "sent", "bytes_written": false}),
    ] {
        assert!(matches!(
            analyze_send_text_response(&result),
            SendTextOutcome::Error { exit_code: 1, .. }
        ));
    }
    let result = serde_json::json!({"ok": false, "error": "tab_busy_refused", "bytes_written": false, "detail": "remote attachment or launch consumption pending"});
    assert_eq!(
        analyze_send_text_response(&result),
        SendTextOutcome::Error {
            msg: "tab_busy_refused: remote attachment or launch consumption pending".into(),
            exit_code: 1,
        }
    );
}

#[test]
fn send_failure_renderer_keeps_reason_on_stderr_in_both_modes_and_receipt_in_json() {
    let receipt = serde_json::json!({"ok": true, "bytes_written": false, "status": "held", "send_id": "own-send"});
    for json in [false, true] {
        let mut out = Vec::new();
        let mut err = Vec::new();
        super::write_send_text_failure(json, &receipt, "not written", &mut out, &mut err);
        assert!(String::from_utf8(err).unwrap().contains("not written"));
        if json {
            let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
            assert_eq!(value["ok"], false);
            assert_eq!(value["result"]["send_id"], "own-send");
        } else {
            assert!(out.is_empty());
        }
    }
}

#[test]
fn held_send_keeps_exit_contract_without_failure_framing() {
    let receipt = serde_json::json!({"ok": true, "bytes_written": false, "status": "held", "send_id": "own-send"});
    let SendTextOutcome::Held { msg, exit_code } = analyze_send_text_response(&receipt) else {
        panic!("held receipt must classify as held");
    };
    assert_eq!(exit_code, 1);
    for json in [false, true] {
        let mut out = Vec::new();
        let mut err = Vec::new();
        super::write_send_text_held(json, &receipt, &msg, &mut out, &mut err);
        let err = String::from_utf8(err).unwrap();
        assert!(err.contains("domios tab send-status own-send"), "{err}");
        assert!(!err.contains("Error"), "{err}");
        if json {
            let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
            assert_eq!(value["ok"], false);
            assert_eq!(value["result"]["send_id"], "own-send");
            assert_eq!(value["result"]["status"], "held");
            assert_eq!(
                value["error"]["code"], "held",
                "a held receipt is typed, never an internal error"
            );
        } else {
            assert!(out.is_empty());
        }
    }
    for refused in [
        serde_json::json!({"ok": false, "bytes_written": false, "send_id": "own-send"}),
        serde_json::json!({"ok": true, "bytes_written": false, "send_id": "own-send", "error": "pty_unavailable"}),
        serde_json::json!({"ok": true, "bytes_written": false}),
    ] {
        assert!(matches!(
            analyze_send_text_response(&refused),
            SendTextOutcome::Error { exit_code: 1, .. }
        ));
    }
}

#[test]
fn runtime_accepted_and_delivered_receipts_are_successful_writes() {
    for state in ["written", "delivered"] {
        let receipt = serde_json::json!({"ok":true,"delivery":"sent","bytes_written":true,"send_id":"own-send","status":state});
        assert_eq!(
            analyze_send_text_response(&receipt),
            SendTextOutcome::Success("OK (sent)".into())
        );
    }
}

#[test]
fn unconfirmed_pending_json_keeps_receipt_and_resolved_body_without_failure() {
    let receipt = serde_json::json!({
        "ok": true, "delivery": "pending", "bytes_written": true, "send_id": "send-1"
    });
    let outcome = analyze_send_text_response(&receipt);
    assert_eq!(
        outcome,
        SendTextOutcome::Pending {
            message: "OK (written; submit unconfirmed)".into(),
            bytes_written: true
        }
    );
    let rendered = super::send_text_json_response(receipt, &outcome, Some("opaque staged body"));
    assert_eq!(
        rendered,
        serde_json::json!({
            "ok": true, "delivery": "pending", "bytes_written": true, "send_id": "send-1",
            "sent_message": { "text": "opaque staged body", "truncated": false }
        })
    );
}

#[test]
fn retained_send_failure_warns_that_the_original_can_still_write() {
    let receipt = serde_json::json!({
        "ok": true, "delivery": "pending", "bytes_written": false,
        "send_id": "agent-pty:own-tab:own-delivery"
    });
    let SendTextOutcome::Held { msg, exit_code } = analyze_send_text_response(&receipt) else {
        panic!("held original is neither written success nor a failure");
    };
    assert_eq!(exit_code, 1);
    assert!(msg.contains("may still be written"), "{msg}");
    assert!(msg.contains("do not resend"), "{msg}");
    assert!(
        msg.contains("domios tab send-status agent-pty:own-tab:own-delivery"),
        "{msg}"
    );
}

#[test]
fn compact_control_success_receipt_is_classified_as_sent() {
    let receipt = serde_json::json!({
        "ok": true,
        "delivery": "sent",
        "action": "compact",
        "status": "requested"
    });
    assert_eq!(
        analyze_send_text_response(&receipt),
        SendTextOutcome::Success("OK (sent)".into())
    );
}

#[test]
fn submit_unconfirmed_failure_and_pending_surface_indeterminate_check_before_retry_guidance() {
    let receipts = [
        serde_json::json!({
            "ok": false,
            "send_id": "send-42",
            "error": { "code": "submit_unconfirmed", "bytes_written": true }
        }),
        serde_json::json!({
            "ok": false,
            "error": "submit_unconfirmed: awaiting own-session evidence"
        }),
    ];
    for receipt in receipts {
        let SendTextOutcome::Error { msg, exit_code } = analyze_send_text_response(&receipt) else {
            panic!("submit_unconfirmed failure must exit nonzero");
        };
        assert_eq!(exit_code, crate::cmd::print::CLI_ERROR_EXIT_CODE);

        let mut human_out = Vec::new();
        let mut human_err = Vec::new();
        super::write_send_text_failure(false, &receipt, &msg, &mut human_out, &mut human_err);
        assert!(human_out.is_empty());
        let human_err = String::from_utf8(human_err).unwrap();
        assert!(human_err.contains("indeterminate"), "{human_err}");
        assert!(human_err.contains("receipt/logs"), "{human_err}");
        assert!(human_err.contains("before retrying"), "{human_err}");
        assert!(human_err.contains("never auto-resend"), "{human_err}");

        let mut json_out = Vec::new();
        let mut json_err = Vec::new();
        super::write_send_text_failure(true, &receipt, &msg, &mut json_out, &mut json_err);
        let value: serde_json::Value = serde_json::from_slice(&json_out).unwrap();
        assert_eq!(value["ok"], false);
        let hint = value["error"]["hint"].as_str().unwrap_or_default();
        assert!(hint.contains("indeterminate"), "{value}");
        assert!(hint.contains("receipt/logs"), "{value}");
        assert!(hint.contains("never auto-resend"), "{value}");
    }

    let pending = serde_json::json!({
        "ok": true,
        "delivery": "pending",
        "bytes_written": true,
        "send_id": "send-42"
    });
    let mut err = Vec::new();
    super::write_pending_written_hints(&pending, &mut err);
    let err = String::from_utf8(err).unwrap();
    assert!(err.contains("indeterminate"), "{err}");
    assert!(err.contains("receipt/logs"), "{err}");
    assert!(err.contains("never auto-resend"), "{err}");
    assert!(err.contains("domios tab send-status send-42"), "{err}");

    let pending_no_id = serde_json::json!({
        "ok": true, "delivery": "pending", "bytes_written": true, "send_id": "   "
    });
    let mut err_no_id = Vec::new();
    super::write_pending_written_hints(&pending_no_id, &mut err_no_id);
    let err_no_id = String::from_utf8(err_no_id).unwrap();
    assert!(err_no_id.contains("indeterminate"), "{err_no_id}");
    assert!(!err_no_id.contains("send-status"), "{err_no_id}");

    let mut multi_unconfirmed = Vec::new();
    super::write_multi_tab_unconfirmed_hint(
        false,
        &["tab-a".into()],
        false,
        &mut multi_unconfirmed,
    );
    assert!(String::from_utf8(multi_unconfirmed)
        .unwrap()
        .contains("indeterminate"));
    let mut multi_clean = Vec::new();
    super::write_multi_tab_unconfirmed_hint(false, &[], false, &mut multi_clean);
    assert!(multi_clean.is_empty());
}
