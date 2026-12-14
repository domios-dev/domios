use std::sync::Arc;

use super::*;
use crate::cron::clock::MockClock;
use crate::cron::store::MAX_CONSECUTIVE_FAILURES;

const START: u64 = 1_700_000_000_000;

struct Fixture {
    store: CronStore,
    clock: Arc<MockClock>,
    _dir: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let clock = MockClock::starting_at(START);
    Fixture {
        store: CronStore::new_with_path_and_clock(dir.path().join("crons.json"), clock.clone()),
        clock,
        _dir: dir,
    }
}

impl Fixture {
    fn due_job(&mut self, schedule: &str, oneshot: bool) -> CronJob {
        let job = self
            .store
            .create(
                serde_json::from_value(serde_json::json!({
                    "name": "checked job", "workspace_id": "ws", "schedule": schedule,
                    "task": "opaque", "check": " opaque-check ", "oneshot": oneshot,
                    "jitter_max_ms": 0
                }))
                .unwrap(),
            )
            .unwrap();
        self.clock.set_ms(job.next_run.unwrap());
        job
    }

    fn refuse(&mut self, checked: &CronJob, refusal: CheckRefusal) -> bool {
        let run = serde_json::from_value(serde_json::json!({
            "run_id": format!("run-{}", self.store.get_history(&checked.id).len()),
            "started_at": 0, "finished_at": null, "status": "Running", "tab_id": null
        }))
        .unwrap();
        let prepared = self.store.prepare_check_refusal(checked, &refusal, run);
        self.store.legacy(prepared).unwrap()
    }

    fn patch(&mut self, id: &str, patch: serde_json::Value) -> Result<CronJob, String> {
        self.store
            .update(id, serde_json::from_value(patch).unwrap())
    }
}

#[test]
fn skips_and_errors_are_recorded_apart_and_keep_the_cadence() {
    let mut f = fixture();
    let job = f.due_job("* * * * *", false);
    assert_eq!(job.check.as_deref(), Some("opaque-check"));

    assert!(f.refuse(&job, CheckRefusal::Skipped("nothing".into())));
    let skipped = f.store.get(&job.id).unwrap().clone();
    let run = skipped.last_run.as_ref().unwrap();
    assert_eq!(run.status, CronRunStatus::Cancelled);
    assert_eq!(run.cancel_reason, Some(CronCancelReason::CheckSkipped));
    assert_eq!(run.scheduled_occurrence_at, job.next_occurrence_at);
    assert_eq!((run.fired_at, run.tab_id.as_ref()), (None, None));
    assert_eq!(skipped.consecutive_failures, 0);
    assert!(skipped.next_run > job.next_run);

    f.clock.set_ms(skipped.next_run.unwrap());
    assert!(f.refuse(&skipped, CheckRefusal::Error("timed out".into())));
    let failed = f.store.get(&job.id).unwrap();
    let run = failed.last_run.as_ref().unwrap();
    assert_eq!(run.status, CronRunStatus::Failed);
    assert_eq!((run.cancel_reason, run.fired_at), (None, None));
    assert_eq!(run.summary.as_deref(), Some("timed out"));
    assert_eq!(failed.consecutive_failures, 1);
    assert!(failed.next_run > skipped.next_run);
    assert_eq!(f.store.get_history(&job.id).len(), 2);
}

#[test]
fn an_edit_pause_or_delete_discards_the_refusal() {
    for change in ["task", "check", "pause", "delete"] {
        let mut f = fixture();
        let job = f.due_job("* * * * *", false);
        match change {
            "task" => drop(
                f.patch(&job.id, serde_json::json!({"task": "edited"}))
                    .unwrap(),
            ),
            "check" => drop(f.patch(&job.id, serde_json::json!({"check": ""})).unwrap()),
            "pause" => drop(f.store.set_enabled(&job.id, false).unwrap()),
            _ => f.store.delete(&job.id).unwrap(),
        }
        assert!(
            !f.refuse(&job, CheckRefusal::Error("late".into())),
            "{change}"
        );
        assert!(f.store.get_history(&job.id).is_empty(), "{change}");
    }
}

#[test]
fn repeated_check_errors_disable_the_job() {
    let mut f = fixture();
    let mut job = f.due_job("* * * * *", false);
    for _ in 0..MAX_CONSECUTIVE_FAILURES {
        f.clock.set_ms(job.next_run.unwrap());
        assert!(f.refuse(&job, CheckRefusal::Error("broken".into())));
        job = f.store.get(&job.id).unwrap().clone();
    }
    assert!(!job.enabled);
    assert_eq!(job.next_run, None);
}

#[test]
fn a_one_shot_is_consumed_by_its_refusal() {
    let mut f = fixture();
    let job = f.due_job("in 10m", true);
    assert!(f.refuse(&job, CheckRefusal::Skipped("nothing".into())));
    let done = f.store.get(&job.id).unwrap();
    assert!(!done.enabled);
    assert_eq!(done.next_run, None);
}

#[test]
fn check_edits_set_clear_and_bound_the_command() {
    let mut f = fixture();
    let id = f.due_job("* * * * *", false).id;
    let kept = f.patch(&id, serde_json::json!({"task": "edited"})).unwrap();
    assert_eq!(kept.check.as_deref(), Some("opaque-check"));
    let set = f.patch(&id, serde_json::json!({"check": "next"})).unwrap();
    assert_eq!(set.check.as_deref(), Some("next"));
    let cleared = f.patch(&id, serde_json::json!({"check": "  "})).unwrap();
    assert_eq!(cleared.check, None);
    for refused in ["a\0b".to_string(), "x".repeat(MAX_CHECK_BYTES + 1)] {
        assert!(f.patch(&id, serde_json::json!({"check": refused})).is_err());
    }
}
