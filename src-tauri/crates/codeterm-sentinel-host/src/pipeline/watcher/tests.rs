use super::*;
use serde_json::json;

fn sources(finished: bool, key: &str) -> Sources {
    BTreeMap::from([(
        "source".into(),
        SourceLifecycle {
            finished,
            change_key: Some(key.into()),
        },
    )])
}

fn result(state: JournalState, outcome: JournalOutcome, sources: Sources) -> BlueprintJournalEntry {
    BlueprintJournalEntry {
        evidence: serde_json::Map::from_iter([("source_lifecycle".into(), json!(sources))]),
        entry_id: 1,
        run_id: "run".into(),
        step_index: -1,
        step_name: "$result".into(),
        state,
        outcome: Some(outcome),
        started_at_ms: 1000,
        ended_at_ms: Some(1001),
        result_summary: None,
        reason: None,
        body_ref: None,
        call_stack: vec![],
        parent_step_index: None,
        definition_version: Some(1),
    }
}

#[test]
fn finished_requires_confirmed_delivery_and_every_source_terminal() {
    for key in ["success", "failure"] {
        let entry = result(
            JournalState::Done,
            JournalOutcome::HandlerResult,
            sources(true, key),
        );
        assert!(History::from_entries(&[entry.clone()], 1)
            .unwrap()
            .finished());
        assert!(!History::from_entries(&[entry], 2).unwrap().finished());
        let failed = result(
            JournalState::Failed,
            JournalOutcome::HandlerFailed,
            sources(true, key),
        );
        assert!(!History::from_entries(&[failed], 1).unwrap().finished());
    }
    let mut mixed = sources(true, "done");
    mixed.insert(
        "another".into(),
        SourceLifecycle {
            finished: false,
            change_key: Some("pending".into()),
        },
    );
    assert!(!finished(&mixed));
    assert!(!finished(&Sources::new()));
}

#[test]
fn intermediate_delivery_compares_source_content_and_repeating_has_no_gate() {
    let entry = result(
        JournalState::Done,
        JournalOutcome::HandlerResult,
        sources(false, "job-a"),
    );
    let history = History::from_entries(&[entry], 1).unwrap();
    assert!(history.unchanged(&sources(false, "job-a")));
    assert!(!history.unchanged(&sources(false, "job-a-and-b")));
    assert!(!history.unchanged(&sources(true, "job-a")));
    assert!(!history.unchanged(&Sources::new()));
    assert!(!history.finished());
    let mut mixed = sources(false, "job-a");
    mixed.insert("health".into(), SourceLifecycle::default());
    let entry = result(
        JournalState::Done,
        JournalOutcome::HandlerResult,
        mixed.clone(),
    );
    let history = History::from_entries(&[entry], 1).unwrap();
    assert!(!history.unchanged(&mixed));
    assert!(!history.finished());
}

#[test]
fn uncertain_result_and_crashed_claim_never_authorize_another_delivery() {
    for (state, outcome, reason) in [
        (JournalState::Running, JournalOutcome::Done, None),
        (
            JournalState::Failed,
            JournalOutcome::HandlerUnconfirmed,
            None,
        ),
        (
            JournalState::Failed,
            JournalOutcome::HandlerFailed,
            Some("result_delivery_deadline".into()),
        ),
    ] {
        let mut entry = result(state, outcome, sources(true, "final"));
        entry.reason = reason;
        assert!(matches!(
            History::from_entries(&[entry], 1),
            Err(JournalReason::UncertainResult)
        ));
    }
}
