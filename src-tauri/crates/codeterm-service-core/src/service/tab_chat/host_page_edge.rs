use codeterm_types::agent::chat_types::ChatMsg;
use std::collections::{HashMap, HashSet};

pub fn turn_start(rows: &[ChatMsg], desired: usize) -> Option<usize> {
    rows.iter()
        .take(desired.saturating_add(1))
        .rposition(|row| row.kind == "user" && row.input_mid_turn != Some(true))
}

#[derive(Default)]
pub struct ToolResults {
    results: HashMap<String, ChatMsg>,
}

impl ToolResults {
    pub fn reconcile(&mut self, rows: &mut [ChatMsg]) -> Vec<String> {
        let mut removals = Vec::new();
        for row in rows.iter_mut() {
            if row.kind != "tool_call" {
                continue;
            }
            let Some(result) = row.tool_id.as_ref().and_then(|id| self.results.remove(id)) else {
                continue;
            };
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
            if calls.contains(id.as_str()) {
                continue;
            }
            additional.insert(id.clone(), row.clone());
        }
        if self.results.len()
            + additional
                .keys()
                .filter(|id| !self.results.contains_key(*id))
                .count()
            > limit
        {
            return Err("Transcript page has too many unmatched tool results".into());
        }
        let mut bytes = 0usize;
        for row in self
            .results
            .iter()
            .filter(|(id, _)| !additional.contains_key(*id))
            .map(|(_, row)| row)
            .chain(additional.values())
        {
            bytes = bytes.saturating_add(
                serde_json::to_vec(row)
                    .map_err(|error| error.to_string())?
                    .len(),
            );
            if bytes > byte_limit {
                return Err(
                    "Transcript unmatched tool results exceed the page memory limit".into(),
                );
            }
        }
        self.results.extend(additional);
        Ok(())
    }
}

#[cfg(test)]
mod tests;
