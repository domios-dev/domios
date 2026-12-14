//! LLM rerank trait + Noop / isolated provider SDK / API / Codex impls.
//! Default is Noop (return input order); failed or blocked calls fall back
//! strictly to local input order without retrying under alternate credentials.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use codeterm_util::headless_cli;
use serde::{Deserialize, Serialize};

use super::search::SearchHit;

pub const MAX_RERANK_CANDIDATES: usize = 20;
const DEFAULT_SDK_RERANK_TIMEOUT_MS: u64 = 20_000;
const MAX_SDK_RERANK_TIMEOUT_MS: u64 = 30_000;
const SDK_PROCESS_GRACE_MS: u64 = 2_000;
const MAX_SDK_STDIN_BYTES: usize = 256 * 1024;
const MAX_SDK_STDOUT_BYTES: u64 = 256 * 1024;
const MAX_SDK_STDERR_BYTES: u64 = 16 * 1024;
const CLEANUP_WAIT_TIMEOUT: Duration = Duration::from_secs(2);

pub trait Reranker: Send + Sync {
    fn rerank(&self, query: &str, hits: Vec<SearchHit>, top_k: usize) -> Vec<SearchHit>;
}

#[derive(Debug, Default)]
pub struct NoopReranker;

impl Reranker for NoopReranker {
    fn rerank(&self, _query: &str, mut hits: Vec<SearchHit>, top_k: usize) -> Vec<SearchHit> {
        hits.truncate(top_k);
        hits
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RerankConfig {
    pub enabled: bool,
    pub provider: String,
    pub api_key_env: Option<String>,
    pub model: Option<String>,
}

impl Default for RerankConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "auto".into(),
            api_key_env: None,
            model: None,
        }
    }
}

/// Host-resolved configuration for an isolated one-shot provider SDK rerank call.
#[derive(Debug, Clone)]
pub struct SdkRerankTarget {
    pub node_binary: PathBuf,
    pub rerank_script: PathBuf,
    pub executable_path: PathBuf,
    pub executable_env: String,
    pub sdk_package: String,
    pub sdk_version: String,
    pub host_runtime_version: Option<String>,
    pub vendor_sha256: Option<String>,
    pub scoped_env: BTreeMap<String, Option<String>>,
    pub account_id: Option<String>,
    pub installation_id: Option<String>,
    pub billing_method: Option<String>,
    /// Which account and key the billing method was confirmed for.
    pub billing_binding: Option<String>,
    pub subscription_scope: Option<String>,
    pub timeout_ms: u64,
}

impl SdkRerankTarget {
    pub fn bounded_timeout_ms(&self) -> u64 {
        let raw = if self.timeout_ms == 0 {
            DEFAULT_SDK_RERANK_TIMEOUT_MS
        } else {
            self.timeout_ms
        };
        raw.clamp(1_000, MAX_SDK_RERANK_TIMEOUT_MS)
    }
}

/// Build an API or isolated SDK reranker, falling back to local order when unavailable.
pub fn build(config: &RerankConfig) -> Box<dyn Reranker> {
    build_with_sdk_target(config, None)
}

/// Build a reranker with an optional host-resolved isolated provider SDK target.
pub fn build_with_sdk_target(
    config: &RerankConfig,
    sdk_target: Option<SdkRerankTarget>,
) -> Box<dyn Reranker> {
    if !config.enabled {
        return Box::new(NoopReranker);
    }
    if let Some(target) = sdk_target {
        return build_sdk(config, Some(target)).unwrap_or_else(|| {
            log::warn!(
                "[mem.rerank] isolated SDK rerank target invalid or unconfirmed, falling back to local order"
            );
            Box::new(NoopReranker)
        });
    }
    match config.provider.as_str() {
        "codex-cli" => build_codex_cli(config).unwrap_or_else(|| {
            log::warn!("[mem.rerank] codex CLI not on PATH, falling back to Noop");
            Box::new(NoopReranker)
        }),
        "haiku" | "sonnet" | "anthropic" => build_anthropic(config).unwrap_or_else(|| {
            log::warn!("[mem.rerank] anthropic unavailable, falling back to Noop");
            Box::new(NoopReranker)
        }),
        "codex" | "openai" | "gpt" => build_openai(config).unwrap_or_else(|| {
            log::warn!("[mem.rerank] openai unavailable, falling back to Noop");
            Box::new(NoopReranker)
        }),
        "auto" | "" => {
            if let Some(r) = build_anthropic(config) {
                return r;
            }
            if let Some(r) = build_openai(config) {
                return r;
            }
            log::warn!("[mem.rerank] auto: no rerank backend available, falling back to Noop");
            Box::new(NoopReranker)
        }
        other => {
            log::warn!(
                "[mem.rerank] rerank provider '{}' unavailable without verified SDK target, falling back to local order",
                other
            );
            Box::new(NoopReranker)
        }
    }
}

fn build_anthropic(config: &RerankConfig) -> Option<Box<dyn Reranker>> {
    let key_env = config.api_key_env.as_deref().unwrap_or("ANTHROPIC_API_KEY");
    let key = std::env::var(key_env).ok().filter(|k| !k.is_empty())?;
    let raw = config.model.clone().unwrap_or_else(|| "haiku".into());
    Some(Box::new(AnthropicReranker {
        api_key: key,
        model: codeterm_types::agent::models::resolve_model_id(&raw).to_string(),
    }))
}

fn build_openai(config: &RerankConfig) -> Option<Box<dyn Reranker>> {
    let key_env = config.api_key_env.as_deref().unwrap_or("OPENAI_API_KEY");
    let key = std::env::var(key_env).ok().filter(|k| !k.is_empty())?;
    Some(Box::new(OpenAIReranker {
        api_key: key,
        model: config.model.clone().unwrap_or_else(|| "gpt-4o-mini".into()),
    }))
}

fn build_sdk(config: &RerankConfig, target: Option<SdkRerankTarget>) -> Option<Box<dyn Reranker>> {
    let target = target?;
    let confirmed_billing = target
        .billing_method
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    if !matches!(confirmed_billing, "api" | "subscription" | "sso") {
        return None;
    }
    if target.executable_env.trim().is_empty()
        || target.sdk_package.trim().is_empty()
        || target.sdk_version.trim().is_empty()
        || !target.node_binary.is_file()
        || !target.rerank_script.is_file()
        || !target.executable_path.is_file()
    {
        return None;
    }
    let raw = config.model.clone().unwrap_or_else(|| "haiku".into());
    let model = codeterm_types::agent::models::canonicalize_short(&raw).to_string();
    Some(Box::new(SdkReranker::new(target, model)))
}

fn build_codex_cli(config: &RerankConfig) -> Option<Box<dyn Reranker>> {
    let bin = which_on_path("codex")?;
    Some(Box::new(CodexCliReranker {
        binary: bin,
        model: config.model.clone().unwrap_or_else(|| "gpt-5-mini".into()),
    }))
}

fn which_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;

    #[cfg(windows)]
    let extensions: Vec<String> = {
        let has_dot = std::path::Path::new(name).extension().is_some();
        if has_dot {
            vec![String::new()]
        } else {
            let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into());
            let mut exts: Vec<String> = pathext
                .split(';')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            exts.insert(0, String::new());
            exts
        }
    };
    #[cfg(not(windows))]
    let extensions: Vec<String> = vec![String::new()];

    for dir in std::env::split_paths(&path) {
        for ext in &extensions {
            let candidate = if ext.is_empty() {
                dir.join(name)
            } else {
                dir.join(format!("{}{}", name, ext))
            };
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub struct AnthropicReranker {
    api_key: String,
    model: String,
}

impl Reranker for AnthropicReranker {
    fn rerank(&self, query: &str, hits: Vec<SearchHit>, top_k: usize) -> Vec<SearchHit> {
        if hits.is_empty() || top_k == 0 {
            return Vec::new();
        }
        let limited: Vec<SearchHit> = hits.into_iter().take(MAX_RERANK_CANDIDATES).collect();
        match call_anthropic(&self.api_key, &self.model, query, &limited) {
            Ok(order) => apply_order(limited, order, top_k),
            Err(e) => {
                log::warn!(
                    "[mem.rerank] anthropic call failed: {} — falling back to local order",
                    e
                );
                let mut h = limited;
                h.truncate(top_k);
                h
            }
        }
    }
}

fn build_rerank_prompt(query: &str, hits: &[SearchHit]) -> String {
    let mut items = String::new();
    for h in hits {
        let summary = h.item.summary.as_deref().unwrap_or("");
        let snip: String = h.item.body.chars().take(200).collect();
        items.push_str(&format!(
            "- id={} kind={} title={}\n  summary={}\n  body={}\n\n",
            h.item.id, h.item.kind, h.item.title, summary, snip
        ));
    }
    crate::prompt_text::MEM_RERANK
        .replace("{query}", query)
        .replace("{items}", items.trim_end())
}

fn parse_id_array(text: &str) -> Result<Vec<String>, String> {
    let start = text.find('[').ok_or("no JSON array in response")?;
    let end = text.rfind(']').ok_or("unterminated JSON array")?;
    if end < start {
        return Err("malformed JSON array bounds".into());
    }
    let json = &text[start..=end];
    let parsed: Vec<serde_json::Value> =
        serde_json::from_str(json).map_err(|e| format!("parse: {}", e))?;
    let mut out = Vec::with_capacity(parsed.len());
    for entry in parsed {
        let Some(id) = entry.as_str() else {
            return Err("non-string item in id array".into());
        };
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_owned());
        }
    }
    Ok(out)
}

fn call_anthropic(
    api_key: &str,
    model: &str,
    query: &str,
    hits: &[SearchHit],
) -> Result<Vec<String>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let prompt = build_rerank_prompt(query, hits);
    let body = serde_json::json!({
        "model": model,
        "max_tokens": 512,
        "messages": [{"role": "user", "content": prompt}],
    });
    let resp = client
        .post("https://api.anthropic.com/v1/messages")
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .map_err(|e| e.to_string())?;
    let val: serde_json::Value = resp.json().map_err(|e| e.to_string())?;
    let text = val
        .get("content")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|m| m.get("text"))
        .and_then(|t| t.as_str())
        .ok_or_else(|| "missing content[0].text".to_string())?;
    parse_id_array(text)
}

pub struct OpenAIReranker {
    api_key: String,
    model: String,
}

impl Reranker for OpenAIReranker {
    fn rerank(&self, query: &str, hits: Vec<SearchHit>, top_k: usize) -> Vec<SearchHit> {
        if hits.is_empty() || top_k == 0 {
            return Vec::new();
        }
        let limited: Vec<SearchHit> = hits.into_iter().take(MAX_RERANK_CANDIDATES).collect();
        match call_openai(&self.api_key, &self.model, query, &limited) {
            Ok(order) => apply_order(limited, order, top_k),
            Err(e) => {
                log::warn!(
                    "[mem.rerank] openai call failed: {} — falling back to local order",
                    e
                );
                let mut h = limited;
                h.truncate(top_k);
                h
            }
        }
    }
}

type SdkPromptRunner = Box<dyn Fn(&str, &str) -> Result<String, String> + Send + Sync>;

/// Isolated one-shot provider SDK reranker: no session persistence, no hooks,
/// no MCP, no tools, no slash commands, no retry under alternate credentials/billing.
pub struct SdkReranker {
    model: String,
    runner: SdkPromptRunner,
}

impl SdkReranker {
    pub fn new(target: SdkRerankTarget, model: String) -> Self {
        Self {
            model,
            runner: Box::new(move |prompt, model| invoke_sdk_one_shot(&target, model, prompt)),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_runner(
        model: impl Into<String>,
        runner: impl Fn(&str, &str) -> Result<String, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            model: model.into(),
            runner: Box::new(runner),
        }
    }
}

impl Reranker for SdkReranker {
    fn rerank(&self, query: &str, hits: Vec<SearchHit>, top_k: usize) -> Vec<SearchHit> {
        if hits.is_empty() || top_k == 0 {
            return Vec::new();
        }
        let limited: Vec<SearchHit> = hits.into_iter().take(MAX_RERANK_CANDIDATES).collect();
        let prompt = build_rerank_prompt(query, &limited);
        match (self.runner)(&prompt, &self.model).and_then(|reply| parse_id_array(&reply)) {
            Ok(order) => apply_order(limited, order, top_k),
            Err(e) => {
                log::warn!(
                    "[mem.rerank] provider SDK one-shot failed: {} — falling back to local order",
                    e
                );
                let mut h = limited;
                h.truncate(top_k);
                h
            }
        }
    }
}

const INHERITED_AUTHORITY_ENVS: &[&str] = &[
    "DOMIOS_SDK_PACKAGE",
    "DOMIOS_SDK_PINNED_VERSION",
    "DOMIOS_SDK_HOST_RUNTIME_VERSION",
    "DOMIOS_SDK_VENDOR_SHA256",
    "DOMIOS_RUNTIME_ACCOUNT_ID",
    "DOMIOS_RUNTIME_INSTALLATION_ID",
    "DOMIOS_RUNTIME_LAUNCH_PROFILE",
    "DOMIOS_RUNTIME_BILLING_METHOD",
    "DOMIOS_RUNTIME_BILLING_BINDING",
    "DOMIOS_RUNTIME_ACCOUNT_CHECK",
    "DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE",
    "FORCE_CODE_TERMINAL",
];

fn is_reserved_sdk_authority_env(key: &str, executable_env: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.starts_with("CODETERM_")
        || upper.starts_with("DOMIOS_RUNTIME_")
        || upper.starts_with("DOMIOS_SDK_")
        || upper == "FORCE_CODE_TERMINAL"
        || (!executable_env.is_empty() && key.eq_ignore_ascii_case(executable_env))
}

fn prepare_sdk_command(target: &SdkRerankTarget) -> Command {
    let mut cmd = Command::new(&target.node_binary);
    cmd.arg(&target.rerank_script);
    headless_cli::apply_headless_env(&mut cmd);
    codeterm_util::process_util::no_window_std(&mut cmd);
    // Clear every inherited authority/store/credential env var before injecting only verified scope.
    for (key, _) in std::env::vars_os() {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("DOMIOS_RUNTIME_") || upper.starts_with("DOMIOS_SDK_") {
            cmd.env_remove(key);
        }
    }
    for key in INHERITED_AUTHORITY_ENVS {
        cmd.env_remove(key);
    }
    let exec_env = target.executable_env.trim();
    if !exec_env.is_empty() {
        cmd.env_remove(exec_env);
    }
    let billing = target
        .billing_method
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    // Unconditionally strip inherited API credential overrides before injecting verified scope.
    cmd.env_remove("ANTHROPIC_API_KEY")
        .env_remove("ANTHROPIC_AUTH_TOKEN");
    for (key, value) in &target.scoped_env {
        match value {
            Some(val) => {
                if !is_reserved_sdk_authority_env(key, exec_env) {
                    cmd.env(key, val);
                }
            }
            None => {
                cmd.env_remove(key);
            }
        }
    }
    if billing != Some("api") {
        cmd.env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_AUTH_TOKEN");
    }
    if !exec_env.is_empty() {
        cmd.env(exec_env, &target.executable_path);
    }
    cmd.env("DOMIOS_SDK_PACKAGE", &target.sdk_package)
        .env("DOMIOS_SDK_PINNED_VERSION", &target.sdk_version);
    if let Some(host_version) = target
        .host_runtime_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cmd.env("DOMIOS_SDK_HOST_RUNTIME_VERSION", host_version);
    }
    if let Some(vendor_sha256) = target
        .vendor_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cmd.env("DOMIOS_SDK_VENDOR_SHA256", vendor_sha256);
    }
    if let Some(account_id) = target
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cmd.env("DOMIOS_RUNTIME_ACCOUNT_ID", account_id);
    }
    if let Some(installation_id) = target
        .installation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cmd.env("DOMIOS_RUNTIME_INSTALLATION_ID", installation_id);
    }
    if let Some(billing_method) = billing {
        cmd.env("DOMIOS_RUNTIME_BILLING_METHOD", billing_method);
        if let Some(binding) = target.billing_binding.as_deref() {
            cmd.env("DOMIOS_RUNTIME_BILLING_BINDING", binding);
        }
    }
    if let Some(scope) = target.subscription_scope.as_deref() {
        cmd.env("DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE", scope);
    }
    cmd
}

async fn read_pipe_bounded(
    reader: &mut (impl tokio::io::AsyncRead + Unpin),
    out: &mut Vec<u8>,
    limit: u64,
    label: &str,
) -> Result<(), String> {
    use tokio::io::AsyncReadExt;
    reader
        .take(limit + 1)
        .read_to_end(out)
        .await
        .map_err(|e| format!("read {label}: {e}"))?;
    if out.len() as u64 > limit {
        return Err(format!("{label} exceeded {limit} byte limit"));
    }
    Ok(())
}

async fn write_stdin_bounded(
    mut stdin: tokio::process::ChildStdin,
    payload: &[u8],
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    if let Err(err) = stdin.write_all(payload).await {
        if err.kind() != std::io::ErrorKind::BrokenPipe {
            return Err(format!("write stdin: {err}"));
        }
    }
    let _ = stdin.shutdown().await;
    Ok(())
}

#[cfg(unix)]
fn terminate_unix_process_group(pgid: libc::pid_t) -> Result<(), String> {
    // SAFETY: `child` has not been reaped yet, so its process group `pgid` cannot be recycled.
    let rc = unsafe { libc::kill(-pgid, libc::SIGKILL) };
    if rc == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(format!("killpg(-{pgid}) failed: {err}"))
    }
}

fn run_scoped_process_with_stdin(
    cmd: Command,
    input: &str,
    timeout: Duration,
) -> Result<Output, String> {
    if input.len() > MAX_SDK_STDIN_BYTES {
        return Err(format!(
            "sdk rerank stdin payload exceeded {MAX_SDK_STDIN_BYTES} bytes"
        ));
    }
    let payload = input.as_bytes().to_vec();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("rerank runtime init: {e}"))?;
        runtime.block_on(run_scoped_process_async(cmd, payload, timeout))
    })
    .join()
    .map_err(|_| "rerank process worker panicked".to_owned())?
}

async fn run_scoped_process_async(
    cmd: Command,
    payload: Vec<u8>,
    timeout: Duration,
) -> Result<Output, String> {
    let mut tcmd = tokio::process::Command::from(cmd);
    tcmd.kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    codeterm_util::process_util::no_window_tokio_suspended(&mut tcmd);
    #[cfg(unix)]
    tcmd.process_group(0);

    let mut child = tcmd.spawn().map_err(|e| format!("spawn sdk rerank: {e}"))?;

    #[cfg(windows)]
    let job = match codeterm_util::windows_job::Job::attach(&child) {
        Ok(job) => job,
        Err(err) => {
            let _ = child.kill().await;
            let _ = tokio::time::timeout(CLEANUP_WAIT_TIMEOUT, child.wait()).await;
            return Err(format!("attach rerank job object: {err}"));
        }
    };
    #[cfg(unix)]
    let pgid = child
        .id()
        .ok_or_else(|| "spawned sdk rerank process missing pid".to_owned())?
        as libc::pid_t;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "sdk rerank stdin unavailable".to_owned())?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "sdk rerank stdout unavailable".to_owned())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "sdk rerank stderr unavailable".to_owned())?;

    let started = Instant::now();
    let mut out = Vec::new();
    let mut err = Vec::new();
    // Complete all bounded I/O before reaping `child` so Unix `-pgid` kill never races reap/PID reuse.
    let io_outcome = tokio::time::timeout(timeout, async {
        tokio::try_join!(
            write_stdin_bounded(stdin, &payload),
            read_pipe_bounded(&mut stdout, &mut out, MAX_SDK_STDOUT_BYTES, "stdout"),
            read_pipe_bounded(&mut stderr, &mut err, MAX_SDK_STDERR_BYTES, "stderr"),
        )
    })
    .await;
    drop(stdout);
    drop(stderr);

    let failure = match io_outcome {
        Ok(Ok(((), (), ()))) => {
            let remaining = timeout
                .saturating_sub(started.elapsed())
                .max(Duration::from_millis(500));
            match tokio::time::timeout(remaining, child.wait()).await {
                Ok(Ok(status)) => {
                    #[cfg(windows)]
                    let _ = job.terminate_and_wait(CLEANUP_WAIT_TIMEOUT);
                    return Ok(Output {
                        status,
                        stdout: out,
                        stderr: err,
                    });
                }
                Ok(Err(wait_err)) => format!("wait sdk rerank: {wait_err}"),
                Err(_) => format!(
                    "sdk rerank process exit timed out after {}ms",
                    timeout.as_millis()
                ),
            }
        }
        Ok(Err(io_err)) => io_err,
        Err(_) => format!("sdk rerank timed out after {}ms", timeout.as_millis()),
    };

    #[cfg(windows)]
    let term_res = job.terminate_and_wait(CLEANUP_WAIT_TIMEOUT);
    #[cfg(unix)]
    let term_res = terminate_unix_process_group(pgid);
    #[cfg(not(any(windows, unix)))]
    let term_res: Result<(), String> = Ok(());

    let _ = child.kill().await;
    let reaped = tokio::time::timeout(CLEANUP_WAIT_TIMEOUT, child.wait()).await;
    let cleanup_err = match (term_res, reaped) {
        (Ok(()), Ok(Ok(_))) => None,
        (Err(err), _) => Some(err),
        (Ok(()), Ok(Err(wait_err))) => Some(format!("reap child failed: {wait_err}")),
        (Ok(()), Err(_)) => Some("child did not exit within cleanup timeout".to_owned()),
    };
    match cleanup_err {
        None => Err(failure),
        Some(err) => Err(format!("{failure} (cleanup failed: {err})")),
    }
}

fn invoke_sdk_one_shot(
    target: &SdkRerankTarget,
    model: &str,
    prompt: &str,
) -> Result<String, String> {
    let timeout_ms = target.bounded_timeout_ms();
    let request = serde_json::json!({
        "prompt": prompt,
        "model": model,
        "timeoutMs": timeout_ms,
    })
    .to_string();
    let cmd = prepare_sdk_command(target);
    let output = run_scoped_process_with_stdin(
        cmd,
        &request,
        Duration::from_millis(timeout_ms + SDK_PROCESS_GRACE_MS),
    )?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let envelope: serde_json::Value = serde_json::from_str(stdout.trim()).map_err(|e| {
        if !output.status.success() {
            format!(
                "sdk rerank exit {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            )
        } else {
            format!("parse sdk rerank envelope: {e}")
        }
    })?;
    if envelope.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let reason = envelope
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("isolated sdk rerank rejected");
        return Err(reason.to_owned());
    }
    envelope
        .get("text")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .ok_or_else(|| "sdk rerank envelope missing text".to_owned())
}

pub struct CodexCliReranker {
    binary: PathBuf,
    model: String,
}

impl Reranker for CodexCliReranker {
    fn rerank(&self, query: &str, hits: Vec<SearchHit>, top_k: usize) -> Vec<SearchHit> {
        if hits.is_empty() || top_k == 0 {
            return Vec::new();
        }
        let limited: Vec<SearchHit> = hits.into_iter().take(MAX_RERANK_CANDIDATES).collect();
        match call_codex_cli(&self.binary, &self.model, query, &limited) {
            Ok(order) => apply_order(limited, order, top_k),
            Err(e) => {
                log::warn!(
                    "[mem.rerank] codex-cli failed: {} — falling back to local order",
                    e
                );
                let mut h = limited;
                h.truncate(top_k);
                h
            }
        }
    }
}

fn call_codex_cli(
    binary: &std::path::Path,
    model: &str,
    query: &str,
    hits: &[SearchHit],
) -> Result<Vec<String>, String> {
    let prompt = build_rerank_prompt(query, hits);
    let mut cmd = Command::new(binary);
    cmd.args(headless_cli::codex_exec_headless_args())
        .arg("--model")
        .arg(model);
    headless_cli::apply_headless_env(&mut cmd);
    codeterm_util::process_util::no_window_std(&mut cmd);
    let output = headless_cli::output_with_stdin(&mut cmd, &prompt)
        .map_err(|e| format!("spawn codex: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "codex exit {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_id_array(&stdout)
}

/// Apply validated unique IDs from the reranker, ignoring duplicates and foreign IDs,
/// preserving exact local input order for omitted candidates, and bounding to `top_k`.
pub(crate) fn apply_order(
    limited: Vec<SearchHit>,
    order: Vec<String>,
    top_k: usize,
) -> Vec<SearchHit> {
    if top_k == 0 || limited.is_empty() {
        return Vec::new();
    }
    let mut index_by_id: HashMap<String, usize> = HashMap::with_capacity(limited.len());
    let mut slots: Vec<Option<SearchHit>> = Vec::with_capacity(limited.len());
    for (idx, hit) in limited.into_iter().enumerate() {
        index_by_id.entry(hit.item.id.clone()).or_insert(idx);
        slots.push(Some(hit));
    }

    let mut out = Vec::with_capacity(top_k.min(slots.len()));
    for id in order {
        if out.len() >= top_k {
            break;
        }
        if let Some(&idx) = index_by_id.get(&id) {
            if let Some(hit) = slots[idx].take() {
                out.push(hit);
            }
        }
    }

    for hit in slots.into_iter().flatten() {
        if out.len() >= top_k {
            break;
        }
        out.push(hit);
    }
    out
}

fn call_openai(
    api_key: &str,
    model: &str,
    query: &str,
    hits: &[SearchHit],
) -> Result<Vec<String>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let prompt = build_rerank_prompt(query, hits);
    let body = serde_json::json!({
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.0,
        "max_tokens": 512,
        "response_format": {"type": "json_object"},
    });
    let resp = client
        .post("https://api.openai.com/v1/chat/completions")
        .header("authorization", format!("Bearer {}", api_key))
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .map_err(|e| e.to_string())?;
    let val: serde_json::Value = resp.json().map_err(|e| e.to_string())?;
    let text = val
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|m| m.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|t| t.as_str())
        .ok_or_else(|| format!("missing choices[0].message.content in {}", val))?;
    if let Ok(obj) = serde_json::from_str::<serde_json::Value>(text) {
        for key in &["ids", "order", "ranked", "result"] {
            if let Some(arr) = obj.get(*key).and_then(|v| v.as_array()) {
                let ids: Vec<String> = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect();
                if !ids.is_empty() {
                    return Ok(ids);
                }
            }
        }
    }
    parse_id_array(text)
}

#[cfg(test)]
mod tests;
