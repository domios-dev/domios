use super::*;
use codeterm_blueprint_types::blueprint_source::SourceLifecycle;
use codeterm_storage::BlueprintJournalEntry;
use std::collections::BTreeMap;

mod graph;

pub(super) fn eligible(job: &Sentinel) -> bool {
    scheduled(job) && graph::finite(job)
}

pub(super) type Sources = BTreeMap<String, SourceLifecycle>;
pub(super) const FINISHED: &str = "source_finished";

#[derive(Default)]
pub(super) struct History {
    delivered: Sources,
}

impl History {
    pub fn load(handle: &Handle, lease: &Lease) -> Result<Self, JournalReason> {
        if !scheduled(&lease.job) {
            return Ok(Self::default());
        }
        let read = handle
            .store
            .lock()
            .typed_pipeline_log(&lease.job.id, 33)
            .map_err(|_| JournalReason::JournalWriteFailed)?;
        let entries = read
            .wait(storage::COMMIT_DEADLINE)
            .map_err(|_| JournalReason::JournalWriteFailed)?
            .value;
        Self::from_entries(&entries, lease.job.definition_version)
    }

    fn from_entries(
        entries: &[BlueprintJournalEntry],
        version: u64,
    ) -> Result<Self, JournalReason> {
        let results = entries
            .iter()
            .filter(|entry| {
                entry.marker() == JournalMarker::Result && entry.definition_version == Some(version)
            })
            .collect::<Vec<_>>();
        if let Some(latest) = results.iter().max_by_key(|entry| entry.entry_id) {
            if latest.state == JournalState::Running
                || latest.outcome == Some(JournalOutcome::HandlerUnconfirmed)
                || latest.reason.as_ref().is_some_and(uncertain_delivery)
            {
                return Err(JournalReason::UncertainResult);
            }
        }
        let delivered = results
            .into_iter()
            .filter(|entry| {
                entry.state == JournalState::Done
                    && entry.outcome == Some(JournalOutcome::HandlerResult)
            })
            .filter(|entry| entry.evidence.contains_key("source_lifecycle"))
            .max_by_key(|entry| entry.entry_id)
            .map(|entry| serde_json::from_value(entry.evidence["source_lifecycle"].clone()))
            .transpose()
            .map_err(|_| JournalReason::JournalWriteFailed)?
            .unwrap_or_default();
        Ok(Self { delivered })
    }

    pub fn finished(&self) -> bool {
        finished(&self.delivered)
    }

    pub fn unchanged(&self, sources: &Sources) -> bool {
        finite(sources) && *sources == self.delivered
    }
}

pub(super) fn scheduled(job: &Sentinel) -> bool {
    job.pipeline()
        .is_some_and(|spec| matches!(spec.trigger, blueprint_pipeline::Trigger::Schedule { .. }))
}

pub(super) fn finished(sources: &Sources) -> bool {
    finite(sources) && sources.values().all(|source| source.finished)
}

fn finite(sources: &Sources) -> bool {
    !sources.is_empty() && sources.values().all(|source| source.change_key.is_some())
}

pub(super) fn evidence(
    eligible: bool,
    sources: &Sources,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    (eligible && finite(sources)).then(|| {
        serde_json::Map::from_iter([("source_lifecycle".into(), serde_json::json!(sources))])
    })
}

pub(super) fn uncertain_delivery(reason: &JournalReason) -> bool {
    matches!(
        reason.as_str(),
        "uncertain_pipeline_result"
            | "result_delivery_unconfirmed"
            | "result_delivery_deadline"
            | "result_delivery_evidence_lost"
    )
}

#[cfg(test)]
mod tests;
