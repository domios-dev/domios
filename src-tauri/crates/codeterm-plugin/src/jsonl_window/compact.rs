//! Cheap byte-level compaction of large inline encoded blobs (e.g. base64
//! images inside tool outputs) while scanning JSONL history backwards.
//!
//! Compacting inline binary payloads before JSON parsing keeps open latency
//! and peak memory bounded while counting only effective conversation weight
//! against page budgets. Disk byte offsets stay exact.

use std::borrow::Cow;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use super::{MAX_RECORD_BYTES, SCAN_BUF_BYTES};

/// Lines at or below this size skip scanning completely.
const MIN_COMPACT_LINE_BYTES: usize = 8 * 1024;
/// Minimum payload length (in JSON string bytes) for an encoded blob to be compacted.
pub(crate) const MIN_ENCODED_BLOB_BYTES: usize = 4 * 1024;
/// Maximum prefix length from `data:` to `;base64,` in an inline data URI.
const MAX_DATA_URI_HEADER_BYTES: usize = 64;
const BASE64_MARKER: &[u8] = b";base64,";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactedLine {
    /// Exact raw byte offset of this line in the source file.
    pub offset: u64,
    /// Exact raw byte length of this line in the source file (including `\n`).
    pub raw_len: u64,
    /// Compacted JSON line bytes (still `\n`-terminated and valid JSON).
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CompactedPage {
    /// Exact raw byte offset where this page starts (record boundary).
    pub start: u64,
    /// Exact raw byte offset where this page ends (record boundary).
    pub end: u64,
    /// Total raw bytes spanned on disk (`end - start`).
    pub raw_bytes: u64,
    /// Total effective bytes across compacted lines in this page.
    pub effective_bytes: u64,
    /// Complete lines in chronological (ascending offset) order.
    pub lines: Vec<CompactedLine>,
}

#[inline]
fn is_base64_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=' | b'_' | b'-')
}

#[inline]
fn is_mime_header_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'+' | b'.' | b'-' | b';' | b'=' | b'_')
}

fn starts_with_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

fn is_image_base64_prefix(bytes: &[u8]) -> bool {
    bytes.starts_with(b"iVBORw")
        || bytes.starts_with(b"/9j/")
        || bytes.starts_with(b"\\/9j\\/")
        || bytes.starts_with(b"UklGR")
        || bytes.starts_with(b"R0lGOD")
}

/// Whether `text` (an already-unescaped string value) is a large encoded binary/image blob.
pub(crate) fn is_encoded_value(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() <= MIN_ENCODED_BLOB_BYTES {
        return false;
    }
    if starts_with_ignore_ascii_case(bytes, b"data:") {
        let search_end = bytes
            .len()
            .min(MAX_DATA_URI_HEADER_BYTES + BASE64_MARKER.len());
        if let Some(marker_pos) = find_base64_marker(&bytes[..search_end]) {
            let payload = &bytes[marker_pos + BASE64_MARKER.len()..];
            let sample_len = payload.len().min(MIN_ENCODED_BLOB_BYTES);
            if sample_len >= MIN_ENCODED_BLOB_BYTES
                && payload[..sample_len].iter().all(|&b| is_base64_byte(b))
            {
                return true;
            }
        }
    }
    let sample = &bytes[..MIN_ENCODED_BLOB_BYTES];
    let mut has_upper = false;
    let mut has_lower = false;
    let mut has_digit = false;
    for &byte in sample {
        if !is_base64_byte(byte) {
            return false;
        }
        has_upper |= byte.is_ascii_uppercase();
        has_lower |= byte.is_ascii_lowercase();
        has_digit |= byte.is_ascii_digit();
    }
    has_upper && has_lower && has_digit
}

fn find_base64_marker(haystack: &[u8]) -> Option<usize> {
    let mut offset = 0;
    while offset + BASE64_MARKER.len() <= haystack.len() {
        let rel = haystack[offset..].iter().position(|&b| b == b';')?;
        let pos = offset + rel;
        if pos + BASE64_MARKER.len() <= haystack.len()
            && haystack[pos..pos + BASE64_MARKER.len()].eq_ignore_ascii_case(BASE64_MARKER)
        {
            return Some(pos);
        }
        offset = pos + 1;
    }
    None
}

fn is_raw_json_base64_string(inner: &[u8]) -> bool {
    if inner.len() <= MIN_ENCODED_BLOB_BYTES {
        return false;
    }
    let mut has_upper = false;
    let mut has_lower = false;
    let mut has_digit = false;
    let mut index = 0;
    while index < inner.len() {
        let byte = inner[index];
        if byte == b'\\' {
            if inner.get(index + 1) == Some(&b'/') {
                index += 2;
                continue;
            }
            return false;
        }
        if !is_base64_byte(byte) {
            return false;
        }
        has_upper |= byte.is_ascii_uppercase();
        has_lower |= byte.is_ascii_lowercase();
        has_digit |= byte.is_ascii_digit();
        index += 1;
    }
    has_upper && has_lower && has_digit
}

fn push_omitted_placeholder(out: &mut Vec<u8>, is_image: bool, omitted_bytes: usize) {
    if is_image {
        out.extend_from_slice(b"[image omitted: ");
    } else {
        out.extend_from_slice(b"[encoded omitted: ");
    }
    out.extend_from_slice(omitted_bytes.to_string().as_bytes());
    out.extend_from_slice(b" bytes]");
}

/// Compact embedded `data:<mime>;base64,<payload>` URIs inside a JSON string interior.
/// Returns `true` if at least one URI was replaced and appended to `out`.
fn compact_embedded_data_uris(inner: &[u8], out: &mut Vec<u8>) -> bool {
    let mut replaced = false;
    let mut emitted_until = 0usize;
    let mut search_from = 0usize;
    while search_from + BASE64_MARKER.len() + MIN_ENCODED_BLOB_BYTES <= inner.len() {
        let Some(rel) = find_base64_marker(&inner[search_from..]) else {
            break;
        };
        let marker_pos = search_from + rel;
        let header_floor = marker_pos
            .saturating_sub(MAX_DATA_URI_HEADER_BYTES)
            .max(emitted_until);
        let mut uri_start = None;
        let mut scan = marker_pos;
        while scan > header_floor {
            scan -= 1;
            if marker_pos - scan >= 5
                && starts_with_ignore_ascii_case(&inner[scan..marker_pos], b"data:")
            {
                let mime_slice = &inner[scan + 5..marker_pos];
                let mut mime_ok = !mime_slice.is_empty();
                let mut m = 0;
                while m < mime_slice.len() {
                    if mime_slice[m] == b'\\' && mime_slice.get(m + 1) == Some(&b'/') {
                        m += 2;
                        continue;
                    }
                    if !is_mime_header_byte(mime_slice[m]) {
                        mime_ok = false;
                        break;
                    }
                    m += 1;
                }
                if mime_ok {
                    uri_start = Some(scan);
                }
                break;
            }
            if inner[scan] != b'\\' && inner[scan] != b':' && !is_mime_header_byte(inner[scan]) {
                break;
            }
        }
        let Some(start) = uri_start else {
            search_from = marker_pos + BASE64_MARKER.len();
            continue;
        };
        let payload_start = marker_pos + BASE64_MARKER.len();
        let mut payload_end = payload_start;
        while payload_end < inner.len() {
            let byte = inner[payload_end];
            if byte == b'\\' && inner.get(payload_end + 1) == Some(&b'/') {
                payload_end += 2;
                continue;
            }
            if !is_base64_byte(byte) {
                break;
            }
            payload_end += 1;
        }
        if payload_end - payload_start < MIN_ENCODED_BLOB_BYTES {
            search_from = payload_end;
            continue;
        }
        let mime = &inner[start + 5..marker_pos];
        let is_image = starts_with_ignore_ascii_case(mime, b"image/")
            || starts_with_ignore_ascii_case(mime, b"image\\/");
        out.extend_from_slice(&inner[emitted_until..start]);
        push_omitted_placeholder(out, is_image, payload_end - start);
        emitted_until = payload_end;
        search_from = payload_end;
        replaced = true;
    }
    if replaced {
        out.extend_from_slice(&inner[emitted_until..]);
    }
    replaced
}

/// Replace large inline base64 / `data:...;base64,...` blobs inside JSON string
/// literals of a single JSONL record without parsing JSON. Normal prose/code
/// and lines <= 8 KiB are returned borrowed with zero allocation.
pub fn compact_encoded_json_line(line: &[u8]) -> Cow<'_, [u8]> {
    if line.len() <= MIN_COMPACT_LINE_BYTES {
        return Cow::Borrowed(line);
    }
    let mut out: Option<Vec<u8>> = None;
    let mut emitted_until = 0usize;
    let mut index = 0usize;
    while index < line.len() {
        let Some(rel_quote) = line[index..].iter().position(|&b| b == b'"') else {
            break;
        };
        let open = index + rel_quote;
        let content_start = open + 1;
        let mut cursor = content_start;
        while cursor < line.len() {
            match line[cursor] {
                b'\\' => cursor = (cursor + 2).min(line.len()),
                b'"' => break,
                _ => cursor += 1,
            }
        }
        if cursor >= line.len() {
            // Unterminated string literal: leave raw line untouched.
            return Cow::Borrowed(line);
        }
        let content_end = cursor;
        let inner = &line[content_start..content_end];
        if inner.len() > MIN_ENCODED_BLOB_BYTES {
            if is_raw_json_base64_string(inner) {
                let buf = out.get_or_insert_with(|| Vec::with_capacity(4096));
                buf.extend_from_slice(&line[emitted_until..content_start]);
                push_omitted_placeholder(buf, is_image_base64_prefix(inner), inner.len());
                emitted_until = content_end;
            } else {
                let mut candidate = Vec::new();
                if compact_embedded_data_uris(inner, &mut candidate) {
                    let buf = out.get_or_insert_with(|| Vec::with_capacity(4096));
                    buf.extend_from_slice(&line[emitted_until..content_start]);
                    buf.extend_from_slice(&candidate);
                    emitted_until = content_end;
                }
            }
        }
        index = content_end + 1;
    }
    match out {
        Some(mut buf) => {
            buf.extend_from_slice(&line[emitted_until..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(line),
    }
}

fn read_line_at(file: &mut File, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len as usize];
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(&mut buf)?;
    Ok(buf)
}

/// Scan backwards from `until` reading complete `\n`-terminated JSONL lines,
/// compacting inline encoded blobs on the fly so peak RAM stays bounded by one
/// raw line plus `effective_budget`.
///
/// Stops once adding the next older line would exceed `effective_budget` or
/// `max_raw_scan`. When `allow_first_over_budget` is true, the newest complete
/// line is always included so pagination always makes forward progress.
pub fn read_compacted_page_before(
    path: &Path,
    until: u64,
    effective_budget: u64,
    max_raw_scan: u64,
) -> std::io::Result<CompactedPage> {
    let mut file = File::open(path)?;
    read_compacted_page_before_file(&mut file, until, effective_budget, max_raw_scan, true)
}

struct PageAccumulator {
    page_start: u64,
    effective_bytes: u64,
    raw_bytes: u64,
    lines: Vec<CompactedLine>,
}

impl PageAccumulator {
    fn new(start: u64) -> Self {
        Self {
            page_start: start,
            effective_bytes: 0,
            raw_bytes: 0,
            lines: Vec::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn accept_line(
        &mut self,
        file: &mut File,
        chunk_pos: u64,
        chunk: &[u8],
        line_start: u64,
        current_line_end: u64,
        effective_budget: u64,
        max_raw_scan: u64,
        allow_first_over_budget: bool,
    ) -> std::io::Result<bool> {
        let raw_len = current_line_end - line_start;
        if raw_len > MAX_RECORD_BYTES {
            return Err(std::io::Error::other(
                "JSONL record exceeds backward scan limit",
            ));
        }
        let must_respect_budget = !allow_first_over_budget || !self.lines.is_empty();
        if must_respect_budget && self.raw_bytes.saturating_add(raw_len) > max_raw_scan {
            return Ok(false);
        }
        let compacted_bytes: Vec<u8> =
            if line_start >= chunk_pos && current_line_end <= chunk_pos + chunk.len() as u64 {
                let rel_start = (line_start - chunk_pos) as usize;
                let rel_end = (current_line_end - chunk_pos) as usize;
                compact_encoded_json_line(&chunk[rel_start..rel_end]).into_owned()
            } else {
                let raw = read_line_at(file, line_start, raw_len)?;
                compact_encoded_json_line(&raw).into_owned()
            };
        let eff_len = compacted_bytes.len() as u64;
        if must_respect_budget && self.effective_bytes.saturating_add(eff_len) > effective_budget {
            return Ok(false);
        }
        self.lines.push(CompactedLine {
            offset: line_start,
            raw_len,
            bytes: compacted_bytes,
        });
        self.effective_bytes = self.effective_bytes.saturating_add(eff_len);
        self.raw_bytes = self.raw_bytes.saturating_add(raw_len);
        self.page_start = line_start;
        Ok(true)
    }
}

pub fn read_compacted_page_before_file(
    file: &mut File,
    until: u64,
    effective_budget: u64,
    max_raw_scan: u64,
    allow_first_over_budget: bool,
) -> std::io::Result<CompactedPage> {
    let file_len = file.metadata()?.len();
    let mut position = until.min(file_len);
    let mut page_end: Option<u64> = None;
    let mut acc = PageAccumulator::new(position);
    let mut line_end = position;
    let mut bytes_since_newline = 0u64;
    let mut buffer = vec![0u8; SCAN_BUF_BYTES];
    let mut stop = false;

    while position > 0 && !stop {
        let count = position.min(SCAN_BUF_BYTES as u64) as usize;
        position -= count as u64;
        file.seek(SeekFrom::Start(position))?;
        file.read_exact(&mut buffer[..count])?;
        let chunk_pos = position;
        for index in (0..count).rev() {
            if buffer[index] != b'\n' {
                bytes_since_newline += 1;
                if bytes_since_newline >= MAX_RECORD_BYTES {
                    return Err(std::io::Error::other(
                        "JSONL record exceeds backward scan limit",
                    ));
                }
                continue;
            }
            let boundary = chunk_pos + index as u64 + 1;
            bytes_since_newline = 0;
            if page_end.is_none() {
                page_end = Some(boundary);
                acc.page_start = boundary;
                line_end = boundary;
                continue;
            }
            if !acc.accept_line(
                file,
                chunk_pos,
                &buffer[..count],
                boundary,
                line_end,
                effective_budget,
                max_raw_scan,
                allow_first_over_budget,
            )? {
                stop = true;
                break;
            }
            line_end = boundary;
            if acc.effective_bytes >= effective_budget || acc.raw_bytes >= max_raw_scan {
                stop = true;
                break;
            }
        }
    }

    if !stop && position == 0 {
        if let Some(end) = page_end {
            if line_end > 0 {
                let _ = acc.accept_line(
                    file,
                    0,
                    &[],
                    0,
                    line_end,
                    effective_budget,
                    max_raw_scan,
                    allow_first_over_budget,
                )?;
            }
            if acc.lines.is_empty() && allow_first_over_budget && end > 0 {
                return Err(std::io::Error::other(
                    "JSONL record exceeds backward scan limit",
                ));
            }
        } else {
            return Ok(CompactedPage::default());
        }
    }

    let Some(end) = page_end else {
        if position > 0 {
            return Err(std::io::Error::other(
                "JSONL tail exceeds backward scan limit",
            ));
        }
        return Ok(CompactedPage::default());
    };
    if acc.lines.is_empty() && allow_first_over_budget && position > 0 {
        return Err(std::io::Error::other(
            "JSONL record exceeds backward scan limit",
        ));
    }
    acc.lines.reverse();
    Ok(CompactedPage {
        start: acc.page_start,
        end,
        raw_bytes: acc.raw_bytes,
        effective_bytes: acc.effective_bytes,
        lines: acc.lines,
    })
}

#[cfg(test)]
mod tests;
