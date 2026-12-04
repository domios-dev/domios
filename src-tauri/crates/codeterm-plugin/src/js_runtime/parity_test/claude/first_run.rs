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
        ("login.txt", 3),
        ("security.txt", 1),
        ("bypass.txt", 2),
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
