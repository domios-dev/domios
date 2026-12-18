use super::*;

/// One row to show after a re-read; `landed` is false for a known neighbour sent as a position.
#[derive(Debug)]
pub struct MissedRow {
    pub row: ChatMsg,
    pub landed: bool,
}

impl ItemCache {
    pub fn newest_seq(&self) -> i64 {
        self.items.back().map_or(i64::MIN, |row| row.seq)
    }

    fn locate(&self, item: &ChatMsg) -> Option<usize> {
        if let Some(index) = self.index(&item.id) {
            return Some(index);
        }
        (item.kind == "user" && self.user_source_ids.contains(&item.id))
            .then(|| {
                self.items
                    .iter()
                    .position(|row| Self::user_source_id(row) == Some(item.id.as_str()))
            })
            .flatten()
    }

    fn known_before(&self, item: &ChatMsg, floor: i64) -> bool {
        self.locate(item)
            .is_some_and(|index| self.items[index].seq <= floor)
    }

    /// Whether `rows` go back to a row this cache already held at `floor`.
    /// Without any known row the newest page is enough; the view pages older rows itself.
    pub fn reaches(&self, rows: &[ChatMsg], floor: i64) -> bool {
        (floor == i64::MIN && !rows.is_empty())
            || rows.iter().any(|row| self.known_before(row, floor))
    }

    /// Whether a tool still shown as running at `floor` is missing from `rows`.
    pub fn misses_running_tool(&self, rows: &[ChatMsg], floor: i64) -> bool {
        self.items
            .iter()
            .filter(|row| row.seq <= floor && running_tool(row))
            .any(|tool| !rows.iter().any(|row| row.id == tool.id))
    }

    fn superseded_by(&self, index: usize, item: &ChatMsg) -> bool {
        let current = &self.items[index];
        if current.kind != item.kind {
            return false;
        }
        match item.kind.as_str() {
            "tool_call" => {
                running_tool(current) && item.tool_status.is_some() && !running_tool(item)
            }
            "assistant" | "thinking" => {
                item.content.len() > current.content.len()
                    && item.content.starts_with(&current.content)
            }
            _ => false,
        }
    }

    /// Lands re-read rows in provider order behind the last row known at `floor`.
    /// Later rows move down, so the cache keeps one strictly increasing order.
    pub fn land_missed(
        &mut self,
        rows: Vec<ChatMsg>,
        floor: i64,
        skip_users: bool,
        at: u64,
    ) -> Vec<MissedRow> {
        let start = rows
            .iter()
            .rposition(|row| self.known_before(row, floor))
            .map_or(0, |index| index + 1);
        let mut landed = HashSet::new();
        for row in &rows {
            if let Some(index) = self.locate(row) {
                if self.superseded_by(index, row) {
                    landed.insert(self.reconcile_live(row.clone(), at).id);
                }
            }
        }
        let mut slot = self.items.partition_point(|row| row.seq <= floor);
        let mut missed: VecDeque<(usize, ChatMsg)> = VecDeque::new();
        for mut row in rows.into_iter().skip(start) {
            if let Some(index) = self.locate(&row) {
                slot = slot.max(index + 1);
                continue;
            }
            if skip_users && row.kind == "user" {
                continue;
            }
            row.runtime_source_item_id = None;
            crate::service::tab_chat::fork_history::sanitize_row_fork_cursor(&mut row);
            let row = row.with_segments();
            match missed.iter_mut().find(|(_, known)| known.id == row.id) {
                Some((_, known)) => *known = row,
                None => missed.push_back((slot, row)),
            }
        }
        landed.extend(missed.iter().map(|(_, row)| row.id.clone()));
        if !missed.is_empty() {
            self.insert_missed(missed);
        }
        let shown = self.positioned(&landed);
        self.evict();
        shown
    }

    fn insert_missed(&mut self, mut missed: VecDeque<(usize, ChatMsg)>) {
        let known = std::mem::take(&mut self.items);
        let mut next = known.front().map_or(0, |row| row.seq - missed.len() as i64);
        let mut items = VecDeque::with_capacity(known.len() + missed.len());
        let mut moved = Vec::new();
        for (index, mut row) in known.into_iter().enumerate() {
            while missed.front().is_some_and(|(slot, _)| *slot <= index) {
                let (_, mut row) = missed.pop_front().expect("front was checked");
                row.seq = next;
                next += 1;
                moved.push(row.id.clone());
                items.push_back(row);
            }
            if row.seq < next {
                row.seq = next;
                moved.push(row.id.clone());
            }
            next = row.seq + 1;
            items.push_back(row);
        }
        for (_, mut row) in missed {
            row.seq = next;
            next += 1;
            moved.push(row.id.clone());
            items.push_back(row);
        }
        self.items = items;
        self.head = 0;
        self.counting_epoch = next_counting_epoch();
        self.positions = self
            .items
            .iter()
            .enumerate()
            .map(|(index, row)| (row.id.clone(), index as i64))
            .collect();
        if self.archive_tracking {
            self.archive_dirty.extend(moved);
        }
        if self.rereadable {
            self.cached_bytes = self.items.iter().map(Self::row_bytes).sum();
        }
        self.bump_revision();
    }

    // A view places a new row before the next known row of the same batch.
    fn positioned(&self, landed: &HashSet<String>) -> Vec<MissedRow> {
        let mut shown = Vec::new();
        let mut follows = false;
        for row in &self.items {
            let fresh = landed.contains(&row.id);
            if fresh || follows {
                shown.push(MissedRow {
                    row: row.clone(),
                    landed: fresh,
                });
            }
            follows = fresh;
        }
        shown
    }
}

fn running_tool(row: &ChatMsg) -> bool {
    row.kind == "tool_call" && row.tool_status.as_deref() == Some("running")
}

#[cfg(test)]
mod tests;
