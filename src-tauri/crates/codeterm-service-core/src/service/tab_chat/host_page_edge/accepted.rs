use super::{row_bytes, ChatMsg, ResultRecord};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_ROW_BYTES: usize = 16 * 1024 * 1024;

fn image_placeholder(text: &mut String) {
    if !text.starts_with("[image omitted:") || text.len() > 128 {
        *text = format!("[image omitted: {} bytes]", text.len());
    }
}

fn text_placeholder(text: &mut String) {
    let bytes = text.len();
    let prefix: String = text.chars().take(2048).collect();
    *text = format!("{prefix}\n[content truncated: {bytes} bytes total]");
}

fn json_placeholder(value: &mut Value) {
    codeterm_plugin::agent_runtime::history::sanitize_history_input(value);
}

fn project_to(row: &mut ChatMsg, limit: usize) -> Result<(), String> {
    if row_bytes(row)? <= limit {
        return Ok(());
    }
    if let Some(image) = &mut row.image_data {
        image_placeholder(image);
    }
    for attachment in row.attachments.iter_mut().flatten() {
        if let Some(data) = &mut attachment.data {
            image_placeholder(data);
        }
    }
    if row_bytes(row)? <= limit {
        return Ok(());
    }
    if let Some(result) = &mut row.tool_result {
        if result.len() > 4096 {
            text_placeholder(result);
        }
    }
    if row_bytes(row)? <= limit {
        return Ok(());
    }
    for body in [
        &mut row.tool_input,
        &mut row.tool_rich_result,
        &mut row.tool_edits,
        &mut row.file_diffs,
        &mut row.tool_locations,
    ] {
        if let Some(value) = body {
            json_placeholder(value);
        }
    }
    if row_bytes(row)? <= limit {
        return Ok(());
    }
    if row.content.len() > 4096 {
        text_placeholder(&mut row.content);
    }
    row.segments = None;
    row.segments_version = None;
    for text in [
        &mut row.tool_args,
        &mut row.tool_summary,
        &mut row.tool_detail,
        &mut row.tool_description,
        &mut row.tool_title,
    ]
    .into_iter()
    .flatten()
    {
        if text.len() > 4096 {
            text_placeholder(text);
        }
    }
    if row_bytes(row)? <= limit {
        return Ok(());
    }
    for body in [
        &mut row.tool_input,
        &mut row.tool_rich_result,
        &mut row.tool_edits,
        &mut row.file_diffs,
        &mut row.tool_locations,
    ]
    .into_iter()
    .flatten()
    {
        *body = Value::String("[content truncated: structured result exceeds row budget]".into());
    }
    if row_bytes(row)? > limit {
        return Err("Transcript identity metadata exceeds its accepted row budget".into());
    }
    Ok(())
}

pub(crate) fn project_accepted_row(row: &mut ChatMsg) -> Result<(), String> {
    project_to(row, MAX_ROW_BYTES)
}

pub(crate) fn project_accepted_rows(rows: &mut [ChatMsg]) -> Result<(), String> {
    for row in rows.iter_mut() {
        project_accepted_row(row)?;
    }
    for indices in record_groups(rows) {
        let bytes = indices.iter().try_fold(0usize, |total, index| {
            row_bytes(&rows[*index]).map(|size| total.saturating_add(size))
        })?;
        if bytes > MAX_ROW_BYTES {
            let per_member = MAX_ROW_BYTES / indices.len();
            for index in indices {
                project_to(&mut rows[index], per_member)?;
            }
        }
    }
    Ok(())
}

fn record_groups(rows: &[ChatMsg]) -> Vec<Vec<usize>> {
    let mut groups = HashMap::<ResultRecord<'_>, Vec<usize>>::new();
    for (index, row) in rows.iter().enumerate() {
        groups.entry(ResultRecord::of(row)).or_default().push(index);
    }
    groups.into_values().collect()
}

pub(crate) fn project_reconciled_rows(
    rows: &mut [ChatMsg],
    changed: &HashSet<String>,
) -> Result<(), String> {
    project_reconciled(rows, changed, |_| 0)
}

pub(crate) fn project_reconciled_rows_with_charge(
    rows: &mut [ChatMsg],
    changed: &HashSet<String>,
    resident_charge: impl Fn(&ChatMsg) -> usize,
) -> Result<(), String> {
    project_reconciled(rows, changed, resident_charge)
}

fn project_reconciled(
    rows: &mut [ChatMsg],
    changed: &HashSet<String>,
    resident_charge: impl Fn(&ChatMsg) -> usize,
) -> Result<(), String> {
    for indices in record_groups(rows) {
        let mut protected = resident_charge(&rows[indices[0]]);
        let mut total = protected;
        let mut changed_count = 0usize;
        for index in &indices {
            let size = row_bytes(&rows[*index])?;
            total = total.saturating_add(size);
            if changed.contains(&rows[*index].id) {
                changed_count += 1;
            } else {
                protected = protected.saturating_add(size);
            }
        }
        if total > MAX_ROW_BYTES && changed_count > 0 {
            let budget = MAX_ROW_BYTES.saturating_sub(protected) / changed_count;
            for index in indices {
                if changed.contains(&rows[index].id) {
                    project_to(&mut rows[index], budget)?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
