use super::ChannelSourceStates;
use crate::channel_failure::{ChannelFailure, ChannelFailureKind, GIT_UNAVAILABLE};

const GIT_URL: &str = "https://example.test/fixture-channel.git";

#[test]
fn a_git_channel_without_git_is_a_quiet_unavailable_state() {
    let missing_git = ChannelFailure::fetch(GIT_UNAVAILABLE.into(), GIT_URL);
    assert_eq!(missing_git.kind, ChannelFailureKind::ToolUnavailable);

    let mut sources = ChannelSourceStates::default();
    sources.record("fixture-default", Err(missing_git.to_string()));
    sources.record("fixture-default", Err(missing_git.to_string()));
    sources.record("fixture-ok", Ok(()));
    sources.record(
        "fixture-down",
        Err(ChannelFailure::fetch("network unavailable".into(), GIT_URL).to_string()),
    );

    assert!(!sources.errors.contains_key("fixture-default"));
    assert!(sources.unavailable["fixture-default"].contains("example.test/fixture-channel.git"));
    assert!(!sources.unavailable.contains_key("fixture-ok"));
    assert!(!sources.errors.contains_key("fixture-ok"));
    assert!(sources.errors.contains_key("fixture-down"));
}
