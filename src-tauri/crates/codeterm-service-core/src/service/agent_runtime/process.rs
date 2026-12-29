use super::{model::RuntimeFailure, rpc::Client};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{io::AsyncReadExt, sync::watch};

pub(super) const STOP_TIMEOUT: Duration = Duration::from_secs(10);
const STDIO_EOF_DRAIN_CAP: Duration = Duration::from_secs(2);

pub(in crate::service::agent_runtime) async fn publish_exit(
    dying: &Client,
    ended: &watch::Sender<Option<RuntimeFailure>>,
    end: RuntimeFailure,
    requested: bool,
    http_transport: bool,
    stop_deadline: tokio::time::Instant,
) {
    if requested && !http_transport {
        // Let the stdio reader drain buffered bytes to EOF before closing the client.
        let eof_deadline = stop_deadline.min(tokio::time::Instant::now() + STDIO_EOF_DRAIN_CAP);
        let _ = dying.wait_stdio_eof(eof_deadline).await;
    }
    dying.close(end.clone());
    ended.send_replace(Some(end));
}

pub struct Process {
    pub client: Client,
    pub(in crate::service) pid: Option<u32>,
    pub(super) binary_fingerprint: Option<codeterm_plugin::model_catalog::BinaryFingerprint>,
    pub ended: watch::Receiver<Option<RuntimeFailure>>,
    stop: watch::Sender<Option<bool>>,
    subscriber_started: AtomicBool,
    subscriber_drained: watch::Sender<Option<bool>>,
    turn_members: parking_lot::Mutex<Vec<super::process_boundary::Member>>,
    session_baseline: parking_lot::Mutex<HashSet<(u32, u128)>>,
    first_turn_started: AtomicBool,
    pub(super) tracked_os_background: parking_lot::Mutex<super::background::TrackedOsBackground>,
    last_turn_ended_at: parking_lot::Mutex<Option<std::time::Instant>>,
    pub(super) background_changed: Arc<tokio::sync::Notify>,
    pub(super) background_operation: tokio::sync::Mutex<()>,
    boundary: Option<Arc<super::process_boundary::Boundary>>,
}
impl Process {
    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn for_test(client: Client) -> Self {
        let (stop, mut stopping) = watch::channel(None::<bool>);
        let (ended, exit) = watch::channel(None);
        let dying = client.clone();
        crate::async_runtime::spawn(async move {
            let _ = stopping.changed().await;
            let reason = RuntimeFailure::ProcessExited {
                code: Some(0),
                signal: None,
                stderr: String::new(),
                requested: stopping.borrow().unwrap_or(false),
            };
            dying.close(reason.clone());
            ended.send_replace(Some(reason));
        });
        Self {
            client,
            binary_fingerprint: None,
            ended: exit,
            stop,
            subscriber_started: AtomicBool::new(false),
            subscriber_drained: watch::channel(None).0,
            boundary: None,
            pid: None,
            session_baseline: parking_lot::Mutex::new(HashSet::new()),
            first_turn_started: AtomicBool::new(false),
            tracked_os_background: parking_lot::Mutex::new(Default::default()),
            last_turn_ended_at: parking_lot::Mutex::new(None),
            background_changed: Arc::new(tokio::sync::Notify::new()),
            background_operation: Default::default(),
            turn_members: parking_lot::Mutex::new(Vec::new()),
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn for_controlled_stop(
        client: Client,
    ) -> (
        Self,
        watch::Receiver<Option<bool>>,
        watch::Sender<Option<RuntimeFailure>>,
    ) {
        let (stop, stopping) = watch::channel(None::<bool>);
        let (ended, exit) = watch::channel(None);
        let process = Self {
            client,
            binary_fingerprint: None,
            ended: exit,
            stop,
            subscriber_started: AtomicBool::new(false),
            subscriber_drained: watch::channel(None).0,
            boundary: None,
            pid: None,
            session_baseline: parking_lot::Mutex::new(HashSet::new()),
            first_turn_started: AtomicBool::new(false),
            tracked_os_background: parking_lot::Mutex::new(Default::default()),
            last_turn_ended_at: parking_lot::Mutex::new(None),
            background_changed: Arc::new(tokio::sync::Notify::new()),
            background_operation: Default::default(),
            turn_members: parking_lot::Mutex::new(Vec::new()),
        };
        (process, stopping, ended)
    }

    pub(super) async fn observe(
        &self,
    ) -> Result<Vec<super::process_boundary::Member>, RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(Vec::new());
        };
        tokio::task::spawn_blocking(move || boundary.observe())
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) async fn capture_session_baseline(&self) -> Result<(), RuntimeFailure> {
        if self.first_turn_started.load(Ordering::Acquire) {
            return Ok(());
        }
        let Some(boundary) = self.boundary.clone() else {
            return Ok(());
        };
        let ids = tokio::task::spawn_blocking(move || boundary.baseline_identities())
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))??;
        let mut baseline = self.session_baseline.lock();
        if !self.first_turn_started.load(Ordering::Acquire) {
            baseline.extend(ids);
        }
        Ok(())
    }

    pub(super) async fn begin_turn(&self) -> Result<(), RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(());
        };
        let first = !self.first_turn_started.load(Ordering::Acquire);
        let (members, extra) = tokio::task::spawn_blocking(move || {
            let members = boundary.snapshot()?;
            let extra = if first {
                boundary.baseline_identities().unwrap_or_default()
            } else {
                Vec::new()
            };
            Ok::<_, RuntimeFailure>((members, extra))
        })
        .await
        .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))??;
        if !self.first_turn_started.swap(true, Ordering::AcqRel) {
            self.session_baseline.lock().extend(
                members
                    .iter()
                    .map(|member| (member.pid, member.token()))
                    .chain(extra),
            );
        }
        *self.turn_members.lock() = members;
        Ok(())
    }

    pub(super) fn note_turn_idle(&self) {
        *self.last_turn_ended_at.lock() = Some(std::time::Instant::now());
    }

    pub(super) fn last_turn_ended_at(&self) -> Option<std::time::Instant> {
        *self.last_turn_ended_at.lock()
    }

    pub(super) async fn observe_background(
        &self,
        host_mcp: Option<super::process_boundary::HostMcpFilter>,
        fallback_cwd: String,
        freshness: super::process_boundary::SnapshotFreshness,
    ) -> Result<super::process_boundary::OsBackgroundSnapshot, RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(super::process_boundary::OsBackgroundSnapshot {
                entries: Vec::new(),
                watch_handles: Vec::new(),
            });
        };
        let baseline: Vec<(u32, u128)> = self.session_baseline.lock().iter().copied().collect();
        tokio::task::spawn_blocking(move || {
            boundary.observe_background(&baseline, host_mcp.as_ref(), &fallback_cwd, freshness)
        })
        .await
        .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) async fn stop_os_background(
        &self,
        targets: Vec<(u32, u128)>,
        others: Vec<(u32, u128)>,
    ) -> Result<(), RuntimeFailure> {
        let boundary = self.boundary.clone().ok_or(RuntimeFailure::Superseded)?;
        let baseline: Vec<(u32, u128)> = self.session_baseline.lock().iter().copied().collect();
        tokio::task::spawn_blocking(move || {
            boundary.stop_os_background(&targets, &baseline, &others)
        })
        .await
        .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) async fn verify_interrupt(
        &self,
        captured: Vec<super::process_boundary::Member>,
        roster: Vec<codeterm_plugin::agent_runtime::RuntimeBackgroundProcess>,
    ) -> Result<Vec<u32>, RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(Vec::new());
        };
        let baseline = std::mem::take(&mut *self.turn_members.lock());
        tokio::task::spawn_blocking(move || boundary.verify_interrupt(captured, &baseline, &roster))
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) async fn capture_tools(
        &self,
    ) -> Result<Option<super::process_boundary::ToolTree>, RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(None);
        };
        tokio::task::spawn_blocking(move || boundary.capture_tools().map(Some))
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) async fn reap_orphans(
        &self,
        tree: super::process_boundary::ToolTree,
    ) -> Result<Vec<u32>, RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(Vec::new());
        };
        tokio::task::spawn_blocking(move || boundary.reap_orphans(&tree))
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) fn apply_priority(&self, lower: bool) {
        if let Some(boundary) = self.boundary.as_ref() {
            boundary.apply_priority(lower);
        }
    }

    pub(super) async fn recheck_owned_cleanup(&self) -> Result<(), RuntimeFailure> {
        #[cfg(any(test, feature = "test-support"))]
        test_ports::attempt_cleanup(self);
        #[cfg(any(test, feature = "test-support"))]
        if test_ports::owned_cleanup(self).is_some_and(|ended| !*ended.borrow()) {
            return Err(RuntimeFailure::OwnedCleanupPending(
                "retained child has not exited".into(),
            ));
        }
        #[cfg(windows)]
        if let Some(boundary) = self
            .boundary
            .clone()
            .filter(|boundary| boundary.cleanup_pending())
        {
            tokio::task::spawn_blocking(move || boundary.recheck_owned_cleanup())
                .await
                .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))??;
        }
        Ok(())
    }

    pub(super) async fn wait_owned_cleanup_change(&self) -> Result<(), RuntimeFailure> {
        #[cfg(any(test, feature = "test-support"))]
        if let Some(mut ended) = test_ports::owned_cleanup(self) {
            while !*ended.borrow_and_update() {
                ended.changed().await.map_err(|_| {
                    RuntimeFailure::OwnedCleanupPending("retained child exit is unconfirmed".into())
                })?;
            }
            return Ok(());
        }
        #[cfg(windows)]
        {
            use super::process_boundary::ExitWaitCancel;
            struct Cancel(Arc<ExitWaitCancel>);
            impl Drop for Cancel {
                fn drop(&mut self) {
                    self.0.cancel();
                }
            }
            let boundary = self.boundary.clone().ok_or_else(|| {
                RuntimeFailure::OwnedCleanupPending(
                    "No retained process boundary is available".into(),
                )
            })?;
            let cancel =
                Arc::new(ExitWaitCancel::new().map_err(RuntimeFailure::OwnedCleanupPending)?);
            let _cancel_on_drop = Cancel(cancel.clone());
            tokio::task::spawn_blocking(move || boundary.wait_owned_cleanup_change(cancel))
                .await
                .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
        }
        #[cfg(not(windows))]
        Err(RuntimeFailure::OwnedCleanupPending(
            "No retained child exit evidence is available".into(),
        ))
    }

    #[cfg(windows)]
    pub(super) async fn capture_background(
        &self,
        target: codeterm_plugin::agent_runtime::RuntimeBackgroundProcess,
        others: Vec<codeterm_plugin::agent_runtime::RuntimeBackgroundProcess>,
    ) -> Result<Option<super::process_boundary::BackgroundTree>, RuntimeFailure> {
        let Some(boundary) = self.boundary.clone() else {
            return Ok(None);
        };
        tokio::task::spawn_blocking(move || boundary.capture_background(&target, &others))
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    #[cfg(windows)]
    pub(super) async fn reap_background(
        &self,
        tree: super::process_boundary::BackgroundTree,
    ) -> Result<(), RuntimeFailure> {
        let boundary = self.boundary.clone().ok_or(RuntimeFailure::Superseded)?;
        tokio::task::spawn_blocking(move || boundary.reap_background(tree))
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
    }

    pub(super) fn terminated(&self) -> bool {
        matches!(
            *self.ended.borrow(),
            Some(RuntimeFailure::ProcessExited { .. })
        )
    }

    pub fn stop(&self) {
        self.signal_stop(true);
    }
    /// Immediately signals stop and terminates the owned Job Object / Unix process group.
    pub(super) fn force_terminate_tree(&self) -> Result<(), RuntimeFailure> {
        self.signal_stop(true);
        if let Some(boundary) = self.boundary.as_ref() {
            boundary.force_terminate()?;
        }
        Ok(())
    }
    pub(super) async fn wait_ended(&self, deadline: tokio::time::Instant) -> bool {
        if self.terminated() {
            return true;
        }
        let mut ended = self.ended.clone();
        let _ = tokio::time::timeout_at(deadline, async {
            while ended.borrow_and_update().is_none() {
                if ended.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
        self.terminated()
    }
    pub(super) fn stop_requested(&self) -> bool {
        *self.stop.borrow() == Some(true)
    }
    fn signal_stop(&self, requested: bool) {
        signal_stop(&self.stop, requested);
    }
    pub async fn finish(&self) -> Result<(), RuntimeFailure> {
        self.finish_with_intent(true).await
    }
    pub(super) async fn finish_by(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<(), RuntimeFailure> {
        self.finish_with_intent_by(true, deadline).await
    }
    pub(super) async fn finish_after_failure(&self) -> Result<(), RuntimeFailure> {
        self.finish_with_intent(false).await
    }
    pub(super) fn mark_subscriber_started(&self) {
        self.subscriber_started.store(true, Ordering::Release);
    }

    pub(super) fn mark_subscriber_drained(&self, complete: bool) {
        self.subscriber_drained.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(complete);
            true
        });
    }

    /// Wait until `subscriber::start` finishes draining and applying queued events up to
    /// `deadline`. Returns `true` when drained cleanly (or no subscriber started), `false`
    /// if the deadline elapsed or the event broadcast lagged.
    pub(super) async fn wait_subscriber_drained(&self, deadline: tokio::time::Instant) -> bool {
        if !self.subscriber_started.load(Ordering::Acquire) {
            return true;
        }
        let mut drained = self.subscriber_drained.subscribe();
        if let Some(complete) = *drained.borrow_and_update() {
            return complete;
        }
        let outcome = tokio::time::timeout_at(deadline, async {
            while drained.borrow_and_update().is_none() {
                drained.changed().await.ok()?;
            }
            *drained.borrow()
        })
        .await;
        outcome.ok().flatten().unwrap_or(false)
    }

    async fn finish_with_intent(&self, requested: bool) -> Result<(), RuntimeFailure> {
        self.finish_with_intent_by(requested, tokio::time::Instant::now() + STOP_TIMEOUT)
            .await
    }

    async fn finish_with_intent_by(
        &self,
        requested: bool,
        deadline: tokio::time::Instant,
    ) -> Result<(), RuntimeFailure> {
        self.signal_stop(requested);
        let mut ended = self.ended.clone();
        tokio::time::timeout_at(deadline, async {
            while ended.borrow_and_update().is_none() {
                ended.changed().await.map_err(|_| RuntimeFailure::PipeEof)?;
            }
            match ended.borrow().clone() {
                Some(RuntimeFailure::ProcessExited { .. }) => Ok(()),
                Some(reason) => Err(reason),
                None => Err(RuntimeFailure::PipeEof),
            }
        })
        .await
        .map_err(|_| RuntimeFailure::Deadline)?
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        self.client.close(RuntimeFailure::Superseded);
        self.stop();
    }
}

#[cfg(test)]
pub(in crate::service::agent_runtime) fn spawn(
    launch: &super::launch_profile::ResolvedLaunch,
    tab_cwd: &str,
    env: HashMap<String, String>,
    tab: &str,
) -> Result<Process, RuntimeFailure> {
    spawn_with_env_removals(launch, tab_cwd, env, &[], tab, false)
}

pub(super) fn spawn_with_env_removals(
    launch: &super::launch_profile::ResolvedLaunch,
    tab_cwd: &str,
    mut env: HashMap<String, String>,
    env_removals: &[String],
    _tab: &str,
    lower_priority: bool,
) -> Result<Process, RuntimeFailure> {
    if crate::crash::is_shutting_down() {
        return Err(RuntimeFailure::Refused("Server is shutting down".into()));
    }
    for key in env_removals {
        env.retain(|existing, _| {
            !(existing == key || (cfg!(windows) && existing.eq_ignore_ascii_case(key)))
        });
    }
    let (binary, cap) = (launch.binary.as_path(), &launch.capability);
    let binary_fingerprint = codeterm_plugin::model_catalog::fingerprint_path(&launch.cli);
    let cwd = launch.process_cwd(tab_cwd);
    #[cfg(any(test, feature = "test-support"))]
    if let Some(factory) = test_ports::factory(_tab) {
        test_ports::record_spawn_with_removals(_tab, &env, env_removals, cwd);
        return Ok(factory());
    }
    let http = super::rpc::http::Launch::prepare(cap)?;
    let http_transport = http.is_some();
    if let Some(problem) = crate::service::spawn_cwd::cwd_problem(cwd) {
        return Err(RuntimeFailure::SpawnFailed {
            reason: format!("the working folder {problem}"),
        });
    }
    let mut command = tokio::process::Command::from(
        codeterm_plugin::provider_command::command(binary)
            .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?,
    );
    #[cfg(windows)]
    crate::process_util::no_window_tokio_suspended_with_priority(&mut command, lower_priority);
    for key in codeterm_pty::pty::manager::INHERITED_ORCHESTRATION_ENV {
        command.env_remove(key);
    }
    command.envs(&env);
    for key in env_removals {
        command.env_remove(key);
        #[cfg(windows)]
        for (existing, _) in std::env::vars_os() {
            if existing
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(key) && name != key)
            {
                command.env_remove(&existing);
            }
        }
    }
    let has_explicit_path = env.keys().any(|key| key.eq_ignore_ascii_case("PATH"));
    let merged_path = if has_explicit_path {
        None
    } else {
        let mut extra = launch.extra_bin_dirs.clone();
        if let Some(parent) = binary
            .parent()
            .filter(|dir| dir.is_absolute() && !dir.as_os_str().is_empty())
        {
            extra.push(parent.to_path_buf());
        }
        codeterm_plugin::js_runtime::merged_search_path_with_extra_dirs(&extra)
    };
    if let Some(dir) = env
        .get("CODETERM_CLI_PATH")
        .and_then(|cli| codeterm_pty::pty::manager::cli_dir_of(std::ffi::OsStr::new(cli)))
    {
        let inherited = env
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
            .map(|(_, value)| std::ffi::OsString::from(value))
            .or(merged_path)
            .or_else(|| std::env::var_os("PATH"))
            .unwrap_or_default();
        if let Some(path) = codeterm_pty::pty::manager::path_with_cli_dir_first(&inherited, &dir) {
            command.env("PATH", path);
        }
    } else if let Some(path) = merged_path {
        command.env("PATH", path);
    }
    let effective = effective_env(command.as_std());
    let credential = effective
        .get("CODETERM_API_TOKEN")
        .cloned()
        .unwrap_or_default();
    let exclusions = cap
        .inherited_environment_exclusions
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    for (key, value) in codeterm_pty::pty::child_env::child_env_changes_with_exclusions(
        effective
            .iter()
            .map(|(key, value)| (key.as_str(), value.as_str())),
        &exclusions,
    ) {
        match value {
            Some(value) => command.env(key, value),
            None => command.env_remove(key),
        };
    }
    if let Some(http) = &http {
        for declaration in std::iter::once(&http.declaration).chain(&http.declaration.alternatives)
        {
            command.env(&declaration.password_env, &http.password);
            command.env(&declaration.username_env, &declaration.username);
        }
    }
    command
        .args(http.as_ref().map_or(&cap.command.args, |http| &http.args))
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    let lease = super::lease::Lease::configure_with_priority(&mut command, lower_priority)
        .map_err(|error| RuntimeFailure::SpawnFailed {
            reason: error.to_string(),
        })?;
    let mut child = command
        .spawn()
        .map_err(|error| RuntimeFailure::SpawnFailed {
            reason: error.to_string(),
        })?;
    let pid = child.id().ok_or_else(|| RuntimeFailure::SpawnFailed {
        reason: "Process id unavailable".into(),
    })?;
    #[cfg(windows)]
    let job = Arc::new(
        crate::service::windows_job::Job::contain(&child)
            .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?,
    );
    let boundary = Arc::new(
        super::process_boundary::Boundary::new(
            pid,
            #[cfg(windows)]
            job.clone(),
        )?
        .with_infrastructure_processes(cap.infrastructure_processes.clone()),
    );
    #[cfg(windows)]
    crate::service::windows_job::resume(&child)
        .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
    let writer = child.stdin.take().ok_or(RuntimeFailure::PipeEof)?;
    let reader = child.stdout.take().ok_or(RuntimeFailure::PipeEof)?;
    let mut stderr = child.stderr.take().ok_or(RuntimeFailure::PipeEof)?;
    let output = Arc::new(Mutex::new(Vec::new()));
    let captured = output.clone();
    let stderr_credential = credential.clone();
    let stderr_reader = crate::async_runtime::spawn(async move {
        let mut bytes = [0u8; 4096];
        let mut pending = Vec::new();
        while let Ok(count) = stderr.read(&mut bytes).await {
            if count == 0 {
                break;
            }
            if http_transport {
                continue;
            }
            append_stderr(
                &mut captured.lock(),
                &bytes[..count],
                stderr_credential.as_bytes(),
                &mut pending,
            );
        }
    });
    let client = match http {
        Some(http) => {
            drop(writer);
            super::rpc::http::attach(reader, http)
        }
        None => Client::attach_redacted(reader, writer, cap.envelope.clone(), credential.clone()),
    };
    let dying = client.clone();
    let mut transport_ended = client.ended();
    let (stop, mut stopping) = watch::channel(None::<bool>);
    let (ended, exit) = watch::channel(None);
    #[cfg(debug_assertions)]
    let process_tab = _tab.to_string();
    #[cfg(unix)]
    let mut witnessed = tokio::task::spawn_blocking(move || {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        loop {
            if unsafe { libc::waitid(libc::P_PID, pid, &mut info, libc::WEXITED | libc::WNOWAIT) }
                == 0
            {
                return Ok(());
            }
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EINTR) {
                return Err(error);
            }
        }
    });
    let retiring = boundary.clone();
    crate::async_runtime::spawn(async move {
        #[cfg(unix)]
        let requested = tokio::select! {
            biased;
            _ = &mut witnessed => false,
            _ = transport_ended.changed(), if http_transport => matches!(&*transport_ended.borrow(), Some(RuntimeFailure::Superseded)),
            _ = stopping.changed() => stopping.borrow().unwrap_or(false),
        };
        #[cfg(windows)]
        let requested = tokio::select! {
            biased;
            _ = child.wait() => false,
            _ = transport_ended.changed(), if http_transport => matches!(&*transport_ended.borrow(), Some(RuntimeFailure::Superseded)),
            _ = stopping.changed() => stopping.borrow().unwrap_or(false),
        };
        let stop_deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
        if let Some(
            reason @ (RuntimeFailure::PipeFailure { .. } | RuntimeFailure::SseEventTooLarge { .. }),
        ) = &*transport_ended.borrow()
        {
            log::debug!(
                "[runtime-http] pid={pid} transport ended before runtime retirement: {reason}"
            );
        }
        // Cleanup may request termination after pipe EOF; it cannot rewrite the observed cause.
        let retirement = {
            let owned = retiring.clone();
            tokio::task::spawn_blocking(move || owned.retire()).await
        };
        let _ = retiring.force_terminate();
        let status = child.wait().await;
        #[cfg(unix)]
        drop(lease);
        let retirement = retirement
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))
            .and_then(|result| result);
        let _ = tokio::time::timeout(Duration::from_secs(1), stderr_reader).await;
        let end = if let Err(reason) = retirement {
            reason
        } else {
            match status {
                Ok(status) => {
                    #[cfg(unix)]
                    let signal = {
                        use std::os::unix::process::ExitStatusExt;
                        status.signal()
                    };
                    #[cfg(not(unix))]
                    let signal = None;
                    RuntimeFailure::ProcessExited {
                        code: status.code(),
                        signal,
                        stderr: {
                            let text = String::from_utf8_lossy(&output.lock()).into_owned();
                            if credential.is_empty() {
                                text
                            } else {
                                text.replace(&credential, "[redacted]")
                            }
                        },
                        requested,
                    }
                }
                Err(error) => RuntimeFailure::PipeFailure {
                    stream: "process".into(),
                    reason: error.to_string(),
                },
            }
        };
        #[cfg(debug_assertions)]
        match &end {
            RuntimeFailure::ProcessExited { code, signal, requested, .. } =>
                log::debug!("[runtime-policy] phase=child_exit tab={process_tab} pid={pid} requested={requested} code={code:?} signal={signal:?}"),
            _ => log::debug!("[runtime-policy] phase=child_exit tab={process_tab} pid={pid} outcome=retirement_or_wait_failure"),
        }
        publish_exit(
            &dying,
            &ended,
            end,
            requested,
            http_transport,
            stop_deadline,
        )
        .await;
    });
    Ok(Process {
        binary_fingerprint,
        client,
        ended: exit,
        stop,
        subscriber_started: AtomicBool::new(false),
        subscriber_drained: watch::channel(None).0,
        boundary: Some(boundary),
        pid: Some(pid),
        session_baseline: parking_lot::Mutex::new(HashSet::new()),
        first_turn_started: AtomicBool::new(false),
        tracked_os_background: parking_lot::Mutex::new(Default::default()),
        last_turn_ended_at: parking_lot::Mutex::new(None),
        background_changed: Arc::new(tokio::sync::Notify::new()),
        background_operation: Default::default(),
        turn_members: parking_lot::Mutex::new(Vec::new()),
    })
}
fn effective_env(command: &std::process::Command) -> HashMap<String, String> {
    let mut env = std::env::vars_os()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.to_string_lossy().into_owned(),
            )
        })
        .collect::<HashMap<_, _>>();
    for (key, value) in command.get_envs() {
        let key = key.to_string_lossy().into_owned();
        match value {
            Some(value) => {
                env.insert(key, value.to_string_lossy().into_owned());
            }
            None => {
                if cfg!(windows) {
                    env.retain(|existing, _| !existing.eq_ignore_ascii_case(&key));
                } else {
                    env.remove(&key);
                }
            }
        }
    }
    env
}
fn append_stderr(output: &mut Vec<u8>, bytes: &[u8], credential: &[u8], pending: &mut Vec<u8>) {
    if credential.is_empty() {
        append_stderr_tail(output, bytes);
        return;
    }
    pending.extend_from_slice(bytes);
    let mut start = 0;
    while let Some(offset) = pending[start..]
        .windows(credential.len())
        .position(|window| window == credential)
    {
        let end = start + offset;
        append_stderr_tail(output, &pending[start..end]);
        append_stderr_tail(output, b"[redacted]");
        start = end + credential.len();
    }
    let overlap = (1..credential.len().min(pending.len() - start + 1))
        .rev()
        .find(|&length| pending[start..].ends_with(&credential[..length]))
        .unwrap_or(0);
    let end = pending.len() - overlap;
    append_stderr_tail(output, &pending[start..end]);
    pending.drain(..end);
}

fn append_stderr_tail(output: &mut Vec<u8>, bytes: &[u8]) {
    let bytes = &bytes[bytes.len().saturating_sub(8192)..];
    let retained = 8192 - bytes.len();
    output.drain(..output.len().saturating_sub(retained));
    output.extend_from_slice(bytes);
}

#[cfg(test)]
mod tests;

#[cfg(any(test, feature = "test-support"))]
pub mod test_ports;

fn signal_stop(stop: &watch::Sender<Option<bool>>, requested: bool) {
    stop.send_if_modified(|intent| {
        if intent.is_some() {
            return false;
        }
        *intent = Some(requested);
        true
    });
}
