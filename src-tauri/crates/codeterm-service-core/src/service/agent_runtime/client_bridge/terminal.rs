#[cfg(windows)]
pub(super) mod windows;

use super::fs::MAX_BYTES;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    process::Stdio,
    sync::Arc,
};
use tokio::{io::AsyncReadExt, sync::watch};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Command {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Vec<Env>,
    #[serde(default)]
    pub output_byte_limit: Option<usize>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Env {
    pub name: String,
    pub value: String,
}

pub(super) fn environment(
    base: HashMap<String, String>,
    changes: &[Env],
    exclusions: &[String],
) -> Result<BTreeMap<String, String>, String> {
    let launch = base
        .iter()
        .filter(|(key, _)| {
            codeterm_util::tab_launch::MARKERS.contains(&key.as_str())
                || [
                    "CODETERM_API_URL",
                    "CODETERM_API_PORT",
                    "CODETERM_SOCKET_PATH",
                    "CODETERM_CLI_PATH",
                ]
                .contains(&key.as_str())
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<BTreeMap<_, _>>();
    let inherit = |key: &str| {
        [
            "PATH",
            "LANG",
            "LC_ALL",
            "LC_CTYPE",
            "TERM",
            "TMPDIR",
            "TMP",
            "TEMP",
            "SYSTEMROOT",
            "WINDIR",
            "PATHEXT",
        ]
        .contains(&key.to_ascii_uppercase().as_str())
            && !exclusions
                .iter()
                .any(|excluded| excluded.eq_ignore_ascii_case(key))
    };
    let mut env: BTreeMap<_, _> = std::env::vars_os()
        .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
        .chain(base)
        .filter(|(key, _)| inherit(key))
        .collect();
    if changes.len() > 32 {
        return Err("Too many environment changes".into());
    }
    for entry in changes {
        if entry.name.is_empty()
            || entry.name.len() > 4096
            || entry.name.contains(['=', '\0'])
            || entry.value.len() > 4096
            || entry.value.contains('\0')
        {
            return Err("Environment change denied".into());
        }
        let name = entry.name.to_uppercase();
        if name == "CODETERM"
            || name.starts_with("CODETERM_")
            || name == "DOMIOS"
            || name.starts_with("DOMIOS_")
        {
            log::debug!(
                "Ignoring protected terminal environment key {:?}",
                entry.name
            );
            continue;
        }
        #[cfg(windows)]
        {
            if entry.name.eq_ignore_ascii_case("PATH") {
                windows::validate_agent_path(&entry.value)?;
            }
            env.retain(|key, _| !key.eq_ignore_ascii_case(&entry.name));
        }
        env.insert(entry.name.clone(), entry.value.clone());
    }
    env.extend(launch);
    Ok(env)
}

const TRANSCRIPT_BYTES: usize = 16 * 1024;

#[derive(Default)]
struct Capture {
    head: Vec<u8>,
    tail: Vec<u8>,
    total: usize,
}

impl Capture {
    fn append(&mut self, bytes: &[u8], limit: usize) {
        self.total = self.total.saturating_add(bytes.len());
        let head_limit = limit.min(TRANSCRIPT_BYTES).saturating_sub(64) / 2;
        let count = bytes.len().min(head_limit.saturating_sub(self.head.len()));
        self.head.extend_from_slice(&bytes[..count]);
        self.tail.extend_from_slice(bytes);
        if self.tail.len() > limit {
            let mut start = self.tail.len() - limit;
            while self.tail.get(start).is_some_and(|byte| byte & 0xc0 == 0x80) {
                start += 1;
            }
            self.tail.drain(..start);
        }
    }

    fn transcript(&self, limit: usize) -> String {
        let budget = limit.min(TRANSCRIPT_BYTES);
        if self.total == self.tail.len() && self.total <= budget {
            return String::from_utf8_lossy(&self.tail).into_owned();
        }
        let mut head = self.head.as_slice();
        if let Err(error) = std::str::from_utf8(head) {
            if error.error_len().is_none() {
                head = &head[..error.valid_up_to()];
            }
        }
        let tail_limit = budget.saturating_sub(64).saturating_sub(head.len());
        let mut start = self.tail.len().saturating_sub(tail_limit);
        while self.tail.get(start).is_some_and(|byte| byte & 0xc0 == 0x80) {
            start += 1;
        }
        let tail = &self.tail[start..];
        format!(
            "{}\n[{} bytes omitted]\n{}",
            String::from_utf8_lossy(head),
            self.total - head.len() - tail.len(),
            String::from_utf8_lossy(tail)
        )
    }
}

pub(super) type OutputCallback = Arc<dyn Fn(String, Option<i64>, bool) + Send + Sync>;

pub(super) struct Terminal {
    capture: Arc<Mutex<Capture>>,
    command_line: String,
    cwd: String,
    pid: u32,
    boundary: Arc<super::super::process_boundary::Boundary>,
    stop: watch::Sender<bool>,
    ended: watch::Receiver<Option<Result<Value, String>>>,
    limit: usize,
    #[cfg(test)]
    pub changes: watch::Receiver<()>,
}
impl Drop for Terminal {
    fn drop(&mut self) {
        self.stop.send_replace(true);
    }
}
impl Terminal {
    #[cfg(all(test, windows))]
    pub fn spawn(
        spec: &Command,
        cwd: &Path,
        directory: std::fs::File,
        env: &BTreeMap<String, String>,
    ) -> Result<Arc<Self>, String> {
        Self::spawn_with_notify(spec, cwd, directory, env, None)
    }

    #[cfg(all(test, windows))]
    pub fn spawn_with_notify(
        spec: &Command,
        cwd: &Path,
        directory: std::fs::File,
        env: &BTreeMap<String, String>,
        on_exit: Option<Arc<tokio::sync::Notify>>,
    ) -> Result<Arc<Self>, String> {
        Self::spawn_with_callbacks(spec, cwd, directory, env, on_exit, None, false)
    }

    pub fn spawn_with_callbacks(
        spec: &Command,
        _cwd: &Path,
        directory: std::fs::File,
        env: &BTreeMap<String, String>,
        on_exit: Option<Arc<tokio::sync::Notify>>,
        on_output: Option<OutputCallback>,
        lower_priority: bool,
    ) -> Result<Arc<Self>, String> {
        #[cfg(windows)]
        let resolved_program = windows::program(
            &spec.command,
            env,
            spec.env
                .iter()
                .any(|entry| entry.name.eq_ignore_ascii_case("PATH")),
        )?;
        #[cfg(windows)]
        let program = &resolved_program.path;
        #[cfg(not(windows))]
        let program = &spec.command;
        let mut command = tokio::process::Command::new(program);
        command
            .args(&spec.args)
            .current_dir("/")
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        let pinned_cwd = super::fs::windows::pinned(_cwd)?;
        #[cfg(windows)]
        super::fs::windows::same(pinned_cwd.last().ok_or("Missing terminal cwd")?, &directory)?;
        #[cfg(windows)]
        command.current_dir(super::fs::windows::cwd(&directory)?);
        #[cfg(windows)]
        crate::process_util::no_window_tokio_suspended_with_priority(&mut command, lower_priority);
        #[cfg(unix)]
        let lease =
            super::super::lease::Lease::configure_with_priority(&mut command, lower_priority)
                .map_err(|error| error.to_string())?;
        #[cfg(unix)]
        unsafe {
            command.pre_exec(move || {
                use std::os::fd::AsRawFd;
                if libc::fchdir(directory.as_raw_fd()) == 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            });
        }
        let mut child = command.spawn().map_err(|error| error.to_string())?;
        #[cfg(windows)]
        drop((resolved_program, pinned_cwd, directory));
        let pid = child.id().ok_or("Terminal PID unavailable")?;
        #[cfg(windows)]
        let job = Arc::new(crate::service::windows_job::Job::contain(&child)?);
        let boundary = Arc::new(
            super::super::process_boundary::Boundary::new(
                pid,
                #[cfg(windows)]
                job,
            )
            .map_err(|error| error.to_string())?,
        );
        #[cfg(windows)]
        crate::service::windows_job::resume(&child)?;
        let mut stdout = child.stdout.take().ok_or("Missing terminal stdout")?;
        let mut stderr = child.stderr.take().ok_or("Missing terminal stderr")?;
        let capture = Arc::new(Mutex::new(Capture::default()));
        let limit = spec.output_byte_limit.unwrap_or(MAX_BYTES).min(MAX_BYTES);
        let out = capture.clone();
        let live_output = on_output.clone();
        #[cfg(test)]
        let (changed, changes) = watch::channel(());
        let reader = crate::async_runtime::spawn(async move {
            let mut a = [0; 4096];
            let mut b = [0; 4096];
            let mut stdout_open = true;
            let mut stderr_open = true;
            while stdout_open || stderr_open {
                let result = tokio::select! {
                    result = stdout.read(&mut a), if stdout_open => (true,result),
                    result = stderr.read(&mut b), if stderr_open => (false,result),
                };
                match result {
                    (true, Ok(0) | Err(_)) => stdout_open = false,
                    (false, Ok(0) | Err(_)) => stderr_open = false,
                    (is_stdout, Ok(count)) => {
                        let bytes = if is_stdout { &a[..count] } else { &b[..count] };
                        let transcript = {
                            let mut held = out.lock();
                            held.append(bytes, limit);
                            live_output.as_ref().map(|_| held.transcript(limit))
                        };
                        if let (Some(emit), Some(text)) = (&live_output, transcript) {
                            emit(text, None, false);
                        }
                        #[cfg(test)]
                        changed.send_replace(());
                    }
                }
            }
        });
        let (stop, mut stopping) = watch::channel(false);
        let (finished, ended) = watch::channel(None);
        #[cfg(unix)]
        let mut witnessed = tokio::task::spawn_blocking(move || {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            loop {
                if unsafe {
                    libc::waitid(libc::P_PID, pid, &mut info, libc::WEXITED | libc::WNOWAIT)
                } == 0
                {
                    return Ok::<_, std::io::Error>(());
                }
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::EINTR) {
                    return Err(error);
                }
            }
        });
        let final_capture = capture.clone();
        let owned_boundary = boundary.clone();
        crate::async_runtime::spawn(async move {
            #[cfg(unix)]
            tokio::select! { _ = stopping.changed() => {}, _ = &mut witnessed => {} }
            #[cfg(windows)]
            tokio::select! { _ = stopping.changed() => {}, _ = child.wait() => {} }
            let retiring = boundary.clone();
            let retired = tokio::task::spawn_blocking(move || retiring.retire()).await;
            let _ = boundary.force_terminate();
            let status = child.wait().await;
            #[cfg(unix)]
            drop(lease);
            let _ = reader.await;
            let result = (|| {
                retired
                    .map_err(|error| error.to_string())?
                    .map_err(|error| error.to_string())?;
                let status = status.map_err(|error| error.to_string())?;
                #[cfg(unix)]
                let signal = {
                    use std::os::unix::process::ExitStatusExt;
                    status.signal().map(|signal| signal.to_string())
                };
                #[cfg(not(unix))]
                let signal: Option<String> = None;
                Ok(json!({"exitCode":status.code(),"signal":signal}))
            })();
            if let Some(emit) = on_output {
                let exit_code = result
                    .as_ref()
                    .ok()
                    .and_then(|status| status["exitCode"].as_i64());
                let output = final_capture.lock().transcript(limit);
                emit(output, exit_code, true);
            }
            finished.send_replace(Some(result));
            if let Some(notify) = on_exit {
                notify.notify_one();
            }
        });
        let command_line = std::iter::once(spec.command.as_str())
            .chain(spec.args.iter().map(String::as_str))
            .map(|part| {
                if part.is_empty() || part.chars().any(char::is_whitespace) {
                    format!("\"{}\"", part.replace('"', "\\\""))
                } else {
                    part.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        let cwd_text = codeterm_paths::strip_verbatim_prefix(&_cwd.to_string_lossy());
        Ok(Arc::new(Self {
            capture,
            command_line,
            cwd: cwd_text,
            pid,
            boundary: owned_boundary,
            stop,
            ended,
            limit,
            #[cfg(test)]
            changes,
        }))
    }
    pub(super) fn apply_priority(&self, lower: bool) {
        self.boundary.apply_priority(lower);
    }
    pub fn running(&self) -> bool {
        self.ended.borrow().is_none()
    }
    pub fn command_line(&self) -> &str {
        &self.command_line
    }
    pub fn cwd(&self) -> &str {
        &self.cwd
    }
    pub fn pid(&self) -> u32 {
        self.pid
    }
    pub fn output(&self) -> Value {
        let capture = self.capture.lock();
        let mut text = String::from_utf8_lossy(&capture.tail).into_owned();
        if text.len() > self.limit {
            let mut start = text.len() - self.limit;
            while !text.is_char_boundary(start) {
                start += 1;
            }
            text.drain(..start);
        }
        json!({"output":text,"truncated":capture.total != capture.tail.len(),"exitStatus":self.ended.borrow().as_ref().and_then(|result| result.as_ref().ok()).cloned()})
    }
    pub async fn wait(&self) -> Result<Value, String> {
        let mut ended = self.ended.clone();
        loop {
            if let Some(result) = ended.borrow_and_update().clone() {
                return result;
            }
            ended
                .changed()
                .await
                .map_err(|_| "Terminal exit evidence unavailable")?;
        }
    }
    pub async fn kill(&self) -> Result<Value, String> {
        self.stop.send_replace(true);
        self.wait().await
    }
}

#[cfg(test)]
mod tests;
