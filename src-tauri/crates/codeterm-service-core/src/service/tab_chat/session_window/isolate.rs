//! One record a provider cannot parse must not empty the window it sits in: the failed
//! chunk is re-parsed in halves until each failure is narrowed to a single record.

use std::path::Path;

use codeterm_plugin::jsonl_window::{read_records_from, DELTA_CHUNK_BYTES};

use crate::agent::chat_types::{RichMessage, SessionDelta};

pub(super) struct Isolated {
    pub messages: Vec<RichMessage>,
    /// Record boundary the failed chunk ends on; parsing resumes here.
    pub end: u64,
    /// `(start, end, reason)` of each record left out.
    pub skipped: Vec<(u64, u64, String)>,
}

pub(super) type ParseRange<'a> = dyn Fn(u64, u64) -> Result<Option<SessionDelta>, String> + 'a;

/// Re-parses the chunk at `from` that just failed whole. `None` when no record of it
/// parses, which is a provider failure rather than a bad record.
pub(super) fn parse_around_failure(
    parse: &ParseRange<'_>,
    path: &Path,
    from: u64,
    until: u64,
) -> Option<Isolated> {
    let chunk = read_records_from(
        path,
        from,
        until.saturating_sub(from).min(DELTA_CHUNK_BYTES),
    )
    .ok()?;
    let mut bounds = vec![from];
    bounds.extend(
        chunk
            .bytes
            .iter()
            .enumerate()
            .filter(|(_, byte)| **byte == b'\n')
            .map(|(index, _)| from + index as u64 + 1),
    );
    let last = bounds.len() - 1;
    if last == 0 {
        return None;
    }
    let mut isolated = Isolated {
        messages: Vec::new(),
        end: bounds[last],
        skipped: Vec::new(),
    };
    let parsed = halve(parse, &bounds, 0, last, &mut isolated);
    parsed.then_some(isolated)
}

/// Parses records `lo..hi` of `bounds`; true when any of them parsed.
fn halve(parse: &ParseRange<'_>, bounds: &[u64], lo: usize, hi: usize, out: &mut Isolated) -> bool {
    let (start, end) = (bounds[lo], bounds[hi]);
    match parse(start, end - start) {
        Ok(Some(delta)) if delta.new_offset > start => {
            let reached = delta.new_offset;
            out.messages.extend(delta.messages);
            if reached < end {
                match bounds.binary_search(&reached) {
                    Ok(next) => {
                        halve(parse, bounds, next, hi, out);
                    }
                    Err(_) => {
                        out.skipped
                            .push((reached, end, "parse ended inside a record".into()))
                    }
                }
            }
            true
        }
        Ok(_) => {
            out.skipped
                .push((start, end, "provider did not advance".into()));
            false
        }
        Err(reason) if hi - lo == 1 => {
            out.skipped.push((start, end, reason));
            false
        }
        Err(_) => {
            let mid = lo + (hi - lo) / 2;
            let head = halve(parse, bounds, lo, mid, out);
            let tail = halve(parse, bounds, mid, hi, out);
            head || tail
        }
    }
}

#[cfg(test)]
mod tests;
