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

fn parsed(outcome: Isolation) -> Isolated {
    match outcome {
        Isolation::Parsed(isolated) => isolated,
        Isolation::Failed { end, .. } => panic!("chunk failed whole up to {end}"),
    }
}

fn skipped_records(isolated: &Isolated) -> usize {
    isolated.skipped.iter().map(|skip| skip.records).sum()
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

    let isolated = parsed(parse_around_failure(&parse, &path, 0, end));
    assert_eq!(isolated.end, end);
    let expected: Vec<usize> = (0..64).filter(|n| *n != 37).collect();
    assert_eq!(numbers(&isolated.messages), expected);
    assert_eq!(isolated.skipped.len(), 1);
    let skip = &isolated.skipped[0];
    assert_eq!(
        (skip.start, skip.end, skip.records),
        (bounds[37], bounds[38], 1)
    );
    assert!(
        calls.get() <= 1 + 2 * 6,
        "halving stays logarithmic, made {} calls",
        calls.get()
    );
}

#[test]
fn a_provider_failing_on_every_input_stops_after_the_first_split() {
    let all: Vec<usize> = (0..4096).collect();
    let (_dir, path, bounds) = transcript(all.len(), &all);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    let end = *bounds.last().unwrap();
    assert!(matches!(
        parse_around_failure(&parse, &path, 0, end),
        Isolation::Failed { end: failed, records: 4096 } if failed == end
    ));
    assert_eq!(
        calls.get(),
        3,
        "only the first-split halves and one probe record are tried"
    );
}

#[test]
fn bad_records_in_both_halves_are_still_isolated() {
    let (_dir, path, bounds) = transcript(40, &[5, 30]);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    let end = *bounds.last().unwrap();

    let isolated = parsed(parse_around_failure(&parse, &path, 0, end));
    let expected: Vec<usize> = (0..40).filter(|n| *n != 5 && *n != 30).collect();
    assert_eq!(numbers(&isolated.messages), expected);
    assert_eq!(skipped_records(&isolated), 2);
    assert_eq!(isolated.end, end);
}

#[test]
fn a_failing_half_is_isolated_within_the_call_budget() {
    let tail: Vec<usize> = (128..256).collect();
    let (_dir, path, bounds) = transcript(256, &tail);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    let end = *bounds.last().unwrap();

    let isolated = parsed(parse_around_failure(&parse, &path, 0, end));
    let max_calls = 2 * 8 + 2 * MAX_ISOLATED_RECORDS;
    assert!(
        calls.get() <= max_calls,
        "a fully failing half must not cost one call per record, made {} calls",
        calls.get()
    );
    assert_eq!(numbers(&isolated.messages), (0..128).collect::<Vec<_>>());
    assert_eq!(skipped_records(&isolated), 128);
    assert_eq!(isolated.end, end);
}

#[test]
fn a_single_failed_record_is_a_chunk_failure() {
    let (_dir, path, bounds) = transcript(1, &[0]);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    assert!(matches!(
        parse_around_failure(&parse, &path, 0, bounds[1]),
        Isolation::Failed { end, records: 1 } if end == bounds[1]
    ));
    assert_eq!(calls.get(), 0);
}

#[test]
fn isolation_stays_inside_the_failed_range() {
    let (_dir, path, bounds) = transcript(10, &[2]);
    let calls = Cell::new(0);
    let parse = parser(&path, &calls);
    let isolated = parsed(parse_around_failure(&parse, &path, bounds[1], bounds[5]));
    assert_eq!(isolated.end, bounds[5]);
    assert_eq!(numbers(&isolated.messages), vec![1, 3, 4]);
    assert_eq!(skipped_records(&isolated), 1);
}
