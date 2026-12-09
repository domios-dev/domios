use crate::agent::chat_types::{ChatMsg, RichMessage};

pub const SNAPSHOT_ROW_LIMIT: usize = 150;

pub fn retained_group_start(counts: &[usize], limit: usize) -> usize {
    let mut start = counts.len();
    let mut total: usize = 0;
    for index in (0..counts.len()).rev() {
        if total > 0 && total.saturating_add(counts[index]) > limit {
            break;
        }
        total = total.saturating_add(counts[index]);
        start = index;
    }
    start
}

pub fn retain_tail(rows: &[RichMessage], read_start: u64) -> (u64, Vec<ChatMsg>) {
    let mut groups: Vec<(Option<u64>, Vec<ChatMsg>)> = Vec::new();
    let mut last_anchor: Option<u64> = None;
    for (ordinal, row) in rows.iter().enumerate() {
        let anchor = match row.record_start {
            Some(offset) => {
                let monotonic = last_anchor.map_or(offset, |prev| prev.max(offset));
                last_anchor = Some(monotonic);
                Some(monotonic)
            }
            // Anchorless rows inherit the previous row's anchor so they never split
            // into a trailing `read_start` group that regresses `start_offset`.
            None => last_anchor,
        };
        match groups.last_mut() {
            Some(last) if last.0 == anchor => {}
            Some(last)
                if last.0.is_none() && anchor.is_some_and(|offset| offset <= read_start) =>
            {
                last.0 = anchor;
            }
            _ => groups.push((anchor, vec![])),
        }
        groups
            .last_mut()
            .unwrap()
            .1
            .extend(super::rich_to_chat_msgs_at(
                row,
                super::RowOrigin::at(read_start, ordinal),
            ));
    }
    let counts: Vec<usize> = groups.iter().map(|group| group.1.len()).collect();
    let first = retained_group_start(&counts, SNAPSHOT_ROW_LIMIT);
    let start = if first == 0 {
        groups
            .first()
            .and_then(|group| group.0)
            .unwrap_or(read_start)
    } else {
        groups
            .iter()
            .skip(first)
            .find_map(|group| group.0)
            .unwrap_or(read_start)
    };
    (
        start,
        groups
            .into_iter()
            .skip(first)
            .flat_map(|group| group.1)
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_retention_keeps_source_records_whole_and_never_strands_rows() {
        assert_eq!(retained_group_start(&[80, 70, 40], 150), 1);
        assert_eq!(retained_group_start(&[80, 70], 150), 0);
        assert_eq!(retained_group_start(&[10, 151], 150), 1);
        assert_eq!(retained_group_start(&[151, 10], 150), 1);
        assert_eq!(retained_group_start(&[10, 151, 0], 150), 1);
        assert_eq!(retained_group_start(&[], 150), 0);
    }

    fn rows(start: u64, count: usize) -> Vec<RichMessage> {
        (0..count)
            .map(|index| RichMessage {
                role: "assistant".into(),
                record_start: Some(start),
                record_row: index as u32,
                blocks: vec![crate::agent::chat_types::MessageBlock {
                    kind: "text".into(),
                    data: serde_json::json!({"text":"supplied-content"}),
                }],
                ..Default::default()
            })
            .collect()
    }

    #[test]
    fn oversized_record_rows_are_whole_and_exact_limit_records_both_survive() {
        let rich: Vec<_> = rows(0, 10).into_iter().chain(rows(100, 151)).collect();
        let (start, retained) = retain_tail(&rich, 0);
        assert_eq!(start, 100);
        assert_eq!(retained.len(), 151);
        let rich: Vec<_> = rows(0, 50).into_iter().chain(rows(100, 100)).collect();
        let (start, retained) = retain_tail(&rich, 0);
        assert_eq!(start, 0);
        assert_eq!(retained.len(), 150);
    }

    #[test]
    fn anchorless_rows_inherit_previous_anchor_and_never_regress_start_offset() {
        let mut trailing_anchorless = rows(100, 1);
        trailing_anchorless.extend(rows(200, 150));
        trailing_anchorless.push(RichMessage {
            role: "assistant".into(),
            record_start: None,
            blocks: vec![crate::agent::chat_types::MessageBlock {
                kind: "text".into(),
                data: serde_json::json!({"text":"anchorless-tail"}),
            }],
            ..Default::default()
        });
        let (start, retained) = retain_tail(&trailing_anchorless, 100);
        assert_eq!(start, 200);
        assert_eq!(retained.len(), 151);

        let all_anchorless: Vec<_> = (0..200)
            .map(|_| RichMessage {
                role: "assistant".into(),
                record_start: None,
                blocks: vec![crate::agent::chat_types::MessageBlock {
                    kind: "text".into(),
                    data: serde_json::json!({"text":"no-anchor"}),
                }],
                ..Default::default()
            })
            .collect();
        let (start, retained) = retain_tail(&all_anchorless, 100);
        assert_eq!(start, 100);
        assert_eq!(retained.len(), 200);
    }
}
