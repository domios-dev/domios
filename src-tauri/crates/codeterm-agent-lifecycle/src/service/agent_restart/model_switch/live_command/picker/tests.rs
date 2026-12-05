use super::*;

macro_rules! captured_picker {
    ($name:literal) => {
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../plugins/provider-claude/tests/fixtures/model-switch/",
            $name
        ))
    };
}

fn commands() -> crate::agent::provider::ModelSwitchCommands {
    let manifest: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../plugins/provider-claude/plugin.json"
    )))
    .unwrap();
    let mut commands: crate::agent::provider::ModelSwitchCommands =
        serde_json::from_value(manifest["commands"]["modelSwitchCommands"].clone()).unwrap();
    commands.model.picker =
        Some(serde_json::from_str(captured_picker!("picker-declaration.json")).unwrap());
    commands
}

fn column_picker() -> crate::agent::provider::ModelSwitchPicker {
    use crate::agent::provider::{ModelSwitchPicker, ModelSwitchPickerPosition};
    ModelSwitchPicker {
        screen_regex: r"(?m)^\s*Effort\s*$[\s\S]*^\s*←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel\s*\z".into(),
        selected_regex: r"(?m)^(?P<position>[^\r\n▲]*)▲[^\r\n]*\r?$".into(),
        target_regex: r"(?im)^(?P<position>[^\r\n]*?)(?P<label>\b{effort}\b)[^\r\n]*\s+Tab to toggle\s*\r?$".into(),
        position: ModelSwitchPickerPosition::Column,
        previous_key: "\x1b[D".into(),
        next_key: "\x1b[C".into(),
        response_key: "s".into(),
        cancel_key: "\x1b".into(),
    }
}

fn target() -> CommandTarget {
    CommandTarget {
        tab_id: "owned-tab".into(),
        pty_id: "owned-pty".into(),
        provider: "opaque".into(),
        session_id: "owned-session".into(),
        binding_nonce: "owned-nonce".into(),
        cwd: None,
        model: "opus".into(),
        readiness: None,
        display_name: "Opus 5.5".into(),
    }
}

const MODEL_SCREEN: &str = captured_picker!("model-picker.txt");
const EFFORT_SCREEN: &str = captured_picker!("effort-picker.txt");

#[test]
fn model_and_effort_commands_and_session_only_picker() {
    let commands = commands();
    let plan = planned_commands(&commands, true, Some("medium"), Some("low"));
    let mut target = target();
    target.model = "sonnet".into();
    target.display_name = "Sonnet 5.5".into();
    let [(model, model_effort), (effort, requested_effort)] = plan.as_slice() else {
        panic!("expected separate model and effort commands");
    };
    assert_eq!(
        render_command(&model.command, &target.model, *model_effort).unwrap(),
        "/model sonnet"
    );
    assert_eq!(
        render_command(&effort.command, &target.model, *requested_effort).unwrap(),
        "/effort medium"
    );

    for screen in [
        captured_picker!("live-2.1.327-picker.txt"),
        captured_picker!("live-2.1.332-picker.txt"),
    ] {
        let mut picker = CommandPicker::new(model.picker.as_ref().unwrap(), &target, None).unwrap();
        picker.injected();
        let mut keys = Vec::new();
        let mut respond = |screen: &str| {
            picker
                .respond(screen, |key| {
                    keys.push(key.to_vec());
                    Ok(())
                })
                .unwrap();
        };
        respond(screen);
        let selected = screen.replace("❯ 5.", "  5.").replace("  4.", "❯ 4.");
        respond(&selected);
        respond(&selected);
        assert_eq!(keys, [b"\x1b[A".to_vec(), b"s".to_vec()]);
        assert!(!picker.present(&screen.replace("s to use this session only · ", "")));
    }

    let confirms = |template: &str, effort: Option<&str>, output: &str| {
        let pattern =
            confirmation_pattern(template, &target.model, &target.display_name, effort).unwrap();
        let record = serde_json::json!({
            "type": "system",
            "content": format!("<local-command-stdout>{output}</local-command-stdout>"),
        });
        transcript_confirms(&record.to_string(), &commands.transcript, &pattern)
    };
    assert!(!confirms(
        &model.confirmation,
        None,
        "Kept model as `Haiku 5.5`"
    ));
    assert!(confirms(
        &model.confirmation,
        None,
        "Set model to `Sonnet 5.5` for this session only"
    ));
    assert!(confirms(
        &effort.confirmation,
        *requested_effort,
        "Set effort level to medium (this session only): Balanced"
    ));
    assert!(!confirms(
        &effort.confirmation,
        *requested_effort,
        "Set effort level to low (this session only): Quick"
    ));
}

#[test]
fn recognized_picker_without_requested_model_still_cancels() {
    let picker = CommandPicker::new(&commands().model.picker.unwrap(), &target(), None).unwrap();
    let mut prompt = picker.cancellation_prompt(&target()).unwrap();
    prompt.injected();
    let screen = MODEL_SCREEN.replace("Opus 5.5", "Unavailable");
    let mut keys = Vec::new();
    assert!(!prompt
        .cancel(&screen, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap());
    assert_eq!(keys, [b"\x1b".to_vec()]);
}

#[test]
fn cancellation_uses_whole_screen_selection_when_picker_footer_is_unrecognized() {
    let picker = CommandPicker::new(&commands().model.picker.unwrap(), &target(), None).unwrap();
    let mut prompt = picker.cancellation_prompt(&target()).unwrap();
    prompt.injected();
    let screen = format!(
        "{}\n❯ \nstatus",
        MODEL_SCREEN.replace("Enter to set as default", "Changed footer")
    );
    assert!(!picker.present(&screen));
    let mut keys = Vec::new();
    assert!(!prompt
        .cancel(&screen, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap());
    assert!(!prompt
        .cancel(&screen, |_| panic!("cancellation must not repeat"))
        .unwrap());
    assert_eq!(keys, [b"\x1b".to_vec()]);
    assert!(prompt
        .cancel("❯ \nstatus", |_| panic!(
            "normal input must not receive cancellation"
        ))
        .unwrap());
}

#[test]
fn combined_switch_selects_current_sonnet_label_across_reordered_and_stale_frames() {
    let declaration = commands().model.picker.unwrap();
    let mut selection = target();
    selection.model = "sonnet".into();
    selection.display_name = "Sonnet 5.5".into();
    let mut picker = CommandPicker::new(&declaration, &selection, None).unwrap();
    picker.injected();
    let initial = MODEL_SCREEN
        .replace("❯ 4.", "  4.")
        .replace("    2.", "  ❯ 2.");
    let mut keys = Vec::new();
    picker
        .respond(&initial, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    let middle = MODEL_SCREEN
        .replace("❯ 4.", "  4.")
        .replace("    3.", "  ❯ 3.");
    picker
        .respond(&format!("{initial}\n{middle}"), |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    picker
        .respond(&format!("{initial}\n{middle}\n{MODEL_SCREEN}"), |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    assert_eq!(
        keys,
        [b"\x1b[B".to_vec(), b"\x1b[B".to_vec(), b"s".to_vec()]
    );
    let mut reordered = CommandPicker::new(&declaration, &selection, None).unwrap();
    reordered.injected();
    let screen = MODEL_SCREEN
        .replace("❯ 4.", "❯ 8.")
        .replace("    7.", "    4.");
    reordered
        .respond(&screen, |key| {
            assert_eq!(key, b"s");
            Ok(())
        })
        .unwrap();
}

#[test]
fn picker_steps_one_key_per_observed_cursor_change_before_session_only_submit() {
    let mut picker =
        CommandPicker::new(&commands().model.picker.unwrap(), &target(), None).unwrap();
    let mut keys = Vec::new();
    picker
        .respond(MODEL_SCREEN, |_| panic!("unowned picker"))
        .unwrap();
    picker.injected();
    picker
        .respond(MODEL_SCREEN, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    picker
        .respond(MODEL_SCREEN, |_| panic!("duplicate frame navigation"))
        .unwrap();
    let middle = MODEL_SCREEN.replace("❯ 4.", "  4.").replace("  3.", "❯ 3.");
    picker
        .respond(&middle, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    let final_frame = MODEL_SCREEN.replace("❯ 4.", "  4.").replace("  2.", "❯ 2.");
    picker
        .respond(&final_frame, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    picker
        .respond(&final_frame, |_| panic!("duplicate submit"))
        .unwrap();
    assert_eq!(
        keys,
        vec![b"\x1b[A".to_vec(), b"\x1b[A".to_vec(), b"s".to_vec()]
    );
}

#[test]
fn captured_2_1_336_picker_navigates_sonnet_to_opus_by_exact_label_and_rejects_prefix_traps() {
    let declaration = commands().model.picker.unwrap();
    for screen in [
        captured_picker!("live-2.1.336-picker.txt"),
        captured_picker!("live-2.1.336-picker-ascii.txt"),
        &captured_picker!("live-2.1.336-picker.txt").replace(
            "s to use this session only · Enter to save",
            "s to use this session only · / to search · Enter to save",
        ),
    ] {
        let mut picker = CommandPicker::new(&declaration, &target(), None).unwrap();
        picker.injected();
        let mut keys = Vec::new();
        picker
            .respond(screen, |key| {
                keys.push(key.to_vec());
                Ok(())
            })
            .unwrap();
        let marker = if screen.contains("❯ 4.") {
            "❯"
        } else {
            ">"
        };
        let step1 = screen
            .replace(&format!("{marker} 4."), "  4.")
            .replace("    3.", &format!("  {marker} 3."));
        picker
            .respond(&step1, |key| {
                keys.push(key.to_vec());
                Ok(())
            })
            .unwrap();
        let step2 = screen
            .replace(&format!("{marker} 4."), "  4.")
            .replace("    2.", &format!("  {marker} 2."));
        picker
            .respond(&step2, |key| {
                keys.push(key.to_vec());
                Ok(())
            })
            .unwrap();
        assert_eq!(
            keys,
            vec![b"\x1b[A".to_vec(), b"\x1b[A".to_vec(), b"s".to_vec()]
        );
    }

    // Prefix trap: if Opus 5.5 is absent while Opus 5 / Opus 4.8 exist, never select the older version.
    let without_opus_5_5 = MODEL_SCREEN.replace("2.  Opus 5.5", "2.  Unavailable");
    let mut missing = CommandPicker::new(&declaration, &target(), None).unwrap();
    missing.injected();
    assert!(missing
        .respond(&without_opus_5_5, |_| panic!(
            "prefix-only older model must not match"
        ))
        .unwrap_err()
        .contains("absent from the live picker"));

    // Expanded More models screen with collapsed/unrecognized session-only footer refuses cleanly.
    let expanded = captured_picker!("live-2.1.336-picker-expanded.txt");
    let picker = CommandPicker::new(&declaration, &target(), None).unwrap();
    assert!(!picker.present(expanded));

    // Duplicate exact rows refuse rather than guessing.
    let duplicated = captured_picker!("live-2.1.336-picker.txt")
        .replace("    3.  Fable 5.2", "    3.  Opus 5.5 ");
    let mut ambiguous = CommandPicker::new(&declaration, &target(), None).unwrap();
    ambiguous.injected();
    assert!(ambiguous
        .respond(&duplicated, |_| panic!("ambiguous picker must not write"))
        .unwrap_err()
        .contains("matched multiple rows"));
}

#[test]
fn missing_model_refuses_without_navigation_or_submit() {
    let mut missing = target();
    missing.model = "absent".into();
    missing.display_name = "Absent model".into();
    let mut picker = CommandPicker::new(&commands().model.picker.unwrap(), &missing, None).unwrap();
    picker.injected();
    assert!(picker
        .respond(MODEL_SCREEN, |_| panic!("missing selection write"))
        .unwrap_err()
        .contains("absent from the live picker"));
}

#[test]
fn column_picker_uses_the_current_gauge_and_ignores_history() {
    let mut picker = CommandPicker::new(&column_picker(), &target(), Some("xhigh")).unwrap();
    picker.injected();
    let mut keys = Vec::new();
    picker
        .respond(EFFORT_SCREEN, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    picker
        .respond(EFFORT_SCREEN, |_| panic!("duplicate gauge navigation"))
        .unwrap();
    let next = EFFORT_SCREEN.replace(
        "────────────────────▲─────────────────────",
        "──────────────────────────────▲───────────",
    );
    picker
        .respond(&next, |key| {
            keys.push(key.to_vec());
            Ok(())
        })
        .unwrap();
    assert_eq!(keys, vec![b"\x1b[C".to_vec(), b"s".to_vec()]);
}

#[test]
fn already_selected_column_picker_uses_s_without_changing_the_model() {
    for screen in [
        EFFORT_SCREEN.replace("\r\n", "\n"),
        EFFORT_SCREEN.replace("\r\n", "\n").replace('\n', "\r\n"),
    ] {
        let mut picker = CommandPicker::new(&column_picker(), &target(), Some("high")).unwrap();
        picker.injected();
        let mut keys = Vec::new();
        picker
            .respond(&screen, |key| {
                keys.push(key.to_vec());
                Ok(())
            })
            .unwrap();
        assert_eq!(keys, vec![b"s".to_vec()]);
    }
}

#[test]
fn catalogue_labels_and_model_ids_match_lf_and_crlf_rows() {
    let declaration = commands().model.picker.unwrap();
    for screen in [
        MODEL_SCREEN.replace("\r\n", "\n"),
        MODEL_SCREEN.replace("\r\n", "\n").replace('\n', "\r\n"),
    ] {
        for (model, display_name) in [("opus", "Opus 5.5"), ("opaque-id", "Opus 5.5")] {
            let mut selection = target();
            selection.model = model.into();
            selection.display_name = display_name.into();
            let mut picker = CommandPicker::new(&declaration, &selection, None).unwrap();
            picker.injected();
            let mut keys = Vec::new();
            picker
                .respond(&screen, |key| {
                    keys.push(key.to_vec());
                    Ok(())
                })
                .unwrap();
            assert_eq!(keys, vec![b"\x1b[A".to_vec()], "{model} / {display_name}");
        }
        // Bare model id matches an exact bare label row, never a different version prefix.
        let bare_row = screen.replace("2.  Opus 5.5", "2.  Opus    ");
        let mut selection = target();
        selection.model = "opus".into();
        selection.display_name = "Custom label".into();
        let mut picker = CommandPicker::new(&declaration, &selection, None).unwrap();
        picker.injected();
        let mut keys = Vec::new();
        picker
            .respond(&bare_row, |key| {
                keys.push(key.to_vec());
                Ok(())
            })
            .unwrap();
        assert_eq!(keys, vec![b"\x1b[A".to_vec()]);
    }
}

#[test]
fn direct_effort_declaration_renders_target_and_confirms_captured_stdout() {
    let commands = commands();
    let plan = planned_commands(&commands, false, Some("high"), Some("medium"));
    assert_eq!(plan.len(), 1);
    assert_eq!(
        render_command(&plan[0].0.command, "haiku", plan[0].1).unwrap(),
        "/effort high"
    );
    assert!(plan[0].0.picker.is_none());
    assert!(plan[0].0.prompt.is_some());
    let pattern =
        confirmation_pattern(&plan[0].0.confirmation, "haiku", "Haiku 5.5", plan[0].1).unwrap();
    let captured = captured_picker!("effort-direct-confirmation.txt");
    assert!(captured
        .lines()
        .filter(|line| line.starts_with("Set effort level to high"))
        .any(|line| pattern.is_match(line)));
    assert!(!captured
        .lines()
        .filter(|line| line.starts_with("Set effort level to medium"))
        .any(|line| pattern.is_match(line)));
}
