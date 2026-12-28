pub use portable_pty::cmdbuilder::WindowsJobPolicy;
use portable_pty::{native_pty_system, CommandBuilder, PtyPair, PtySize};
use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Instant;

use parking_lot::Mutex as PlMutex;

pub use super::child_exit::ChildExit;
pub use super::spawn_gate::PtySpawnGate;
pub use super::teardown::{ActivePtyReaper, PtyReaper, PtyTeardownSignal};
use super::write_queue::{GuardedInputGate, GuardedInputPermit, WriteQueue};

pub struct SpawnMark {
    pub when: Instant,
    pub shell: String,
}

fn spawn_times() -> &'static PlMutex<HashMap<String, SpawnMark>> {
    static SPAWN_TIMES: OnceLock<PlMutex<HashMap<String, SpawnMark>>> = OnceLock::new();
    SPAWN_TIMES.get_or_init(|| PlMutex::new(HashMap::new()))
}

fn next_session_generation() -> u64 {
    static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
    NEXT_GENERATION.fetch_add(1, Ordering::Relaxed)
}

pub fn record_spawn_time(pty_id: &str, shell: &str) {
    spawn_times().lock().insert(
        pty_id.to_string(),
        SpawnMark {
            when: Instant::now(),
            shell: shell.to_string(),
        },
    );
}

pub fn take_spawn_time(pty_id: &str) -> Option<SpawnMark> {
    spawn_times().lock().remove(pty_id)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PtyPriorityPolicy {
    pub agent_started: bool,
    pub lower_priority: bool,
}

impl PtyPriorityPolicy {
    pub const fn agent(lower_priority: bool) -> Self {
        Self {
            agent_started: true,
            lower_priority,
        }
    }

    pub const fn user() -> Self {
        Self {
            agent_started: false,
            lower_priority: false,
        }
    }
}

/// A PTY session — stores the pair, reader, writer, child.
pub struct PtySession {
    pub generation: u64,
    pub agent_started: bool,
    pub pair: StdMutex<Option<PtyPair>>,
    pub size: StdMutex<(u16, u16)>,
    pub reader: StdMutex<Option<Box<dyn Read + Send>>>,
    pub write_queue: WriteQueue,
    pub guarded_input: GuardedInputGate,
    pub child: StdMutex<Box<dyn portable_pty::Child + Send + Sync>>,
    /// Backend reader channel (bounded). When Some, a backend reader is active and sending bytes here.
    /// read_pty reads from this instead of the raw PTY reader to avoid competing reads.
    /// Bounded to prevent memory leaks when frontend isn't consuming (hidden tabs).
    pub backend_reader_tx: StdMutex<Option<tokio::sync::mpsc::Sender<Vec<u8>>>>,
    pub backend_output: super::backend_output::BackendOutput,
    pub backend_reader_active: AtomicBool,
    pub teardown: PtyTeardownSignal,
    /// Recorded once when the child process exits, with its exit code.
    pub child_exit: Arc<ChildExit>,
}

impl Drop for PtySession {
    fn drop(&mut self) {
        // Covers drops that bypass observe_exit, e.g. a panic unwinding through
        // an unprocessed reaper; closing inline can block (see teardown.rs).
        if let Ok(mut pair) = self.pair.lock() {
            if let Some(pair) = pair.take() {
                std::thread::spawn(move || drop(pair));
            }
        }
    }
}

impl PtySession {
    /// The child's exit code once it has exited and one was observable.
    pub fn child_exit_code(&self) -> Option<i32> {
        self.child_exit.code()
    }

    pub fn write_and_flush_guarded(
        &self,
        data: Vec<u8>,
        permit: GuardedInputPermit,
        timeout: std::time::Duration,
    ) -> Result<(), String> {
        self.write_queue
            .send_and_wait_guarded(data, permit, timeout)
    }

    pub fn write_and_flush_with_enqueued(
        &self,
        data: Vec<u8>,
        timeout: std::time::Duration,
        on_enqueued: impl FnOnce(),
    ) -> Result<(), String> {
        self.write_queue
            .send_frames_and_wait_with_enqueued(vec![data], timeout, on_enqueued)
    }

    pub fn write_and_flush_guarded_with_enqueued(
        &self,
        data: Vec<u8>,
        permit: GuardedInputPermit,
        timeout: std::time::Duration,
        on_enqueued: impl FnOnce(),
    ) -> Result<(), String> {
        self.write_queue.send_frames_and_wait_guarded_with_enqueued(
            vec![data],
            permit,
            timeout,
            on_enqueued,
        )
    }

    pub fn write_frames_and_flush_guarded(
        &self,
        frames: Vec<Vec<u8>>,
        permit: GuardedInputPermit,
        timeout: std::time::Duration,
    ) -> Result<(), String> {
        self.write_queue
            .send_frames_and_wait_guarded(frames, permit, timeout)
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<bool, String> {
        let mut size = self.size.lock().map_err(|e| e.to_string())?;
        if *size == (cols, rows) {
            return Ok(false);
        }
        let pair = self.pair.lock().map_err(|e| e.to_string())?;
        let pair = pair
            .as_ref()
            .ok_or_else(|| "PTY already closed".to_string())?;
        pair.master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Resize failed: {}", e))?;
        *size = (cols, rows);
        Ok(true)
    }

    pub fn mark_backend_reader_started(&self) {
        self.backend_reader_active.store(true, Ordering::Release);
        self.teardown.mark_reader_started();
    }

    pub fn mark_backend_reader_finished(&self) {
        self.backend_reader_active.store(false, Ordering::Release);
        self.teardown.mark_reader_finished();
    }

    pub fn apply_below_normal_priority(&self, lower: bool) {
        #[cfg(windows)]
        let pids = self
            .child
            .lock()
            .ok()
            .and_then(|child| child.job_process_ids().ok())
            .unwrap_or_default();
        #[cfg(not(windows))]
        let pids: Vec<u32> = self
            .child
            .lock()
            .ok()
            .and_then(|child| child.process_id())
            .into_iter()
            .collect();
        for pid in pids {
            codeterm_util::process_util::apply_process_priority(pid, lower);
        }
    }
}

pub use super::output_buffer::{OutputBuffer, OutputRead};

#[cfg(test)]
mod output_buffer_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Instant;

    #[test]
    fn read_since_survives_ring_rotation() {
        let mut ob = OutputBuffer::new(8);
        ob.append("p", b"AAAA");
        ob.append("p", b"BBBB");
        ob.append("p", b"CCCC");
        // ring is 8 bytes — only "BBBBCCCC" remain, total_written = 12.
        assert_eq!(ob.total_written("p"), 12);
        let (chunk, new_total) = ob.read_since("p", 4);
        assert_eq!(new_total, 12);
        assert_eq!(chunk, b"BBBBCCCC");

        ob.append("p", b"DDDD");
        let (chunk2, new_total2) = ob.read_since("p", new_total);
        assert_eq!(new_total2, 16);
        assert_eq!(chunk2, b"DDDD");
    }

    #[test]
    fn read_since_clamps_offset_past_drained_window() {
        // Tight caps on both ring and full so we can exercise the clamp.
        let mut ob = OutputBuffer::new_with_caps(4, 4);
        ob.append("p", b"01234567");
        let (chunk, total) = ob.read_since("p", 0);
        assert_eq!(total, 8);
        assert_eq!(chunk, b"4567");
    }

    #[test]
    fn read_since_at_total_returns_empty() {
        let mut ob = OutputBuffer::new(64);
        ob.append("p", b"hello");
        let (chunk, total) = ob.read_since("p", 5);
        assert_eq!(total, 5);
        assert!(chunk.is_empty());
    }

    #[test]
    fn output_buffer_seed_precedes_live_output_with_consistent_offsets() {
        let mut buffer = OutputBuffer::new(64);
        buffer.prepend("p", b"restored history\n");
        let history_end = buffer.total_written("p");
        buffer.append("p", b"fresh banner\n");

        assert_eq!(
            buffer.copy("p").as_deref(),
            Some(&b"restored history\nfresh banner\n"[..])
        );
        assert_eq!(buffer.total_written("p"), history_end + 13);
        assert_eq!(
            buffer.read_since("p", 0),
            (
                b"restored history\nfresh banner\n".to_vec(),
                history_end + 13
            )
        );
        assert_eq!(
            buffer.read_since("p", history_end),
            (b"fresh banner\n".to_vec(), history_end + 13)
        );
    }

    #[test]
    fn output_buffer_seed_keeps_only_the_tail_and_adjusts_offsets() {
        let mut buffer = OutputBuffer::new_with_caps(6, 8);
        buffer.prepend("p", b"old history");
        buffer.append("p", b"fresh");

        assert_eq!(buffer.copy("p").as_deref(), Some(&b"yfresh"[..]));
        assert_eq!(buffer.copy_full("p").as_deref(), Some(&b"oryfresh"[..]));
        assert_eq!(buffer.total_written("p"), 16);
        assert_eq!(buffer.read_since("p", 11).0, b"fresh");
    }

    #[test]
    fn teardown_completion_wakes_on_child_and_reader_events() {
        let signal = Arc::new(PtyTeardownSignal::default());
        signal.mark_reader_started();
        let waiter = signal.clone();
        let (tx, rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            tx.send(waiter.wait_for_completion(Instant::now() + std::time::Duration::from_secs(1)))
                .unwrap();
        });

        signal.mark_child_exited();
        signal.mark_reader_finished();

        assert!(rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap()
            .is_ok());
        handle.join().unwrap();
    }

    #[test]
    fn teardown_completion_emit_before_wait_begin_succeeds() {
        let signal = Arc::new(PtyTeardownSignal::default());
        let emitted = signal.clone();
        let (emitted_tx, emitted_rx) = mpsc::channel();
        let emitter = std::thread::spawn(move || {
            emitted.mark_reader_started();
            emitted.mark_child_exited();
            emitted.mark_reader_finished();
            emitted_tx.send(()).unwrap();
        });

        emitted_rx.recv().unwrap();
        assert!(signal.wait_for_completion(Instant::now()).is_ok());
        emitter.join().unwrap();
    }

    #[test]
    fn teardown_failure_emit_before_wait_begin_fails() {
        let signal = Arc::new(PtyTeardownSignal::default());
        let emitted = signal.clone();
        let (emitted_tx, emitted_rx) = mpsc::channel();
        let emitter = std::thread::spawn(move || {
            emitted.mark_child_failed("reader failed".to_string());
            emitted_tx.send(()).unwrap();
        });

        emitted_rx.recv().unwrap();
        let error = signal
            .wait_for_completion(Instant::now())
            .expect_err("failure emitted before wait must remain a failure");
        assert!(error.contains("reader failed"), "{error}");
        emitter.join().unwrap();
    }

    #[test]
    fn teardown_deadline_is_a_failure() {
        let signal = PtyTeardownSignal::default();

        let error = signal
            .wait_for_completion(Instant::now())
            .expect_err("deadline must not report successful teardown");

        assert!(error.contains("deadline"), "{error}");
    }
}

/// A freshly opened PTY plus its child process, not yet registered in any manager.
/// Produced by `build_session` — the heavy, blocking step — so the manager lock
/// is not held while `openpty` / `CreateProcess` run.
pub struct BuiltSession {
    pub shell: String,
    pub session: Arc<PtySession>,
    _spawn_permit: super::spawn_gate::PtySpawnPermit,
}

/// Build a new PTY + child process without touching any manager state.
/// Safe to call from `spawn_blocking` — does blocking I/O (ConPTY + CreateProcess on Windows).
/// Env vars removed from every interactive tab PTY (see build_session for why).
pub const STRIPPED_PTY_ENV: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "AI_AGENT",
    "NO_COLOR",
    "CI",
    "CONTINUOUS_INTEGRATION",
];

pub const INHERITED_ORCHESTRATION_ENV: &[&str] = &[
    "CODETERM_API_TOKEN",
    "CODETERM_LAUNCH_FILE",
    "CODETERM_TAB_ID",
    "CODETERM_SESSION_ID",
    "CODETERM_SESSION_BINDING_NONCE",
    "CODETERM_SHELL_NONCE",
    "CODETERM_PAD_DIR",
    "CODETERM_TEAM_ID",
    "CODETERM_PLAN_ID",
    "CODETERM_TASK_ID",
    "CODETERM_ATTEMPT_ID",
    "CODETERM_LANE_BASE",
    "CODETERM_ROLE",
    "CODETERM_PARENT_TAB_ID",
    "CODETERM_WORKER_ID",
    "CODETERM_RUNTIME_AGENT",
];

/// The single rule for putting the CodeTerm CLI directory on a PATH: every
/// existing copy is dropped, then it is prepended once. Both owners of that
/// prepend — the PTY environment here and the post-profile launch line — apply
/// this rule, so a tab carries the directory exactly once end to end.
pub fn path_with_cli_dir_first(
    inherited: &std::ffi::OsStr,
    cli_dir: &std::path::Path,
) -> Option<std::ffi::OsString> {
    let paths = std::iter::once(cli_dir.to_path_buf())
        .chain(std::env::split_paths(inherited).filter(|path| path != cli_dir));
    std::env::join_paths(paths).ok()
}

/// Directory holding the CLI named by `CODETERM_CLI_PATH`, if that names one.
pub fn cli_dir_of(cli_path: &std::ffi::OsStr) -> Option<std::path::PathBuf> {
    std::path::Path::new(cli_path)
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .map(std::path::Path::to_path_buf)
}

fn apply_pty_env(cmd: &mut CommandBuilder, env_vars: &HashMap<String, String>) {
    for key in INHERITED_ORCHESTRATION_ENV {
        cmd.env_remove(key);
    }

    for (key, value) in env_vars {
        cmd.env(key, value);
    }

    let cli_path = cmd
        .get_env("CODETERM_CLI_PATH")
        .map(std::ffi::OsStr::to_owned);
    #[cfg(windows)]
    let cli_path = cli_path.map(|path| {
        std::ffi::OsString::from(
            codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy()).replace('\\', "/"),
        )
    });
    if let Some(path) = &cli_path {
        cmd.env("CODETERM_CLI_PATH", path);
    }
    if let Some(cli_dir) = cli_path.as_deref().and_then(cli_dir_of) {
        let inherited_path = cmd
            .get_env("PATH")
            .map(std::ffi::OsStr::to_owned)
            .unwrap_or_default();
        if let Some(path) = path_with_cli_dir_first(&inherited_path, &cli_dir) {
            cmd.env("PATH", path);
        }
    }

    for key in STRIPPED_PTY_ENV {
        cmd.env_remove(key);
    }

    for (key, value) in super::child_env::child_env_changes(cmd.iter_full_env_as_str()) {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        }
    }
}

pub fn shell_job_policy(
    team_member: bool,
    agent: bool,
    purpose: crate::multiplexer::types::ShellPurpose,
) -> WindowsJobPolicy {
    use crate::multiplexer::types::ShellPurpose;
    if team_member
        && !agent
        && matches!(
            purpose,
            ShellPurpose::Dev | ShellPurpose::Build | ShellPurpose::Qa
        )
    {
        WindowsJobPolicy::AllowExplicitServerBreakaway
    } else {
        WindowsJobPolicy::Contained
    }
}

pub fn build_session(
    spawn_gate: PtySpawnGate,
    command: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
) -> Result<BuiltSession, String> {
    build_session_with_profile(spawn_gate, command, cwd, cols, rows, env_vars, None)
}

pub fn build_session_with_profile(
    spawn_gate: PtySpawnGate,
    command: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
    profile: Option<&super::shell_profiles::ShellProfile>,
) -> Result<BuiltSession, String> {
    build_session_with_profile_and_priority(
        spawn_gate,
        command,
        cwd,
        cols,
        rows,
        env_vars,
        profile,
        PtyPriorityPolicy::user(),
    )
}

pub fn build_session_with_profile_and_priority(
    spawn_gate: PtySpawnGate,
    command: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
    profile: Option<&super::shell_profiles::ShellProfile>,
    priority: PtyPriorityPolicy,
) -> Result<BuiltSession, String> {
    build_session_for_launch(
        spawn_gate,
        command,
        cwd,
        cols,
        rows,
        env_vars,
        profile,
        None,
        WindowsJobPolicy::Contained,
        priority,
    )
}

pub fn build_shell_session_with_policy(
    spawn_gate: PtySpawnGate,
    command: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
    profile: Option<&super::shell_profiles::ShellProfile>,
    job_policy: WindowsJobPolicy,
) -> Result<BuiltSession, String> {
    build_session_for_launch(
        spawn_gate,
        command,
        cwd,
        cols,
        rows,
        env_vars,
        profile,
        None,
        job_policy,
        PtyPriorityPolicy::user(),
    )
}

pub fn build_direct_session(
    spawn_gate: PtySpawnGate,
    launch: super::shell_profiles::ShellLaunch,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
    env_unset: &[String],
) -> Result<BuiltSession, String> {
    build_direct_session_with_priority(
        spawn_gate,
        launch,
        cols,
        rows,
        env_vars,
        env_unset,
        PtyPriorityPolicy::user(),
    )
}

pub fn build_direct_session_with_priority(
    spawn_gate: PtySpawnGate,
    launch: super::shell_profiles::ShellLaunch,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
    env_unset: &[String],
    priority: PtyPriorityPolicy,
) -> Result<BuiltSession, String> {
    build_session_for_launch(
        spawn_gate,
        None,
        None,
        cols,
        rows,
        env_vars,
        None,
        Some((launch, env_unset)),
        WindowsJobPolicy::Contained,
        priority,
    )
}

fn build_session_for_launch(
    spawn_gate: PtySpawnGate,
    command: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    env_vars: HashMap<String, String>,
    profile: Option<&super::shell_profiles::ShellProfile>,
    direct: Option<(super::shell_profiles::ShellLaunch, &[String])>,
    job_policy: WindowsJobPolicy,
    priority: PtyPriorityPolicy,
) -> Result<BuiltSession, String> {
    let is_direct = direct.is_some();
    let started = std::time::Instant::now();
    let (direct_launch, env_unset) =
        direct.map_or((None, &[][..]), |(launch, unset)| (Some(launch), unset));
    let launch = profile
        .filter(|_| command.is_none())
        .map(|p| p.launch(cwd.as_deref()))
        .transpose()?
        .or(direct_launch);
    let spawn_permit = spawn_gate.acquire()?;
    let preparation_us = started.elapsed().as_micros();
    let pty_system = native_pty_system();
    let size = PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    };

    let open_started = std::time::Instant::now();
    let pair = pty_system
        .openpty(size)
        .map_err(|e| format!("Failed to open PTY: {}", e))?;
    let open_us = open_started.elapsed().as_micros();
    let env_started = std::time::Instant::now();

    let writer = pair
        .master
        .take_cancellable_writer()
        .map_err(|e| e.to_string())?;
    let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;

    let (shell, mut cmd) = if let Some(launch) = &launch {
        let mut cmd = CommandBuilder::new(&launch.executable);
        cmd.args(&launch.args);
        (launch.executable.clone(), cmd)
    } else {
        match &command {
            Some(c) => (c.clone(), CommandBuilder::new(c)),
            None => {
                let s = detect_default_shell();
                #[cfg(target_os = "windows")]
                {
                    (s.clone(), CommandBuilder::new(&s))
                }
                #[cfg(not(target_os = "windows"))]
                {
                    (s, CommandBuilder::new_default_prog())
                }
            }
        }
    };

    cmd.set_windows_job_policy(job_policy);
    cmd.set_lower_priority(priority.agent_started && priority.lower_priority);
    let launch_cwd = launch.as_ref().map(|l| l.cwd.clone()).unwrap_or(cwd);

    cmd.env("CODETERM", "1");
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("CLICOLOR", "1");
    cmd.env("TERM_PROGRAM", "CodeTerm");
    cmd.env("TERM_PROGRAM_VERSION", codeterm_build_info::version());

    #[cfg(not(target_os = "windows"))]
    {
        if std::env::var("LANG").map_or(true, |v| v.is_empty()) {
            cmd.env("LANG", "en_US.UTF-8");
        }
        cmd.env("LC_CTYPE", "UTF-8");
    }

    // portable-pty resolves the default program from $SHELL before consulting the
    // account database; pin the shell we resolved so a stale inherited value loses.
    #[cfg(not(target_os = "windows"))]
    if command.is_none() && !is_direct {
        cmd.env("SHELL", &shell);
    }

    if !is_direct {
        super::shell_integration::apply_agent_startup(
            &mut cmd,
            &shell,
            env_vars
                .get(super::shell_integration::AGENT_SHELL_ENV)
                .is_some_and(|value| value == "1"),
        );
        if let Some(profile) = profile.filter(|_| command.is_none()) {
            super::shell_profiles::apply_profile(
                &mut cmd,
                profile,
                env_vars.get("CODETERM_SHELL_NONCE").map(String::as_str),
            )?;
        } else {
            super::shell_integration::apply_env(&mut cmd, &shell);
        }
    }

    // Env vars stripped from every interactive tab PTY. CLAUDECODE / CLAUDE_CODE_*:
    apply_pty_env(&mut cmd, &env_vars);
    apply_launch_overrides(&mut cmd, launch_cwd.as_deref(), env_unset);

    #[cfg(windows)]
    if let Some(launcher) = WINDOWS_PTY_CHILD_LAUNCHER.get() {
        wrap_windows_pty_child(&mut cmd, launcher.as_os_str().to_owned());
    }

    let env_us = env_started.elapsed().as_micros();
    let spawn_started = std::time::Instant::now();
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to spawn '{}': {}", shell, e))?;
    let spawn_us = spawn_started.elapsed().as_micros();
    let observer_started = std::time::Instant::now();

    let write_queue = WriteQueue::new_cancellable(writer);
    let session = Arc::new(PtySession {
        generation: next_session_generation(),
        agent_started: priority.agent_started,
        pair: StdMutex::new(Some(pair)),
        size: StdMutex::new((cols, rows)),
        reader: StdMutex::new(Some(reader)),
        write_queue,
        guarded_input: GuardedInputGate::default(),
        child: StdMutex::new(child),
        backend_reader_tx: StdMutex::new(None),
        backend_output: super::backend_output::BackendOutput::default(),
        backend_reader_active: AtomicBool::new(false),
        teardown: PtyTeardownSignal::default(),
        child_exit: Arc::default(),
    });
    if let Ok(child) = session.child.lock() {
        let label = format!("pid={:?}", child.process_id());
        super::child_exit::watch(
            &**child,
            Arc::downgrade(&session),
            session.child_exit.clone(),
            label,
        );
    } else {
        session.child_exit.mark_unobservable();
    }

    log::debug!("[pty.build] direct={} preparation_us={} openpty_us={} environment_us={} spawn_us={} observer_us={} total_us={}", is_direct, preparation_us, open_us, env_us, spawn_us, observer_started.elapsed().as_micros(), started.elapsed().as_micros());
    Ok(BuiltSession {
        shell,
        session,
        _spawn_permit: spawn_permit,
    })
}

fn apply_launch_overrides(cmd: &mut CommandBuilder, cwd: Option<&str>, env_unset: &[String]) {
    if let Some(cwd) = cwd {
        cmd.cwd(cwd);
    }
    for key in env_unset {
        cmd.env_remove(key);
    }
    #[cfg(unix)]
    super::shell_integration::bind_bash_cli(cmd);
}

/// Manages PTY sessions. Sessions are stored behind Arc for shared access.
pub struct PtyManager {
    sessions: HashMap<String, Arc<PtySession>>,
    spawn_gate: PtySpawnGate,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            spawn_gate: PtySpawnGate::default(),
        }
    }

    pub fn spawn_gate(&self) -> PtySpawnGate {
        self.spawn_gate.clone()
    }

    /// Insert a pre-built session into the manager. Holds the manager lock only
    /// long enough to insert into the HashMap — the heavy `openpty` +
    /// `CreateProcess` work has already happened in `build_session`.
    pub fn register_session(
        &mut self,
        custom_id: Option<String>,
        built: BuiltSession,
    ) -> (String, Arc<PtySession>) {
        let BuiltSession {
            shell,
            session,
            _spawn_permit,
        } = built;
        let pty_id = custom_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let child_pid = session
            .child
            .lock()
            .ok()
            .and_then(|child| child.process_id());
        log::info!(
            "Spawned PTY {} with shell '{}' child_pid={:?}",
            pty_id,
            shell,
            child_pid
        );
        record_spawn_time(&pty_id, &shell);
        self.sessions.insert(pty_id.clone(), session.clone());
        (pty_id, session)
    }

    pub fn get_session(&self, pty_id: &str) -> Option<Arc<PtySession>> {
        self.sessions.get(pty_id).cloned()
    }

    pub fn agent_sessions(&self) -> Vec<Arc<PtySession>> {
        self.sessions
            .values()
            .filter(|session| session.agent_started)
            .cloned()
            .collect()
    }

    pub fn session_generation_matches(&self, pty_id: &str, generation: u64) -> bool {
        self.sessions
            .get(pty_id)
            .is_some_and(|session| session.generation == generation)
    }

    /// Write to PTY via the serialized write queue.
    pub fn write(&self, pty_id: &str, data: &[u8]) -> Result<(), String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {}", pty_id))?;
        crate::pty::capture::CaptureRegistry::global().tap_input(pty_id, "pty.write", data);
        session.write_queue.send(data.to_vec())
    }

    pub fn write_and_flush(
        &self,
        pty_id: &str,
        data: &[u8],
        timeout: std::time::Duration,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {pty_id}"))?;
        crate::pty::capture::CaptureRegistry::global().tap_input(pty_id, "pty.write", data);
        session.write_queue.send_and_wait(data.to_vec(), timeout)
    }

    pub fn write_frames_and_flush(
        &self,
        pty_id: &str,
        frames: Vec<Vec<u8>>,
        timeout: std::time::Duration,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {pty_id}"))?;
        for frame in &frames {
            crate::pty::capture::CaptureRegistry::global().tap_input(pty_id, "pty.write", frame);
        }
        session.write_queue.send_frames_and_wait(frames, timeout)
    }

    pub fn rearm_guarded_input(&self, pty_id: &str) -> Result<(), String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {pty_id}"))?;
        session.guarded_input.rearm();
        Ok(())
    }

    pub fn guarded_input_gate(&self, pty_id: &str) -> Option<GuardedInputGate> {
        self.sessions
            .get(pty_id)
            .map(|session| session.guarded_input.clone())
    }

    pub fn issue_guarded_input_permit(&self, pty_id: &str) -> Result<GuardedInputPermit, String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {pty_id}"))?;
        session
            .guarded_input
            .issue()
            .ok_or_else(|| "agent_unavailable: agent input is not accepting".to_string())
    }

    pub fn write_and_flush_guarded(
        &self,
        pty_id: &str,
        data: &[u8],
        permit: GuardedInputPermit,
        timeout: std::time::Duration,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {pty_id}"))?;
        session
            .write_and_flush_guarded(data.to_vec(), permit, timeout)
            .map(|()| {
                crate::pty::capture::CaptureRegistry::global().tap_input(pty_id, "pty.write", data);
            })
    }

    /// Resize PTY
    pub fn resize(&mut self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let session = self
            .sessions
            .get(pty_id)
            .ok_or_else(|| format!("PTY not found: {}", pty_id))?;
        let _ = session.resize(cols, rows)?;
        Ok(())
    }

    /// Current (cols, rows) of a PTY, as last applied by spawn or resize.
    pub fn size(&self, pty_id: &str) -> Option<(u16, u16)> {
        let session = self.sessions.get(pty_id)?;
        session.size.lock().ok().map(|s| *s)
    }

    /// Kill/remove PTY. Returns error if PTY not found (already killed).
    pub fn kill(&mut self, pty_id: &str) -> Result<(), String> {
        let reaper = self.begin_kill(pty_id)?;
        reaper.reap_in_background();
        Ok(())
    }

    pub fn begin_kill(&mut self, pty_id: &str) -> Result<PtyReaper, String> {
        self.begin_kill_with(pty_id, false)
    }

    pub fn begin_kill_tree(&mut self, pty_id: &str) -> Result<PtyReaper, String> {
        self.begin_kill_with(pty_id, true)
    }

    fn begin_kill_with(&mut self, pty_id: &str, entire_tree: bool) -> Result<PtyReaper, String> {
        let session = self
            .sessions
            .remove(pty_id)
            .ok_or_else(|| format!("PTY {pty_id} not found"))?;
        Ok(PtyReaper::new(pty_id.to_string(), session, entire_tree))
    }

    #[cfg(windows)]
    pub fn owning_pty(
        &self,
        process: std::os::windows::io::RawHandle,
    ) -> Result<Option<String>, String> {
        for (id, session) in &self.sessions {
            let child = session.child.lock().map_err(|error| error.to_string())?;
            if child
                .contains_process(process)
                .map_err(|error| error.to_string())?
            {
                return Ok(Some(id.clone()));
            }
        }
        Ok(None)
    }

    pub fn begin_shutdown(&mut self) -> Result<Vec<PtyReaper>, String> {
        self.spawn_gate.quiesce();
        let pty_ids = self.sessions.keys().cloned().collect::<Vec<_>>();
        pty_ids
            .into_iter()
            .map(|pty_id| self.begin_kill_with(&pty_id, true))
            .collect()
    }

    pub fn remove(&mut self, pty_id: &str) {
        self.sessions.remove(pty_id);
        log::info!("Removed PTY {}", pty_id);
    }

    /// Max buffered chunks in the backend→frontend channel.
    /// 1024 × 8KB max chunk = 8MB ceiling per PTY for hidden tabs.
    const BACKEND_CHANNEL_CAPACITY: usize = 1024;

    /// Set up the backend reader channel for a PTY.
    /// Returns the sender for the backend reader to use.
    /// After this call, read_pty will read from the channel instead of the raw PTY.
    pub fn setup_backend_channel(
        &self,
        pty_id: &str,
    ) -> Option<tokio::sync::mpsc::Sender<Vec<u8>>> {
        let session = self.sessions.get(pty_id)?;
        if let Some(existing) = session.backend_reader_tx.lock().unwrap().clone() {
            return Some(existing);
        }
        let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(Self::BACKEND_CHANNEL_CAPACITY);
        *session.backend_reader_tx.lock().unwrap() = Some(tx.clone());
        session.backend_output.install(rx);
        Some(tx)
    }

    pub fn has_backend_reader(&self, pty_id: &str) -> bool {
        self.sessions
            .get(pty_id)
            .and_then(|session| session.backend_reader_tx.lock().unwrap().clone())
            .is_some()
    }
}

fn detect_default_shell() -> String {
    super::login_shell::resolve_login_shell()
}

/// ESRCH means the tree is already gone, which is what teardown asked for.
#[cfg(unix)]
pub(super) fn kill_failure_blocks_teardown(error: &std::io::Error) -> bool {
    error.raw_os_error() != Some(libc::ESRCH)
}

#[cfg(not(unix))]
pub(super) fn kill_failure_blocks_teardown(_error: &std::io::Error) -> bool {
    true
}

#[cfg(test)]
mod tests;

#[cfg(all(test, unix))]
#[path = "manager/bash_cli_tests.rs"]
mod bash_cli_tests;

#[cfg(windows)]
fn wrap_windows_pty_child(cmd: &mut CommandBuilder, launcher: std::ffi::OsString) {
    let args = cmd.get_argv_mut();
    args.splice(0..0, [launcher, "pty-child".into()]);
}

#[cfg(windows)]
static WINDOWS_PTY_CHILD_LAUNCHER: std::sync::OnceLock<std::path::PathBuf> =
    std::sync::OnceLock::new();

#[cfg(windows)]
pub fn configure_windows_pty_child_launcher(launcher: std::path::PathBuf) -> Result<(), String> {
    WINDOWS_PTY_CHILD_LAUNCHER
        .set(launcher)
        .map_err(|_| "Windows PTY child launcher already configured".into())
}
