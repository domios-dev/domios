use super::*;

const PAGE_ROWS: usize = 200;
const PAGE_BYTES: usize = 1024 * 1024;
const LOCATOR_ROWS: usize = 32768;
const LOCATOR_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) enum Selection {
    Tail,
    Before(i64),
    After(i64),
    Around(i64),
}

pub(super) fn bounded_page(
    rows: &[ChatMsg],
    selection: Selection,
) -> Result<(Vec<ChatMsg>, bool), String> {
    let mut ordered: Vec<_> = rows
        .iter()
        .filter(|row| match selection {
            Selection::Before(before) => row.seq < before,
            Selection::After(after) => row.seq > after,
            _ => true,
        })
        .collect();
    ordered.sort_by_key(|row| row.seq);
    let anchor = match selection {
        Selection::Around(seq) => Some(
            ordered
                .iter()
                .position(|row| row.seq == seq)
                .ok_or("Transcript exact page target is unavailable")?,
        ),
        _ => None,
    };
    let (mut start, mut end) = match selection {
        Selection::After(_) => (0, ordered.len().min(PAGE_ROWS)),
        Selection::Around(_) => {
            let start = anchor.unwrap_or(0).saturating_sub(PAGE_ROWS / 2);
            (start, ordered.len().min(start + PAGE_ROWS))
        }
        _ => (ordered.len().saturating_sub(PAGE_ROWS), ordered.len()),
    };
    let mut bytes = ordered[start..end].iter().try_fold(0usize, |total, row| {
        let size = super::super::host_page_edge::row_bytes(row)?;
        if size > MAX_RECORD_BYTES {
            return Err("Transcript row exceeds the accepted source record size".to_owned());
        }
        Ok(total.saturating_add(size))
    })?;
    while bytes > PAGE_BYTES && end.saturating_sub(start) > 1 {
        let trim_start =
            !matches!(selection, Selection::After(_)) && anchor.is_none_or(|anchor| start < anchor);
        let row = if trim_start {
            let row = ordered[start];
            start += 1;
            row
        } else {
            end -= 1;
            ordered[end]
        };
        bytes = bytes.saturating_sub(super::super::host_page_edge::row_bytes(row)?);
    }
    Ok((
        ordered[start..end]
            .iter()
            .map(|row| (*row).clone())
            .collect(),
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
            if !self.served.contains_key(&row.id)
                && (self.served.len() >= LOCATOR_ROWS
                    || self.served_bytes.saturating_add(row.id.len()) > LOCATOR_BYTES)
            {
                continue;
            }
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
