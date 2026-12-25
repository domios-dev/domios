use sha2::{Digest, Sha256};

#[derive(Default)]
pub(super) struct ContentHash {
    rows: Vec<String>,
    prefixes: Vec<Sha256>,
    dirty: bool,
    #[cfg(test)]
    pub(super) rows_hashed: usize,
}

impl ContentHash {
    pub(super) fn invalidate(&mut self) {
        self.dirty = true;
    }

    pub(super) fn get(&mut self, screen: &vt100::Screen, exclude_bottom_rows: u16) -> [u8; 32] {
        let (rows, _cols) = screen.size();
        let rows = rows.get();
        let end_row = rows.saturating_sub(exclude_bottom_rows) as usize;
        if end_row == 0 {
            return Sha256::new().finalize().into();
        }
        if !self.dirty && self.rows.len() >= end_row {
            return self.prefixes[end_row - 1].clone().finalize().into();
        }
        let texts: Vec<String> = super::visible_row_texts(screen)
            .into_iter()
            .map(|text| text.trim().to_string())
            .collect();
        if self.dirty {
            let cached = self.rows.len().min(rows as usize);
            let unchanged = (0..cached)
                .find(|&row| texts.get(row).map_or("", String::as_str) != self.rows[row])
                .unwrap_or(cached);
            self.rows.truncate(unchanged);
            self.prefixes.truncate(unchanged);
            self.dirty = false;
        }
        while self.rows.len() < end_row {
            let text = texts.get(self.rows.len()).cloned().unwrap_or_default();
            let mut hash = self.prefixes.last().cloned().unwrap_or_default();
            if !text.is_empty() {
                hash.update(text.as_bytes());
            }
            self.rows.push(text);
            self.prefixes.push(hash);
            #[cfg(test)]
            {
                self.rows_hashed += 1;
            }
        }
        self.prefixes[end_row - 1].clone().finalize().into()
    }
}
