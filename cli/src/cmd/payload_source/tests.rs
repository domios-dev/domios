use super::*;

#[test]
fn message_body_reader_decodes_boms_removes_nuls_and_keeps_invalid_utf8_rejected() {
    let utf16 = |text: &str, little: bool| {
        let mut bytes = if little {
            vec![0xff, 0xfe]
        } else {
            vec![0xfe, 0xff]
        };
        for unit in text.encode_utf16() {
            bytes.extend(if little {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        bytes
    };
    let cases = [
        ("empty", Vec::new(), Some("")),
        (
            "utf8",
            "Привет 😀\r\n".as_bytes().to_vec(),
            Some("Привет 😀\r\n"),
        ),
        ("nul-only", vec![0, 0], Some("")),
        (
            "mixed-valid-text",
            b"UTF8\nU\0T\0F\0\n".to_vec(),
            Some("UTF8\nUTF\n"),
        ),
        (
            "utf8-bom-unchanged",
            b"\xef\xbb\xbfA".to_vec(),
            Some("\u{feff}A"),
        ),
        (
            "utf16-le",
            utf16("Привет\0 😀\n", true),
            Some("Привет 😀\n"),
        ),
        (
            "utf16-be",
            utf16("Привет\0 😀\n", false),
            Some("Привет 😀\n"),
        ),
        ("bom-only", vec![0xff, 0xfe], Some("")),
        ("invalid-utf8", vec![0x80], None),
        ("invalid-utf8-with-nul", vec![b'A', 0, 0xff], None),
        ("odd-utf16", vec![0xff, 0xfe, b'A'], None),
        ("unpaired-surrogate", vec![0xfe, 0xff, 0xd8, 0x00], None),
    ];
    let pad = tempfile::tempdir().unwrap();
    for (name, bytes, expected) in cases {
        fs::write(pad.path().join(name), &bytes).unwrap();
        let stdin = read_file_or_stdin_with("-", "--from-file", &mut bytes.as_slice());
        let file = read_from_pad_root(pad.path(), name);
        for result in [stdin, file] {
            match expected {
                Some(text) => assert_eq!(result.unwrap(), text, "{name}"),
                None => assert!(result.is_err(), "{name} must remain invalid"),
            }
        }
    }
}

#[test]
fn nested_utf8_is_preserved_and_traversal_is_rejected() {
    let temp = tempfile::tempdir().unwrap();
    let pad = temp.path().join("full-tab-id");
    fs::create_dir(&pad).unwrap();
    fs::create_dir(pad.join("nested")).unwrap();
    fs::write(pad.join("nested/report.md"), "quotes ` $ Привіт\n\n").unwrap();
    assert_eq!(
        read_from_pad_root(&pad, "nested/report.md").unwrap(),
        "quotes ` $ Привіт\n\n"
    );
    assert!(read_from_pad_root(&pad, "../other.md").is_err());
    assert!(read_from_pad_root(&pad, "nested").is_err());
    assert_eq!(
        read_from_pad_root(&pad, "nested/report.md").unwrap(),
        "quotes ` $ Привіт\n\n"
    );
}

#[test]
fn current_pad_never_falls_back_without_current_tab_identity() {
    let old = std::env::var_os("CODETERM_TAB_ID");
    std::env::remove_var("CODETERM_TAB_ID");
    assert!(current_pad()
        .unwrap_err()
        .contains("focused-tab fallback is not allowed"));
    if let Some(value) = old {
        std::env::set_var("CODETERM_TAB_ID", value);
    }
}

#[test]
fn pad_enumeration_keeps_the_canonical_root_display_normalization_would_break() {
    let temp = tempfile::tempdir().unwrap();
    let pad = temp.path().join("containment-full-tab-id");
    fs::create_dir(&pad).unwrap();
    fs::create_dir(pad.join("nested")).unwrap();
    fs::write(pad.join("nested/report.md"), "body").unwrap();
    let canonical = pad.canonicalize().unwrap();

    let mut files = Vec::new();
    collect(&canonical, &canonical, &mut files).unwrap();
    assert_eq!(files, vec![PathBuf::from("nested").join("report.md")]);

    let displayed = PathBuf::from(display_pad_path(&canonical));
    let mut from_displayed_root = Vec::new();
    let result = collect(&displayed, &canonical, &mut from_displayed_root);
    if cfg!(windows) {
        assert_eq!(
            result.unwrap_err(),
            "AgentPad entry escapes the current pad",
            "the display form is not a containment root on Windows"
        );
    } else {
        assert_eq!(displayed, canonical);
        result.unwrap();
    }
}

#[cfg(unix)]
#[test]
fn symlink_escape_is_rejected_before_read() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let pad = temp.path().join("full-tab-symlink");
    fs::create_dir(&pad).unwrap();
    let outside = temp.path().join("outside.md");
    fs::write(&outside, "outside").unwrap();
    symlink(outside, pad.join("escape.md")).unwrap();
    assert!(read_from_pad_root(&pad, "escape.md").is_err());
    assert!(read_from_pad_root(&pad, pad.join("escape.md").to_str().unwrap()).is_err());
}

#[test]
fn message_file_dash_reads_stdin() {
    for option in ["--message-file", "--from-file", "--from-pad", "--stdin"] {
        let expected = "quoted `body` $value\r\nλ😀\n";
        let mut stdin = std::io::Cursor::new(expected);
        assert_eq!(
            read_file_or_stdin_with("-", option, &mut stdin)
                .unwrap()
                .as_bytes(),
            expected.as_bytes()
        );
    }
}

#[test]
fn absolute_sources_are_confined_to_the_callers_pad() {
    let temp = tempfile::tempdir().unwrap();
    let pad = temp.path().join("caller");
    fs::create_dir(&pad).unwrap();
    let own = pad.join("note.md");
    fs::write(&own, "round note").unwrap();
    let outside = temp.path().join("note.md");
    fs::write(&outside, "foreign").unwrap();
    assert_eq!(
        read_from_pad_root(&pad, own.to_str().unwrap()).unwrap(),
        "round note"
    );
    assert!(read_from_pad_root(&pad, outside.to_str().unwrap()).is_err());
    assert!(read_from_pad_root(&pad, pad.to_str().unwrap()).is_err());
    assert!(read_from_pad_root(&pad, pad.join("../note.md").to_str().unwrap()).is_err());
}
