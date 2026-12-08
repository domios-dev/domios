use super::repair_lone_surrogates;
use std::borrow::Cow;

/// JSON text of one `\uXXXX` escape, built so no escape sits literally in this file.
fn esc(unit: u16) -> String {
    format!("{}u{unit:04x}", char::from(0x5c_u8))
}

fn quoted(parts: &[&str]) -> String {
    format!("\"{}\"", parts.concat())
}

fn decoded(json: &str) -> String {
    serde_json::from_str(&repair_lone_surrogates(json)).expect("repaired JSON decodes")
}

#[test]
fn lone_surrogate_escapes_decode_to_replacement_characters() {
    let (high, low) = (esc(0xD83D), esc(0xDE00));
    let lone_high = quoted(&["a", &high, " b"]);
    assert!(serde_json::from_str::<String>(&lone_high).is_err());
    assert_eq!(decoded(&lone_high), "a\u{FFFD} b");
    assert_eq!(decoded(&quoted(&[&low, "b"])), "\u{FFFD}b");
    let upper_high = format!("{}uD83D", char::from(0x5c_u8));
    assert_eq!(decoded(&quoted(&["end", &upper_high])), "end\u{FFFD}");
    assert_eq!(decoded(&quoted(&[&high, &high, &low])), "\u{FFFD}\u{1F600}");
    assert_eq!(decoded(&quoted(&[&low, &high])), "\u{FFFD}\u{FFFD}");
}

#[test]
fn well_formed_documents_are_borrowed_unchanged() {
    let backslash = char::from(0x5c_u8).to_string();
    let pair = quoted(&[&esc(0xD83D), &esc(0xDE00), " pair"]);
    let escaped_backslash = quoted(&[&backslash, &esc(0xD83D), " is literal text"]);
    let mixed = format!(
        "{{\"a\":{},\"b\":[{}]}}",
        quoted(&[&esc(0x00E9), &backslash, "n"]),
        quoted(&[&backslash, &backslash])
    );
    for json in [
        "\"plain\"".to_owned(),
        pair,
        escaped_backslash,
        mixed,
        "\"\u{1F600} raw\"".to_owned(),
    ] {
        assert!(
            matches!(repair_lone_surrogates(&json), Cow::Borrowed(_)),
            "{json}"
        );
        assert!(
            serde_json::from_str::<serde_json::Value>(&json).is_ok(),
            "{json}"
        );
    }
}

#[test]
fn repair_keeps_the_surrounding_document() {
    let json = format!(
        "{{\"rows\":[{{\"summary\":{}}},{{\"summary\":{}}}],\"new_offset\":42}}",
        quoted(&["echo ", &esc(0xD83D)]),
        quoted(&["ok ", &esc(0x00E9)])
    );
    let value: serde_json::Value = serde_json::from_str(&repair_lone_surrogates(&json)).unwrap();
    assert_eq!(value["rows"][0]["summary"], "echo \u{FFFD}");
    assert_eq!(value["rows"][1]["summary"], "ok \u{e9}");
    assert_eq!(value["new_offset"], 42);
}
