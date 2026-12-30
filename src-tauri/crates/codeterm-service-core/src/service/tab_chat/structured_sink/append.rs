//! Append deltas for live rows. A row this stream already sent in full is re-sent as the
//! suffix that grew its `content` or `tool_result`, so a streaming answer costs O(length)
//! on the wire. Any other change, or a row the tracker no longer holds, is sent in full.

use super::sequence::Stream;
use crate::agent::chat_types::ChatMsg;
use codeterm_types::api_contracts::{ChatRowAppend, ChatRowAppendField};
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::sync::LazyLock;

pub(super) const ROWS_PER_STREAM: usize = 8;

/// The shared live-row hash: two 32-bit lanes over UTF-16 code units, so a client can
/// verify and extend it incrementally without re-encoding the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct LiveRowHash {
    a: u32,
    b: u32,
}

impl LiveRowHash {
    const EMPTY: Self = Self {
        a: 0x811c_9dc5,
        b: 0x7f4a_7c15,
    };

    pub(super) fn of(text: &str) -> Self {
        Self::EMPTY.extend(text)
    }

    fn extend(mut self, text: &str) -> Self {
        for unit in text.encode_utf16() {
            let unit = u32::from(unit);
            self.a = (self.a ^ unit).wrapping_mul(0x0100_0193);
            let b = (self.b ^ unit).wrapping_mul(0x9e37_79b1);
            self.b = b ^ (b >> 15);
        }
        self
    }

    pub(super) fn hex(self) -> String {
        format!("{:08x}{:08x}", self.a, self.b)
    }
}

struct Field {
    text: String,
    units: u64,
    hash: LiveRowHash,
}

impl Field {
    fn new(text: &str) -> Self {
        Self {
            text: text.to_owned(),
            units: text.encode_utf16().count() as u64,
            hash: LiveRowHash::of(text),
        }
    }

    fn grow(&mut self, append: &str) {
        self.units += append.encode_utf16().count() as u64;
        self.hash = self.hash.extend(append);
        self.text.push_str(append);
    }
}

/// The last emission of one row: every field except the two growable ones (and `seq`)
/// lives in `shape`, which must match exactly for an append to describe the new row.
struct Sent {
    shape: ChatMsg,
    content: Field,
    tool_result: Option<Field>,
}

#[derive(Default)]
pub(crate) struct RowAppendTracker {
    rows: VecDeque<Sent>,
}

static STREAMS: LazyLock<Mutex<HashMap<Stream, RowAppendTracker>>> =
    LazyLock::new(Default::default);

/// Records `row` (already sequenced) as this stream's latest emission and returns the
/// append that turns the previous emission into it, or `None` when it must go out in full.
#[cfg(test)]
pub(super) fn track(stream: Stream, row: &mut ChatMsg) -> Option<ChatRowAppend> {
    let mut streams = STREAMS.lock();
    if !streams.contains_key(&stream) {
        streams.retain(|known, _| known.tab != stream.tab);
    }
    streams.entry(stream).or_default().track(row)
}

impl RowAppendTracker {
    pub(crate) fn track(&mut self, row: &mut ChatMsg) -> Option<ChatRowAppend> {
        let content = std::mem::take(&mut row.content);
        let tool_result = row.tool_result.take();
        let seq = std::mem::replace(&mut row.seq, 0);
        let rows = &mut self.rows;
        let index = rows.iter().position(|sent| sent.shape.id == row.id);
        let append = index
            .filter(|&index| row.kind != "user" && *row == rows[index].shape)
            .and_then(|index| {
                append_to(
                    &mut rows[index],
                    &row.id,
                    seq,
                    &content,
                    tool_result.as_deref(),
                )
            });
        let latest = match (index, append.is_some()) {
            (Some(index), true) => rows.remove(index),
            (index, _) => {
                if let Some(index) = index {
                    rows.remove(index);
                }
                Some(Sent {
                    shape: row.clone(),
                    content: Field::new(&content),
                    tool_result: tool_result.as_deref().map(Field::new),
                })
            }
        };
        rows.extend(latest);
        if rows.len() > ROWS_PER_STREAM {
            rows.pop_front();
        }
        row.content = content;
        row.tool_result = tool_result;
        row.seq = seq;
        append
    }

    pub(crate) fn remove(&mut self, id: &str) {
        self.rows.retain(|sent| sent.shape.id != id);
    }
}

/// Only one growable field may change; an unchanged row is an empty content append.
fn append_to(
    sent: &mut Sent,
    id: &str,
    seq: i64,
    content: &str,
    tool_result: Option<&str>,
) -> Option<ChatRowAppend> {
    let content_suffix = content.strip_prefix(sent.content.text.as_str())?;
    let (field, base, suffix) = match (&mut sent.tool_result, tool_result) {
        (None, None) => (
            ChatRowAppendField::Content,
            &mut sent.content,
            content_suffix,
        ),
        (Some(previous), Some(next)) => {
            let result_suffix = next.strip_prefix(previous.text.as_str())?;
            match (content_suffix.is_empty(), result_suffix.is_empty()) {
                (_, true) => (
                    ChatRowAppendField::Content,
                    &mut sent.content,
                    content_suffix,
                ),
                (true, false) => (ChatRowAppendField::ToolResult, previous, result_suffix),
                (false, false) => return None,
            }
        }
        _ => return None,
    };
    let append = ChatRowAppend {
        id: id.to_owned(),
        seq,
        field,
        base_len: base.units,
        base_hash: base.hash.hex(),
        append: suffix.to_owned(),
    };
    base.grow(suffix);
    Some(append)
}

/// A full row sent outside `track` leaves the client's copy unknown to the tracker.
pub(super) fn forget(stream: &Stream, mut sent_untracked: impl FnMut(&str) -> bool) {
    if let Some(sent) = STREAMS.lock().get_mut(stream) {
        sent.rows.retain(|sent| !sent_untracked(&sent.shape.id));
    }
}

/// A snapshot replaces every row a client holds for this stream.
pub(super) fn reset(stream: &Stream) {
    STREAMS.lock().remove(stream);
}

pub(super) fn clear_tab(tab: &str) {
    STREAMS.lock().retain(|stream, _| stream.tab != tab);
}

#[cfg(test)]
mod tests;
