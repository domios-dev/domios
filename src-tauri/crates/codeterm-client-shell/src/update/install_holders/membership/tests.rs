use super::*;
use crate::application_host::{ServerStop, ServerStopError};
use codeterm_update::holders::{
    changed_tab, classify_job_member, job_owner, query_scan_jobs, validate_reserved_jobs,
    HolderProcess, HolderTab,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct Process {
    created: u64,
    job: Option<&'static str>,
    parent: Option<u32>,
}

#[derive(Default)]
struct Daemon {
    processes: Arc<Mutex<HashMap<u32, Process>>>,
    queries: AtomicUsize,
    stops: AtomicUsize,
}

#[async_trait::async_trait]
impl ServerStop for Daemon {
    async fn inspect_install_job(&self, query: HolderJobQuery) -> Answer {
        self.queries.fetch_add(1, Ordering::SeqCst);
        assert_eq!(query.tab_id, "build");
        assert_eq!(query.pty_id, "shell");
        assert_eq!(query.pty_generation, 1);
        assert_eq!((query.shell.pid, query.shell.created), (7, 100));
        assert!(query.processes.len() <= codeterm_update::holders::JOB_QUERY_LIMIT);
        let table = self.processes.lock().unwrap();
        Ok(query
            .processes
            .iter()
            .map(|expected| {
                let actual = table.get(&expected.pid);
                classify_job_member(
                    expected,
                    actual.map(|process| process.created),
                    actual.is_none(),
                    actual.is_some_and(|process| process.job == Some("build")),
                )
            })
            .collect())
    }

    async fn stop_server(&self) -> Result<Vec<String>, ServerStopError> {
        self.stops.fetch_add(1, Ordering::SeqCst);
        Ok(Vec::new())
    }
}

fn approved() -> HolderTab {
    HolderTab {
        process: HolderProcess {
            pid: 42,
            created: 123,
        },
        shell: Some(HolderProcess {
            pid: 7,
            created: 100,
        }),
        tab_id: "build".into(),
        title: "Build".into(),
        workspace: "Art Engine".into(),
        command: "cargo build".into(),
        busy: true,
        pty_id: "shell".into(),
        pty_generation: 1,
        input_revision: 3,
    }
}

#[tokio::test]
async fn live_job_queries_accept_churn_and_orphans_and_refuse_breakaway_reuse_and_other_tabs_before_stop(
) {
    for case in [
        "churn",
        "orphan",
        "breakaway",
        "reused",
        "other-tab",
        "reservation-changed",
    ] {
        let daemon = Daemon::default();
        let table = daemon.processes.clone();
        let result = with_port(&daemon, move |port| {
            let tab = approved();
            for phase in 0..3 {
                let subject = HolderProcess {
                    pid: 50 + phase,
                    created: 200 + u64::from(phase),
                };
                let mut processes = table.lock().unwrap();
                processes.clear();
                processes.insert(
                    subject.pid,
                    Process {
                        created: subject.created + u64::from(case == "reused"),
                        job: match case {
                            "breakaway" => None,
                            "other-tab" => Some("other"),
                            _ => Some("build"),
                        },
                        parent: (case != "orphan").then_some(7),
                    },
                );
                if case == "orphan" {
                    assert!(processes[&subject.pid].parent.is_none());
                }
                assert!(!processes.contains_key(&42));
                drop(processes);
                let jobs = query_scan_jobs(
                    std::slice::from_ref(&tab),
                    std::slice::from_ref(&subject),
                    |query| port.ask(query),
                )?;
                if job_owner(&jobs, &subject) != Some(tab.tab_id.as_str()) {
                    return Err(changed_tab(&tab));
                }
                if case == "reservation-changed" {
                    table.lock().unwrap().get_mut(&subject.pid).unwrap().job = None;
                }
                validate_reserved_jobs(std::slice::from_ref(&tab), &jobs, |query| port.ask(query))?;
            }
            Ok(())
        })
        .await;
        let allowed = matches!(case, "churn" | "orphan");
        assert_eq!(result.is_ok(), allowed, "{case}");
        if result.is_ok() {
            daemon.stop_server().await.unwrap();
        } else {
            assert_eq!(result.unwrap_err(), changed_tab(&approved()), "{case}");
        }
        assert_eq!(
            daemon.stops.load(Ordering::SeqCst),
            usize::from(allowed),
            "{case}"
        );
        assert_eq!(
            daemon.queries.load(Ordering::SeqCst),
            if allowed {
                6
            } else if case == "reservation-changed" {
                2
            } else {
                1
            },
            "{case}"
        );
    }
}

#[tokio::test]
async fn reservation_reopens_each_subject_and_refuses_a_changed_shell_generation() {
    let daemon = Daemon::default();
    let table = daemon.processes.clone();
    with_port(&daemon, move |port| {
        let tab = approved();
        let subject = HolderProcess {
            pid: 8,
            created: 200,
        };
        table.lock().unwrap().insert(
            8,
            Process {
                created: 200,
                job: Some("build"),
                parent: None,
            },
        );
        let jobs = query_scan_jobs(std::slice::from_ref(&tab), &[subject], |query| {
            port.ask(query)
        })?;
        table.lock().unwrap().clear();
        validate_reserved_jobs(std::slice::from_ref(&tab), &jobs, |query| port.ask(query))?;
        let mut changed = jobs;
        changed[0].pty_generation += 1;
        assert_eq!(
            validate_reserved_jobs(&[tab.clone()], &changed, |_| panic!(
                "changed shell must not be queried"
            )),
            Err(changed_tab(&tab))
        );
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(daemon.queries.load(Ordering::SeqCst), 2);
    assert_eq!(daemon.stops.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn bounded_questions_cover_all_found_orphans_without_a_job_member_snapshot() {
    let daemon = Daemon::default();
    let subjects = (0..513)
        .map(|index| HolderProcess {
            pid: 1000 + index,
            created: 2000 + u64::from(index),
        })
        .collect::<Vec<_>>();
    for subject in &subjects {
        daemon.processes.lock().unwrap().insert(
            subject.pid,
            Process {
                created: subject.created,
                job: Some("build"),
                parent: None,
            },
        );
    }
    with_port(&daemon, move |port| {
        let tab = approved();
        let jobs = query_scan_jobs(&[tab], &subjects, |query| port.ask(query))?;
        assert_eq!(
            jobs.iter().map(|job| job.processes.len()).sum::<usize>(),
            subjects.len()
        );
        for subject in subjects {
            assert_eq!(job_owner(&jobs, &subject), Some("build"));
        }
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(daemon.queries.load(Ordering::SeqCst), 9);
}
