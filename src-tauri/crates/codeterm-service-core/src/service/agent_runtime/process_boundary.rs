use super::model::RuntimeFailure;
use codeterm_plugin::agent_runtime::RuntimeBackgroundProcess;
use std::{
    collections::HashMap,
    path::PathBuf,
    time::{Duration, Instant},
};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as native;
#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as native;
#[cfg(windows)]
mod background;
#[cfg(any(windows, test))]
mod orphans;
mod os_background;
#[cfg(windows)]
mod owned_exit;
#[cfg(any(windows, test))]
mod parent_cache;
#[cfg(any(windows, test))]
mod selective;

pub(in crate::service::agent_runtime) type NativeMember = native::Member;

#[cfg(test)]
pub(in crate::service::agent_runtime) use os_background::SelectedBackgroundChild;
pub(in crate::service::agent_runtime) use os_background::{
    format_os_process_id, parse_os_process_id, wait_for_any_exit, ExitWaitCancel, HostMcpFilter,
    OsBackgroundSnapshot, SelectedBackgroundProcess, SnapshotFreshness,
};

/// The runtime process tree retained before a Stop, so tools it orphans can still be ended.
pub(super) struct ToolTree {
    #[cfg(windows)]
    nodes: Vec<native::Descendant>,
}

#[cfg(windows)]
pub(super) struct BackgroundTree {
    tree: ToolTree,
}

pub(super) struct Member {
    pub pid: u32,
    argv: Vec<String>,
    cwd: Option<PathBuf>,
    native: native::Member,
}

impl Member {
    pub(super) fn token(&self) -> u128 {
        self.native.token()
    }
}

#[cfg(test)]
impl Member {
    pub(super) fn exited(&self) -> Result<bool, RuntimeFailure> {
        self.native.exited().map_err(failure)
    }

    pub(super) fn wait_for_exit(&self, deadline: Instant) -> Result<(), RuntimeFailure> {
        self.native.wait(deadline).map_err(failure)
    }
}

pub(super) struct Boundary {
    pid: u32,
    infrastructure: HashMap<u32, native::Member>,
    declared_infrastructure: Vec<codeterm_plugin::agent_runtime::RuntimeInfrastructureProcess>,
    #[cfg(windows)]
    job: std::sync::Arc<crate::service::windows_job::Job>,
    #[cfg(windows)]
    retained_orphans:
        parking_lot::Mutex<std::collections::BTreeMap<u32, std::sync::Arc<native::Member>>>,
    #[cfg(windows)]
    cleanup_pending: std::sync::atomic::AtomicBool,
}

fn failure(reason: impl Into<String>) -> RuntimeFailure {
    RuntimeFailure::Refused(format!("Owned runtime process cleanup: {}", reason.into()))
}

impl Boundary {
    pub(super) fn new(
        pid: u32,
        #[cfg(windows)] job: std::sync::Arc<crate::service::windows_job::Job>,
    ) -> Result<Self, RuntimeFailure> {
        if pid <= 1 {
            return Err(failure("invalid runtime process owner"));
        }
        let mut boundary = Self {
            pid,
            infrastructure: HashMap::new(),
            declared_infrastructure: Vec::new(),
            #[cfg(windows)]
            job,
            #[cfg(windows)]
            retained_orphans: Default::default(),
            #[cfg(windows)]
            cleanup_pending: Default::default(),
        };
        boundary.infrastructure = boundary
            .snapshot()?
            .into_iter()
            .map(|member| (member.pid, member.native))
            .collect();
        Ok(boundary)
    }

    pub(super) fn with_infrastructure_processes(
        mut self,
        processes: Vec<codeterm_plugin::agent_runtime::RuntimeInfrastructureProcess>,
    ) -> Self {
        self.declared_infrastructure = processes;
        self
    }

    pub(super) fn apply_priority(&self, lower: bool) {
        let Ok(ids) = native::ids(self) else {
            return;
        };
        for pid in ids {
            crate::process_util::apply_process_priority(pid, lower);
        }
    }

    pub(super) fn snapshot(&self) -> Result<Vec<Member>, RuntimeFailure> {
        let ids = native::ids(self).map_err(failure)?;
        if ids.len() > 256 {
            return Err(failure("process snapshot exceeds 256 members"));
        }
        let mut members = Vec::new();
        for pid in ids {
            if let Some(member) = native::Member::open(self, pid).map_err(failure)? {
                members.push(Member {
                    pid,
                    argv: Vec::new(),
                    cwd: None,
                    native: member,
                });
            }
        }
        Ok(members)
    }

    pub(super) fn observe(&self) -> Result<Vec<Member>, RuntimeFailure> {
        let mut members = self.snapshot()?;
        let system = process_commands(members.iter().map(|member| member.pid))?;
        for member in &mut members {
            (member.argv, member.cwd) = process_command(&system, member.pid).unwrap_or_default();
            member.native.validate_identity(self).map_err(failure)?;
        }
        Ok(members)
    }

    fn infrastructure(&self, member: &Member) -> bool {
        self.infrastructure_process(member.pid, &member.native)
    }

    fn infrastructure_process(&self, pid: u32, native: &native::Member) -> bool {
        pid == self.pid
            || self.infrastructure.get(&pid).is_some_and(|original| {
                original.token() == native.token() && !original.exited().unwrap_or(true)
            })
    }

    /// Retains the whole runtime process tree before a Stop, including tools outside the owned Job.
    pub(super) fn capture_tools(&self) -> Result<ToolTree, RuntimeFailure> {
        #[cfg(windows)]
        let tree = ToolTree {
            nodes: native::tree(self).map_err(failure)?,
        };
        // Unix has no parent-linked capture yet; a tool that leaves the owned group stays a known gap.
        #[cfg(unix)]
        let tree = ToolTree {};
        Ok(tree)
    }

    /// Ends tool processes the Stop orphaned and confirms their exit; returns the reaped pids.
    pub(super) fn reap_orphans(&self, tree: &ToolTree) -> Result<Vec<u32>, RuntimeFailure> {
        #[cfg(windows)]
        {
            let nodes = tree
                .nodes
                .iter()
                .map(|node| {
                    Ok(orphans::Node {
                        pid: node.pid,
                        parent: node.parent,
                        infrastructure: self.infrastructure_process(node.pid, &node.member),
                        exited: node.member.exited()?,
                    })
                })
                .collect::<Result<Vec<_>, String>>()
                .map_err(failure)?;
            let orphaned = orphans::orphaned(&nodes);
            let selected = orphaned.iter().map(|&position| &tree.nodes[position]);
            let late = native::descendants_of(selected.clone()).map_err(failure)?;
            let mut retained = self.retained_orphans.lock();
            retained.extend(
                orphaned
                    .iter()
                    .map(|&position| &tree.nodes[position])
                    .chain(&late)
                    .map(|node| (node.pid, node.member.clone())),
            );
            self.settle_orphans(&mut retained)
        }
        #[cfg(unix)]
        {
            let ToolTree {} = tree;
            Ok(Vec::new())
        }
    }

    #[cfg(windows)]
    pub(super) fn cleanup_pending(&self) -> bool {
        self.cleanup_pending
            .load(std::sync::atomic::Ordering::Acquire)
    }

    #[cfg(windows)]
    pub(super) fn recheck_owned_cleanup(&self) -> Result<(), RuntimeFailure> {
        self.settle_orphans(&mut self.retained_orphans.lock())
            .map(|_| ())
    }

    #[cfg(windows)]
    pub(super) fn wait_owned_cleanup_change(
        &self,
        cancel: std::sync::Arc<ExitWaitCancel>,
    ) -> Result<(), RuntimeFailure> {
        let retained: Vec<_> = self.retained_orphans.lock().values().cloned().collect();
        let mut live = Vec::new();
        for member in retained {
            if !member
                .exited()
                .map_err(RuntimeFailure::OwnedCleanupPending)?
            {
                live.push(member);
            }
        }
        if live.is_empty() {
            return Ok(());
        }
        owned_exit::wait(live, cancel).map_err(RuntimeFailure::OwnedCleanupPending)
    }

    #[cfg(windows)]
    fn settle_orphans(
        &self,
        retained: &mut std::collections::BTreeMap<u32, std::sync::Arc<native::Member>>,
    ) -> Result<Vec<u32>, RuntimeFailure> {
        if retained.is_empty() {
            return Ok(Vec::new());
        }
        use std::sync::atomic::Ordering;
        self.cleanup_pending.store(true, Ordering::Release);
        let processes = retained
            .iter()
            .map(|(&pid, member)| (pid, member.as_ref()))
            .collect();
        let survivors = terminate_retained(&processes, Instant::now() + Duration::from_secs(5))?;
        orphans::confirm_reaped(&survivors).map_err(RuntimeFailure::OwnedCleanupPending)?;
        self.cleanup_pending.store(false, Ordering::Release);
        Ok(std::mem::take(retained).into_keys().collect())
    }

    pub(super) fn verify_interrupt(
        &self,
        mut captured: Vec<Member>,
        baseline: &[Member],
        roster: &[RuntimeBackgroundProcess],
    ) -> Result<Vec<u32>, RuntimeFailure> {
        let infrastructure = |member: &Member| {
            self.infrastructure(member)
                || baseline.iter().any(|original| {
                    original.pid == member.pid
                        && original.native.token() == member.native.token()
                        && !original.native.exited().unwrap_or(true)
                })
        };
        captured.extend(self.observe()?);
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut unknown = std::collections::BTreeSet::new();
        for member in captured {
            if infrastructure(&member) || member.native.exited().map_err(failure)? {
                continue;
            }
            if !roster
                .iter()
                .any(|process| matches_command(&member, process))
            {
                log::debug!(
                    "[agent-runtime] unattributed member retained pid={} argv={:?} cwd={:?}",
                    member.pid,
                    member.argv,
                    member.cwd
                );
                unknown.insert(member.pid);
                continue;
            }
            if Instant::now() >= deadline {
                return Err(failure(
                    "matched command verification deadline; server retained",
                ));
            }
            member.native.validate_identity(self).map_err(failure)?;
            member.native.terminate(self).map_err(failure)?;
            member.native.wait(deadline).map_err(failure)?;
        }
        for member in self.observe()? {
            if infrastructure(&member) || member.native.exited().map_err(failure)? {
                continue;
            }
            if roster
                .iter()
                .any(|process| matches_command(&member, process))
            {
                return Err(failure(format!(
                    "roster-matched process {} survived; server retained",
                    member.pid
                )));
            }
            log::debug!(
                "[agent-runtime] unattributed member retained pid={} argv={:?} cwd={:?}",
                member.pid,
                member.argv,
                member.cwd
            );
            unknown.insert(member.pid);
        }
        Ok(unknown.into_iter().collect())
    }

    pub(super) fn force_terminate(&self) -> Result<(), RuntimeFailure> {
        native::terminate(self).map_err(failure)
    }

    pub(super) fn retire(&self) -> Result<(), RuntimeFailure> {
        let deadline = Instant::now() + Duration::from_secs(5);
        #[cfg(windows)]
        let mut members = self.snapshot()?;
        #[cfg(windows)]
        let descendants = native::descendants(self).map_err(failure)?;
        let mut termination_requested = false;
        for _ in 0..4 {
            if Instant::now() >= deadline {
                return Err(failure("process tree retirement deadline"));
            }
            #[cfg(not(windows))]
            let members = self.snapshot()?;
            #[cfg(windows)]
            for pid in native::ids(self).map_err(failure)? {
                if members.iter().any(|member| member.pid == pid) {
                    continue;
                }
                if let Some(native) = native::Member::open(self, pid).map_err(failure)? {
                    members.push(Member {
                        pid,
                        argv: Vec::new(),
                        cwd: None,
                        native,
                    });
                }
            }
            let all_exited = members
                .iter()
                .map(|member| member.native.exited().map_err(failure))
                .collect::<Result<Vec<_>, _>>()?
                .into_iter()
                .all(|exited| exited);
            if retirement_confirmed(termination_requested, all_exited) {
                #[cfg(windows)]
                for member in &descendants {
                    member.wait(deadline).map_err(failure)?;
                }
                return Ok(());
            }
            native::terminate(self).map_err(failure)?;
            #[cfg(windows)]
            for member in &descendants {
                member.terminate_retained().map_err(failure)?;
            }
            termination_requested = true;
            for member in &members {
                member.native.wait(deadline).map_err(failure)?;
            }
        }
        Err(failure(
            "process tree continued growing after observed exit events",
        ))
    }
}

fn process_commands(pids: impl Iterator<Item = u32>) -> Result<sysinfo::System, RuntimeFailure> {
    let pids: Vec<_> = pids.map(sysinfo::Pid::from_u32).collect();
    let mut system = sysinfo::System::new()
        .map_err(|err| failure(format!("process inspection unavailable: {err}")))?;
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&pids),
        true,
        sysinfo::ProcessRefreshKind::nothing()
            .without_tasks()
            .with_cmd(sysinfo::UpdateKind::Always)
            .with_cwd(sysinfo::UpdateKind::Always),
    );
    Ok(system)
}

fn process_command(system: &sysinfo::System, pid: u32) -> Option<(Vec<String>, Option<PathBuf>)> {
    let process = system.process(sysinfo::Pid::from_u32(pid))?;
    let argv = process
        .cmd()
        .iter()
        .map(|arg| arg.to_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()
        .unwrap_or_default();
    Some((argv, process.cwd().map(std::path::Path::to_path_buf)))
}

#[cfg(unix)]
fn process_command_with_parent(
    system: &sysinfo::System,
    pid: u32,
) -> Option<(Vec<String>, Option<PathBuf>, u32)> {
    let process = system.process(sysinfo::Pid::from_u32(pid))?;
    let (argv, cwd) = process_command(system, pid)?;
    let parent = process.parent().map(sysinfo::Pid::as_u32).unwrap_or(0);
    Some((argv, cwd, parent))
}

#[cfg(windows)]
fn terminate_retained(
    processes: &std::collections::BTreeMap<u32, &native::Member>,
    deadline: Instant,
) -> Result<Vec<u32>, RuntimeFailure> {
    let terminations: Vec<_> = processes
        .iter()
        .map(|(&pid, member)| (pid, *member, member.terminate_retained()))
        .collect();
    let mut survivors = Vec::new();
    let mut errors = Vec::new();
    for (pid, member, terminated) in terminations {
        match member.wait_for_exit(deadline) {
            Ok(true) => {}
            Ok(false) => match terminated {
                Ok(()) => survivors.push(pid),
                Err(error) => errors.push(error),
            },
            Err(error) => errors.push(error),
        }
    }
    if !errors.is_empty() {
        return Err(failure(errors.join(", ")));
    }
    Ok(survivors)
}

fn retirement_confirmed(termination_requested: bool, all_observed_exited: bool) -> bool {
    termination_requested && all_observed_exited
}

fn strip_exe_suffix(name: &str) -> &str {
    let Some(start) = name.len().checked_sub(4) else {
        return name;
    };
    if name.is_char_boundary(start) && name[start..].eq_ignore_ascii_case(".exe") {
        &name[..start]
    } else {
        name
    }
}

fn executable(value: &str) -> String {
    let name = strip_exe_suffix(value.rsplit(['/', '\\']).next().unwrap_or(value));
    #[cfg(windows)]
    {
        name.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        name.to_owned()
    }
}

fn matches_command(member: &Member, process: &RuntimeBackgroundProcess) -> bool {
    let Some(cwd) = member.cwd.as_ref() else {
        return false;
    };
    let Ok(expected) = shell_words::split(&process.command) else {
        return false;
    };
    if expected.is_empty() || member.argv.is_empty() {
        return false;
    }
    command_matches(
        &member.argv,
        cwd,
        &expected,
        std::path::Path::new(&process.cwd),
        &process.command,
    )
}

#[cfg(windows)]
fn normalized_windows_path(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.strip_prefix("//?/")
        .unwrap_or(&path)
        .trim_end_matches('/')
        .to_string()
}

fn same_cwd(actual: &std::path::Path, expected: &std::path::Path) -> bool {
    let (Some(actual), Some(expected)) = (actual.to_str(), expected.to_str()) else {
        return false;
    };
    #[cfg(windows)]
    {
        normalized_windows_path(actual) == normalized_windows_path(expected)
    }
    #[cfg(not(windows))]
    {
        std::path::Path::new(actual) == std::path::Path::new(expected)
    }
}

fn command_matches(
    argv: &[String],
    cwd: &std::path::Path,
    expected: &[String],
    expected_cwd: &std::path::Path,
    raw: &str,
) -> bool {
    if !same_cwd(cwd, expected_cwd) || argv.is_empty() || expected.is_empty() {
        return false;
    }
    let program = if expected[0].contains('/') || (cfg!(windows) && expected[0].contains('\\')) {
        expected[0] == argv[0]
    } else {
        executable(&expected[0]) == executable(&argv[0])
    };
    let direct = program && expected[1..] == argv[1..];
    direct || shell_command(argv).is_some_and(|command| command == raw)
}

fn shell_command(argv: &[String]) -> Option<&str> {
    let shell_name = executable(argv.first()?).to_ascii_lowercase();
    let switch = argv.get(argv.len().saturating_sub(2)).map(String::as_str);
    let command_switch = match shell_name.as_str() {
        "sh" | "bash" | "zsh" | "dash" => {
            argv.len() == 3 && switch.is_some_and(|value| ["-c", "-lc", "-cl"].contains(&value))
        }
        "pwsh" | "powershell" => switch.is_some_and(|value| {
            value.eq_ignore_ascii_case("-command") || value.eq_ignore_ascii_case("-c")
        }),
        "cmd" => switch.is_some_and(|value| value.eq_ignore_ascii_case("/c")),
        _ => false,
    };
    command_switch.then_some(argv.last()?.as_str())
}

#[cfg(test)]
mod tests;
