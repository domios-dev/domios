use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use ts_rs::TS;

const LIMIT: usize = 256;
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BackgroundWorkObservation {
    pub id: String,
    pub state: BackgroundWorkState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<BackgroundWorkKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tool_use_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub output_path: Option<String>,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BackgroundToolCall {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<BackgroundWorkKind>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundWorkKind {
    Shell,
    Subagent,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundWorkState {
    Running,
    #[default]
    Unknown,
    SessionBoundary,
    Completed,
    Killed,
    Failed,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BackgroundRoster {
    pub running: BTreeMap<String, String>,
    #[serde(default)]
    pub unknown: BTreeMap<String, String>,
    #[serde(default)]
    pub ended: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ended_states: BTreeMap<String, BackgroundWorkState>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub kinds: BTreeMap<String, BackgroundWorkKind>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tool_use_ids: BTreeMap<String, String>,
    pub overflow: bool,
    #[serde(default)]
    pub history_incomplete: bool,
    #[serde(default)]
    pub history_initialized: bool,
    #[serde(skip)]
    completed: BTreeSet<String>,
    #[serde(skip)]
    #[ts(skip)]
    output_paths: BTreeMap<String, String>,
    #[serde(skip)]
    #[ts(skip)]
    run_identities: BTreeMap<String, String>,
}
impl BackgroundRoster {
    fn resolve_label(observation: &BackgroundWorkObservation, fallback: &str) -> String {
        let candidate = observation
            .label
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .or_else(|| {
                let trimmed = fallback.trim();
                (!trimmed.is_empty()).then_some(trimmed)
            })
            .unwrap_or("");
        candidate.chars().take(256).collect()
    }

    fn prune_details(&mut self, id: &str) {
        if !self.running.contains_key(id)
            && !self.unknown.contains_key(id)
            && !self.ended.contains_key(id)
        {
            self.kinds.remove(id);
            self.output_paths.remove(id);
            self.ended_states.remove(id);
            self.tool_use_ids.remove(id);
            self.run_identities.remove(id);
        }
    }

    pub fn invalidate(&mut self) {
        for (id, label) in std::mem::take(&mut self.running) {
            if self.unknown.len() >= LIMIT {
                if let Some((removed, _)) = self.unknown.pop_first() {
                    self.prune_details(&removed);
                }
            }
            self.unknown.insert(id.clone(), label);
            if self.completed.len() >= LIMIT {
                self.completed.pop_first();
            }
            self.completed.insert(id);
        }
        for id in self.unknown.keys() {
            if self.completed.len() >= LIMIT {
                self.completed.pop_first();
            }
            self.completed.insert(id.clone());
        }
    }

    /// Moves a live task that dropped out of runtime membership out of `running`
    /// so a lost task cannot keep blocking guards forever.
    pub fn mark_unknown(&mut self, id: &str, label: &str) {
        if id.is_empty() || id.len() > 256 {
            return;
        }
        let fallback: String = label.trim().chars().take(256).collect();
        if let Some(existing) = self.running.remove(id) {
            let resolved = if fallback.is_empty() {
                existing
            } else {
                fallback
            };
            if self.unknown.len() >= LIMIT && !self.unknown.contains_key(id) {
                if let Some((removed, _)) = self.unknown.pop_first() {
                    self.prune_details(&removed);
                }
            }
            self.unknown.insert(id.to_owned(), resolved);
            if self.completed.len() >= LIMIT && !self.completed.contains(id) {
                self.completed.pop_first();
            }
            self.completed.insert(id.to_owned());
        } else if !self.ended.contains_key(id) {
            if self.unknown.len() >= LIMIT && !self.unknown.contains_key(id) {
                if let Some((removed, _)) = self.unknown.pop_first() {
                    self.prune_details(&removed);
                }
            }
            let entry = self.unknown.entry(id.to_owned()).or_default();
            if !fallback.is_empty() {
                *entry = fallback;
            }
        }
    }
    pub fn observe(&mut self, observation: &BackgroundWorkObservation, label: &str) {
        if observation.state == BackgroundWorkState::SessionBoundary {
            self.invalidate();
            return;
        }
        if observation.id.is_empty() || observation.id.len() > 256 {
            self.overflow = true;
            return;
        }
        let resolved_label = Self::resolve_label(observation, label);
        let fresh_tool_use_id = observation
            .tool_use_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty() && id.len() <= 256);
        match observation.state {
            BackgroundWorkState::Running => {
                let is_terminal = self.completed.contains(&observation.id)
                    || self.ended.contains_key(&observation.id);
                let fresh_reuse = is_terminal
                    && fresh_tool_use_id.is_some_and(|next_tool| {
                        self.run_identities
                            .get(&observation.id)
                            .is_some_and(|prev_tool| prev_tool != next_tool)
                    });
                if is_terminal && !fresh_reuse {
                    return;
                }
                if fresh_reuse {
                    self.completed.remove(&observation.id);
                    self.ended.remove(&observation.id);
                    self.ended_states.remove(&observation.id);
                    self.output_paths.remove(&observation.id);
                }
                if self.running.len() >= LIMIT && !self.running.contains_key(&observation.id) {
                    self.overflow = true;
                    return;
                }
                let previous_label = self.unknown.remove(&observation.id).unwrap_or_default();
                let value = self
                    .running
                    .entry(observation.id.clone())
                    .or_insert(previous_label);
                if !resolved_label.is_empty() {
                    *value = resolved_label;
                }
                if let Some(tool_id) = fresh_tool_use_id {
                    self.tool_use_ids
                        .insert(observation.id.clone(), tool_id.to_owned());
                    self.run_identities
                        .insert(observation.id.clone(), tool_id.to_owned());
                }
            }
            BackgroundWorkState::Unknown => {
                if !self.running.contains_key(&observation.id)
                    && !self.ended.contains_key(&observation.id)
                {
                    if self.unknown.len() >= LIMIT && !self.unknown.contains_key(&observation.id) {
                        if let Some((removed, _)) = self.unknown.pop_first() {
                            self.prune_details(&removed);
                        }
                    }
                    let entry = self.unknown.entry(observation.id.clone()).or_default();
                    if !resolved_label.is_empty() {
                        *entry = resolved_label;
                    }
                    if let Some(tool_id) = fresh_tool_use_id {
                        self.tool_use_ids
                            .entry(observation.id.clone())
                            .or_insert_with(|| tool_id.to_owned());
                        self.run_identities
                            .entry(observation.id.clone())
                            .or_insert_with(|| tool_id.to_owned());
                    }
                }
            }
            terminal => {
                let label = self
                    .running
                    .remove(&observation.id)
                    .or_else(|| self.unknown.remove(&observation.id))
                    .filter(|existing| !existing.is_empty())
                    .unwrap_or(resolved_label);
                if self.ended.len() >= LIMIT && !self.ended.contains_key(&observation.id) {
                    if let Some((removed, _)) = self.ended.pop_first() {
                        self.ended_states.remove(&removed);
                        self.prune_details(&removed);
                    }
                }
                self.ended.insert(observation.id.clone(), label);
                self.ended_states.insert(observation.id.clone(), terminal);
                if let Some(tool_id) = fresh_tool_use_id {
                    self.tool_use_ids
                        .entry(observation.id.clone())
                        .or_insert_with(|| tool_id.to_owned());
                    self.run_identities
                        .entry(observation.id.clone())
                        .or_insert_with(|| tool_id.to_owned());
                }
                if self.completed.len() >= LIMIT {
                    self.completed.pop_first();
                }
                self.completed.insert(observation.id.clone());
            }
        }
        if let Some(kind) = observation.kind {
            self.kinds.entry(observation.id.clone()).or_insert(kind);
        }
        if observation.kind == Some(BackgroundWorkKind::Shell) {
            if let Some(path) = observation
                .output_path
                .as_ref()
                .filter(|path| path.len() <= 4096)
            {
                self.output_paths
                    .entry(observation.id.clone())
                    .or_insert_with(|| path.clone());
            }
        }
    }

    pub fn output_path(&self, id: &str) -> Option<&str> {
        (self.kinds.get(id) == Some(&BackgroundWorkKind::Shell))
            .then(|| self.output_paths.get(id).map(String::as_str))
            .flatten()
    }
    pub fn is_empty(&self) -> bool {
        self.running.is_empty() && !self.overflow && !self.history_incomplete
    }
    pub fn guarded_items(&self) -> Vec<String> {
        let mut items = self.items();
        if !self.history_initialized {
            items.push("background roster has not observed this session".into());
        }
        items
    }
    pub fn items(&self) -> Vec<String> {
        let mut items: Vec<_> = self
            .running
            .iter()
            .map(|(id, label)| {
                if label.is_empty() {
                    id.clone()
                } else {
                    format!("{id}: {label}")
                }
            })
            .collect();
        if self.overflow {
            items.push("additional background work exceeded the roster bound".into());
        }
        if self.history_incomplete {
            items.push("background history is incomplete; active work cannot be ruled out".into());
        }
        items
    }
}

#[cfg(test)]
mod tests;
