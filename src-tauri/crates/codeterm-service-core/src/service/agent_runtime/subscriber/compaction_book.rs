use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::json;
use std::{collections::VecDeque, time::Duration};
use tokio::time::Instant;

pub(super) const LONG_WAIT: Duration = Duration::from_secs(15 * 60);
const SETTLED_LIMIT: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Running,
    Unknown,
    Completed,
    Failed,
    Interrupted,
}

impl Phase {
    pub fn name(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Unknown => "unknown",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
}

#[derive(Clone)]
pub(super) struct Presentation {
    pub epoch: u64,
    pub generation: Option<u64>,
    pub row_id: String,
    pub turn: Option<String>,
    pub started_at: u64,
    pub deadline: Instant,
    pub ended_at: Option<u64>,
    pub phase: Phase,
    pub operation_id: Option<String>,
    pub native_id: Option<String>,
    pub completion_id: Option<String>,
}

impl Presentation {
    fn settle(&mut self, phase: Phase, at: u64) -> bool {
        if self.phase == phase
            || self.phase == Phase::Completed
            || (self.phase != Phase::Running && phase == Phase::Unknown)
        {
            return false;
        }
        self.phase = phase;
        self.ended_at = Some(at);
        true
    }

    pub fn row(&self) -> ChatMsg {
        ChatMsg {
            id: self.row_id.clone(),
            kind: "system".into(),
            content: match self.phase {
                Phase::Running => "Compacting the conversation",
                Phase::Unknown => "Not confirmed that the conversation was compacted",
                Phase::Completed => "Conversation compacted",
                Phase::Failed => "Context compaction failed",
                Phase::Interrupted => "Compaction stopped",
            }
            .into(),
            system_subtype: Some("compaction_status".into()),
            timestamp: chrono::DateTime::from_timestamp_millis(self.started_at as i64)
                .map(|t| t.to_rfc3339()),
            tool_flow_id: self.turn.clone(),
            tool_input: Some(
                json!({ "epoch": self.epoch, "state": self.phase.name(), "startedAt": self.started_at, "endedAt": self.ended_at,
                "operationId": self.operation_id, "nativeId": self.native_id, "completionId": self.completion_id }),
            ),
            ..ChatMsg::default()
        }
    }
}

#[derive(Default)]
pub(super) struct Book {
    pub current: Option<Presentation>,
    settled: VecDeque<Presentation>,
    sequence: u64,
    displaced: bool,
}

impl Book {
    fn replace(&mut self, mut record: Presentation, at: u64) -> Vec<ChatMsg> {
        let mut updates = Vec::new();
        if let Some(mut old) = self.current.take() {
            if old.phase == Phase::Unknown {
                self.displaced = true;
            }
            if old.phase == Phase::Running {
                self.displaced = true;
                old.settle(Phase::Unknown, at);
                updates.push(old.row());
            }
            self.settled.push_back(old);
            while self.settled.len() > SETTLED_LIMIT {
                self.settled.pop_front();
            }
        }
        self.sequence = self.sequence.wrapping_add(1).max(1);
        record.row_id = format!(
            "runtime-compaction-{}-{}-{}",
            record.epoch, at, self.sequence
        );
        updates.push(record.row());
        self.current = Some(record);
        updates
    }

    pub fn begin(
        &mut self,
        epoch: u64,
        generation: u64,
        turn: Option<String>,
        operation_id: Option<&str>,
        at: u64,
        now: Instant,
    ) -> Vec<ChatMsg> {
        if operation_id.is_none() {
            if let Some(current) = self.current.as_mut().filter(|s| {
                s.epoch == epoch
                    && s.phase == Phase::Running
                    && s.generation.is_none()
                    && s.native_id.is_some()
                    && s.turn == turn
            }) {
                current.generation = Some(generation);
                return Vec::new();
            }
        }
        self.replace(
            Presentation {
                epoch,
                generation: Some(generation),
                row_id: String::new(),
                turn,
                started_at: at,
                deadline: now + LONG_WAIT,
                ended_at: None,
                phase: Phase::Running,
                operation_id: operation_id.map(str::to_owned),
                native_id: None,
                completion_id: None,
            },
            at,
        )
    }

    pub fn native_started(
        &mut self,
        epoch: u64,
        id: &str,
        turn: Option<String>,
        at: u64,
        now: Instant,
    ) -> Vec<ChatMsg> {
        if self
            .entries()
            .any(|s| s.epoch == epoch && s.native_id.as_deref() == Some(id))
        {
            return Vec::new();
        }
        if !self.displaced {
            if let Some(current) = self.current.as_mut().filter(|s| {
                s.epoch == epoch
                    && s.phase == Phase::Running
                    && s.native_id.is_none()
                    && s.turn == turn
            }) {
                current.native_id = Some(id.into());
                return vec![current.row()];
            }
        }
        self.replace(
            Presentation {
                epoch,
                generation: None,
                row_id: String::new(),
                turn,
                started_at: at,
                deadline: now + LONG_WAIT,
                ended_at: None,
                phase: Phase::Running,
                operation_id: None,
                native_id: Some(id.into()),
                completion_id: None,
            },
            at,
        )
    }

    fn entries(&self) -> impl Iterator<Item = &Presentation> {
        self.current.iter().chain(self.settled.iter())
    }

    pub fn settle_generation(
        &mut self,
        epoch: u64,
        generation: Option<u64>,
        phase: Phase,
        at: u64,
    ) -> Vec<ChatMsg> {
        self.current
            .iter_mut()
            .chain(self.settled.iter_mut())
            .filter(|s| s.epoch == epoch && generation.is_none_or(|g| s.generation == Some(g)))
            .filter_map(|s| s.settle(phase, at).then(|| s.row()))
            .collect()
    }

    pub fn settle_operation(
        &mut self,
        epoch: u64,
        id: &str,
        phase: Phase,
        at: u64,
    ) -> Vec<ChatMsg> {
        self.current
            .iter_mut()
            .chain(self.settled.iter_mut())
            .filter(|s| s.epoch == epoch && s.operation_id.as_deref() == Some(id))
            .filter_map(|s| s.settle(phase, at).then(|| s.row()))
            .collect()
    }

    pub fn settle_turn(
        &mut self,
        epoch: u64,
        turn: Option<&str>,
        phase: Phase,
        at: u64,
    ) -> Vec<ChatMsg> {
        self.current
            .iter_mut()
            .filter(|s| {
                s.epoch == epoch
                    && s.phase == Phase::Running
                    && turn.map_or(!self.displaced, |turn| s.turn.as_deref() == Some(turn))
            })
            .filter_map(|s| s.settle(phase, at).then(|| s.row()))
            .collect()
    }

    pub fn complete(&mut self, epoch: u64, id: &str, at: u64) -> Vec<ChatMsg> {
        let exact = self.entries().any(|s| {
            s.epoch == epoch
                && (s.native_id.as_deref() == Some(id) || s.completion_id.as_deref() == Some(id))
        });
        let fallback = !exact
            && !self.displaced
            && self.current.as_ref().is_some_and(|s| {
                s.epoch == epoch && s.phase == Phase::Running && s.native_id.is_none()
            });
        self.current
            .iter_mut()
            .chain(self.settled.iter_mut())
            .filter(|s| {
                s.epoch == epoch
                    && if exact {
                        s.native_id.as_deref() == Some(id) || s.completion_id.as_deref() == Some(id)
                    } else {
                        fallback && s.phase == Phase::Running
                    }
            })
            .filter_map(|s| {
                let changed = s.settle(Phase::Completed, at);
                if changed {
                    s.completion_id = Some(id.into());
                }
                changed.then(|| s.row())
            })
            .collect()
    }

    pub fn deadline(&self, epoch: u64) -> Option<Instant> {
        self.current
            .as_ref()
            .filter(|s| s.epoch == epoch && s.phase == Phase::Running)
            .map(|s| s.deadline)
    }

    pub fn expire(&mut self, epoch: u64, now: Instant, at: u64) -> Vec<ChatMsg> {
        self.current
            .iter_mut()
            .filter(|s| s.epoch == epoch && s.phase == Phase::Running && now >= s.deadline)
            .filter_map(|s| s.settle(Phase::Unknown, at).then(|| s.row()))
            .collect()
    }

    pub fn live_row(&self, id: &str, epoch: u64) -> Option<ChatMsg> {
        self.entries()
            .find(|s| s.epoch == epoch && s.row_id == id)
            .map(Presentation::row)
    }
}

pub(super) fn settle_restored(row: &mut ChatMsg, at: u64) -> bool {
    if row.system_subtype.as_deref() != Some("compaction_status") {
        return false;
    }
    let Some(input) = row
        .tool_input
        .as_mut()
        .and_then(serde_json::Value::as_object_mut)
    else {
        return false;
    };
    let mut changed = input.remove("waiting").is_some();
    if input.get("state").and_then(serde_json::Value::as_str) == Some("running") {
        input.insert("state".into(), json!("unknown"));
        input.insert("endedAt".into(), json!(at));
        row.content = "Not confirmed that the conversation was compacted".into();
        changed = true;
    }
    if input.get("state").and_then(serde_json::Value::as_str) == Some("unknown")
        && row.content != "Not confirmed that the conversation was compacted"
    {
        row.content = "Not confirmed that the conversation was compacted".into();
        changed = true;
    }
    changed
}

#[cfg(test)]
#[path = "compaction_status_tests.rs"]
mod tests;
