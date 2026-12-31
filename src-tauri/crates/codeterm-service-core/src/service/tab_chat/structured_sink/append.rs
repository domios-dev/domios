//! Append deltas for live rows. A row this stream already sent in full is re-sent as the
//! suffix that grew its `content` or `tool_result`, so a streaming answer costs O(length)
//! on the wire. Any other change, or a row the tracker no longer holds, is sent in full.

use crate::agent::chat_types::ChatMsg;
use codeterm_types::api_contracts::{ChatRowAppend, ChatRowAppendField};
use std::collections::VecDeque;

pub(super) const ROWS_PER_STREAM: usize = 8;
const MAX_TRACKED_TEXT_BYTES: usize = 1024 * 1024;
const MAX_TRACKED_BYTES: usize = 4 * 1024 * 1024;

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
    bytes: usize,
}

#[derive(Default)]
pub(crate) struct RowAppendTracker {
    rows: VecDeque<Sent>,
    bytes: usize,
}

impl RowAppendTracker {
    pub(crate) fn track(&mut self, row: &mut ChatMsg) -> Option<ChatRowAppend> {
        let text_bytes = row
            .content
            .len()
            .saturating_add(row.tool_result.as_ref().map_or(0, String::len));
        if text_bytes > MAX_TRACKED_TEXT_BYTES {
            self.remove(&row.id);
            return None;
        }
        let content = std::mem::take(&mut row.content);
        let tool_result = row.tool_result.take();
        let seq = std::mem::replace(&mut row.seq, 0);
        // Charge JSON shape allocations conservatively and allow doubled string capacity.
        let bytes = super::super::host_page_edge::row_bytes(row)
            .ok()
            .map(|shape| {
                shape
                    .saturating_mul(32)
                    .saturating_add(text_bytes.saturating_mul(2))
                    .saturating_add(std::mem::size_of::<Sent>())
            });
        let Some(bytes) = bytes.filter(|bytes| *bytes <= MAX_TRACKED_BYTES) else {
            row.content = content;
            row.tool_result = tool_result;
            row.seq = seq;
            self.remove(&row.id);
            return None;
        };
        let mut previous = self
            .rows
            .iter()
            .position(|sent| sent.shape.id == row.id)
            .and_then(|index| self.rows.remove(index));
        self.bytes = self
            .bytes
            .saturating_sub(previous.as_ref().map_or(0, |sent| sent.bytes));
        while self.rows.len() >= ROWS_PER_STREAM
            || self.bytes.saturating_add(bytes) > MAX_TRACKED_BYTES
        {
            let Some(oldest) = self.rows.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(oldest.bytes);
        }
        let append = previous
            .as_mut()
            .filter(|sent| row.kind != "user" && *row == sent.shape)
            .and_then(|sent| append_to(sent, &row.id, seq, &content, tool_result.as_deref()));
        let mut latest = if append.is_some() {
            previous.expect("an append has a retained base")
        } else {
            drop(previous);
            Sent {
                shape: row.clone(),
                content: Field::new(&content),
                tool_result: tool_result.as_deref().map(Field::new),
                bytes,
            }
        };
        latest.bytes = bytes;
        self.rows.push_back(latest);
        self.bytes += bytes;
        row.content = content;
        row.tool_result = tool_result;
        row.seq = seq;
        append
    }

    pub(crate) fn remove(&mut self, id: &str) {
        if let Some(sent) = self
            .rows
            .iter()
            .position(|sent| sent.shape.id == id)
            .and_then(|index| self.rows.remove(index))
        {
            self.bytes = self.bytes.saturating_sub(sent.bytes);
        }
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

#[cfg(test)]
mod tests;
