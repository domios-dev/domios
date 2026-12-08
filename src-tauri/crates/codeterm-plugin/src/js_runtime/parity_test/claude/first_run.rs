use super::*;
use crate::provider::AgentProvider;

#[test]
fn first_run_prompt_and_response_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let fixtures = workspace_plugins_root().join("provider-claude/tests/fixtures/first-run");
    for (file, count) in [
        ("theme.txt", 7),
        ("theme-separated.txt", 7),
        ("login.txt", 3),
        ("login-separated-wrapped.txt", 3),
        ("security.txt", 1),
        ("bypass.txt", 2),
        ("bypass-separated.txt", 2),
    ] {
        let screen = std::fs::read_to_string(fixtures.join(file)).unwrap();
        let inactive = format!("{screen}\n❯ ready composer");
        assert_eq!(
            native.parse_prompt(&inactive),
            js.parse_prompt(&inactive),
            "{file} history"
        );
        let prompt = native.parse_prompt(&screen).expect(file);
        assert_eq!(prompt.options.len(), count, "{file}");
        assert_eq!(Some(prompt), js.parse_prompt(&screen), "{file}");
        let snapshot = crate::tab_state::TabStateSnapshot {
            tab_id: "fixture".into(),
            agent_type: "claude".into(),
            session_id: None,
            cwd: None,
            screen_text: screen.clone(),
        };
        assert_eq!(
            native.classify_tab_state(&snapshot),
            js.classify_tab_state(&snapshot),
            "{file} classification"
        );
        for index in 0..count {
            let expected = native.build_prompt_response(index, &screen);
            assert_eq!(
                expected,
                js.build_prompt_response(index, &screen),
                "{file} {index}"
            );
            assert_eq!(expected.last().map(Vec::as_slice), Some(b"\r".as_slice()));
            assert_eq!(expected.len(), index + 1);
        }
    }
}

#[test]
fn first_run_login_separators_wrapping_and_focus_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let screen = std::fs::read_to_string(
        workspace_plugins_root()
            .join("provider-claude/tests/fixtures/first-run/login-separated-wrapped.txt"),
    )
    .unwrap();
    let prompt = native.parse_prompt(&screen).unwrap();
    assert_eq!(prompt.options.len(), 3);
    assert_eq!(
        prompt.options[0].label,
        "Claude account with subscription · Individual, Team, or Enterprise"
    );
    assert_eq!(Some(prompt), js.parse_prompt(&screen));
    let focused = screen.replace("❯ 1.", "  1.").replace("  3.", "› 3.");
    assert_eq!(
        native.build_prompt_response(0, &focused),
        vec![b"\x1b[A".to_vec(), b"\x1b[A".to_vec(), b"\r".to_vec()]
    );
    assert_eq!(
        native.build_prompt_response(0, &focused),
        js.build_prompt_response(0, &focused)
    );
    for unknown in [
        screen.replace("  2.", "❯ 2."),
        screen.replace("  2.", "  4."),
    ] {
        assert_eq!(native.parse_prompt(&unknown), None);
        assert_eq!(js.parse_prompt(&unknown), None);
        assert!(native.build_prompt_response(0, &unknown).is_empty());
        assert!(js.build_prompt_response(0, &unknown).is_empty());
    }
}

#[test]
fn first_run_theme_separator_focus_and_short_menu_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let screen = std::fs::read_to_string(
        workspace_plugins_root()
            .join("provider-claude/tests/fixtures/first-run/theme-separated.txt"),
    )
    .unwrap();
    let focused = screen
        .replace('\r', "")
        .replace("❯ ✓ Auto", "    Auto")
        .replace("    Light mode\n", "❯ ✓ Light mode\n");
    assert_eq!(
        native.build_prompt_response(0, &focused),
        vec![b"\x1b[A".to_vec(), b"\x1b[A".to_vec(), b"\r".to_vec()]
    );
    assert_eq!(
        native.build_prompt_response(0, &focused),
        js.build_prompt_response(0, &focused)
    );
    let short = screen
        .lines()
        .filter(|row| !row.contains("colorblind-friendly") && !row.contains("ANSI colors only"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(native.parse_prompt(&short).unwrap().options.len(), 3);
    assert_eq!(native.parse_prompt(&short), js.parse_prompt(&short));
}

#[test]
fn oauth_text_entry_native_js_parity() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let screen = std::fs::read_to_string(
        workspace_plugins_root().join("provider-claude/tests/fixtures/first-run/oauth.txt"),
    )
    .unwrap();
    let stale = format!("{screen}\n❯ ready composer");
    let prompt = native.parse_prompt(&screen).expect("oauth prompt");
    assert_eq!(prompt.options.len(), 1);
    assert_eq!(Some(prompt), js.parse_prompt(&screen));
    assert_eq!(native.parse_prompt(&stale), js.parse_prompt(&stale));
    assert_eq!(
        native.build_prompt_response(0, &screen),
        vec![b"\x1b".to_vec()]
    );
    assert_eq!(
        native.build_prompt_response(0, &screen),
        js.build_prompt_response(0, &screen)
    );
    let entry = native.prompt_text_entry(&screen).expect("text entry");
    let link = entry.link.clone().expect("sign-in link");
    assert!(
        link.starts_with("https://claude.ai/oauth/authorize?")
            && link.ends_with("state=fixture-state")
    );
    assert_eq!(Some(entry), js.prompt_text_entry(&screen));
    assert_eq!(native.prompt_text_entry(&stale), None);
    assert_eq!(js.prompt_text_entry(&stale), None);
    for text in [" opaque#1 ", "é€𝄞", "", "a\nb", "a\u{1b}b"] {
        assert_eq!(
            native.text_prompt_response(text, &screen),
            js.text_prompt_response(text, &screen),
            "{text:?}"
        );
    }
    assert_eq!(
        native.text_prompt_response(" opaque#1 ", &screen),
        Some(vec![b"opaque#1".to_vec(), b"\r".to_vec()])
    );
    assert_eq!(native.text_prompt_response("opaque", &stale), None);
    assert_eq!(js.text_prompt_response("opaque", &stale), None);
}
