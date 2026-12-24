use super::*;
use codeterm_plugin::agent_runtime::RuntimePermissionOption;
use codeterm_types::pty::PromptOption;
use RuntimePermissionAction::{Command, Other, Read, Write};
use RuntimePermissionDecision::{AllowAlways, AllowOnce, RejectAlways, RejectOnce};

fn request(
    action: RuntimePermissionAction,
    declared: &[(&str, RuntimePermissionDecision)],
) -> (RuntimePermission, PendingPrompt) {
    let permission = RuntimePermission {
        action,
        options: declared
            .iter()
            .map(|(value, decision)| RuntimePermissionOption {
                value: (*value).into(),
                decision: *decision,
            })
            .collect(),
    };
    let prompt = PendingPrompt {
        request_id: None,
        question: "opaque".into(),
        options: declared
            .iter()
            .map(|(value, _)| PromptOption {
                label: format!("label-{value}"),
                value: (*value).into(),
            })
            .collect(),
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    };
    (permission, prompt)
}

const ALL: &[(&str, RuntimePermissionDecision)] = &[
    ("o1", AllowOnce),
    ("o2", AllowAlways),
    ("o3", RejectOnce),
    ("o4", RejectAlways),
];

fn decided(
    access: Access,
    action: RuntimePermissionAction,
    declared: &[(&str, RuntimePermissionDecision)],
) -> Option<String> {
    let (permission, prompt) = request(action, declared);
    decide(access, &permission, &prompt)
}

#[test]
fn full_access_answers_every_action_with_the_declared_allow_option() {
    for action in [Read, Write, Command, Other] {
        assert_eq!(decided(Access::Full, action, ALL).as_deref(), Some("o2"));
        assert_eq!(
            decided(
                Access::Full,
                action,
                &[("o1", AllowOnce), ("o3", RejectOnce)]
            )
            .as_deref(),
            Some("o1")
        );
        assert_eq!(decided(Access::Full, action, &[("o3", RejectOnce)]), None);
    }
}

#[test]
fn read_only_rejects_writes_commands_and_unknown_actions() {
    for action in [Write, Command, Other] {
        assert_eq!(
            decided(Access::ReadOnly, action, ALL).as_deref(),
            Some("o3")
        );
        assert_eq!(
            decided(
                Access::ReadOnly,
                action,
                &[("o1", AllowOnce), ("o4", RejectAlways)]
            )
            .as_deref(),
            Some("o4")
        );
        assert_eq!(
            decided(Access::ReadOnly, action, &[("o1", AllowOnce)]),
            None
        );
    }
    assert_eq!(decided(Access::ReadOnly, Read, ALL), None);
}

#[test]
fn workspace_sandbox_refuses_commands_and_never_escalates_writes() {
    assert_eq!(
        decided(Access::WorkspaceWrite, Command, ALL).as_deref(),
        Some("o3")
    );
    assert_eq!(
        decided(Access::WorkspaceWrite, Other, ALL).as_deref(),
        Some("o3")
    );
    assert_eq!(decided(Access::WorkspaceWrite, Write, ALL), None);
    assert_eq!(decided(Access::WorkspaceWrite, Read, ALL), None);
}

#[test]
fn interactive_tabs_always_ask() {
    for action in [Read, Write, Command, Other] {
        assert_eq!(decided(Access::Interactive, action, ALL), None);
    }
}

#[test]
fn staging_folder_reads_allow_once_for_opencode_and_acp_without_widening_writes_or_escapes() {
    let dir = tempfile::tempdir().unwrap();
    let chat = dir.path().join("codeterm-chat");
    let images = dir.path().join("codeterm-images");
    let files = dir.path().join("codeterm-files");
    let outside = dir.path().join("outside");
    for d in [&chat, &images, &files, &outside] {
        std::fs::create_dir_all(d).unwrap();
    }
    let shot = chat.join("shot.png");
    let pasted = images.join("paste.png");
    let doc = files.join("spec.pdf");
    let secret = outside.join("secret.txt");
    for f in [&shot, &pasted, &doc, &secret] {
        std::fs::write(f, b"opaque").unwrap();
    }
    let roots = vec![chat.clone(), images, files];

    let ask = |access, action, question: String| {
        let (permission, mut prompt) = request(action, ALL);
        prompt.question = question;
        decide_with_roots(access, &permission, &prompt, &roots)
    };

    for access in [
        Access::Interactive,
        Access::WorkspaceWrite,
        Access::ReadOnly,
    ] {
        assert_eq!(
            ask(access, Read, format!("read: {}", shot.display())).as_deref(),
            Some("o1"),
            "OpenCode staging read must pick AllowOnce only"
        );
        assert_eq!(
            ask(
                access,
                Read,
                format!(
                    "Read file\nKind: read\nPath: {}\nAllow this tool call?",
                    pasted.display()
                )
            )
            .as_deref(),
            Some("o1"),
            "ACP staging read must pick AllowOnce only"
        );
        assert_eq!(
            ask(
                access,
                Read,
                format!("read: {}, {}", shot.display(), doc.display())
            )
            .as_deref(),
            Some("o1")
        );
    }

    // Write/Command/Other on staging files must never be auto-allowed.
    assert_eq!(
        ask(
            Access::Interactive,
            Write,
            format!("read: {}", shot.display())
        ),
        None
    );
    assert_eq!(
        ask(
            Access::Interactive,
            Command,
            format!("Path: {}", shot.display())
        ),
        None
    );
    assert_eq!(
        ask(Access::ReadOnly, Write, format!("read: {}", shot.display())).as_deref(),
        Some("o3")
    );

    // Outside paths, '..' traversal, and mixed staging+outside must ask.
    assert_eq!(
        ask(
            Access::Interactive,
            Read,
            format!("read: {}", secret.display())
        ),
        None
    );
    assert_eq!(
        ask(
            Access::Interactive,
            Read,
            format!(
                "read: {}",
                chat.join("..").join("outside").join("secret.txt").display()
            )
        ),
        None
    );
    assert_eq!(
        ask(
            Access::Interactive,
            Read,
            format!("read: {}, {}", shot.display(), secret.display())
        ),
        None
    );
    assert_eq!(
        ask(
            Access::Interactive,
            Read,
            format!(
                "Read\nPath: {}\nCommand: cat {}",
                shot.display(),
                shot.display()
            )
        ),
        None
    );
}

#[test]
fn a_host_mode_that_asks_is_not_answered_by_the_full_access_launch() {
    let live = |settings: serde_json::Value| {
        asks_in_live_mode(&serde_json::from_value::<RuntimeSettings>(settings).unwrap())
    };
    for mode in ["approval-required", "auto-accept-edits", "auto", "plan"] {
        assert!(live(serde_json::json!({ "mode": mode })), "{mode}");
    }
    assert!(!live(serde_json::json!({"mode": "full-access"})));
    assert!(!live(serde_json::json!({})));
    assert!(!live(serde_json::json!({"mode": "opaque-mode"})));
    assert!(!live(serde_json::json!({
        "mode": "plan", "modes": [{"id": "plan", "name": "Plan"}]
    })));
}

#[test]
fn declared_values_absent_from_the_prompt_are_never_chosen() {
    let (permission, mut prompt) = request(Write, ALL);
    prompt.options.retain(|option| option.value != "o2");
    assert_eq!(
        decide(Access::Full, &permission, &prompt).as_deref(),
        Some("o1")
    );
    prompt.options.clear();
    assert_eq!(decide(Access::Full, &permission, &prompt), None);
}

fn host_tab() -> AccessFacts<'static> {
    AccessFacts {
        host_approvals: true,
        ..Default::default()
    }
}

#[test]
fn host_approvals_default_to_no_questions_whatever_the_launch_recorded() {
    for recorded in [false, true] {
        assert!(full_access_in_effect(AccessFacts {
            recorded,
            ..host_tab()
        }));
    }
}

#[test]
fn the_owners_host_choice_decides_and_outranks_the_launch_record() {
    assert!(!full_access_in_effect(AccessFacts {
        recorded: true,
        choice: Some(HostApprovalChoice::Ask),
        ..host_tab()
    }));
    assert!(full_access_in_effect(AccessFacts {
        recorded: false,
        choice: Some(HostApprovalChoice::AllowAll),
        ..host_tab()
    }));
}

#[test]
fn profiles_without_host_approvals_and_grant_bound_tabs_keep_their_launch_record() {
    for recorded in [false, true] {
        assert_eq!(
            full_access_in_effect(AccessFacts {
                recorded,
                choice: Some(HostApprovalChoice::AllowAll),
                selected_mode: Some("opaque-approve-all"),
                native_mode: Some("opaque-approve-all"),
                ..Default::default()
            }),
            recorded
        );
        assert_eq!(
            full_access_in_effect(AccessFacts {
                recorded,
                grant_bound: true,
                ..host_tab()
            }),
            recorded
        );
    }
}

const NATIVE: AccessFacts<'static> = AccessFacts {
    recorded: false,
    host_approvals: true,
    grant_bound: false,
    native_mode: Some("opaque-approve-all"),
    native_advertised: Some(true),
    selected_mode: None,
    runtime_mode: None,
    choice: None,
};

#[test]
fn a_chosen_host_runtime_mode_alone_decides_over_the_launch_and_an_older_choice() {
    use HostApprovalChoice::{AllowAll, Ask};
    for host_approvals in [false, true] {
        for recorded in [false, true] {
            for choice in [None, Some(AllowAll), Some(Ask)] {
                for (mode, full) in [
                    ("approval-required", false),
                    ("auto-accept-edits", false),
                    ("auto", false),
                    ("plan", false),
                    ("full-access", true),
                ] {
                    let facts = AccessFacts {
                        recorded,
                        host_approvals,
                        runtime_mode: Some(mode),
                        choice,
                        ..Default::default()
                    };
                    assert_eq!(full_access_in_effect(facts), full, "{facts:?}");
                    assert_eq!(
                        full_access_in_effect(AccessFacts {
                            grant_bound: true,
                            ..facts
                        }),
                        recorded,
                        "a granted tab keeps its grant: {facts:?}"
                    );
                }
            }
        }
    }
}

#[test]
fn a_chosen_approve_all_mode_answers_questions_the_agent_still_asks_on_an_interactive_tab() {
    assert!(full_access_in_effect(AccessFacts {
        selected_mode: Some("opaque-approve-all"),
        ..NATIVE
    }));
}

#[test]
fn a_chosen_asking_mode_still_asks_even_on_a_full_access_launch() {
    assert!(!full_access_in_effect(AccessFacts {
        recorded: true,
        selected_mode: Some("opaque-default"),
        ..NATIVE
    }));
}

#[test]
fn mode_controls_are_owner_only_in_either_shape_and_other_controls_are_not() {
    let settings: RuntimeSettings = serde_json::from_value(serde_json::json!({
        "configOptions":[
            {"id":"opaque-mode","name":"Mode","category":"mode","currentValue":"a","options":[{"value":"a","name":"A"}]},
            {"id":"opaque-model","name":"Model","category":"model","currentValue":"a","options":[{"value":"a","name":"A"}]},
        ],
    }))
    .unwrap();
    assert!(owner_only_control(Some(&settings), true, ""));
    assert!(owner_only_control(None, true, ""));
    assert!(owner_only_control(Some(&settings), false, "opaque-mode"));
    assert!(!owner_only_control(Some(&settings), false, "opaque-model"));
    assert!(!owner_only_control(
        Some(&settings),
        false,
        "opaque-unknown"
    ));
    assert!(!owner_only_control(None, false, "opaque-mode"));
}

#[test]
fn a_declared_mode_counts_as_offered_in_either_shape() {
    let settings =
        |value: serde_json::Value| -> RuntimeSettings { serde_json::from_value(value).unwrap() };
    let as_mode = settings(serde_json::json!({"modes":[{"id":"opaque-approve-all","name":"A"}]}));
    let as_option = settings(
        serde_json::json!({"configOptions":[{"id":"opaque-mode","name":"Mode",
        "category":"mode","currentValue":"a","options":[{"value":"opaque-approve-all","name":"A"}]}]}),
    );
    let other_category = settings(
        serde_json::json!({"configOptions":[{"id":"opaque-other","name":"Other",
        "category":"model","currentValue":"a","options":[{"value":"opaque-approve-all","name":"A"}]}]}),
    );
    let native = Some("opaque-approve-all");
    assert_eq!(native_advertised(native, Some(&as_mode)), Some(true));
    assert_eq!(native_advertised(native, Some(&as_option)), Some(true));
    assert_eq!(
        native_advertised(native, Some(&other_category)),
        Some(false)
    );
    assert_eq!(
        native_advertised(native, Some(&RuntimeSettings::default())),
        Some(false)
    );
    assert_eq!(native_advertised(native, None), None);
    assert_eq!(native_advertised(None, Some(&as_mode)), None);
}

#[test]
fn before_a_session_reports_modes_the_selection_decides_the_launch() {
    let launch = AccessFacts {
        native_advertised: None,
        ..NATIVE
    };
    assert!(full_access_in_effect(AccessFacts {
        selected_mode: Some("opaque-approve-all"),
        ..launch
    }));
    assert!(!full_access_in_effect(AccessFacts {
        selected_mode: Some("opaque-default"),
        ..launch
    }));
    assert!(full_access_in_effect(launch));
}

#[test]
fn with_no_mode_chosen_the_host_backstops_an_agent_that_refused_its_approve_all_mode() {
    assert!(full_access_in_effect(NATIVE));
}

#[test]
fn a_declared_mode_the_agent_does_not_offer_leaves_the_host_choice_in_charge() {
    let unoffered = AccessFacts {
        native_advertised: Some(false),
        selected_mode: Some("opaque-default"),
        ..NATIVE
    };
    assert!(full_access_in_effect(unoffered));
    assert!(!full_access_in_effect(AccessFacts {
        choice: Some(HostApprovalChoice::Ask),
        ..unoffered
    }));
}

#[test]
fn only_declared_reject_choices_count_as_declined() {
    let (permission, _) = request(Write, ALL);
    let values = |values: &[&str]| {
        values
            .iter()
            .map(|value| (*value).to_owned())
            .collect::<Vec<_>>()
    };
    assert!(rejects(&permission, &values(&["o3"])));
    assert!(rejects(&permission, &values(&["o4"])));
    assert!(!rejects(&permission, &values(&["o1"])));
    assert!(!rejects(&permission, &values(&["o3", "o2"])));
    assert!(!rejects(&permission, &values(&["undeclared"])));
    assert!(!rejects(&permission, &[]));
}
