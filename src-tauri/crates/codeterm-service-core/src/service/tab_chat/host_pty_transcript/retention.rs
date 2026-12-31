use super::*;
use codeterm_types::agent::delivery::SourceRecord;
use std::collections::{BTreeSet, HashSet};

#[derive(Clone, PartialEq, Eq, Hash)]
enum Record {
    Jsonl(Arc<str>, u64),
    Row(i64),
}

impl Record {
    fn of(row: &ChatMsg, seq: i64) -> Self {
        match &row.source_record {
            Some(SourceRecord::Jsonl {
                incarnation,
                record_start,
                ..
            }) => Self::Jsonl(Arc::from(incarnation.as_str()), *record_start),
            _ => Self::Row(seq),
        }
    }
}

#[derive(Default)]
struct Members {
    sequences: BTreeSet<i64>,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct RecordRetention {
    rows: HashMap<i64, (Record, usize)>,
    records: HashMap<Record, Members>,
}

impl RecordRetention {
    pub(super) fn project_reconciled(
        &self,
        rows: &mut [ChatMsg],
        positions: &HashMap<String, i64>,
        changed: &HashSet<String>,
    ) -> Result<(), String> {
        let mut charges = HashMap::<Record, usize>::new();
        let mut replaced = HashSet::new();
        for row in rows.iter() {
            let seq = positions.get(&row.id).copied().unwrap_or(row.seq);
            let record = Record::of(row, seq);
            let charge = charges
                .entry(record.clone())
                .or_insert_with(|| self.records.get(&record).map_or(0, |members| members.bytes));
            if replaced.insert(seq) {
                if let Some((_, bytes)) = self.rows.get(&seq).filter(|(old, _)| old == &record) {
                    *charge = charge.saturating_sub(*bytes);
                }
            }
        }
        if charges.values().all(|bytes| *bytes == 0) {
            return super::super::host_page_edge::project_reconciled_rows(rows, changed);
        }
        super::super::host_page_edge::project_reconciled_rows_with_charge(rows, changed, |row| {
            let seq = positions.get(&row.id).copied().unwrap_or(row.seq);
            charges.get(&Record::of(row, seq)).copied().unwrap_or(0)
        })
    }

    pub(super) fn validate_one(&self, row: &ChatMsg, bytes: usize) -> Result<(), String> {
        let record = Record::of(row, row.seq);
        let previous = self
            .rows
            .get(&row.seq)
            .filter(|(old, _)| *old == record)
            .map_or(0, |(_, bytes)| *bytes);
        let total = self
            .records
            .get(&record)
            .map_or(0, |members| members.bytes)
            .saturating_sub(previous)
            .saturating_add(bytes);
        if total > MAX_RECORD_BYTES {
            return Err("Transcript source record exceeds its retained byte limit".into());
        }
        Ok(())
    }
    fn validate<'a>(
        &self,
        rows: impl IntoIterator<Item = (i64, &'a ChatMsg)>,
    ) -> Result<(), String> {
        let mut staged = HashMap::<i64, (Record, usize)>::new();
        let mut totals = HashMap::<Record, i128>::new();
        for (seq, row) in rows {
            let record = Record::of(row, seq);
            let bytes = super::super::host_page_edge::row_bytes(row)?;
            if let Some((old, size)) = staged.get(&seq).or_else(|| self.rows.get(&seq)) {
                *totals.entry(old.clone()).or_insert_with(|| {
                    self.records
                        .get(old)
                        .map_or(0, |members| members.bytes as i128)
                }) -= *size as i128;
            }
            *totals.entry(record.clone()).or_insert_with(|| {
                self.records
                    .get(&record)
                    .map_or(0, |members| members.bytes as i128)
            }) += bytes as i128;
            staged.insert(seq, (record, bytes));
        }
        if totals
            .values()
            .any(|bytes| *bytes > MAX_RECORD_BYTES as i128)
        {
            return Err("Transcript source record exceeds its retained byte limit".into());
        }
        Ok(())
    }

    pub(super) fn insert(&mut self, row: &ChatMsg, bytes: usize) {
        self.remove(row.seq);
        let record = Record::of(row, row.seq);
        let members = self.records.entry(record.clone()).or_default();
        members.sequences.insert(row.seq);
        members.bytes += bytes;
        self.rows.insert(row.seq, (record, bytes));
    }

    fn remove(&mut self, seq: i64) {
        let Some((record, bytes)) = self.rows.remove(&seq) else {
            return;
        };
        if let Some(members) = self.records.get_mut(&record) {
            members.sequences.remove(&seq);
            members.bytes = members.bytes.saturating_sub(bytes);
            if members.sequences.is_empty() {
                self.records.remove(&record);
            }
        }
    }
}

impl Source {
    pub(super) fn adopt_record_rows(
        &mut self,
        mut rows: Vec<ChatMsg>,
        preserve: bool,
        paired: Option<&HashSet<String>>,
        publish: bool,
    ) -> Result<(), String> {
        if rows.len() == 1 {
            let row = rows.pop().expect("one row remains");
            let paired = paired.is_some_and(|ids| ids.contains(&row.id));
            return self.upsert_row(row, preserve && !paired, true, publish || paired);
        }
        if !self.file_backed {
            for row in rows {
                let paired = paired.is_some_and(|ids| ids.contains(&row.id));
                self.upsert_row(row, preserve && !paired, true, publish || paired)?;
            }
            return Ok(());
        }
        let mut records = HashMap::<Record, Vec<ChatMsg>>::new();
        for row in rows {
            let seq = self.positions.get(&row.id).copied().unwrap_or(row.seq);
            records.entry(Record::of(&row, seq)).or_default().push(row);
        }
        let mut records: Vec<_> = records.into_values().collect();
        for rows in &mut records {
            rows.sort_by_key(|row| row.seq);
        }
        records.sort_by_key(|rows| rows[0].seq);
        for rows in records {
            for row in rows {
                let paired = paired.is_some_and(|ids| ids.contains(&row.id));
                self.upsert_row(row, preserve && !paired, false, publish || paired)?;
            }
            self.retain_records();
        }
        Ok(())
    }
    pub(super) fn validate_record_rows(&self, rows: &[ChatMsg]) -> Result<(), String> {
        if self.file_backed && rows.len() > 1 {
            self.records.validate(
                rows.iter()
                    .map(|row| (self.positions.get(&row.id).copied().unwrap_or(row.seq), row)),
            )?;
        }
        Ok(())
    }

    pub(super) fn forget_row(&mut self, seq: i64) {
        if let Some(row) = self.rows.remove(&seq) {
            self.positions.remove(&row.id);
            self.notices.remove(&row.id);
            self.aliases.retain(|_, members| {
                members.retain(|held| *held != seq);
                !members.is_empty()
            });
            self.groups.retain(|alias| self.aliases.contains_key(alias));
            self.bytes = self
                .bytes
                .saturating_sub(self.sizes.remove(&seq).unwrap_or(0));
        }
        self.records.remove(seq);
    }

    pub(super) fn retain_records(&mut self) {
        while self.rows.len() > MAX_ROWS || self.bytes > MAX_BYTES {
            if self.records.records.len() == 1 && self.bytes <= MAX_RECORD_BYTES {
                break;
            }
            let Some((&seq, _)) = self.rows.first_key_value() else {
                break;
            };
            let members = self
                .records
                .rows
                .get(&seq)
                .and_then(|(record, _)| self.records.records.get(record));
            let sequences: Vec<_> = members.map_or_else(
                || vec![seq],
                |members| members.sequences.iter().copied().collect(),
            );
            for seq in sequences {
                self.forget_row(seq);
            }
            self.older = if self.file_backed {
                HostTranscriptOlder::Available
            } else {
                HostTranscriptOlder::Lost
            };
        }
    }
}

#[cfg(test)]
mod tests;
