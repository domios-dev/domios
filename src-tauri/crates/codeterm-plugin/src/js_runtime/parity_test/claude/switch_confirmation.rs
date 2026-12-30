use super::*;

#[test]
fn during_turn_command_capability_native_js_parity() {
    assert!(require_plugins().is_some(), "bundled plugin is required");
    let (native, js) = pair();
    for (model, label) in [
        ("sonnet", Some("Sonnet (CLI alias)")),
        ("haiku", Some("Haiku (CLI alias)")),
        ("claude-opus-5-6", Some("Opus 5.6")),
        ("unknown", None),
    ] {
        assert_eq!(native.model_switch_terminal_label(model).as_deref(), label);
        assert_eq!(js.model_switch_terminal_label(model).as_deref(), label);
    }
    let provider_id = js.id().to_string();
    let native = native.model_switch_commands().unwrap();
    let js = js.model_switch_commands().unwrap();
    assert!(native.during_turn);
    assert_eq!(native, js);
    let current_picker = provider_fixture(&provider_id, "model-switch/live-2.1.332-picker.txt");
    let picker_336 = provider_fixture(&provider_id, "model-switch/live-2.1.336-picker.txt");
    let picker_336_ascii =
        provider_fixture(&provider_id, "model-switch/live-2.1.336-picker-ascii.txt");
    let picker: crate::provider::ModelSwitchPicker = serde_json::from_str(&provider_fixture(
        &provider_id,
        "model-switch/picker-declaration.json",
    ))
    .unwrap();
    for commands in [&native, &js] {
        assert_eq!(commands.model.command, "/model {model}");
        assert!(commands.model.picker.is_none());
        let screen_regex = regex::Regex::new(&picker.screen_regex).unwrap();
        assert!(screen_regex.is_match(&current_picker));
        assert!(screen_regex.is_match(&picker_336));
        assert!(screen_regex.is_match(&picker_336_ascii));
        assert!(
            !screen_regex.is_match(&current_picker.replace("s to use this session only · ", ""))
        );
        let failure_regex = regex::Regex::new(commands.model.failure.as_deref().unwrap()).unwrap();
        assert!(failure_regex.is_match("Kept model as `Sonnet 5.5`"));
    }
    assert!(native.model.prompt.is_some());
    assert!(native.effort.as_ref().unwrap().prompt.is_some());
    assert_eq!(native.transcript.additional_record_sources.len(), 1);
    let mut value = serde_json::to_value(native).unwrap();
    value.as_object_mut().unwrap().remove("duringTurn");
    let undeclared: crate::provider::ModelSwitchCommands = serde_json::from_value(value).unwrap();
    assert!(!undeclared.during_turn);
}

#[test]
fn switch_confirmation_prompt_native_js_parity() {
    assert!(require_plugins().is_some(), "bundled plugin is required");
    let (native, js) = pair();
    assert_eq!(native.model_switch_commands(), js.model_switch_commands());
    let screen =
        provider_fixture(js.id(), "model-switch/sonnet-confirmation.txt").replace("\r\n", "\n");
    for frame in [screen.clone(), screen.replace('\n', "\r\n")] {
        for selection in ["sonnet", "foreign"] {
            let expected = native.parse_switch_confirmation_prompt(&frame, selection);
            assert_eq!(
                js.parse_switch_confirmation_prompt(&frame, selection),
                expected
            );
            assert_eq!(expected.is_some(), selection == "sonnet");
        }
        for changed in [format!("{frame}\n❯ "), frame.replace("❯ 1.", "  1.")] {
            assert!(native
                .parse_switch_confirmation_prompt(&changed, "sonnet")
                .is_none());
            assert!(js
                .parse_switch_confirmation_prompt(&changed, "sonnet")
                .is_none());
        }
    }
    let synthetic = "Opaque header?\nOpaque context\n❯ 1. opaque high\n  2. opaque alternate";
    let prompt = native
        .parse_switch_confirmation_prompt(synthetic, "high")
        .unwrap();
    assert_eq!(
        js.parse_switch_confirmation_prompt(synthetic, "high"),
        Some(prompt)
    );
}

#[test]
fn cached_switch_confirmation_native_js_parity() {
    assert!(require_plugins().is_some(), "bundled plugin is required");
    let (native, js) = pair();
    let screen = provider_fixture(js.id(), "model-switch/cached-sonnet-confirmation.txt");
    for provider in [&native as &dyn AgentProvider, &js] {
        let prompt = provider
            .parse_switch_confirmation_prompt(&screen, "sonnet")
            .unwrap();
        assert_eq!(prompt.options.len(), 2);
        assert_eq!(
            provider.live_prompt_response(0, &screen),
            Some(vec![b"\r".to_vec()])
        );
        assert!(provider
            .parse_switch_confirmation_prompt(&screen, "opus")
            .is_none());
        assert!(provider
            .parse_switch_confirmation_prompt("composer", "sonnet")
            .is_none());
    }
}

#[test]
fn parse_model_command_fixture_with_native_and_flatten_parity() {
    require_plugins().expect("bundled plugins are required for the model-command fixture");
    let (native, js) = pair();
    let fixture_path =
        plugin_fixture_root().join("tests/fixtures/model-switch/live-2.1.336-records.jsonl");
    let contents = std::fs::read_to_string(&fixture_path).unwrap();
    let total = contents.len() as u64;

    let source = js
        .record_source("sessionTranscript")
        .expect("provider declares sessionTranscript record source");
    let window =
        crate::jsonl_window::records::read_records(&fixture_path, 0, total, source, None).unwrap();
    let from_records = js
        .parse_session_records(&window)
        .expect("model-command fixture must parse cleanly via parse_session_records");
    let from_delta = js.parse_session_delta(&fixture_path, 0);
    assert_eq!(from_records.new_offset, total);
    assert_eq!(
        serde_json::to_value(&from_records).unwrap(),
        serde_json::to_value(&from_delta).unwrap(),
        "parse_session_records and parse_session_delta must agree on model-command fixture"
    );

    let msgs: Vec<_> = from_records
        .messages
        .iter()
        .enumerate()
        .flat_map(|(i, r)| crate::rich_to_chat::rich_to_chat_msgs(r, i))
        .collect();
    let markers: Vec<_> = msgs
        .iter()
        .filter(|m| m.system_subtype.as_deref() == Some("model_switch"))
        .collect();
    assert_eq!(markers.len(), 4);
    assert!(markers
        .iter()
        .all(|m| m.kind == "system" && m.content.is_empty()));
    assert_eq!(
        markers[0].tool_input,
        Some(serde_json::json!({ "action": "kept", "model": "Sonnet 5.5" }))
    );
    assert_eq!(
        markers[1].tool_input,
        Some(serde_json::json!({ "action": "switched", "model": "Opus 5.5" }))
    );
    assert_eq!(
        markers[2].tool_input,
        Some(serde_json::json!({ "action": "switched", "model": "Fable 5.2" }))
    );
    assert_eq!(
        markers[3].tool_input,
        Some(serde_json::json!({ "action": "switched", "model": "Sonnet 5.5" }))
    );
    // Model echo rows are suppressed; non-model /effort command and stdout remain intact.
    assert!(msgs
        .iter()
        .all(|m| m.system_subtype.as_deref() != Some("model_switch_command")));
    assert!(msgs
        .iter()
        .any(|m| m.kind == "user" && m.content.contains("<command-name>/effort</command-name>")));
    assert!(msgs
        .iter()
        .any(|m| m.kind == "local_command" && m.content.contains("Set effort level to high")));
    assert!(msgs.iter().any(|m| m.kind == "user"
        && m.content == "Why did Claude print <local-command-stdout>Kept model as `Sonnet 5.5`</local-command-stdout>?"));

    let native_search = native.parse_session_messages(&fixture_path).unwrap();
    let js_search = js.parse_session_messages(&fixture_path).unwrap();
    assert_eq!(
        serde_json::to_value(&native_search).unwrap(),
        serde_json::to_value(&js_search).unwrap(),
        "native and JS parse_session_messages must agree on model-command fixture"
    );
    assert_eq!(native_search.len(), 5);
}
