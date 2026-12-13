use super::*;
use crate::cron::clock::MockClock;
use crate::cron::store::{CronStore, CronUpdateParams};

const START: u64 = 1_700_000_000_000;

fn exited(code: i32, output: &str) -> Verdict {
    classify(CheckEnd::Exited {
        code: Some(code),
        output: output.into(),
    })
}

#[test]
fn only_exit_zero_passes_and_launch_failures_are_errors_not_skips() {
    assert_eq!(exited(0, " \n"), Verdict::Pass(None));
    assert_eq!(
        exited(0, " two new\n"),
        Verdict::Pass(Some("two new".into()))
    );
    for code in [1, 2, 125, 128, -1] {
        assert!(
            matches!(exited(code, ""), Verdict::Refused(CheckRefusal::Skipped(_))),
            "{code}"
        );
    }
    let killed = CheckEnd::Exited {
        code: None,
        output: String::new(),
    };
    for verdict in [
        exited(126, ""),
        exited(127, ""),
        classify(killed),
        classify(CheckEnd::TimedOut),
        classify(CheckEnd::NotStarted("missing directory".into())),
    ] {
        assert!(
            matches!(verdict, Verdict::Refused(CheckRefusal::Error(_))),
            "{verdict:?}"
        );
    }
}

#[test]
fn output_is_bounded_on_a_character_boundary() {
    let Verdict::Pass(Some(output)) = exited(0, &"é".repeat(MAX_AGENT_OUTPUT_BYTES)) else {
        panic!("expected a pass with output");
    };
    assert!(output.len() < MAX_AGENT_OUTPUT_BYTES + 64);
    assert!(output.starts_with('é'));
}

/// The real shell wrapper: a skip needs a command that ran and said no.
#[test]
fn shell_wrapper_keeps_exit_codes_and_turns_launch_failures_into_127() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    let owner = Arc::new(ProbeResourceOwner::new());
    let native_three = if cfg!(windows) {
        "cmd /c exit 3"
    } else {
        "sh -c 'exit 3'"
    };
    for (check, expected) in [
        ("exit 0", 0),
        ("exit 3", 3),
        (native_three, 3),
        ("domios-check-no-such-command", 127),
        ("if (", 127),
    ] {
        let end = run_check(check, Some(&cwd), &owner);
        assert!(
            matches!(end, CheckEnd::Exited { code: Some(code), .. } if code == expected),
            "{check}: {end:?}"
        );
    }
    let CheckEnd::Exited { output, .. } = run_check("echo \"it's\"", Some(&cwd), &owner) else {
        panic!("expected an exit");
    };
    assert_eq!(output, "it's");
    let missing = dir.path().join("missing").to_string_lossy().into_owned();
    assert!(matches!(
        run_check("exit 0", Some(&missing), &owner),
        CheckEnd::NotStarted(_)
    ));
}

struct Gate {
    cron: CronState,
    wake: CronWake,
    checks: CronChecks,
    _dir: tempfile::TempDir,
}

fn gate() -> Gate {
    let dir = tempfile::tempdir().unwrap();
    let store = CronStore::new_with_path_and_clock(
        dir.path().join("crons.json"),
        MockClock::starting_at(START),
    );
    Gate {
        cron: Arc::new(Mutex::new(store)),
        wake: CronWake::default(),
        checks: CronChecks::new(),
        _dir: dir,
    }
}

impl Gate {
    fn job(&self, name: &str) -> CronJob {
        let params = serde_json::json!({
            "name": name, "workspace_id": "ws", "schedule": "* * * * *",
            "task": "opaque", "check": "opaque", "jitter_max_ms": 0
        });
        let params = serde_json::from_value(params).unwrap();
        self.cron.lock().create(params).unwrap()
    }

    /// Polls like one tick; returns the verdict and any check it started, still unfinished.
    fn poll(&self, job: &CronJob, verdict: Verdict) -> (Option<Verdict>, Option<Work>) {
        let mut work = None;
        let polled = self.checks.poll(
            &self.cron,
            &self.wake,
            job,
            move || verdict,
            |started| work = Some(started),
        );
        (polled, work)
    }
}

#[test]
fn a_finished_check_wakes_the_scheduler_and_is_used_once() {
    let gate = gate();
    let job = gate.job("gated job");
    let pass = Verdict::Pass(Some("work".into()));
    let (polled, work) = gate.poll(&job, pass.clone());
    assert_eq!(polled, None);
    let (polled, second) = gate.poll(&job, pass.clone());
    assert!(polled.is_none() && second.is_none(), "one check per job");

    let before = gate.wake.observe();
    work.expect("check started")();
    assert_ne!(gate.wake.observe(), before);
    assert_eq!(gate.poll(&job, pass.clone()).0, Some(pass.clone()));
    assert!(
        gate.poll(&job, pass).1.is_some(),
        "the next fire checks again"
    );
}

#[test]
fn an_edit_during_or_after_the_check_discards_its_verdict() {
    for edit_after_finish in [false, true] {
        let gate = gate();
        let job = gate.job("edited job");
        let work = gate.poll(&job, Verdict::Pass(None)).1.unwrap();
        let edit = || {
            let patch: CronUpdateParams =
                serde_json::from_value(serde_json::json!({"check": "other"})).unwrap();
            gate.cron.lock().update(&job.id, patch).unwrap()
        };
        let edited = if edit_after_finish {
            work();
            edit()
        } else {
            let edited = edit();
            work();
            edited
        };
        let (polled, restarted) = gate.poll(&edited, Verdict::Pass(None));
        assert_eq!(polled, None);
        assert!(restarted.is_some(), "the edited job is checked afresh");
    }
}

#[test]
fn a_deleted_job_leaves_nothing_behind_and_running_checks_are_capped() {
    let gate = gate();
    let pass = || Verdict::Pass(None);
    let mut running: Vec<_> = (0..MAX_RUNNING_CHECKS)
        .map(|index| {
            let job = gate.job(&format!("capped {index}"));
            let work = gate.poll(&job, pass()).1.expect("below the cap");
            (job, work)
        })
        .collect();
    let waiting = gate.job("waiting job");
    assert!(gate.poll(&waiting, pass()).1.is_none());

    let (deleted, work) = running.pop().unwrap();
    gate.cron.lock().delete(&deleted.id).unwrap();
    work();
    assert!(!gate.checks.started.lock().contains_key(&deleted.id));
    assert!(gate.poll(&waiting, pass()).1.is_some());
}

#[test]
fn a_refusal_is_recorded_without_firing_and_loses_to_an_edit() {
    let gate = gate();
    let job = gate.job("refused job");
    let skipped = CheckRefusal::Skipped("nothing".into());
    assert_eq!(
        record_refusal(&gate.cron, &job, &skipped),
        FireStart::Recorded
    );
    let store = gate.cron.lock();
    let history = store.get_history(&job.id);
    assert_eq!(history.len(), 1);
    assert_eq!(
        (history[0].fired_at, history[0].tab_id.clone()),
        (None, None)
    );
    drop(history);
    drop(store);
    // The recorded run changed the job, so the same verdict no longer applies.
    assert_eq!(
        record_refusal(&gate.cron, &job, &skipped),
        FireStart::Refused
    );
}
