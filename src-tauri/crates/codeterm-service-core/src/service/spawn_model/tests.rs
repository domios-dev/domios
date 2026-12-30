use super::*;

#[test]
fn normalization_keeps_exact_versions_dates_and_context() {
    for model in [
        "claude-opus-5-6",
        "claude-opus-5-6-20261221",
        "claude-opus-5-6[1m]",
    ] {
        assert_eq!(normalize_session_model(model), model);
    }
    for (model, expected) in [
        ("Opus", "opus"),
        (" Fable ", "fable"),
        ("Opus[1M]", "opus[1m]"),
    ] {
        assert_eq!(normalize_session_model(model), expected);
    }
    assert_eq!(normalize_session_model("GPT-5-Codex"), "GPT-5-Codex");
    assert_eq!(normalize_session_model("  qwen3-coder  "), "qwen3-coder");
}

#[test]
fn declared_substitution_is_a_failure_and_default_substitution_a_warning() {
    assert_eq!(unrequested_substitution_severity(Some("opus")), "error");
    for planned in [None, Some(""), Some("   ")] {
        assert_eq!(unrequested_substitution_severity(planned), "warning");
    }
}
