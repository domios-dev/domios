use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};

use super::{removed_id, ChatMsg, META_PREFIX, REMOVED_PREFIX};

const VERSION_PREFIX: &str = "{\"_version\":";
const MAX_RECORD_BYTES: u64 = codeterm_plugin::jsonl_window::MAX_RECORD_BYTES;

#[derive(serde::Serialize, serde::Deserialize)]
struct Version {
    id: String,
    base: u64,
    edits: Vec<Edit>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
enum Key {
    Field(String),
    Index(usize),
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Edit {
    Set {
        path: Vec<Key>,
        value: serde_json::Value,
    },
    Remove {
        path: Vec<Key>,
    },
    Splice {
        path: Vec<Key>,
        start: usize,
        end: usize,
        insert: String,
    },
    Truncate {
        path: Vec<Key>,
        length: usize,
    },
    Append {
        path: Vec<Key>,
        values: Vec<serde_json::Value>,
    },
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Envelope {
    _version: Version,
}

#[derive(serde::Deserialize)]
struct RecordId {
    id: String,
}

pub(super) fn message_id(line: &str) -> io::Result<String> {
    if line.starts_with(VERSION_PREFIX) {
        Ok(serde_json::from_str::<Envelope>(line)
            .map_err(io::Error::other)?
            ._version
            .id)
    } else {
        Ok(serde_json::from_str::<RecordId>(line)
            .map_err(io::Error::other)?
            .id)
    }
}

/// A record's id and the order number it states; a version that leaves the number alone states none.
pub(super) fn placement(line: &str) -> io::Result<(String, Option<i64>)> {
    #[derive(serde::Deserialize)]
    struct Placed {
        id: String,
        #[serde(default)]
        seq: i64,
    }
    if !line.starts_with(VERSION_PREFIX) {
        let row = serde_json::from_str::<Placed>(line).map_err(io::Error::other)?;
        return Ok((row.id, Some(row.seq)));
    }
    let version = serde_json::from_str::<Envelope>(line)
        .map_err(io::Error::other)?
        ._version;
    let seq = version.edits.iter().find_map(|edit| match edit {
        Edit::Set { path, value } => match path.as_slice() {
            [Key::Field(field)] if field == "seq" => value.as_i64(),
            _ => None,
        },
        _ => None,
    });
    Ok((version.id, seq))
}

pub(super) fn base(line: &str) -> io::Result<Option<u64>> {
    if !line.starts_with(VERSION_PREFIX) {
        return Ok(None);
    }
    serde_json::from_str::<Envelope>(line)
        .map(|record| Some(record._version.base))
        .map_err(io::Error::other)
}

pub(super) fn delta(id: &str, base: u64, before: &str, after: &str) -> io::Result<String> {
    let before = serde_json::from_str(before).map_err(io::Error::other)?;
    let after = serde_json::from_str(after).map_err(io::Error::other)?;
    let mut edits = Vec::new();
    diff(&before, &after, &mut Vec::new(), &mut edits);
    serde_json::to_string(&Envelope {
        _version: Version {
            id: id.into(),
            base,
            edits,
        },
    })
    .map_err(io::Error::other)
}

fn diff(
    before: &serde_json::Value,
    after: &serde_json::Value,
    path: &mut Vec<Key>,
    edits: &mut Vec<Edit>,
) {
    use serde_json::Value;
    if before == after {
        return;
    }
    match (before, after) {
        (Value::Object(before), Value::Object(after)) => {
            for (key, value) in after {
                path.push(Key::Field(key.clone()));
                if let Some(previous) = before.get(key) {
                    diff(previous, value, path, edits);
                } else {
                    edits.push(Edit::Set {
                        path: path.clone(),
                        value: value.clone(),
                    });
                }
                path.pop();
            }
            for key in before.keys().filter(|key| !after.contains_key(*key)) {
                path.push(Key::Field(key.clone()));
                edits.push(Edit::Remove { path: path.clone() });
                path.pop();
            }
        }
        (Value::Array(before), Value::Array(after)) => {
            for (index, (previous, value)) in before.iter().zip(after).enumerate() {
                path.push(Key::Index(index));
                diff(previous, value, path, edits);
                path.pop();
            }
            if after.len() < before.len() {
                edits.push(Edit::Truncate {
                    path: path.clone(),
                    length: after.len(),
                });
            } else if after.len() > before.len() {
                edits.push(Edit::Append {
                    path: path.clone(),
                    values: after[before.len()..].to_vec(),
                });
            }
        }
        (Value::String(before), Value::String(after)) => {
            let mut start = before
                .bytes()
                .zip(after.bytes())
                .take_while(|(a, b)| a == b)
                .count();
            while !before.is_char_boundary(start) || !after.is_char_boundary(start) {
                start -= 1;
            }
            let mut suffix = before.as_bytes()[start..]
                .iter()
                .rev()
                .zip(after.as_bytes()[start..].iter().rev())
                .take_while(|(a, b)| a == b)
                .count();
            while !before.is_char_boundary(before.len() - suffix)
                || !after.is_char_boundary(after.len() - suffix)
            {
                suffix -= 1;
            }
            edits.push(Edit::Splice {
                path: path.clone(),
                start,
                end: before.len() - suffix,
                insert: after[start..after.len() - suffix].into(),
            });
        }
        _ => edits.push(Edit::Set {
            path: path.clone(),
            value: after.clone(),
        }),
    }
}

fn target<'a>(
    mut value: &'a mut serde_json::Value,
    path: &[Key],
) -> io::Result<&'a mut serde_json::Value> {
    for key in path {
        value = match key {
            Key::Field(key) => value.get_mut(key),
            Key::Index(index) => value.get_mut(*index),
        }
        .ok_or_else(|| io::Error::other("invalid history version path"))?;
    }
    Ok(value)
}

fn apply(value: &mut serde_json::Value, edit: Edit) -> io::Result<()> {
    let invalid = || io::Error::other("invalid history version edit");
    match edit {
        Edit::Set {
            path,
            value: replacement,
        } => {
            if let Some((last, parent)) = path.split_last() {
                let parent = target(value, parent)?;
                match last {
                    Key::Field(key) => {
                        parent
                            .as_object_mut()
                            .ok_or_else(invalid)?
                            .insert(key.clone(), replacement);
                    }
                    Key::Index(index) => {
                        *parent.get_mut(*index).ok_or_else(invalid)? = replacement;
                    }
                }
            } else {
                *value = replacement;
            }
        }
        Edit::Remove { path } => {
            let (Key::Field(key), parent) = path.split_last().ok_or_else(invalid)? else {
                return Err(invalid());
            };
            target(value, parent)?
                .as_object_mut()
                .ok_or_else(invalid)?
                .remove(key);
        }
        Edit::Splice {
            path,
            start,
            end,
            insert,
        } => {
            let serde_json::Value::String(text) = target(value, &path)? else {
                return Err(invalid());
            };
            if start > end || !text.is_char_boundary(start) || !text.is_char_boundary(end) {
                return Err(invalid());
            }
            text.replace_range(start..end, &insert);
        }
        Edit::Truncate { path, length } => {
            target(value, &path)?
                .as_array_mut()
                .ok_or_else(invalid)?
                .truncate(length);
        }
        Edit::Append { path, values } => {
            target(value, &path)?
                .as_array_mut()
                .ok_or_else(invalid)?
                .extend(values);
        }
    }
    Ok(())
}

fn record(file: &mut std::fs::File, at: u64) -> io::Result<String> {
    file.seek(SeekFrom::Start(at))?;
    let mut bytes = Vec::new();
    BufReader::new(file.take(MAX_RECORD_BYTES)).read_until(b'\n', &mut bytes)?;
    if bytes.pop() != Some(b'\n') {
        return Err(io::Error::other("uncommitted history record"));
    }
    String::from_utf8(bytes).map_err(io::Error::other)
}

pub(super) fn resolve(file: &mut std::fs::File, mut at: u64, id: &str) -> io::Result<String> {
    let mut pending = Vec::new();
    let mut scanned = 0;
    let full = loop {
        let line = record(file, at)?;
        scanned += line.len() as u64;
        if scanned > 2 * MAX_RECORD_BYTES {
            return Err(io::Error::other("history version chain exceeds byte limit"));
        }
        if message_id(&line)? != id {
            return Err(io::Error::other("history version identity mismatch"));
        }
        if !line.starts_with(VERSION_PREFIX) {
            break line;
        }
        let version = serde_json::from_str::<Envelope>(&line)
            .map_err(io::Error::other)?
            ._version;
        if version.base >= at {
            return Err(io::Error::other(
                "history version must refer to an earlier record",
            ));
        }
        at = version.base;
        pending.push(version);
    };
    let mut value: serde_json::Value = serde_json::from_str(&full).map_err(io::Error::other)?;
    for version in pending.into_iter().rev() {
        for edit in version.edits {
            apply(&mut value, edit)?;
        }
    }
    let message: ChatMsg = serde_json::from_value(value.clone()).map_err(io::Error::other)?;
    if message.id != id {
        return Err(io::Error::other("history version changed identity"));
    }
    serde_json::to_string(&value).map_err(io::Error::other)
}

pub(super) fn fold(
    file: &mut std::fs::File,
    bytes: &[u8],
    base: u64,
) -> io::Result<(Vec<ChatMsg>, Vec<u64>)> {
    let mut order = Vec::<(String, u64)>::new();
    let mut latest = HashMap::new();
    let mut offset = base;
    for raw in bytes.split_inclusive(|byte| *byte == b'\n') {
        let start = offset;
        offset += raw.len() as u64;
        if raw.last() != Some(&b'\n') {
            break;
        }
        let Ok(line) = std::str::from_utf8(raw) else {
            continue;
        };
        let line = line.trim();
        if line.is_empty() || line.starts_with(META_PREFIX) {
            continue;
        }
        if line.starts_with(REMOVED_PREFIX) {
            if let Some(id) = removed_id(line) {
                latest.remove(&id);
                order.retain(|(kept, _)| *kept != id);
            }
        } else if let Ok(id) = message_id(line) {
            if !latest.contains_key(&id) {
                order.push((id.clone(), start));
            }
            latest.insert(id, start);
        }
    }
    order
        .into_iter()
        .map(|(id, first)| {
            let at = latest[&id];
            let line = resolve(file, at, &id)?;
            let message = serde_json::from_str::<ChatMsg>(&line).map_err(io::Error::other)?;
            Ok((message.with_segments(), first))
        })
        .collect::<io::Result<Vec<_>>>()
        .map(|rows| rows.into_iter().unzip())
}

const CAPTURE_RECORD_BYTES: u64 = 8 * 1024 * 1024;
const CAPTURE_MAX_RECORDS: usize = 131_072;
const CAPTURE_ACTIVE_ROWS: usize = 8_192;
const CAPTURE_REWRITE_BYTES: u64 = 1024 * 1024 * 1024;

pub(super) fn fold_complete(
    mut reader: impl BufRead,
    expected_bytes: u64,
) -> Result<Vec<ChatMsg>, super::CaptureFailure> {
    use super::{CaptureFailure, CAPTURE_LOG_BYTES, MAX_META_BYTES};
    use serde_json::Value;
    struct ActiveRecord {
        start: u64,
        latest: u64,
        json: String,
    }
    let invalid = |_| CaptureFailure::Unreadable;
    let mut active = HashMap::<String, ActiveRecord>::new();
    let mut offset = 0;
    let mut record_count = 0;
    let mut retained_bytes = 0;
    let mut rewrite_bytes = 0_u64;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let count = (&mut reader)
            .take(CAPTURE_RECORD_BYTES + 1)
            .read_until(b'\n', &mut raw)
            .map_err(super::capture_io)?;
        if count == 0 {
            break;
        }
        let start = offset;
        offset += count as u64;
        record_count += 1;
        if offset > expected_bytes
            || record_count > CAPTURE_MAX_RECORDS
            || count as u64 > CAPTURE_RECORD_BYTES
            || raw.last() != Some(&b'\n')
        {
            return Err(CaptureFailure::Incomplete);
        }
        let line = std::str::from_utf8(&raw)
            .map_err(|_| CaptureFailure::Unreadable)?
            .trim();
        if line.starts_with(META_PREFIX) {
            if count as u64 > MAX_META_BYTES {
                return Err(CaptureFailure::Incomplete);
            }
            let value: Value = serde_json::from_str(line).map_err(invalid)?;
            if start != 0 || !value["_meta"].is_object() {
                return Err(CaptureFailure::Unreadable);
            }
        } else if line.starts_with(REMOVED_PREFIX) {
            let id = removed_id(line).ok_or(CaptureFailure::Unreadable)?;
            let removed = active.remove(&id).ok_or(CaptureFailure::Unreadable)?;
            retained_bytes -= removed.json.len() as u64;
        } else if line.starts_with(VERSION_PREFIX) {
            let version = serde_json::from_str::<Envelope>(line)
                .map_err(invalid)?
                ._version;
            let previous = active
                .get_mut(&version.id)
                .filter(|record| record.latest == version.base)
                .ok_or(CaptureFailure::Unreadable)?;
            rewrite_bytes = rewrite_bytes.saturating_add(
                (previous.json.len() as u64 + count as u64)
                    .saturating_mul(version.edits.len() as u64 + 1),
            );
            if rewrite_bytes > CAPTURE_REWRITE_BYTES {
                return Err(CaptureFailure::Incomplete);
            }
            let mut value: Value = serde_json::from_str(&previous.json).map_err(invalid)?;
            for edit in version.edits {
                apply(&mut value, edit).map_err(|_| CaptureFailure::Unreadable)?;
            }
            let message = <ChatMsg as serde::Deserialize>::deserialize(&value).map_err(invalid)?;
            if message.id != version.id {
                return Err(CaptureFailure::Unreadable);
            }
            let updated = serde_json::to_string(&value).map_err(invalid)?;
            if updated.len() as u64 > CAPTURE_RECORD_BYTES {
                return Err(CaptureFailure::Incomplete);
            }
            retained_bytes = retained_bytes - previous.json.len() as u64 + updated.len() as u64;
            previous.latest = start;
            previous.json = updated;
        } else {
            let message: ChatMsg = serde_json::from_str(line).map_err(invalid)?;
            if message.id.is_empty() {
                return Err(CaptureFailure::Unreadable);
            }
            let prior = active.remove(&message.id);
            let first = prior.as_ref().map_or(start, |record| record.start);
            retained_bytes =
                retained_bytes - prior.map_or(0, |row| row.json.len() as u64) + line.len() as u64;
            active.insert(
                message.id,
                ActiveRecord {
                    start: first,
                    latest: start,
                    json: line.to_owned(),
                },
            );
        }
        if active.len() > CAPTURE_ACTIVE_ROWS || retained_bytes > CAPTURE_LOG_BYTES {
            return Err(CaptureFailure::Incomplete);
        }
    }
    if offset == 0 || offset != expected_bytes {
        return Err(CaptureFailure::Incomplete);
    }
    let mut rows: Vec<_> = active.into_values().collect();
    rows.sort_unstable_by_key(|row| row.start);
    rows.into_iter()
        .map(|row| {
            serde_json::from_str::<ChatMsg>(&row.json)
                .map(ChatMsg::with_segments)
                .map_err(invalid)
        })
        .collect()
}
