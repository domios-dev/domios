//! Gates a timed run on the job's check command. The command runs on its own thread, and a
//! verdict counts only for the exact job it was started for, so an edit or delete wins.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use codeterm_sentinel::probe::{self, owner::ProbeResourceOwner};
use parking_lot::Mutex;

use super::{
    fire_job, fire_spec, refused_start, run_to_record, CronState, CronWake, FireSpec, FireStart,
};
use crate::cron::store::{commit, CheckRefusal, CronJob};
use crate::service::{ServiceContext, ServiceState};

const CHECK_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_RUNNING_CHECKS: usize = 4;
const MAX_AGENT_OUTPUT_BYTES: usize = 8 * 1024;
const MAX_SUMMARY_OUTPUT_BYTES: usize = 500;

/// How the check command ended.
#[derive(Debug)]
enum CheckEnd {
    Exited { code: Option<i32>, output: String },
    TimedOut,
    NotStarted(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Verdict {
    /// Work exists; carries the check's bounded output, when it printed any.
    Pass(Option<String>),
    Refused(CheckRefusal),
}

fn classify(end: CheckEnd) -> Verdict {
    let error = |reason: String| Verdict::Refused(CheckRefusal::Error(reason));
    match end {
        CheckEnd::TimedOut => error(format!(
            "Check error: timed out after {} s",
            CHECK_TIMEOUT.as_secs()
        )),
        CheckEnd::NotStarted(reason) => error(format!("Check error: {reason}")),
        CheckEnd::Exited { code, output } => match code {
            Some(0) => {
                let output = output.trim();
                Verdict::Pass((!output.is_empty()).then(|| bounded(output, MAX_AGENT_OUTPUT_BYTES)))
            }
            // Shells report a command they cannot run as 126 or 127.
            Some(code @ (126 | 127)) => error(with_output(
                format!("Check error: command could not start (exit {code})"),
                &output,
            )),
            Some(code) => Verdict::Refused(CheckRefusal::Skipped(with_output(
                format!("Check found no work (exit {code})"),
                &output,
            ))),
            None => error(with_output(
                "Check error: ended without an exit code".into(),
                &output,
            )),
        },
    }
}

fn with_output(summary: String, output: &str) -> String {
    match output.trim() {
        "" => summary,
        output => format!("{summary}: {}", bounded(output, MAX_SUMMARY_OUTPUT_BYTES)),
    }
}

fn bounded(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_string();
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[output truncated]", &text[..end])
}

/// The shells report a syntax error (and PowerShell a command it cannot launch) like an
/// ordinary failure; the wrapper turns both into exit 127 so they never pass for a skip.
fn shell_command(check: &str, windows: bool) -> String {
    if !windows {
        let quoted = format!("'{}'", check.replace('\'', r"'\''"));
        return format!("/bin/sh -n -c {quoted} || exit 127\nexec /bin/sh -c {quoted}");
    }
    let mut quoted = String::with_capacity(check.len() + 2);
    for character in check.chars() {
        // PowerShell accepts typographic quotes as string delimiters.
        if matches!(character, '\'' | '\u{2018}'..='\u{201b}') {
            quoted.push(character);
        }
        quoted.push(character);
    }
    format!(
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n\
         try {{ $check = [scriptblock]::Create('{quoted}' + \"`n\" + '$script:passed = $?') }} \
         catch {{ [Console]::Error.WriteLine($_); exit 127 }}\n\
         try {{ & $check }} \
         catch [System.Management.Automation.CommandNotFoundException], \
         [System.Management.Automation.PSSecurityException], \
         [System.Management.Automation.ApplicationFailedException] \
         {{ [Console]::Error.WriteLine($_); exit 127 }} \
         catch {{ [Console]::Error.WriteLine($_); exit 1 }}\n\
         if ($passed -or ($null -eq $passed -and -not $LASTEXITCODE)) {{ exit 0 }}\n\
         if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}\n\
         exit 1"
    )
}

fn run_check(check: &str, cwd: Option<&str>, owner: &Arc<ProbeResourceOwner>) -> CheckEnd {
    let Some(cwd) = cwd else {
        return CheckEnd::NotStarted("no working directory".into());
    };
    if let Some(problem) = crate::service::spawn_cwd::cwd_problem(cwd) {
        return CheckEnd::NotStarted(problem);
    }
    let ended = probe::run_with_budget(
        &shell_command(check, cfg!(windows)),
        Path::new(cwd),
        CHECK_TIMEOUT,
        CHECK_TIMEOUT,
        owner,
        &crate::service::instance_env::command_environment(),
    );
    match ended {
        Ok(output) => {
            let (stdout, stderr) = (output.stdout_text(), output.stderr_text());
            let text = [stdout.trim(), stderr.trim()]
                .into_iter()
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            CheckEnd::Exited {
                code: output.exit_code,
                output: text,
            }
        }
        Err(failure) if failure.is_deadline() => CheckEnd::TimedOut,
        Err(failure) => CheckEnd::NotStarted(failure.reason()),
    }
}

/// One started check and, once it ended, its verdict.
struct Started {
    job: CronJob,
    verdict: Option<Verdict>,
}

#[derive(Clone)]
pub(super) struct CronChecks {
    started: Arc<Mutex<HashMap<String, Started>>>,
    owner: Arc<ProbeResourceOwner>,
}

type Work = Box<dyn FnOnce() + Send>;

impl CronChecks {
    pub(super) fn new() -> Self {
        Self {
            started: Arc::default(),
            owner: Arc::new(ProbeResourceOwner::new()),
        }
    }

    /// The verdict for exactly this job, or `None` while its check still has to run.
    fn poll(
        &self,
        cron: &CronState,
        wake: &CronWake,
        job: &CronJob,
        run: impl FnOnce() -> Verdict + Send + 'static,
        spawn: impl FnOnce(Work),
    ) -> Option<Verdict> {
        {
            let mut started = self.started.lock();
            match started.remove(&job.id) {
                Some(Started {
                    job: checked,
                    verdict: Some(verdict),
                }) if checked == *job => return Some(verdict),
                Some(running) if running.verdict.is_none() => {
                    started.insert(job.id.clone(), running);
                    return None;
                }
                _ => {}
            }
            let running = started.values().filter(|check| check.verdict.is_none());
            if running.count() >= MAX_RUNNING_CHECKS {
                return None;
            }
            let check = Started {
                job: job.clone(),
                verdict: None,
            };
            started.insert(job.id.clone(), check);
        }
        let (started, cron, wake, job) = (
            self.started.clone(),
            cron.clone(),
            wake.clone(),
            job.clone(),
        );
        spawn(Box::new(move || {
            let verdict = run();
            let current = cron.lock().get(&job.id) == Some(&job);
            {
                let mut started = started.lock();
                if !current {
                    started.remove(&job.id);
                } else if let Some(check) = started.get_mut(&job.id) {
                    check.verdict = Some(verdict);
                }
            }
            wake.notify_all();
        }));
        None
    }
}

/// The directory the job's agent would start in.
fn check_cwd(service: &ServiceState, job: &CronJob) -> Option<String> {
    let own = job.cwd.clone().filter(|cwd| !cwd.trim().is_empty());
    let workspace = {
        let mux = service.mux.read();
        crate::cron::recovery::restored_spawn_workspace(&mux, &job.workspace_id)
            .and_then(|id| mux.get_workspace(&id)?.cwd.clone())
    };
    ServiceContext::resolve_agent_cwd(&own, &workspace).0
}

/// Fires a due job, after its check passes when it has one.
pub(super) fn fire_checked(
    cron: &CronState,
    wake: &CronWake,
    checks: &CronChecks,
    service: &ServiceState,
    spec: &FireSpec,
) -> FireStart {
    let Some(job) = cron.lock().get(&spec.job_id).cloned() else {
        return FireStart::Refused;
    };
    let Some(check) = job.check.clone() else {
        return fire_job(cron, service, spec);
    };
    let (cwd, owner) = (check_cwd(service, &job), checks.owner.clone());
    let verdict = checks.poll(
        cron,
        wake,
        &job,
        move || classify(run_check(&check, cwd.as_deref(), &owner)),
        |work| drop(codeterm_util::named_thread::spawn("cron-check", work)),
    );
    match verdict {
        // The finished check wakes the scheduler.
        None => FireStart::Refused,
        Some(Verdict::Pass(check_output)) => {
            let spec = FireSpec {
                check_output,
                ..fire_spec(&job)
            };
            fire_job(cron, service, &spec)
        }
        Some(Verdict::Refused(refusal)) => {
            let outcome = record_refusal(cron, &job, &refusal);
            if outcome == FireStart::Recorded {
                announce(cron, service, &job, refusal);
            }
            outcome
        }
    }
}

fn record_refusal(cron: &CronState, job: &CronJob, refusal: &CheckRefusal) -> FireStart {
    let run_id = uuid::Uuid::new_v4().to_string();
    let recorded = commit(cron, |store| {
        store.prepare_check_refusal(job, refusal, run_to_record(store, &job.id, &run_id))
    });
    match recorded {
        Ok(recorded) if recorded.value => FireStart::Recorded,
        Ok(_) => FireStart::Refused,
        Err(error) if error.applied() => FireStart::Recorded,
        Err(error) => refused_start(cron, &error),
    }
}

fn announce(cron: &CronState, service: &ServiceState, job: &CronJob, refusal: CheckRefusal) {
    if let CheckRefusal::Error(summary) = refusal {
        log::warn!("[cron] check failed: job={}, {summary}", job.id);
        service.log_system_notice(
            format!("Cron check failed: {}", job.name),
            Some(summary),
            Some("error"),
        );
        crate::cron::notify::notify_on_consecutive_failure(service, cron, &job.id);
    }
    service.emit_cron_changed();
}

#[cfg(test)]
mod tests;
