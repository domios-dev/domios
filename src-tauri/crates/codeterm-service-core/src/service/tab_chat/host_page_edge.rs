use codeterm_types::agent::{chat_types::ChatMsg, delivery::SourceRecord};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::sync::Arc;

mod accepted;
pub(crate) use accepted::{
    project_accepted_row, project_accepted_rows, project_reconciled_rows,
    project_reconciled_rows_with_charge, MAX_ROW_BYTES,
};

#[derive(Default)]
struct CountBytes(usize);

impl Write for CountBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) fn row_bytes(row: &ChatMsg) -> Result<usize, String> {
    let mut bytes = CountBytes::default();
    serde_json::to_writer(&mut bytes, row).map_err(|error| error.to_string())?;
    Ok(bytes.0)
}

pub(crate) fn keep_earliest_position(row: &mut ChatMsg, prior: Option<&SourceRecord>) {
    let Some(
        prior @ SourceRecord::Jsonl {
            incarnation,
            record_start,
            record_row,
        },
    ) = prior
    else {
        return;
    };
    if incarnation.is_empty() {
        return;
    }
    let keep = match row.source_record.as_ref() {
        Some(SourceRecord::Jsonl {
            incarnation: found,
            record_start: start,
            record_row: ordinal,
        }) => found == incarnation && (record_start, record_row) < (start, ordinal),
        None => true,
        _ => false,
    };
    if keep {
        row.source_record = Some(prior.clone());
    }
}

pub fn turn_start(rows: &[ChatMsg], desired: usize) -> Option<usize> {
    rows.iter()
        .take(desired.saturating_add(1))
        .rposition(|row| row.kind == "user" && row.input_mid_turn != Some(true))
}

#[derive(Clone, Default)]
pub struct ToolResults {
    results: HashMap<Arc<str>, Arc<ChatMsg>>,
}

#[derive(PartialEq, Eq, Hash)]
enum ResultRecord<'a> {
    Jsonl(&'a str, u64),
    Structured(&'a str, &'a str),
    Row(&'a str),
}

impl<'a> ResultRecord<'a> {
    fn of(row: &'a ChatMsg) -> Self {
        match &row.source_record {
            Some(SourceRecord::Jsonl {
                incarnation,
                record_start,
                ..
            }) => Self::Jsonl(incarnation, *record_start),
            Some(SourceRecord::Structured { thread_id, item_id }) => {
                Self::Structured(thread_id, item_id)
            }
            None => Self::Row(&row.id),
        }
    }
}

impl ToolResults {
    pub(crate) fn contains(&self, tool_id: &str) -> bool {
        self.results.contains_key(tool_id)
    }

    pub fn reconcile(&mut self, rows: &mut [ChatMsg]) -> Vec<String> {
        let mut removals = Vec::new();
        for row in rows.iter_mut() {
            if row.kind != "tool_call" {
                continue;
            }
            let Some(result) = row
                .tool_id
                .as_ref()
                .and_then(|id| self.results.remove(id.as_str()))
            else {
                continue;
            };
            let result = Arc::unwrap_or_clone(result);
            row.tool_result = result.tool_result;
            row.tool_error = result.tool_error;
            row.tool_status = result.tool_status.or_else(|| {
                Some(
                    if result.tool_interrupted == Some(true) {
                        "interrupted"
                    } else if row.tool_error == Some(true) {
                        "error"
                    } else {
                        "completed"
                    }
                    .into(),
                )
            });
            row.tool_exit_code = result.tool_exit_code;
            row.tool_duration_ms = result.tool_duration_ms;
            row.tool_started_at_ms = result.tool_started_at_ms.or(row.tool_started_at_ms);
            row.tool_completed_at_ms = result.tool_completed_at_ms.or(row.tool_completed_at_ms);
            row.tool_interrupted = result.tool_interrupted;
            row.tool_background_task_id = result.tool_background_task_id;
            row.file_diffs = result.file_diffs;
            row.tool_rich_result = result.tool_rich_result;
            row.tool_pairing = Some("paired".into());
            removals.push(result.id);
        }
        removals
    }

    pub fn retain(
        &mut self,
        rows: &[ChatMsg],
        limit: usize,
        byte_limit: usize,
    ) -> Result<(), String> {
        self.retain_matching(rows, limit, byte_limit, true)
    }

    pub(super) fn retain_results(
        &mut self,
        rows: &[ChatMsg],
        limit: usize,
        byte_limit: usize,
    ) -> Result<(), String> {
        self.retain_matching(rows, limit, byte_limit, false)
    }

    fn retain_matching(
        &mut self,
        rows: &[ChatMsg],
        limit: usize,
        byte_limit: usize,
        exclude_paired: bool,
    ) -> Result<(), String> {
        let calls: HashSet<_> = rows
            .iter()
            .filter(|row| row.kind == "tool_call")
            .filter_map(|row| row.tool_id.as_deref())
            .collect();
        let mut additional = HashMap::new();
        for row in rows.iter().filter(|row| row.kind == "tool_result") {
            let Some(id) = row.tool_id.as_ref().filter(|id| !id.is_empty()) else {
                continue;
            };
            if exclude_paired && calls.contains(id.as_str()) {
                continue;
            }
            additional.insert(id.as_str(), row);
        }
        if self.results.len()
            + additional
                .keys()
                .filter(|id| !self.results.contains_key(**id))
                .count()
            > limit
        {
            return Err("Transcript page has too many unmatched tool results".into());
        }
        let record_limit = MAX_ROW_BYTES;
        let mut bytes = 0usize;
        let mut records = HashMap::<ResultRecord<'_>, usize>::new();
        for row in self
            .results
            .iter()
            .filter(|(id, _)| !additional.contains_key(id.as_ref()))
            .map(|(_, row)| row.as_ref())
            .chain(additional.values().copied())
        {
            let size = row_bytes(row)?;
            bytes = bytes.saturating_add(size);
            let record = records.entry(ResultRecord::of(row)).or_default();
            *record = record.saturating_add(size);
            if byte_limit == 0
                || *record > record_limit
                || bytes > byte_limit.saturating_add(record_limit)
            {
                return Err(
                    "Transcript unmatched tool results exceed the page memory limit".into(),
                );
            }
        }
        let largest = records.values().copied().max().unwrap_or(0);
        let budget = byte_limit.saturating_add(if largest > byte_limit { largest } else { 0 });
        if bytes > budget {
            return Err("Transcript unmatched tool results exceed the page memory limit".into());
        }
        self.results.extend(
            additional
                .into_iter()
                .map(|(id, row)| (Arc::from(id), Arc::new(row.clone()))),
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests;
