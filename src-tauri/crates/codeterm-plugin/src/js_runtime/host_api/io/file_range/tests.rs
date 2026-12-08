use super::*;

const CLEF: &str = "\u{1D11E}";

fn range(text: &str, offset: u64, bytes: u64, size: u64, eof: bool) -> FileRange {
    FileRange {
        text: text.into(),
        offset,
        bytes,
        size,
        eof,
    }
}

#[test]
fn window_skips_a_leading_code_point_tail_and_reports_the_real_start() {
    let data = format!("a{CLEF}b").into_bytes();
    let size = data.len() as u64;
    assert_eq!(
        window(&data[2..], 2, size),
        range("b", 5, 1, size, true),
        "an offset inside the 4-byte clef resumes at the next code point"
    );
}

#[test]
fn window_drops_a_trailing_partial_sequence_before_eof_only() {
    let data = format!("ab{CLEF}").into_bytes();
    let size = data.len() as u64;
    assert_eq!(window(&data[..4], 0, size), range("ab", 0, 2, size, false));
    let next = window(&data[2..], 2, size);
    assert_eq!(next, range(CLEF, 2, 4, size, true));
    let mut truncated = data.clone();
    truncated.truncate(4);
    assert_eq!(
        window(&truncated, 0, 4),
        range("ab\u{FFFD}", 0, 4, 4, true),
        "a file that ends mid sequence decodes lossily and still reaches EOF"
    );
}

#[test]
fn window_decodes_invalid_bytes_lossily_and_counts_raw_bytes() {
    let data = [b'a', 0xFF, b'b'];
    assert_eq!(window(&data, 0, 10), range("a\u{FFFD}b", 0, 3, 10, false));
}

#[test]
fn window_keeps_trailing_bytes_that_can_never_start_a_code_point() {
    for invalid in [0xC0, 0xC1, 0xF5, 0xFF] {
        assert_eq!(
            window(&[b'a', invalid], 0, 10),
            range("a\u{FFFD}", 0, 2, 10, false),
            "{invalid:#x} is decoded now, not held back for bytes that cannot complete it"
        );
    }
}

#[test]
fn a_file_that_shrinks_under_the_read_ends_where_the_read_did() {
    assert_eq!(
        read_window(&b"ab"[..], 10, 5, 100).unwrap(),
        range("ab", 10, 2, 12, true),
        "sequential readers stop instead of retrying a stale size"
    );
    assert_eq!(
        read_window(&b""[..], 10, 5, 100).unwrap(),
        range("", 10, 0, 10, true)
    );
}

#[test]
fn chained_windows_cover_every_byte_exactly_once() {
    let text = format!("{CLEF}é-ascii-{CLEF}ж{CLEF}").repeat(37);
    let data = text.as_bytes();
    let size = data.len() as u64;
    for step in 4..=9 {
        let mut offset = 0u64;
        let mut joined = String::new();
        loop {
            let end = (offset + step).min(size) as usize;
            let part = window(&data[offset as usize..end], offset, size);
            assert_eq!(part.offset, offset, "a chained read starts on a boundary");
            joined.push_str(&part.text);
            offset = part.offset + part.bytes;
            if part.eof {
                break;
            }
        }
        assert_eq!(joined, text, "step {step} reassembles the text");
    }
}

#[test]
fn read_seeks_and_bounds_the_window_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.jsonl");
    std::fs::write(&path, format!("{{\"a\":1}}\n{CLEF}\n")).unwrap();
    let size = std::fs::metadata(&path).unwrap().len();
    assert_eq!(super::size(&path), Some(size));
    assert_eq!(
        read(&path, 0, 8).unwrap(),
        range("{\"a\":1}\n", 0, 8, size, false)
    );
    assert_eq!(read(&path, 9, 64).unwrap(), range("\n", 12, 1, size, true));
    assert_eq!(read(&path, 3, 0).unwrap(), range("", 3, 0, size, false));
    assert_eq!(
        read(&path, size + 5, 8).unwrap(),
        range("", size, 0, size, true)
    );
}

#[test]
fn read_and_size_refuse_missing_paths_and_directories() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(read(&dir.path().join("missing"), 0, 8), None);
    assert_eq!(size(&dir.path().join("missing")), None);
    assert_eq!(read(dir.path(), 0, 8), None);
    assert_eq!(size(dir.path()), None);
}

#[test]
fn concurrent_appends_keep_each_call_whole() {
    let dir = tempfile::tempdir().unwrap();
    let path = std::sync::Arc::new(dir.path().join("append.jsonl"));
    let writers: Vec<_> = (0..8)
        .map(|writer| {
            let path = path.clone();
            std::thread::spawn(move || {
                for record in 0..64 {
                    let line = format!(
                        "{{\"w\":{writer},\"r\":{record},\"pad\":\"{}\"}}\n",
                        "x".repeat(96)
                    );
                    assert!(append(&path, line.as_bytes()));
                }
            })
        })
        .collect();
    for writer in writers {
        writer.join().unwrap();
    }
    let text = std::fs::read_to_string(&*path).unwrap();
    let lines: Vec<_> = text.lines().collect();
    assert_eq!(lines.len(), 8 * 64);
    for line in lines {
        let value: serde_json::Value = serde_json::from_str(line).expect("no interleaved record");
        assert_eq!(value["pad"].as_str().unwrap().len(), 96);
    }
}

#[test]
fn append_creates_then_extends_and_reports_failure() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("new.log");
    assert!(append(&path, b"one\n"));
    assert!(append(&path, b"two\n"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "one\ntwo\n");
    assert!(
        !append(dir.path(), b"x"),
        "a directory cannot be appended to"
    );
}
