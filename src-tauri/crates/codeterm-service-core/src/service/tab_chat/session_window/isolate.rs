//! One record a provider cannot parse must not empty the window it sits in: the failed
//! chunk is re-parsed in halves until each failure is narrowed to a single record.

use std::path::Path;

use codeterm_plugin::jsonl_window::{read_records_from, DELTA_CHUNK_BYTES};

use crate::agent::chat_types::{RichMessage, SessionDelta};

/// Bad records isolated per chunk before the remaining failed ranges are skipped whole.
const MAX_ISOLATED_RECORDS: usize = 16;

pub(super) type ParseRange<'a> = dyn Fn(u64, u64) -> Result<Option<SessionDelta>, String> + 'a;

pub(super) struct Skipped {
    pub start: u64,
    pub end: u64,
    pub records: usize,
    pub reason: String,
}

pub(super) struct Isolated {
    pub messages: Vec<RichMessage>,
    /// Record boundary the failed chunk ends on; parsing resumes here.
    pub end: u64,
    pub skipped: Vec<Skipped>,
}

pub(super) enum Isolation {
    Parsed(Isolated),
    /// Nothing in the chunk parsed: a lone bad record, an unreadable chunk, or a
    /// provider that fails on every input. `records` complete records end at `end`.
    Failed {
        end: u64,
        records: usize,
    },
}

/// Re-parses the chunk at `from` that just failed whole, within a call budget that is
/// logarithmic in its record count.
pub(super) fn parse_around_failure(
    parse: &ParseRange<'_>,
    path: &Path,
    from: u64,
    until: u64,
) -> Isolation {
    let budget = until.saturating_sub(from).min(DELTA_CHUNK_BYTES);
    let Ok(chunk) = read_records_from(path, from, budget) else {
        return Isolation::Failed {
            end: from,
            records: 0,
        };
    };
    let mut bounds = vec![from];
    bounds.extend(
        chunk
            .bytes
            .iter()
            .enumerate()
            .filter(|(_, byte)| **byte == b'\n')
            .map(|(index, _)| from + index as u64 + 1),
    );
    let records = bounds.len() - 1;
    let end = bounds[records];
    if records < 2 {
        return Isolation::Failed { end, records };
    }
    let mid = records / 2;
    let head = parse(from, bounds[mid] - from);
    let tail = parse(bounds[mid], end - bounds[mid]);
    let mut calls = 2;
    let both_failed = head.is_err() && tail.is_err();
    let mut stack = vec![Work::Parsed(mid, records, tail)];
    if !both_failed {
        stack.push(Work::Parsed(0, mid, head));
    } else {
        // Both halves failing usually means the provider fails on every input; one
        // record tells that apart from bad records sitting in each half.
        let probe = parse(from, bounds[1] - from);
        calls += 1;
        if !matches!(&probe, Ok(Some(delta)) if delta.new_offset > from) {
            return Isolation::Failed { end, records };
        }
        if mid > 1 {
            stack.push(Work::Pending(1, mid));
        }
        stack.push(Work::Parsed(0, 1, probe));
    }
    let mut halves = Halves {
        parse,
        bounds: &bounds,
        calls,
        max_calls: 2 * ceil_log2(records) + 2 * MAX_ISOLATED_RECORDS,
        parsed: false,
        out: Isolated {
            messages: Vec::new(),
            end,
            skipped: Vec::new(),
        },
    };
    halves.run(stack);
    if halves.parsed {
        Isolation::Parsed(halves.out)
    } else {
        Isolation::Failed { end, records }
    }
}

type Outcome = Result<Option<SessionDelta>, String>;

/// Record index ranges `lo..hi` of `bounds`, popped in file order.
enum Work {
    Pending(usize, usize),
    Parsed(usize, usize, Outcome),
}

struct Halves<'p, 'b> {
    parse: &'p ParseRange<'p>,
    bounds: &'b [u64],
    calls: usize,
    max_calls: usize,
    parsed: bool,
    out: Isolated,
}

impl Halves<'_, '_> {
    fn run(&mut self, mut stack: Vec<Work>) {
        while let Some(work) = stack.pop() {
            let (lo, hi, outcome) = match work {
                Work::Parsed(lo, hi, outcome) => (lo, hi, outcome),
                Work::Pending(lo, hi) if self.calls >= self.max_calls => {
                    self.skip(lo, hi, "isolation call budget exhausted".into());
                    continue;
                }
                Work::Pending(lo, hi) => {
                    self.calls += 1;
                    let start = self.bounds[lo];
                    (lo, hi, (self.parse)(start, self.bounds[hi] - start))
                }
            };
            let start = self.bounds[lo];
            match outcome {
                Ok(Some(delta)) if delta.new_offset > start => {
                    self.parsed = true;
                    self.out.messages.extend(delta.messages);
                    let reached = delta.new_offset;
                    if reached >= self.bounds[hi] {
                        continue;
                    }
                    match self.bounds.binary_search(&reached) {
                        Ok(next) => stack.push(Work::Pending(next, hi)),
                        Err(inside) => self.skip_from(reached, inside - 1, hi),
                    }
                }
                Ok(_) => self.skip(lo, hi, "provider did not advance".into()),
                Err(reason) if hi - lo == 1 => self.skip(lo, hi, reason),
                Err(_) => {
                    let mid = lo + (hi - lo) / 2;
                    stack.push(Work::Pending(mid, hi));
                    stack.push(Work::Pending(lo, mid));
                }
            }
        }
    }

    fn skip(&mut self, lo: usize, hi: usize, reason: String) {
        self.out.skipped.push(Skipped {
            start: self.bounds[lo],
            end: self.bounds[hi],
            records: hi - lo,
            reason,
        });
    }

    /// The provider stopped inside record `record`; it and the rest up to `hi` are lost.
    fn skip_from(&mut self, reached: u64, record: usize, hi: usize) {
        self.out.skipped.push(Skipped {
            start: reached,
            end: self.bounds[hi],
            records: hi - record,
            reason: "parse ended inside a record".into(),
        });
    }
}

fn ceil_log2(n: usize) -> usize {
    n.next_power_of_two().trailing_zeros() as usize
}

#[cfg(test)]
mod tests;
