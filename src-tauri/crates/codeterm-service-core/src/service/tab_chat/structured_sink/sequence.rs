use super::ChatMsg;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::LazyLock};

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct Stream {
    pub(super) tab: String,
    session: Option<String>,
    nonce: Option<String>,
}

impl Stream {
    pub(super) fn new(tab: &str, session: Option<&str>, nonce: Option<&str>) -> Self {
        Self {
            tab: tab.into(),
            session: session.map(str::to_owned),
            nonce: nonce.map(str::to_owned),
        }
    }
}

static SEQUENCES: LazyLock<Mutex<HashMap<Stream, i64>>> = LazyLock::new(Default::default);

pub(super) fn seed_snapshot(
    tab: &str,
    session: Option<&str>,
    nonce: Option<&str>,
    rows: &[ChatMsg],
) {
    let floor = rows
        .iter()
        .map(|row| row.seq.saturating_add(1))
        .max()
        .unwrap_or_default()
        .max(rows.len() as i64);
    let mut sequences = SEQUENCES.lock();
    let next = sequences
        .entry(Stream::new(tab, session, nonce))
        .or_default();
    *next = (*next).max(floor);
}

pub(super) fn assign(
    tab: &str,
    session: Option<&str>,
    nonce: Option<&str>,
    rows: &mut [ChatMsg],
) -> bool {
    let mut sequences = SEQUENCES.lock();
    let mut unseeded = false;
    let next = sequences
        .entry(Stream::new(tab, session, nonce))
        .or_insert_with(|| {
            unseeded = true;
            log::debug!(
                "[chat-seq] unseeded stream tab={tab} session={session:?} nonce_present={}",
                nonce.is_some()
            );
            0
        });
    for row in rows {
        row.seq = *next;
        *next = next.saturating_add(1);
    }
    unseeded
}

pub(crate) fn clear_tab(tab: &str) {
    SEQUENCES.lock().retain(|stream, _| stream.tab != tab);
}

#[cfg(test)]
mod tests;
