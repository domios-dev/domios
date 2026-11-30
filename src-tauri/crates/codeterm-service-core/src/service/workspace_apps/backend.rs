use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use wait_timeout::ChildExt;

use super::types::{
    AppBackendRuntimeInfo, AppBackendSpec, AppBackendStatus, WorkspaceAppError,
    DEFAULT_BACKEND_STARTUP_TIMEOUT_MS, MAX_BACKEND_STARTUP_TIMEOUT_MS,
};
use super::validation::resolve_backend_cwd;

const MAX_LOG_LINES: usize = 200;
const MAX_LOG_BYTES: usize = 64 * 1024;
const MAX_LINE_BYTES: usize = 4096;
const MAX_STDERR_HEAD: usize = 4;
const MAX_STDERR_TAIL: usize = 12;
const STDERR_SUMMARY_TAIL_LINES: usize = 4;
const MAX_STDERR_SUMMARY_BYTES: usize = 768;
const MAX_PORT_BIND_ATTEMPTS: usize = 3;
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(150);
const PROBE_IO_TIMEOUT: Duration = Duration::from_millis(500);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_SUSPENDED: u32 = 0x0000_0004;

pub struct BackendLaunchContext<'a> {
    pub app_id: &'a str,
    pub slug: Option<&'a str>,
    pub app_dir: &'a Path,
    pub cwd: &'a Path,
}

#[derive(Default)]
struct LogRing {
    lines: VecDeque<String>,
    total_bytes: usize,
    stderr_count: usize,
    stderr_head: Vec<(usize, String)>,
    stderr_tail: VecDeque<(usize, String)>,
}

impl LogRing {
    fn push(&mut self, line: String, is_stderr: bool) {
        let bounded = truncate_utf8(&line, MAX_LINE_BYTES);
        if is_stderr {
            let trimmed = bounded.trim();
            if !trimmed.is_empty() {
                let seq = self.stderr_count;
                self.stderr_count = self.stderr_count.saturating_add(1);
                let entry = trimmed.to_string();
                if self.stderr_head.len() < MAX_STDERR_HEAD {
                    self.stderr_head.push((seq, entry.clone()));
                }
                if self.stderr_tail.len() >= MAX_STDERR_TAIL {
                    self.stderr_tail.pop_front();
                }
                self.stderr_tail.push_back((seq, entry));
            }
        }
        let formatted = if is_stderr {
            format!("[stderr] {bounded}")
        } else {
            bounded
        };
        self.total_bytes = self.total_bytes.saturating_add(formatted.len());
        self.lines.push_back(formatted);
        while self.lines.len() > MAX_LOG_LINES || self.total_bytes > MAX_LOG_BYTES {
            let Some(oldest) = self.lines.pop_front() else {
                self.total_bytes = 0;
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(oldest.len());
        }
    }

    fn tail(&self, count: usize) -> Vec<String> {
        if count == 0 || self.lines.is_empty() {
            return Vec::new();
        }
        let take = count.min(MAX_LOG_LINES).min(self.lines.len());
        let start = self.lines.len().saturating_sub(take);
        self.lines.iter().skip(start).cloned().collect()
    }

    fn stderr_summary(&self) -> Option<String> {
        if self.stderr_head.is_empty() && self.stderr_tail.is_empty() {
            return None;
        }
        let head_last_seq = self.stderr_head.last().map(|(seq, _)| *seq);
        let tail_slice: Vec<&(usize, String)> = self
            .stderr_tail
            .iter()
            .rev()
            .take(STDERR_SUMMARY_TAIL_LINES)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .filter(|(seq, _)| head_last_seq.is_none_or(|last| *seq > last))
            .collect();

        let mut parts: Vec<&str> = self
            .stderr_head
            .iter()
            .map(|(_, line)| line.as_str())
            .collect();
        if let (Some(last_head), Some((first_tail, _))) = (head_last_seq, tail_slice.first()) {
            if *first_tail > last_head + 1 {
                parts.push("...");
            }
        }
        parts.extend(tail_slice.iter().map(|(_, line)| line.as_str()));

        let joined = parts.join(" | ");
        let trimmed = joined.trim();
        (!trimmed.is_empty()).then(|| truncate_utf8(trimmed, MAX_STDERR_SUMMARY_BYTES))
    }

    fn has_port_bind_conflict(&self) -> bool {
        if self
            .stderr_summary()
            .as_deref()
            .is_some_and(is_port_bind_conflict)
        {
            return true;
        }
        self.lines.iter().any(|line| {
            line.strip_prefix("[stderr] ")
                .is_some_and(is_port_bind_conflict)
        })
    }
}

pub(crate) fn is_port_bind_conflict(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("eaddrinuse")
        || lower.contains("address already in use")
        || lower.contains("eacces")
        || lower.contains("cannot assign requested address")
        || lower.contains("only one usage of each socket address")
        || lower.contains("os error 10048")
        || lower.contains("os error 10013")
        || lower.contains("winerror 10048")
        || lower.contains("winerror 10013")
    {
        return true;
    }
    lower.contains("bind") && (lower.contains("failed") || lower.contains("listen"))
}

fn truncate_utf8(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &input[..end])
}

pub struct ManagedBackend {
    port: u16,
    mount: String,
    state: Mutex<AppBackendRuntimeInfo>,
    logs: Arc<Mutex<LogRing>>,
    child: Mutex<Option<Child>>,
    #[cfg(windows)]
    job: Mutex<Option<codeterm_util::windows_job::Job>>,
    #[cfg(unix)]
    pgid: i32,
}

impl ManagedBackend {
    pub fn start(
        spec: &AppBackendSpec,
        ctx: &BackendLaunchContext<'_>,
    ) -> Result<Arc<Self>, WorkspaceAppError> {
        let timeout_ms = spec
            .startup_timeout_ms
            .unwrap_or(DEFAULT_BACKEND_STARTUP_TIMEOUT_MS)
            .min(MAX_BACKEND_STARTUP_TIMEOUT_MS);

        for attempt in 1..=MAX_PORT_BIND_ATTEMPTS {
            let port = allocate_loopback_port()?;
            let (mut child, platform_handle) = spawn_backend_process(spec, ctx, port)?;

            let logs = Arc::new(Mutex::new(LogRing::default()));
            if let Some(stdout) = child.stdout.take() {
                let _ = spawn_log_reader(stdout, Arc::clone(&logs), false, ctx.app_id);
            }
            let stderr_handle = child
                .stderr
                .take()
                .and_then(|stderr| spawn_log_reader(stderr, Arc::clone(&logs), true, ctx.app_id));

            let ready = wait_until_ready(
                &mut child,
                port,
                spec.health_path.as_deref(),
                Duration::from_millis(timeout_ms),
            );

            let backend = Arc::new(Self {
                port,
                mount: spec.mount.clone(),
                state: Mutex::new(AppBackendRuntimeInfo {
                    status: AppBackendStatus::Starting,
                    port: None,
                    exit_code: None,
                    error: None,
                }),
                logs: Arc::clone(&logs),
                child: Mutex::new(Some(child)),
                #[cfg(windows)]
                job: Mutex::new(platform_handle),
                #[cfg(unix)]
                pgid: platform_handle,
            });

            match ready {
                Ok(()) => {
                    *backend.state.lock() = AppBackendRuntimeInfo {
                        status: AppBackendStatus::Running,
                        port: Some(port),
                        exit_code: None,
                        error: None,
                    };
                    return Ok(backend);
                }
                Err(failure) => {
                    backend.stop();
                    if let Some(handle) = stderr_handle {
                        let _ = handle.join();
                    }
                    if matches!(failure, ReadinessFailure::EarlyExit(_))
                        && attempt < MAX_PORT_BIND_ATTEMPTS
                        && logs.lock().has_port_bind_conflict()
                    {
                        log::debug!(
                            "[workspace-apps] backend '{}' port {port} bind conflict on attempt {attempt}/{MAX_PORT_BIND_ATTEMPTS}; retrying with a fresh loopback port",
                            ctx.app_id
                        );
                        continue;
                    }
                    let message = match failure {
                        ReadinessFailure::EarlyExit(code) => format_early_exit(code, &logs),
                        ReadinessFailure::TimedOut => format_timeout_error(
                            port,
                            spec.health_path.as_deref(),
                            Duration::from_millis(timeout_ms),
                            &logs,
                        ),
                    };
                    *backend.state.lock() = AppBackendRuntimeInfo {
                        status: AppBackendStatus::Failed,
                        port: None,
                        exit_code: match failure {
                            ReadinessFailure::EarlyExit(code) => code,
                            ReadinessFailure::TimedOut => None,
                        },
                        error: Some(message.clone()),
                    };
                    return Err(WorkspaceAppError::BackendStartFailed(message));
                }
            }
        }

        unreachable!("MAX_PORT_BIND_ATTEMPTS is at least 1")
    }

    pub fn mount(&self) -> &str {
        &self.mount
    }

    pub fn runtime_info(&self) -> AppBackendRuntimeInfo {
        self.poll_exit();
        self.state.lock().clone()
    }

    pub fn active_port(&self) -> Option<u16> {
        let info = self.runtime_info();
        (info.status == AppBackendStatus::Running).then_some(self.port)
    }

    pub fn tail_logs(&self, count: usize) -> Vec<String> {
        self.logs.lock().tail(count)
    }

    fn poll_exit(&self) {
        let exited = {
            let mut guard = self.child.lock();
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        guard.take();
                        Some(status.code())
                    }
                    Ok(None) | Err(_) => None,
                },
                None => None,
            }
        };
        if let Some(exit_code) = exited {
            let error = self
                .logs
                .lock()
                .stderr_summary()
                .or_else(|| match exit_code {
                    Some(code) => Some(format!("Backend exited with code {code}")),
                    None => Some("Backend process exited".to_string()),
                });
            let mut state = self.state.lock();
            if state.status == AppBackendStatus::Running
                || state.status == AppBackendStatus::Starting
            {
                state.status = AppBackendStatus::Exited;
                state.port = None;
                state.exit_code = exit_code;
                state.error = error;
            }
        }
    }

    pub fn stop(&self) {
        let child = self.child.lock().take();
        #[cfg(windows)]
        let job = self.job.lock().take();

        #[cfg(windows)]
        stop_windows(child, job);

        #[cfg(unix)]
        stop_unix(child, self.pgid);

        let mut state = self.state.lock();
        if state.status == AppBackendStatus::Running || state.status == AppBackendStatus::Starting {
            state.status = AppBackendStatus::Exited;
            state.port = None;
        }
    }
}

impl Drop for ManagedBackend {
    fn drop(&mut self) {
        self.stop();
    }
}

fn allocate_loopback_port() -> Result<u16, WorkspaceAppError> {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).map_err(|e| {
        WorkspaceAppError::BackendStartFailed(format!("allocate loopback port for backend: {e}"))
    })?;
    let port = listener
        .local_addr()
        .map_err(|e| {
            WorkspaceAppError::BackendStartFailed(format!("read allocated backend port: {e}"))
        })?
        .port();
    Ok(port)
}

fn resolve_command_path(command: &str, cwd: &Path) -> PathBuf {
    let path = Path::new(command);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    if command.contains(['/', '\\']) {
        let candidate = cwd.join(path);
        if candidate.exists() {
            return candidate;
        }
        return path.to_path_buf();
    }
    which::which(command).unwrap_or_else(|_| path.to_path_buf())
}

fn build_backend_command(
    spec: &AppBackendSpec,
    ctx: &BackendLaunchContext<'_>,
    port: u16,
) -> Command {
    let program = resolve_command_path(&spec.command, ctx.cwd);
    let mut cmd = Command::new(program);
    cmd.args(&spec.args)
        .current_dir(ctx.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    let clean_dir = codeterm_paths::strip_verbatim_prefix(&ctx.app_dir.to_string_lossy());
    cmd.env("PORT", port.to_string())
        .env("DOMIOS_APP_PORT", port.to_string())
        .env("DOMIOS_APP_HOST", "127.0.0.1")
        .env("DOMIOS_APP_ID", ctx.app_id)
        .env("DOMIOS_APP_DIR", clean_dir);
    if let Some(slug) = ctx.slug {
        cmd.env("DOMIOS_APP_SLUG", slug);
    }
    cmd
}

#[cfg(windows)]
fn spawn_backend_process(
    spec: &AppBackendSpec,
    ctx: &BackendLaunchContext<'_>,
    port: u16,
) -> Result<(Child, Option<codeterm_util::windows_job::Job>), WorkspaceAppError> {
    use std::os::windows::process::CommandExt;

    let mut cmd = build_backend_command(spec, ctx, port);
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    let mut child = cmd.spawn().map_err(|e| {
        WorkspaceAppError::BackendStartFailed(format!(
            "Failed to spawn backend '{}': {e}",
            spec.command
        ))
    })?;

    match codeterm_util::windows_job::Job::attach_std(&child) {
        Ok(job) => Ok((child, Some(job))),
        Err(job_err) => {
            log::warn!(
                "[workspace-apps] Job Object attach failed for '{}' ({job_err}); falling back to taskkill teardown",
                ctx.app_id
            );
            let _ = child.kill();
            let _ = child.wait();

            let mut fallback = build_backend_command(spec, ctx, port);
            fallback.creation_flags(CREATE_NO_WINDOW);
            let fallback_child = fallback.spawn().map_err(|e| {
                WorkspaceAppError::BackendStartFailed(format!(
                    "Failed to spawn backend '{}': {e}",
                    spec.command
                ))
            })?;
            Ok((fallback_child, None))
        }
    }
}

#[cfg(unix)]
fn spawn_backend_process(
    spec: &AppBackendSpec,
    ctx: &BackendLaunchContext<'_>,
    port: u16,
) -> Result<(Child, i32), WorkspaceAppError> {
    use std::os::unix::process::CommandExt;

    let mut cmd = build_backend_command(spec, ctx, port);
    // Isolate into its own process group so stop() tears down the full subtree cleanly.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            #[cfg(target_os = "linux")]
            {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            }
            Ok(())
        });
    }
    let child = cmd.spawn().map_err(|e| {
        WorkspaceAppError::BackendStartFailed(format!(
            "Failed to spawn backend '{}': {e}",
            spec.command
        ))
    })?;
    let pgid = i32::try_from(child.id()).unwrap_or(0);
    Ok((child, pgid))
}

#[cfg(windows)]
fn stop_windows(mut child: Option<Child>, job: Option<codeterm_util::windows_job::Job>) {
    use std::os::windows::process::CommandExt;

    if let Some(job) = job {
        if job.terminate_and_wait(Duration::from_millis(1500)).is_err() {
            job.terminate();
        }
        if let Some(mut c) = child.take() {
            let _ = c.wait_timeout(Duration::from_millis(500));
            let _ = c.kill();
            let _ = c.wait();
        }
        drop(job);
        return;
    }

    if let Some(mut c) = child.take() {
        let pid = c.id();
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        let _ = c.kill();
        let _ = c.wait();
    }
}

#[cfg(unix)]
fn stop_unix(child: Option<Child>, pgid: i32) {
    let Some(mut child) = child else {
        return;
    };
    if pgid > 0 {
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
    }
    match child.wait_timeout(Duration::from_millis(500)) {
        Ok(Some(_)) => return,
        Ok(None) | Err(_) => {}
    }
    if pgid > 0 {
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn spawn_log_reader<R: Read + Send + 'static>(
    reader: R,
    logs: Arc<Mutex<LogRing>>,
    is_stderr: bool,
    app_id: &str,
) -> Option<std::thread::JoinHandle<()>> {
    let stream_name = if is_stderr { "stderr" } else { "stdout" };
    let thread_name = format!("app-backend-{stream_name}-{app_id}");
    std::thread::Builder::new()
        .name(thread_name)
        .spawn(move || {
            let mut buf_reader = BufReader::new(reader);
            let mut raw = Vec::new();
            loop {
                raw.clear();
                match buf_reader.read_until(b'\n', &mut raw) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        while matches!(raw.last(), Some(b'\n' | b'\r')) {
                            raw.pop();
                        }
                        let text = String::from_utf8_lossy(&raw).into_owned();
                        logs.lock().push(text, is_stderr);
                    }
                }
            }
        })
        .ok()
}

enum ReadinessFailure {
    EarlyExit(Option<i32>),
    TimedOut,
}

fn wait_until_ready(
    child: &mut Child,
    port: u16,
    health_path: Option<&str>,
    timeout: Duration,
) -> Result<(), ReadinessFailure> {
    let deadline = Instant::now() + timeout;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut backoff_ms: u64 = 25;

    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(ReadinessFailure::EarlyExit(status.code()));
        }

        if probe_ready(addr, health_path) {
            return Ok(());
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(ReadinessFailure::TimedOut);
        }

        let wait_for = Duration::from_millis(backoff_ms).min(remaining);
        match child.wait_timeout(wait_for) {
            Ok(Some(status)) => return Err(ReadinessFailure::EarlyExit(status.code())),
            Ok(None) | Err(_) => {}
        }
        backoff_ms = match backoff_ms {
            25 => 50,
            _ => 100,
        };
    }
}

fn probe_ready(addr: SocketAddr, health_path: Option<&str>) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, PROBE_CONNECT_TIMEOUT) else {
        return false;
    };
    let Some(path) = health_path else {
        return true;
    };
    let _ = stream.set_read_timeout(Some(PROBE_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(PROBE_IO_TIMEOUT));
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        addr.port()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    if n == 0 {
        return false;
    }
    is_http_2xx_or_3xx(&buf[..n])
}

pub(crate) fn is_http_2xx_or_3xx(head: &[u8]) -> bool {
    let line = head
        .split(|&b| b == b'\r' || b == b'\n')
        .next()
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
        .unwrap_or("");
    let Some(rest) = line
        .strip_prefix("HTTP/1.1 ")
        .or_else(|| line.strip_prefix("HTTP/1.0 "))
    else {
        return false;
    };
    let code_str = rest.split_ascii_whitespace().next().unwrap_or("");
    matches!(code_str.parse::<u16>(), Ok(200..=399))
}

fn format_early_exit(exit_code: Option<i32>, logs: &Arc<Mutex<LogRing>>) -> String {
    let code_part = match exit_code {
        Some(code) => format!("exited early with code {code}"),
        None => "exited early before becoming ready".to_string(),
    };
    match logs.lock().stderr_summary() {
        Some(tail) => format!("Managed backend {code_part}: {tail}"),
        None => format!("Managed backend {code_part}"),
    }
}

pub fn start_backend_for_app(
    spec: &AppBackendSpec,
    app_id: &str,
    slug: Option<&str>,
    app_dir: Option<&Path>,
    fallback_base: Option<&Path>,
) -> Result<(Arc<ManagedBackend>, PathBuf), WorkspaceAppError> {
    let cwd = resolve_backend_cwd(spec.cwd.as_deref(), app_dir, fallback_base)?;
    let effective_app_dir = app_dir
        .and_then(|p| p.canonicalize().ok())
        .unwrap_or_else(|| cwd.clone());
    let ctx = BackendLaunchContext {
        app_id,
        slug,
        app_dir: &effective_app_dir,
        cwd: &cwd,
    };
    let backend = ManagedBackend::start(spec, &ctx)?;
    Ok((backend, effective_app_dir))
}

fn format_timeout_error(
    port: u16,
    health_path: Option<&str>,
    timeout: Duration,
    logs: &Arc<Mutex<LogRing>>,
) -> String {
    let target = match health_path {
        Some(path) => format!("http://127.0.0.1:{port}{path}"),
        None => format!("127.0.0.1:{port}"),
    };
    let secs = timeout.as_secs_f32();
    match logs.lock().stderr_summary() {
        Some(tail) => {
            format!("Managed backend did not become ready at {target} within {secs:.1}s: {tail}")
        }
        None => format!("Managed backend did not become ready at {target} within {secs:.1}s"),
    }
}

#[cfg(test)]
mod tests;
