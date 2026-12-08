//! Append-only log primitives: create+append writes and seeked, UTF-8-safe
//! byte-range reads, so a plugin never reads or rewrites a whole log.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use serde::Serialize;

/// One decoded window of a file; `offset + bytes` is always a valid next read offset,
/// and a window of at least 4 bytes always advances it.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileRange {
    pub text: String,
    pub offset: u64,
    pub bytes: u64,
    pub size: u64,
    pub eof: bool,
}

/// `true` only when every byte reached the file; a short write or IO error is `false`.
pub(super) fn append(path: &Path, contents: &[u8]) -> bool {
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) else {
        return false;
    };
    file.write_all(contents).is_ok() && file.flush().is_ok()
}

/// Size of a regular file; missing paths, directories and devices are `None`.
pub(super) fn size(path: &Path) -> Option<u64> {
    std::fs::metadata(path)
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
}

/// Reads `[offset, offset + max_bytes)` with a seek, never the whole file.
pub(super) fn read(path: &Path, offset: u64, max_bytes: u64) -> Option<FileRange> {
    // Checked before opening so a FIFO or device path never blocks the open.
    size(path)?;
    let mut file = File::open(path).ok()?;
    // The handle's own metadata: the path may have been replaced or truncated since.
    let metadata = file.metadata().ok().filter(|metadata| metadata.is_file())?;
    let size = metadata.len();
    if offset >= size {
        return Some(FileRange {
            text: String::new(),
            offset: size,
            bytes: 0,
            size,
            eof: true,
        });
    }
    file.seek(SeekFrom::Start(offset)).ok()?;
    read_window(file, offset, max_bytes.min(size - offset), size)
}

/// Reads up to `want` bytes; a file that shrank under the read ends where the read did.
fn read_window(reader: impl Read, offset: u64, want: u64, size: u64) -> Option<FileRange> {
    let mut buffer = Vec::with_capacity(want as usize);
    reader.take(want).read_to_end(&mut buffer).ok()?;
    let read = buffer.len() as u64;
    let size = if read < want {
        offset.saturating_add(read)
    } else {
        size
    };
    Some(window(&buffer, offset, size))
}

fn is_continuation(byte: u8) -> bool {
    byte & 0xC0 == 0x80
}

/// Length of `bytes` without a trailing, unfinished UTF-8 sequence.
fn complete_prefix(bytes: &[u8]) -> usize {
    let len = bytes.len();
    for back in 1..=len.min(4) {
        let byte = bytes[len - back];
        if is_continuation(byte) {
            continue;
        }
        // Only valid starters wait for more bytes; C0, C1 and F5..FF decode as U+FFFD.
        let needed = match byte {
            0xC2..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF4 => 4,
            _ => 1,
        };
        return if needed > back { len - back } else { len };
    }
    len
}

/// Decodes bytes read at `offset`: skips a leading code-point tail, drops a
/// trailing partial sequence before EOF, and decodes other invalid bytes lossily.
pub(super) fn window(buffer: &[u8], offset: u64, size: u64) -> FileRange {
    let lead = if offset > 0 {
        buffer
            .iter()
            .take(3)
            .take_while(|byte| is_continuation(**byte))
            .count()
    } else {
        0
    };
    let body = &buffer[lead..];
    let reaches_eof = offset.saturating_add(buffer.len() as u64) >= size;
    let keep = if reaches_eof {
        body.len()
    } else {
        complete_prefix(body)
    };
    let start = offset.saturating_add(lead as u64);
    let bytes = keep as u64;
    FileRange {
        text: String::from_utf8_lossy(&body[..keep]).into_owned(),
        offset: start,
        bytes,
        size,
        eof: start.saturating_add(bytes) >= size,
    }
}

#[cfg(test)]
mod tests;
