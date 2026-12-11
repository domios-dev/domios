use super::*;

const DAY: u64 = 24 * 60 * 60 * 1000;

#[test]
fn only_unprotected_closed_pads_age_out() {
    let closed = |days: u64| PadFacts {
        closed_for_ms: Some(days * DAY),
        ..PadFacts::default()
    };
    assert_eq!(decide(PadFacts::default()), PadDecision::Keep);
    assert_eq!(decide(closed(0)), PadDecision::Keep);
    assert_eq!(decide(closed(1)), PadDecision::AgeMedia);
    assert_eq!(decide(closed(7)), PadDecision::Delete);
    for protected in [
        PadFacts {
            live: true,
            ..closed(30)
        },
        PadFacts {
            pinned: true,
            ..closed(30)
        },
        PadFacts {
            referenced: true,
            ..closed(30)
        },
    ] {
        assert_eq!(decide(protected), PadDecision::Keep, "{protected:?}");
    }
    assert!(is_large_media(Path::new("shot.PNG"), LARGE_MEDIA_BYTES));
    assert!(!is_large_media(
        Path::new("shot.png"),
        LARGE_MEDIA_BYTES - 1
    ));
    assert!(!is_large_media(Path::new("report.md"), LARGE_MEDIA_BYTES));
}

#[test]
fn references_are_found_in_native_and_escaped_paths() {
    let candidates = HashSet::from(["aaaa".to_string(), "bbbb".to_string(), "cccc".to_string()]);
    let mut found = HashSet::new();
    mentioned_pads(
        br#"/h/runtime/agent-pads/aaaa/x.png C:\\\\runtime\\\\agent-pads\\\\bbbb\\\\y agent-pads/ccccd"#,
        &candidates,
        &mut found,
    );
    assert_eq!(
        found,
        HashSet::from(["aaaa".to_string(), "bbbb".to_string()])
    );
}
