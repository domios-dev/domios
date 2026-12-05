use std::io::Write;
use std::ops::{Deref, DerefMut};
use std::process::{Child, ChildStdin, Command, ExitStatus};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

#[cfg(unix)]
use parking_lot::Condvar;
use parking_lot::Mutex;
use wait_timeout::ChildExt;

pub(super) const GRACEFUL_TERMINATE_TIMEOUT: Duration = Duration::from_secs(2);
pub(super) const FORCED_TERMINATE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TerminationStep {
    GracefulThenForce,
    ForceOnly,
    ReapOnly,
}

pub(super) fn plan_termination(
    supports_graceful_signal: bool,
    leader_exited: bool,
    tree_still_active: bool,
) -> TerminationStep {
    if leader_exited && !tree_still_active {
        TerminationStep::ReapOnly
    } else if supports_graceful_signal && !leader_exited {
        TerminationStep::GracefulThenForce
    } else {
        TerminationStep::ForceOnly
    }
}

#[cfg(unix)]
#[derive(Default)]
struct UnixGroupState {
    leader_exited: bool,
    reaped: bool,
}

#[cfg(unix)]
struct UnixGroup {
    pgid: i32,
    state: Mutex<UnixGroupState>,
    changed: Condvar,
}

#[cfg(unix)]
impl UnixGroup {
    fn new(pid: u32) -> Self {
        Self {
            pgid: i32::try_from(pid).unwrap_or(0),
            state: Mutex::new(UnixGroupState::default()),
            changed: Condvar::new(),
        }
    }

    fn signal(&self, sig: libc::c_int) {
        // Hold state across kill so reaping cannot race and allow PID reuse before signaling.
        let state = self.state.lock();
        if state.reaped || self.pgid <= 1 {
            return;
        }
        unsafe {
            libc::kill(-self.pgid, sig);
        }
    }

    fn mark_leader_exited(&self) {
        let mut state = self.state.lock();
        state.leader_exited = true;
        self.changed.notify_all();
    }

    fn is_leader_exited(&self) -> bool {
        let state = self.state.lock();
        state.leader_exited || state.reaped
    }

    fn wait_leader_exited(&self, timeout: Duration) -> bool {
        let mut state = self.state.lock();
        if !state.leader_exited && !state.reaped {
            self.changed
                .wait_while_for(&mut state, |s| !s.leader_exited && !s.reaped, timeout);
        }
        state.leader_exited || state.reaped
    }

    fn mark_reaped(&self) {
        let mut state = self.state.lock();
        state.leader_exited = true;
        state.reaped = true;
        self.changed.notify_all();
    }

    fn is_reaped(&self) -> bool {
        self.state.lock().reaped
    }
}

#[derive(Clone)]
pub(in crate::js_runtime) struct Target {
    #[cfg(unix)]
    group: Arc<UnixGroup>,
    #[cfg(windows)]
    job: Arc<codeterm_util::windows_job::Job>,
}

impl Target {
    pub(in crate::js_runtime) fn terminate(&self) {
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        self.group.signal(libc::SIGKILL);
    }

    pub(super) fn signal_graceful(&self) -> bool {
        #[cfg(unix)]
        {
            self.group.signal(libc::SIGTERM);
            true
        }
        #[cfg(windows)]
        {
            false
        }
    }

    pub(super) fn terminate_forced_and_wait(&self, timeout: Duration) {
        #[cfg(windows)]
        if let Err(error) = self.job.terminate_and_wait(timeout) {
            log::debug!("[host-exec] job termination wait unconfirmed: {error}");
            self.job.terminate();
        }
        #[cfg(unix)]
        {
            self.group.signal(libc::SIGKILL);
            let _ = self.group.wait_leader_exited(timeout);
        }
    }

    pub(super) fn mark_reaped(&self) {
        #[cfg(unix)]
        self.group.mark_reaped();
    }

    pub(super) fn is_tree_active(&self) -> bool {
        #[cfg(windows)]
        {
            self.job.active_processes().unwrap_or(1) > 0
        }
        #[cfg(unix)]
        {
            !self.group.is_reaped()
        }
    }
}

fn spawn_parts(command: &mut Command) -> std::io::Result<(Child, Target)> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let child = command.spawn()?;
    #[cfg(windows)]
    let target = match codeterm_util::windows_job::Job::attach_std(&child) {
        Ok(job) => Target { job: Arc::new(job) },
        Err(error) => {
            let mut failed = child;
            let _ = failed.kill();
            let _ = failed.wait();
            return Err(std::io::Error::other(error));
        }
    };
    #[cfg(unix)]
    let target = Target {
        group: Arc::new(UnixGroup::new(child.id())),
    };
    Ok((child, target))
}

#[cfg(unix)]
fn wait_without_reaping(pid: u32) -> std::io::Result<()> {
    // Keep the child's PID pinned until its process group receives SIGKILL.
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::uninit();
    loop {
        if unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOWAIT,
            )
        } == 0
        {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

pub(in crate::js_runtime) struct Owned {
    child: Child,
    target: Target,
    readers: Vec<JoinHandle<()>>,
    finished: bool,
}

impl Owned {
    pub(super) fn spawn(command: &mut Command) -> std::io::Result<Self> {
        let (child, target) = spawn_parts(command)?;
        Ok(Self {
            child,
            target,
            readers: Vec::new(),
            finished: false,
        })
    }

    pub(in crate::js_runtime) fn target(&self) -> Target {
        self.target.clone()
    }

    pub(super) fn add_reader(&mut self, reader: JoinHandle<()>) {
        self.readers.push(reader);
    }

    pub(super) fn terminate(&self) {
        self.target.terminate();
    }

    pub(super) fn mark_reaped(&self) {
        self.target.mark_reaped();
    }

    pub(super) fn finish(&mut self) -> std::io::Result<ExitStatus> {
        #[cfg(windows)]
        self.target.terminate();
        #[cfg(unix)]
        if self.child.try_wait()?.is_none() {
            self.target.terminate();
        }
        let status = self.child.wait();
        self.target.mark_reaped();
        for reader in self.readers.drain(..) {
            let _ = reader.join();
        }
        self.finished = true;
        status
    }
}

impl Deref for Owned {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.child
    }
}

impl DerefMut for Owned {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.child
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.finish();
        }
    }
}

pub(super) struct Detached {
    pid: u32,
    target: Target,
    piped_stdin: bool,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    #[cfg(unix)]
    watcher: Mutex<Option<JoinHandle<()>>>,
}

impl Detached {
    pub(super) fn spawn(command: &mut Command, pipe_stdin: bool) -> std::io::Result<Self> {
        let (mut child, target) = spawn_parts(command)?;
        let pid = child.id();
        let stdin = if pipe_stdin { child.stdin.take() } else { None };
        #[cfg(unix)]
        let watcher = {
            let group = target.group.clone();
            std::thread::Builder::new()
                .name("plugin-exec-watch".into())
                .spawn(move || {
                    let _ = wait_without_reaping(pid);
                    group.mark_leader_exited();
                })
                .ok()
        };
        Ok(Self {
            pid,
            target,
            piped_stdin: pipe_stdin,
            stdin: Mutex::new(stdin),
            child: Mutex::new(Some(child)),
            #[cfg(unix)]
            watcher: Mutex::new(watcher),
        })
    }

    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    #[cfg(all(test, windows))]
    pub(super) fn target(&self) -> &Target {
        &self.target
    }

    #[cfg(test)]
    pub(super) fn take_stdout(&self) -> Option<std::process::ChildStdout> {
        self.child
            .lock()
            .as_mut()
            .and_then(|child| child.stdout.take())
    }

    pub(super) fn is_alive(&self) -> bool {
        #[cfg(unix)]
        {
            self.child.lock().is_some() && !self.target.group.is_leader_exited()
        }
        #[cfg(windows)]
        {
            let mut guard = self.child.lock();
            let Some(child) = guard.as_mut() else {
                return false;
            };
            matches!(child.try_wait(), Ok(None))
        }
    }

    pub(super) fn write_stdin(
        &self,
        data: &[u8],
        close: bool,
    ) -> Result<usize, super::protocol::ExecWriteErrorCode> {
        use super::protocol::ExecWriteErrorCode;
        if !self.piped_stdin {
            return Err(ExecWriteErrorCode::NotPiped);
        }
        if !self.is_alive() {
            drop(self.stdin.lock().take());
            return Err(ExecWriteErrorCode::ProcessExited);
        }
        let mut guard = self.stdin.lock();
        let Some(stdin) = guard.as_mut() else {
            return Err(ExecWriteErrorCode::StdinClosed);
        };
        if !data.is_empty() && stdin.write_all(data).and_then(|_| stdin.flush()).is_err() {
            if !self.is_alive() {
                drop(guard.take());
                return Err(ExecWriteErrorCode::ProcessExited);
            }
            return Err(ExecWriteErrorCode::WriteFailed);
        }
        if close {
            drop(guard.take());
        }
        Ok(data.len())
    }

    pub(super) fn is_finished_naturally(&self) -> bool {
        #[cfg(windows)]
        {
            let mut guard = self.child.lock();
            let Some(child) = guard.as_mut() else {
                return true;
            };
            matches!(child.try_wait(), Ok(Some(_))) && !self.target.is_tree_active()
        }
        #[cfg(unix)]
        {
            self.child.lock().is_none()
        }
    }

    fn leader_exited(&self, child: &mut Child) -> bool {
        #[cfg(unix)]
        {
            let _ = child;
            self.target.group.is_leader_exited()
        }
        #[cfg(windows)]
        {
            matches!(child.try_wait(), Ok(Some(_)))
        }
    }

    pub(super) fn close_tree(&self, grace: Duration, force: Duration) {
        if let Some(mut stdin) = self.stdin.try_lock() {
            drop(stdin.take());
        }
        let mut guard = self.child.lock();
        let Some(mut child) = guard.take() else {
            drop(guard);
            drop(self.stdin.lock().take());
            return;
        };
        drop(guard);
        let leader_exited = self.leader_exited(&mut child);
        let tree_active = self.target.is_tree_active();
        match plan_termination(cfg!(unix), leader_exited, tree_active) {
            TerminationStep::ReapOnly => {}
            TerminationStep::GracefulThenForce => {
                if self.target.signal_graceful() {
                    #[cfg(unix)]
                    let _ = self.target.group.wait_leader_exited(grace);
                    #[cfg(not(unix))]
                    let _ = grace;
                }
                self.target.terminate_forced_and_wait(force);
            }
            TerminationStep::ForceOnly => {
                self.target.terminate_forced_and_wait(force);
            }
        }
        self.target.mark_reaped();
        let reaped = matches!(child.wait_timeout(force), Ok(Some(_)));
        drop(self.stdin.lock().take());
        #[cfg(unix)]
        if reaped {
            if let Some(watcher) = self.watcher.lock().take() {
                let _ = watcher.join();
            }
        }
        #[cfg(not(unix))]
        let _ = reaped;
    }
}

impl Drop for Detached {
    fn drop(&mut self) {
        self.close_tree(GRACEFUL_TERMINATE_TIMEOUT, FORCED_TERMINATE_TIMEOUT);
    }
}

#[cfg(test)]
mod tests;
