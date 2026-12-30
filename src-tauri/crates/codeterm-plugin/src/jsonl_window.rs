//! Bounded, record-boundary-preserving reads over append-only JSONL session
//! files. Session files reach hundreds of MB in production, so every read must
//! be seek-based and capped — a whole-file read per poll starves the runtime.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use codeterm_types::agent::chat_types::RichMessage;

pub mod compact;
pub(crate) mod ordered;
pub mod projection;
pub mod records;

/// Bytes one delta read pulls before yielding. Hitting the cap leaves the rest
/// for the next call, which is why [`JsonlChunk::more_available`] exists.
pub const DELTA_CHUNK_BYTES: u64 = 8 * 1024 * 1024;

/// A single record longer than this is abandoned instead of buffered; the
/// reader resyncs at the next boundary so the offset always advances.
pub const MAX_RECORD_BYTES: u64 = 64 * 1024 * 1024;

pub const SCAN_BUF_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecordPage {
    pub start: u64,
    pub end: u64,
}

pub fn page_before(path: &Path, until: u64, budget: u64) -> std::io::Result<RecordPage> {
    let mut file = File::open(path)?;
    page_before_file(&mut file, until, budget)
}

pub fn page_before_file(file: &mut File, until: u64, budget: u64) -> std::io::Result<RecordPage> {
    let mut position = until.min(file.metadata()?.len());
    let mut end = None;
    let mut start = position;
    let mut scanned = 0;
    let mut buffer = vec![0; SCAN_BUF_BYTES];
    while position > 0 && scanned < MAX_RECORD_BYTES {
        let count = position.min(SCAN_BUF_BYTES as u64) as usize;
        position -= count as u64;
        file.seek(SeekFrom::Start(position))?;
        file.read_exact(&mut buffer[..count])?;
        scanned += count as u64;
        for index in (0..count).rev() {
            if buffer[index] != b'\n' {
                continue;
            }
            let boundary = position + index as u64 + 1;
            let Some(last) = end else {
                end = Some(boundary);
                start = boundary;
                continue;
            };
            if last - boundary <= budget || start == last {
                start = boundary;
                if last - start > budget {
                    return Ok(RecordPage { start, end: last });
                }
            } else {
                return Ok(RecordPage { start, end: last });
            }
        }
    }
    let Some(end) = end else {
        if position > 0 {
            return Err(std::io::Error::other(
                "JSONL tail exceeds backward scan limit",
            ));
        }
        return Ok(RecordPage { start: 0, end: 0 });
    };
    if position > 0 && start == end {
        return Err(std::io::Error::other(
            "JSONL record exceeds backward scan limit",
        ));
    }
    if position == 0 && (end <= budget || start == end) {
        start = 0;
    }
    Ok(RecordPage { start, end })
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct JsonlChunk {
    /// Whole records only — empty, or `\n`-terminated.
    pub bytes: Vec<u8>,
    /// Absolute offset one past the last consumed byte.
    pub new_offset: u64,
    /// The cap stopped the read before EOF; more complete records are already
    /// on disk and the caller may read again without waiting.
    pub more_available: bool,
}

impl JsonlChunk {
    fn held(offset: u64) -> Self {
        Self {
            bytes: Vec::new(),
            new_offset: offset,
            more_available: false,
        }
    }
}

/// Read whole JSONL records starting at `from_offset`, reading at most
/// `chunk_cap` bytes in the common case. A trailing partial line is held back
/// (offset unchanged) so a poll landing mid-write never splits a record.
pub fn read_records_from(
    path: &Path,
    from_offset: u64,
    chunk_cap: u64,
) -> std::io::Result<JsonlChunk> {
    let mut file = File::open(path)?;
    let total = file.metadata()?.len();
    if from_offset >= total {
        return Ok(JsonlChunk::held(from_offset));
    }
    file.seek(SeekFrom::Start(from_offset))?;

    let available = total - from_offset;
    let mut target = chunk_cap.max(1).min(available);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let need = target.saturating_sub(buf.len() as u64);
        if need > 0 {
            (&mut file).take(need).read_to_end(&mut buf)?;
        }
        let boundary = if target > chunk_cap.max(1) {
            buf.iter().position(|&b| b == b'\n')
        } else {
            buf.iter().rposition(|&b| b == b'\n')
        };
        if let Some(idx) = boundary {
            buf.truncate(idx + 1);
            let new_offset = from_offset + buf.len() as u64;
            return Ok(JsonlChunk {
                bytes: buf,
                new_offset,
                more_available: new_offset < total,
            });
        }
        if from_offset + buf.len() as u64 >= total {
            return Ok(JsonlChunk::held(from_offset));
        }
        if buf.len() as u64 >= MAX_RECORD_BYTES {
            break;
        }
        target = target
            .saturating_mul(2)
            .min(available)
            .min(MAX_RECORD_BYTES);
    }

    let resume = skip_to_boundary(&mut file, from_offset + buf.len() as u64, total)?;
    log::warn!(
        "[jsonl_window] record at offset {} exceeds {} bytes — resyncing at {}",
        from_offset,
        MAX_RECORD_BYTES,
        resume
    );
    Ok(JsonlChunk {
        bytes: Vec::new(),
        new_offset: resume,
        more_available: resume < total,
    })
}

/// Read the byte range `[start, end)`, clamped to the file. Used by backfill,
/// which walks backwards from a known offset rather than tailing forwards.
pub fn read_range(path: &Path, start: u64, end: u64) -> std::io::Result<(Vec<u8>, u64)> {
    let mut file = File::open(path)?;
    let total = file.metadata()?.len();
    let end = end.min(total);
    let start = start.min(end);
    file.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0; (end - start) as usize];
    file.read_exact(&mut buf)?;
    Ok((buf, start))
}

/// First record boundary at or after `total - window`. Anchors a bounded tail
/// snapshot so the parser never sees a partial leading line. Returns `total`
/// when no boundary exists in the window (nothing complete to show).
pub fn tail_window_start(path: &Path, total: u64, window: u64) -> u64 {
    let rough = total.saturating_sub(window);
    if rough == 0 {
        return 0;
    }
    let Ok(mut file) = File::open(path) else {
        return total;
    };
    if file.seek(SeekFrom::Start(rough)).is_err() {
        return total;
    }
    let mut pos = rough;
    let mut buf = vec![0u8; SCAN_BUF_BYTES];
    loop {
        let Ok(n) = file.read(&mut buf) else {
            return total;
        };
        if n == 0 {
            return total;
        }
        if let Some(idx) = buf[..n].iter().position(|&b| b == b'\n') {
            return pos + idx as u64 + 1;
        }
        pos += n as u64;
    }
}

const MAX_ROW_DIAGNOSTIC_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedPluginRow {
    pub row_position: usize,
    pub record_index: Option<usize>,
    pub reason: String,
}

#[derive(Debug, Default)]
pub struct PluginRows {
    pub messages: Vec<RichMessage>,
    pub record_indexes: Vec<Option<usize>>,
    pub skipped: usize,
    pub first_skipped: Option<SkippedPluginRow>,
}

/// Rows a plugin parsed from one whole-record chunk, split from the
/// `recordIndex` (chunk line) each carries. Unrecognized or malformed rows are
/// skipped with a bounded diagnostic so one row never fails the chunk.
pub fn rows_from_plugin(values: Vec<serde_json::Value>) -> PluginRows {
    let mut parsed = PluginRows {
        messages: Vec::with_capacity(values.len()),
        record_indexes: Vec::with_capacity(values.len()),
        skipped: 0,
        first_skipped: None,
    };
    for (row_position, mut value) in values.into_iter().enumerate() {
        let index = value
            .as_object_mut()
            .and_then(|row| row.remove("recordIndex"))
            .and_then(|index| index.as_u64())
            .map(|index| index as usize);
        match serde_json::from_value::<RichMessage>(value) {
            Ok(row) => {
                parsed.messages.push(row);
                parsed.record_indexes.push(index);
            }
            Err(error) => {
                parsed.skipped += 1;
                if parsed.first_skipped.is_none() {
                    parsed.first_skipped = Some(SkippedPluginRow {
                        row_position,
                        record_index: index,
                        reason: bounded_row_error(&error.to_string()),
                    });
                }
            }
        }
    }
    parsed
}

fn bounded_row_error(raw: &str) -> String {
    let normalized: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let trimmed = normalized.trim();
    if trimmed.chars().count() <= MAX_ROW_DIAGNOSTIC_CHARS {
        return trimmed.to_owned();
    }
    let prefix: String = trimmed.chars().take(MAX_ROW_DIAGNOSTIC_CHARS).collect();
    format!("{prefix}...")
}

/// Anchor rows parsed from `bytes` (read at `from_offset`) to the absolute
/// start of their source record, numbering uuid-less rows within one record.
pub fn anchor_rows(
    rows: &mut [RichMessage],
    record_indexes: &[Option<usize>],
    bytes: &[u8],
    from_offset: u64,
) {
    anchor_rows_from_starts(rows, record_indexes, &record_starts(bytes), from_offset);
}

pub(crate) fn record_starts(bytes: &[u8]) -> Vec<u64> {
    std::iter::once(0)
        .chain(
            bytes
                .iter()
                .enumerate()
                .filter(|(_, byte)| **byte == b'\n')
                .map(|(i, _)| i as u64 + 1),
        )
        .collect()
}

pub(crate) fn anchor_rows_from_starts(
    rows: &mut [RichMessage],
    record_indexes: &[Option<usize>],
    line_starts: &[u64],
    from_offset: u64,
) {
    let mut numbered: Option<(u64, u32)> = None;
    for (row, index) in rows.iter_mut().zip(record_indexes) {
        row.record_start = index
            .filter(|index| index + 1 < line_starts.len())
            .map(|index| from_offset + line_starts[index]);
        let Some(start) = row.record_start else {
            continue;
        };
        if row.uuid.as_deref().is_some_and(|uuid| !uuid.is_empty()) {
            continue;
        }
        let next = match numbered {
            Some((numbered_start, next)) if numbered_start == start => next,
            _ => 0,
        };
        row.record_row = next;
        numbered = Some((start, next + 1));
    }
}

fn skip_to_boundary(file: &mut File, mut pos: u64, total: u64) -> std::io::Result<u64> {
    let mut buf = vec![0u8; SCAN_BUF_BYTES];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok(total);
        }
        if let Some(idx) = buf[..n].iter().position(|&b| b == b'\n') {
            return Ok(pos + idx as u64 + 1);
        }
        pos += n as u64;
    }
}

#[cfg(test)]
mod tests;
