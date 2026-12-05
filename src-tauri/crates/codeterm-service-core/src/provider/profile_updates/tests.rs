use super::parse_latest;

#[test]
fn registry_answer_must_match_exact_package_and_valid_version() {
    assert_eq!(
        parse_latest(
            "@scope/agent",
            br#"{"name":"@scope/agent","version":"1.2.3"}"#
        )
        .as_deref(),
        Some("1.2.3")
    );
    assert_eq!(
        parse_latest(
            "@scope/agent",
            br#"{"name":"@scope/other","version":"1.2.3"}"#
        ),
        None
    );
    assert_eq!(
        parse_latest(
            "@scope/agent",
            br#"{"name":"@scope/agent","version":"bad"}"#
        ),
        None
    );
    assert_eq!(parse_latest("@scope/agent", b"not json"), None);
}
