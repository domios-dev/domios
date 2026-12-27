//! Cheap byte-level compaction and effective-size accounting of large inline
//! encoded blobs (e.g. >32 KiB base64 images inside tool outputs) while
//! scanning JSONL history backwards.
//!
//! Compacting inline binary payloads on the stored-history path keeps open
//! latency and peak memory bounded while counting only effective conversation
//! weight against page budgets. Disk byte offsets stay exact, and raw base64
//! without a `data:` URI is only compacted inside known encoded-payload JSON
//! fields so prose, code, tokens, and PEM blocks remain untouched.

use std::borrow::Cow;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use super::{RecordPage, MAX_RECORD_BYTES, SCAN_BUF_BYTES};

/// Lines at or below this size skip scanning completely (preserves <= 32 KiB tool images).
const MIN_COMPACT_LINE_BYTES: usize = 32 * 1024;
/// Minimum payload length (in JSON string bytes) for an encoded blob to be compacted.
/// Kept above Claude's 32 KiB `MAX_TOOL_RESULT_CHARS` so rendered tool-output images stay intact.
pub(crate) const MIN_ENCODED_BLOB_BYTES: usize = 32 * 1024;
/// Sample size used by oversized (`> 1 MiB`) container shortening in `projection.rs`.
const PROJECTION_ENCODED_SAMPLE_BYTES: usize = 4 * 1024;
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

/// Whether a JSON object key structurally identifies a raw binary/image payload field
/// whose base64 value (without a `data:` URI) may be compacted or excluded from budgets.
fn allows_raw_base64_key(key: Option<&[u8]>, inner: &[u8]) -> bool {
    match key {
        Some(b"data" | b"b64_json" | b"image_base64" | b"imageData") => true,
        Some(b"result") => is_image_base64_prefix(inner),
        _ => false,
    }
}

/// Whether `text` (an already-unescaped string value inside an oversized `> 1 MiB`
/// record) is a large encoded binary/image blob for `projection.rs`.
pub(crate) fn is_encoded_value(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() <= PROJECTION_ENCODED_SAMPLE_BYTES {
        return false;
    }
    if starts_with_ignore_ascii_case(bytes, b"data:") {
        let search_end = bytes
            .len()
            .min(MAX_DATA_URI_HEADER_BYTES + BASE64_MARKER.len());
        if let Some(marker_pos) = find_base64_marker(&bytes[..search_end]) {
            let payload = &bytes[marker_pos + BASE64_MARKER.len()..];
            let sample_len = payload.len().min(PROJECTION_ENCODED_SAMPLE_BYTES);
            if sample_len >= PROJECTION_ENCODED_SAMPLE_BYTES
                && payload[..sample_len].iter().all(|&b| is_base64_byte(b))
            {
                return true;
            }
        }
    }
    let sample = &bytes[..PROJECTION_ENCODED_SAMPLE_BYTES];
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

fn omitted_placeholder_len(is_image: bool, omitted_bytes: usize) -> usize {
    let prefix = if is_image {
        b"[image omitted: ".len()
    } else {
        b"[encoded omitted: ".len()
    };
    let mut digits = 1usize;
    let mut value = omitted_bytes;
    while value >= 10 {
        value /= 10;
        digits += 1;
    }
    prefix + digits + b" bytes]".len()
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

/// Find the next embedded `data:<mime>;base64,<payload>` URI with payload `> MIN_ENCODED_BLOB_BYTES`
/// inside `inner`, starting at `search_from` and keeping URI starts `>= emitted_until`.
/// Returns `(uri_start, payload_end, is_image)`.
fn next_embedded_data_uri(
    inner: &[u8],
    search_from: usize,
    emitted_until: usize,
) -> Option<(usize, usize, bool)> {
    let mut cursor = search_from;
    while cursor + BASE64_MARKER.len() + MIN_ENCODED_BLOB_BYTES < inner.len() {
        let rel = find_base64_marker(&inner[cursor..])?;
        let marker_pos = cursor + rel;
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
            cursor = marker_pos + BASE64_MARKER.len();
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
        if payload_end - payload_start <= MIN_ENCODED_BLOB_BYTES {
            cursor = payload_end;
            continue;
        }
        let mime = &inner[start + 5..marker_pos];
        let is_image = starts_with_ignore_ascii_case(mime, b"image/")
            || starts_with_ignore_ascii_case(mime, b"image\\/");
        return Some((start, payload_end, is_image));
    }
    None
}

/// Compact embedded `data:<mime>;base64,<payload>` URIs inside a JSON string interior.
/// Returns `true` if at least one URI was replaced and appended to `out`.
fn compact_embedded_data_uris(inner: &[u8], out: &mut Vec<u8>) -> bool {
    let mut replaced = false;
    let mut emitted_until = 0usize;
    let mut search_from = 0usize;
    while let Some((start, payload_end, is_image)) =
        next_embedded_data_uri(inner, search_from, emitted_until)
    {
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

fn count_embedded_data_uri_savings(inner: &[u8]) -> usize {
    let mut saved = 0usize;
    let mut emitted_until = 0usize;
    let mut search_from = 0usize;
    while let Some((start, payload_end, is_image)) =
        next_embedded_data_uri(inner, search_from, emitted_until)
    {
        let span = payload_end - start;
        let replacement = omitted_placeholder_len(is_image, span);
        saved = saved.saturating_add(span.saturating_sub(replacement));
        emitted_until = payload_end;
        search_from = payload_end;
    }
    saved
}

fn skip_ascii_ws(line: &[u8], mut index: usize) -> usize {
    while index < line.len() && matches!(line[index], b' ' | b'\t' | b'\r' | b'\n') {
        index += 1;
    }
    index
}

fn find_json_string_end(line: &[u8], content_start: usize) -> Option<usize> {
    let mut cursor = content_start;
    while cursor < line.len() {
        match line[cursor] {
            b'\\' => cursor = (cursor + 2).min(line.len()),
            b'"' => return Some(cursor),
            _ => cursor += 1,
        }
    }
    None
}

/// Walk JSON string literals in `line`, tracking the immediately preceding object key
/// (if this string is the direct value of `"key": "..."`).
/// Invokes `visit(key, content_start, content_end)` for every string value with
/// `content_end - content_start > MIN_ENCODED_BLOB_BYTES`.
/// Returns `false` if an unterminated string literal is encountered.
fn visit_heavy_json_string_values<'a>(
    line: &'a [u8],
    mut visit: impl FnMut(Option<&'a [u8]>, usize, usize),
) -> bool {
    let mut index = 0usize;
    let mut pending_key: Option<&'a [u8]> = None;
    let mut expecting_value_for_key = false;
    while index < line.len() {
        let Some(rel_quote) = line[index..].iter().position(|&b| b == b'"') else {
            break;
        };
        let open = index + rel_quote;
        // Any non-whitespace punctuation other than the single `:` after a key clears `pending_key`.
        for &byte in &line[index..open] {
            if matches!(byte, b' ' | b'\t' | b'\r' | b'\n') {
                continue;
            }
            if byte == b':' && pending_key.is_some() && !expecting_value_for_key {
                expecting_value_for_key = true;
            } else {
                pending_key = None;
                expecting_value_for_key = false;
            }
        }
        let content_start = open + 1;
        let Some(content_end) = find_json_string_end(line, content_start) else {
            return false;
        };
        let after = skip_ascii_ws(line, content_end + 1);
        let is_object_key = !expecting_value_for_key && line.get(after) == Some(&b':');
        if is_object_key {
            pending_key = Some(&line[content_start..content_end]);
            expecting_value_for_key = false;
        } else {
            let key = if expecting_value_for_key {
                pending_key.take()
            } else {
                pending_key = None;
                None
            };
            expecting_value_for_key = false;
            if content_end - content_start > MIN_ENCODED_BLOB_BYTES {
                visit(key, content_start, content_end);
            }
        }
        index = content_end + 1;
    }
    true
}

/// Replace large (`> 32 KiB`) inline `data:...;base64,...` URIs and structurally known
/// raw base64 payload fields inside JSON string literals of a single stored-history
/// JSONL record without parsing JSON. Normal prose/code, tokens/PEMs in text fields,
/// <= 32 KiB tool images, and lines <= 32 KiB are returned borrowed with zero allocation.
pub fn compact_encoded_json_line(line: &[u8]) -> Cow<'_, [u8]> {
    if line.len() <= MIN_COMPACT_LINE_BYTES {
        return Cow::Borrowed(line);
    }
    let mut out: Option<Vec<u8>> = None;
    let mut emitted_until = 0usize;
    let valid = visit_heavy_json_string_values(line, |key, content_start, content_end| {
        let inner = &line[content_start..content_end];
        if allows_raw_base64_key(key, inner) && is_raw_json_base64_string(inner) {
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
    });
    if !valid {
        return Cow::Borrowed(line);
    }
    match out {
        Some(mut buf) => {
            buf.extend_from_slice(&line[emitted_until..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(line),
    }
}

/// Effective byte weight of a JSONL line after excluding `> 32 KiB` encoded picture
/// payloads, without modifying or allocating a copy of the line.
pub fn effective_json_line_bytes(line: &[u8]) -> u64 {
    if line.len() <= MIN_COMPACT_LINE_BYTES {
        return line.len() as u64;
    }
    let mut saved = 0usize;
    let valid = visit_heavy_json_string_values(line, |key, content_start, content_end| {
        let inner = &line[content_start..content_end];
        if allows_raw_base64_key(key, inner) && is_raw_json_base64_string(inner) {
            let replacement = omitted_placeholder_len(is_image_base64_prefix(inner), inner.len());
            saved = saved.saturating_add(inner.len().saturating_sub(replacement));
        } else {
            saved = saved.saturating_add(count_embedded_data_uri_savings(inner));
        }
    });
    if !valid {
        return line.len() as u64;
    }
    line.len().saturating_sub(saved).max(1) as u64
}

fn read_line_at(file: &mut File, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len as usize];
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(&mut buf)?;
    Ok(buf)
}

/// Scan backwards from `until` finding a complete-record `[start, end)` page whose
/// non-picture effective bytes fit `effective_budget` and whose total raw disk span
/// stays within `max_raw_scan`, without modifying the record bytes. Used by terminal-backed
/// (`sessionTranscript`) paging so rendered inline images stay 100% intact.
pub fn page_before_excluding_encoded(
    path: &Path,
    until: u64,
    effective_budget: u64,
    max_raw_scan: u64,
) -> std::io::Result<RecordPage> {
    let mut file = File::open(path)?;
    page_before_excluding_encoded_file(&mut file, until, effective_budget, max_raw_scan)
}

struct CountAccumulator {
    page_start: u64,
    effective_bytes: u64,
    raw_bytes: u64,
    accepted: usize,
}

impl CountAccumulator {
    fn new(start: u64) -> Self {
        Self {
            page_start: start,
            effective_bytes: 0,
            raw_bytes: 0,
            accepted: 0,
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
    ) -> std::io::Result<bool> {
        let raw_len = current_line_end - line_start;
        if raw_len > MAX_RECORD_BYTES {
            return Err(std::io::Error::other(
                "JSONL record exceeds backward scan limit",
            ));
        }
        if self.accepted > 0 && self.raw_bytes.saturating_add(raw_len) > max_raw_scan {
            return Ok(false);
        }
        let eff_len = if raw_len <= MIN_COMPACT_LINE_BYTES as u64 {
            raw_len
        } else if line_start >= chunk_pos && current_line_end <= chunk_pos + chunk.len() as u64 {
            let rel_start = (line_start - chunk_pos) as usize;
            let rel_end = (current_line_end - chunk_pos) as usize;
            effective_json_line_bytes(&chunk[rel_start..rel_end])
        } else {
            let raw = read_line_at(file, line_start, raw_len)?;
            effective_json_line_bytes(&raw)
        };
        if self.accepted > 0 && self.effective_bytes.saturating_add(eff_len) > effective_budget {
            return Ok(false);
        }
        self.effective_bytes = self.effective_bytes.saturating_add(eff_len);
        self.raw_bytes = self.raw_bytes.saturating_add(raw_len);
        self.page_start = line_start;
        self.accepted += 1;
        Ok(true)
    }
}

pub fn page_before_excluding_encoded_file(
    file: &mut File,
    until: u64,
    effective_budget: u64,
    max_raw_scan: u64,
) -> std::io::Result<RecordPage> {
    let file_len = file.metadata()?.len();
    let mut position = until.min(file_len);
    let mut page_end: Option<u64> = None;
    let mut acc = CountAccumulator::new(position);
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
                let _ =
                    acc.accept_line(file, 0, &[], 0, line_end, effective_budget, max_raw_scan)?;
            }
            if acc.accepted == 0 && end > 0 {
                return Err(std::io::Error::other(
                    "JSONL record exceeds backward scan limit",
                ));
            }
        } else {
            return Ok(RecordPage { start: 0, end: 0 });
        }
    }

    let Some(end) = page_end else {
        if position > 0 {
            return Err(std::io::Error::other(
                "JSONL tail exceeds backward scan limit",
            ));
        }
        return Ok(RecordPage { start: 0, end: 0 });
    };
    if acc.accepted == 0 && position > 0 {
        return Err(std::io::Error::other(
            "JSONL record exceeds backward scan limit",
        ));
    }
    Ok(RecordPage {
        start: acc.page_start,
        end,
    })
}

/// Scan backwards from `until` reading complete `\n`-terminated JSONL lines,
/// compacting `> 32 KiB` inline encoded blobs on the fly so peak RAM stays
/// bounded by one raw line plus `effective_budget`.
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
