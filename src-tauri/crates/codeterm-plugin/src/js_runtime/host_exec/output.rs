use std::io::Read;
use std::sync::Arc;

use parking_lot::Mutex;

use super::protocol::{ExecOutputTooLarge, ExecResult};

pub(super) const LIMIT: usize = 128 * 1024;

#[derive(Default)]
pub(super) struct Capture {
    text: String,
    bytes: usize,
}

#[cfg(test)]
pub(super) fn capture(reader: &mut impl Read) -> Capture {
    capture_into(reader, None, None)
}

#[cfg(test)]
pub(super) fn capture_live(reader: &mut impl Read, live: Option<&Mutex<Vec<u8>>>) -> Capture {
    capture_into(reader, live, None)
}

/// Captures one stream of a running job into its live output, waking the
/// chatBackend session that started it after each retained chunk.
pub(super) fn capture_job_stream(
    reader: &mut impl Read,
    live: Option<&Live>,
    stderr: bool,
) -> Capture {
    let stream = live.map(|live| if stderr { &live.stderr } else { &live.stdout });
    capture_into(reader, stream, live.and_then(|live| live.wake.as_deref()))
}

/// Captures like [`capture`] and mirrors each retained byte into `live`, so a poll
/// can read the bounded prefix a still-running job has produced.
fn capture_into(
    reader: &mut impl Read,
    live: Option<&Mutex<Vec<u8>>>,
    wake: Option<&tokio::sync::Notify>,
) -> Capture {
    let mut kept = Vec::new();
    let mut bytes = 0usize;
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                bytes = bytes.saturating_add(count);
                let retain = count.min(LIMIT.saturating_sub(kept.len()));
                kept.extend_from_slice(&chunk[..retain]);
                if let Some(live) = live.filter(|_| retain > 0) {
                    live.lock().extend_from_slice(&chunk[..retain]);
                    if let Some(wake) = wake {
                        wake.notify_one();
                    }
                }
            }
        }
    }
    Capture {
        text: String::from_utf8_lossy(&kept).into_owned(),
        bytes,
    }
}

/// Output a running async exec has produced so far. Each poll returns the whole
/// bounded prefix, which the next poll and the final result extend, never repeat.
#[derive(Default)]
pub(super) struct Live {
    pub(super) stdout: Mutex<Vec<u8>>,
    pub(super) stderr: Mutex<Vec<u8>>,
    wake: Option<Arc<tokio::sync::Notify>>,
}

/// Wakes the chatBackend session that started `job`, if one did.
pub(super) fn wake_session(job: &super::ExecJob) {
    if let Some(wake) = &job.wake {
        wake.notify_one();
    }
}

impl Live {
    pub(super) fn waking(wake: Option<Arc<tokio::sync::Notify>>) -> Self {
        Self {
            wake,
            ..Self::default()
        }
    }

    pub(super) fn snapshot(&self) -> ExecResult {
        let text = |stream: &Mutex<Vec<u8>>| {
            let bytes = stream.lock();
            let complete = without_partial_char(&bytes);
            (!complete.is_empty()).then(|| String::from_utf8_lossy(complete).into_owned())
        };
        ExecResult {
            stdout: text(&self.stdout),
            stderr: text(&self.stderr),
            ..Default::default()
        }
    }
}

/// The live job registered for `job_id`, read without holding the job table.
pub(super) fn live_for(job_id: Option<&str>) -> Option<Arc<Live>> {
    let jobs = super::EXEC_JOBS.lock();
    jobs.get(job_id?).and_then(|job| job.live.clone())
}

/// Drops a UTF-8 sequence the child has not finished writing, so a partial read
/// never shows a replacement character the next poll would take back.
fn without_partial_char(bytes: &[u8]) -> &[u8] {
    for back in 1..=bytes.len().min(4) {
        let byte = bytes[bytes.len() - back];
        if byte & 0xC0 == 0x80 {
            continue;
        }
        let width = match byte {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => 1,
        };
        return if width > back {
            &bytes[..bytes.len() - back]
        } else {
            bytes
        };
    }
    bytes
}

pub(super) fn result(
    code: i32,
    stdout: Capture,
    stderr: Capture,
    error: Option<String>,
) -> ExecResult {
    let oversized = [("stdout", stdout.bytes), ("stderr", stderr.bytes)]
        .into_iter()
        .find(|(_, bytes)| *bytes > LIMIT)
        .map(|(stream, actual_bytes)| ExecOutputTooLarge {
            stream: stream.into(),
            limit_bytes: LIMIT,
            actual_bytes,
        });
    ExecResult {
        code: Some(code),
        stdout: Some(stdout.text),
        stderr: Some(stderr.text),
        error: error.or_else(|| oversized.as_ref().map(|size| format!(
            "output_too_large: {} produced {} bytes; limit is {} bytes; project or page subprocess output before returning it",
            size.stream, size.actual_bytes, size.limit_bytes
        ))),
        truncated: oversized.as_ref().map(|_| true),
        output_too_large: oversized,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests;
