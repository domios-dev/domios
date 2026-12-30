use super::*;

const PAGE_ROWS: usize = 200;
const PAGE_BYTES: usize = 1024 * 1024;
const LOCATOR_ROWS: usize = 32768;
const LOCATOR_BYTES: usize = 4 * 1024 * 1024;

pub(super) fn bounded_suffix(
    rows: &[ChatMsg],
    before: Option<i64>,
) -> Result<(Vec<ChatMsg>, bool), String> {
    let mut ordered: Vec<_> = rows
        .iter()
        .filter(|row| before.is_none_or(|before| row.seq < before))
        .collect();
    ordered.sort_by_key(|row| row.seq);
    let mut bytes = 0usize;
    let mut start = ordered.len();
    for row in ordered.iter().rev().take(PAGE_ROWS) {
        let size = super::super::host_page_edge::row_bytes(row)?;
        if bytes.saturating_add(size) > PAGE_BYTES {
            if start == ordered.len() {
                return Err("Transcript row exceeds its page byte bound".into());
            }
            break;
        }
        bytes += size;
        start -= 1;
    }
    Ok((
        ordered[start..].iter().map(|row| (*row).clone()).collect(),
        start > 0,
    ))
}

impl Source {
    pub(super) fn remember_page(&mut self, rows: &[ChatMsg]) {
        let additional: Vec<_> = rows
            .iter()
            .filter(|row| !self.served.contains_key(&row.id))
            .collect();
        let bytes = additional
            .iter()
            .fold(0usize, |total, row| total.saturating_add(row.id.len()));
        if self.served.len().saturating_add(additional.len()) > LOCATOR_ROWS
            || self.served_bytes.saturating_add(bytes) > LOCATOR_BYTES
        {
            self.served.clear();
            self.served_bytes = 0;
        }
        for row in rows {
            if self.served.insert(row.id.clone(), row.seq).is_none() {
                self.served_bytes += row.id.len();
            }
        }
    }

    pub(super) fn forget_served(&mut self, id: &str) {
        if self.served.remove(id).is_some() {
            self.served_bytes = self.served_bytes.saturating_sub(id.len());
        }
    }
}
