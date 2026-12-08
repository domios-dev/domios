use super::*;
use std::cell::Cell;
use std::io::Write;

/// Records `0..count`; the ones in `poisoned` make any range holding them fail.
fn transcript(
    count: usize,
    poisoned: &[usize],
) -> (tempfile::TempDir, std::path::PathBuf, Vec<u64>) {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("t.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    let mut bounds = vec![0];
    for index in 0..count {
        let kind = if poisoned.contains(&index) {
            "poison"
        } else {
            "row"
        };
        let line = format!("{{\"kind\":\"{kind}\",\"n\":{index}}}\n");
        file.write_all(line.as_bytes()).unwrap();
        bounds.push(bounds.last().unwrap() + line.len() as u64);
    }
    (dir, path, bounds)
}

fn parser<'a>(
    path: &'a Path,
    calls: &'a Cell<usize>,
) -> impl Fn(u64, u64) -> Result<Option<SessionDelta>, String> + 'a {
    move |from, budget| {
        calls.set(calls.get() + 1);
        let chunk = read_records_from(path, from, budget).map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&chunk.bytes);
        if text.contains("poison") {
            return Err("plugin returned invalid JSON".into());
        }
        let messages = text
            .lines()
            .map(|line| {
                let record: serde_json::Value = serde_json::from_str(line).unwrap();
                RichMessage {
                    role: "assistant".into(),
                    uuid: Some(record["n"].to_string()),
                    ..Default::default()
                }
            })
            .collect();
        Ok(Some(SessionDelta {
            new_offset: chunk.new_offset,
            messages,
        }))
    }
}

fn numbers(rows: &[RichMessage]) -> Vec<usize> {
    rows.iter()
        .map(|row| row.uuid.as_deref().unwrap().parse().unwrap())
        .collect()
}

#[test]
fn one_bad_record_is_skipped_and_every_other_record_parses_in_order() {
    let (_dir, path, bounds) = transcript(64, &[37]);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    let end = *bounds.last().unwrap();
    assert!(
        parse(0, end).is_err(),
        "the whole window fails without isolation"
    );

    let isolated = parse_around_failure(&parse, &path, 0, end).expect("other records parse");
    assert_eq!(isolated.end, end);
    let expected: Vec<usize> = (0..64).filter(|n| *n != 37).collect();
    assert_eq!(numbers(&isolated.messages), expected);
    assert_eq!(isolated.skipped.len(), 1);
    assert_eq!(
        (isolated.skipped[0].0, isolated.skipped[0].1),
        (bounds[37], bounds[38])
    );
    assert!(
        calls.get() <= 1 + 1 + 2 * 6,
        "halving stays logarithmic, made {} calls",
        calls.get()
    );
}

#[test]
fn a_chunk_where_nothing_parses_stays_a_failure() {
    let (_dir, path, bounds) = transcript(4, &[0, 1, 2, 3]);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    assert!(parse_around_failure(&parse, &path, 0, *bounds.last().unwrap()).is_none());
}

#[test]
fn isolation_stays_inside_the_failed_range() {
    let (_dir, path, bounds) = transcript(10, &[2]);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    let isolated = parse_around_failure(&parse, &path, bounds[1], bounds[5]).unwrap();
    assert_eq!(isolated.end, bounds[5]);
    assert_eq!(numbers(&isolated.messages), vec![1, 3, 4]);
    assert_eq!(isolated.skipped.len(), 1);
}
