use super::*;
use codeterm_provider_signals::ApiErrorKind;

#[test]
fn parity_provider_access_error_fixtures() {
    if require_plugins().is_none() {
        return;
    }
    let native = crate::agent_claude::ClaudeProvider::new();
    let claude = load_js("claude");
    let codex = load_js("codex");
    let fixtures: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(
            workspace_plugins_root().join("provider-shared/access-errors.json"),
        )
        .unwrap(),
    )
    .unwrap();
    for fixture in fixtures.as_array().unwrap() {
        let claude_record = &fixture["claude"];
        let expected: Option<ApiErrorKind> =
            serde_json::from_value(fixture["expected"].clone()).unwrap();
        let observations = [
            native.parse_session_observations(claude_record),
            claude.parse_session_observations(claude_record),
            codex.parse_session_observations(&fixture["codex"]),
        ];
        assert_eq!(observations[0], observations[1]);
        for observation in observations {
            if fixture["absent"] == true {
                assert!(observation.is_none());
            } else {
                let observation = observation.unwrap();
                assert_eq!(observation.api_error, expected);
                assert_eq!(observation.clears_api_error, fixture["clears"] == true);
            }
        }
    }
}

#[test]
fn parity_claude_fermi_org_disabled_access_fixture() {
    if require_plugins().is_none() {
        return;
    }
    let native = crate::agent_claude::ClaudeProvider::new();
    let js = load_js("claude");
    let recorded =
        workspace_plugins_root().join("provider-claude/tests/fixtures/access-lost/fermi.jsonl");
    for (path, kind, page) in [
        (recorded.clone(), ApiErrorKind::Authentication, None),
        (
            recorded.with_file_name("billing.json"),
            ApiErrorKind::Billing,
            Some("/settings/billing"),
        ),
    ] {
        let fixture = std::fs::read_to_string(path).unwrap();
        let mut refusals = 0;
        for line in fixture.lines() {
            let record: serde_json::Value = serde_json::from_str(line).unwrap();
            let observation = native.parse_session_observations(&record);
            assert_eq!(observation, js.parse_session_observations(&record));
            if record["isApiErrorMessage"] == true {
                refusals += 1;
                let observation = observation.unwrap();
                assert_eq!(observation.api_error, Some(kind));
                assert_eq!(observation.action_url.is_some(), page.is_some());
                assert!(page.is_none_or(|page| observation.action_url.unwrap().ends_with(page)));
            }
        }
        assert_eq!(refusals, 1);
    }
}
