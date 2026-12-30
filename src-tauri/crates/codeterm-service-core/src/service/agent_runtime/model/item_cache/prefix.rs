use super::*;

const MAX_CHANGED_IDS: usize = 32768;

#[derive(Default)]
pub(super) struct Changes {
    ids: HashMap<String, bool>,
    lost: bool,
}

impl Changes {
    pub(super) fn mark(&mut self, id: &str, removed: bool) {
        if self.lost {
            return;
        }
        if self.ids.len() >= MAX_CHANGED_IDS && !self.ids.contains_key(id) {
            self.ids.clear();
            self.lost = true;
            return;
        }
        self.ids.insert(id.into(), removed);
    }
}

impl ItemCache {
    pub(in crate::service::agent_runtime) fn prefix_target_removed(&self, id: &str) -> bool {
        self.prefix_changes.ids.get(id) == Some(&true)
    }

    /// Call under the same cache guard that supplies the returned page's cut.
    pub(in crate::service::agent_runtime) fn canonical_prefix_page(
        &self,
        rows: Vec<ChatMsg>,
    ) -> Result<Vec<ChatMsg>, String> {
        if self.prefix_changes.lost {
            return Err("Provider prefix mutation identities exceeded their bound".into());
        }
        rows.into_iter()
            .filter_map(|row| {
                if self.prefix_changes.ids.get(&row.id) == Some(&true) {
                    return None;
                }
                if let Some(current) = self.get(&row.id) {
                    return Some(if current.seq == row.seq && current.seq < 0 {
                        Ok(current.clone())
                    } else {
                        Err("Provider prefix row changed canonical position".into())
                    });
                }
                Some(if self.prefix_changes.ids.contains_key(&row.id) {
                    Err("Changed provider prefix row is outside canonical memory".into())
                } else {
                    Ok(row)
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests;
