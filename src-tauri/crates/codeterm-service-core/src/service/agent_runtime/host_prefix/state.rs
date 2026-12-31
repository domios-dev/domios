use super::*;

impl State {
    pub(super) fn ingest(
        &mut self,
        mut rows: Vec<ChatMsg>,
        start: u64,
        end: u64,
        commit: impl FnOnce(&[ChatMsg], &[String]) -> Result<(), String>,
    ) -> Result<Vec<ChatMsg>, String> {
        if self.locations.len().saturating_add(
            rows.iter()
                .filter(|row| !self.locations.contains_key(&row.id))
                .count(),
        ) > MAX_LOCATORS
        {
            return Err("Provider prefix page locator budget is exhausted".into());
        }
        for row in &mut rows {
            let mut position = ChatMsg {
                source_record: row.source_record.clone(),
                ..Default::default()
            };
            if let Some(location) = self.locations.get(&row.id) {
                crate::service::tab_chat::host_page_edge::keep_earliest_position(
                    &mut position,
                    location.record.as_ref(),
                );
                row.seq = location.seq;
            }
            if let Some((known, _)) = self.rows.get(&row.id) {
                *row = known.clone();
            }
            crate::service::tab_chat::host_page_edge::keep_earliest_position(
                row,
                position.source_record.as_ref(),
            );
        }
        let mut seen_tools = HashSet::new();
        let paired: HashSet<_> = rows
            .iter()
            .filter(|row| row.kind == "tool_call")
            .filter(|row| {
                row.tool_id
                    .as_deref()
                    .is_some_and(|id| self.results.contains(id) && seen_tools.insert(id.to_owned()))
            })
            .map(|row| row.id.clone())
            .collect();
        let mut results = self.results.clone();
        let removals = results.reconcile(&mut rows);
        results.retain(&rows, 1024, 4 * 1024 * 1024)?;
        if self.removed.len().saturating_add(
            removals
                .iter()
                .filter(|id| !self.removed.contains(*id))
                .count(),
        ) > MAX_LOCATORS
        {
            return Err("Provider prefix removal identities exceeded their bound".into());
        }
        let removed: HashSet<_> = removals.iter().map(String::as_str).collect();
        rows.retain(|row| !self.removed.contains(&row.id) && !removed.contains(row.id.as_str()));
        let sizes: Vec<_> = rows.iter().map(row_size).collect::<Result<_, _>>()?;
        if sizes.iter().any(|bytes| *bytes > MAX_BYTES) {
            return Err("Provider prefix row exceeds its memory budget".into());
        }
        let upserts: Vec<_> = rows
            .iter()
            .filter(|row| paired.contains(&row.id))
            .cloned()
            .collect();
        commit(&upserts, &removals)?;

        self.results = results;
        self.removed.extend(removals);
        self.first_window.get_or_insert((start, end));
        for (row, bytes) in rows.iter().zip(sizes) {
            let location = self.locations.entry(row.id.clone()).or_insert(Location {
                start,
                end,
                seq: row.seq,
                record: None,
            });
            location.record = row.source_record.clone().filter(|record| {
                matches!(
                    record,
                    codeterm_types::agent::delivery::SourceRecord::Jsonl { .. }
                )
            });
            if let Some((_, prior)) = self.rows.insert(row.id.clone(), (row.clone(), bytes)) {
                self.bytes = self.bytes.saturating_sub(prior);
            }
            self.bytes += bytes;
            self.recent.retain(|id| id != &row.id);
            self.recent.push_back(row.id.clone());
        }
        while self.rows.len() > MAX_ROWS || self.bytes > MAX_BYTES {
            let Some(id) = self.recent.pop_front() else {
                break;
            };
            if let Some((_, bytes)) = self.rows.remove(&id) {
                self.bytes = self.bytes.saturating_sub(bytes);
            }
        }
        Ok(rows)
    }
}
