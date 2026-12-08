use super::{
    validate_manual_tab_title, validate_tab_title, MANUAL_TAB_TITLE_ERROR, MAX_TAB_TITLE_CHARS,
    TAB_TITLE_ERROR,
};

#[test]
fn accepts_one_word_and_rejects_prose() {
    assert!(validate_tab_title("Dalton").is_ok());
    assert_eq!(
        validate_tab_title("Warehouse party").unwrap_err(),
        TAB_TITLE_ERROR
    );
    assert_eq!(
        validate_tab_title("Review\u{00a0}queue").unwrap_err(),
        TAB_TITLE_ERROR
    );
}

#[test]
fn manual_titles_accept_spaces_but_reject_blank_control_and_overlong_values() {
    for title in [
        "Iris Sol",
        "Māra \u{0418}\u{0440}\u{0438}\u{0441}",
        "Name\u{00a0}Two",
    ] {
        assert!(validate_manual_tab_title(title).is_ok(), "{title:?}");
    }
    assert!(validate_manual_tab_title(&"a".repeat(MAX_TAB_TITLE_CHARS)).is_ok());
    for title in [
        "",
        "   ",
        "\u{00a0}",
        "line\nbreak",
        "tab\tname",
        "bell\u{7}",
        "line\u{2028}break",
        "paragraph\u{2029}break",
        &"a".repeat(MAX_TAB_TITLE_CHARS + 1),
    ] {
        assert_eq!(
            validate_manual_tab_title(title).unwrap_err(),
            MANUAL_TAB_TITLE_ERROR
        );
    }
}
