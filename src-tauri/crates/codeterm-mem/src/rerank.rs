//! LLM rerank trait + Noop / isolated Claude SDK / API / Codex impls.
//! Default is Noop (return input order); failed or blocked calls fall back
//! strictly to local input order without retrying under alternate credentials.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use codeterm_util::headless_cli;
use serde::{Deserialize, Serialize};

use super::search::SearchHit;

pub const MAX_RERANK_CANDIDATES: usize = 20;
const DEFAULT_SDK_RERANK_TIMEOUT_MS: u64 = 20_000;
const MAX_SDK_RERANK_TIMEOUT_MS: u64 = 30_000;
const SDK_PROCESS_GRACE_MS: u64 = 2_000;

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

/// Host-resolved configuration for an isolated one-shot Claude SDK rerank call.
#[derive(Debug, Clone)]
pub struct ClaudeSdkRerankTarget {
    pub node_binary: PathBuf,
    pub rerank_script: PathBuf,
    pub claude_executable: PathBuf,
    pub sdk_package: String,
    pub sdk_version: String,
    pub config_dir: Option<PathBuf>,
    pub account_id: Option<String>,
    pub installation_id: Option<String>,
    pub billing_method: Option<String>,
    pub subscriber_approval: Option<String>,
    pub timeout_ms: u64,
}

impl ClaudeSdkRerankTarget {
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
    build_with_claude_sdk(config, None)
}

/// Build a reranker with an optional host-resolved isolated Claude SDK target.
pub fn build_with_claude_sdk(
    config: &RerankConfig,
    claude_sdk: Option<ClaudeSdkRerankTarget>,
) -> Box<dyn Reranker> {
    if !config.enabled {
        return Box::new(NoopReranker);
    }
    match config.provider.as_str() {
        "claude-sdk" | "claude-cli" | "claude" => build_claude_sdk(config, claude_sdk)
            .unwrap_or_else(|| {
                log::warn!("[mem.rerank] claude SDK rerank target unavailable, falling back to local order");
                Box::new(NoopReranker)
            }),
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
        _ => Box::new(NoopReranker),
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

fn build_claude_sdk(
    config: &RerankConfig,
    target: Option<ClaudeSdkRerankTarget>,
) -> Option<Box<dyn Reranker>> {
    let target = target?;
    if !target.node_binary.is_file()
        || !target.rerank_script.is_file()
        || !target.claude_executable.is_file()
    {
        return None;
    }
    let raw = config.model.clone().unwrap_or_else(|| "haiku".into());
    let model = codeterm_types::agent::models::canonicalize_short(&raw).to_string();
    Some(Box::new(ClaudeSdkReranker::new(target, model)))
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

/// Isolated one-shot Claude Agent SDK reranker: no session persistence, no hooks,
/// no MCP, no tools, no slash commands, no retry under alternate credentials/billing.
pub struct ClaudeSdkReranker {
    model: String,
    runner: SdkPromptRunner,
}

impl ClaudeSdkReranker {
    pub fn new(target: ClaudeSdkRerankTarget, model: String) -> Self {
        Self {
            model,
            runner: Box::new(move |prompt, model| invoke_claude_sdk_one_shot(&target, model, prompt)),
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

impl Reranker for ClaudeSdkReranker {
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
                    "[mem.rerank] claude-sdk one-shot failed: {} — falling back to local order",
                    e
                );
                let mut h = limited;
                h.truncate(top_k);
                h
            }
        }
    }
}

fn prepare_claude_sdk_command(target: &ClaudeSdkRerankTarget) -> Command {
    let mut cmd = Command::new(&target.node_binary);
    cmd.arg(&target.rerank_script);
    headless_cli::apply_headless_env(&mut cmd);
    codeterm_util::process_util::no_window_std(&mut cmd);
    cmd.env_remove("CLAUDECODE")
        .env_remove("CLAUDE_SECURESTORAGE_CONFIG_DIR")
        .env("DOMIOS_CLAUDE_EXECUTABLE", &target.claude_executable)
        .env("DOMIOS_SDK_PACKAGE", &target.sdk_package)
        .env("DOMIOS_SDK_PINNED_VERSION", &target.sdk_version);
    if let Some(config_dir) = &target.config_dir {
        cmd.env("CLAUDE_CONFIG_DIR", config_dir);
    }
    if let Some(account_id) = &target.account_id {
        cmd.env("DOMIOS_RUNTIME_ACCOUNT_ID", account_id);
    }
    if let Some(installation_id) = &target.installation_id {
        cmd.env("DOMIOS_RUNTIME_INSTALLATION_ID", installation_id);
    }
    if let Some(billing_method) = &target.billing_method {
        cmd.env("DOMIOS_RUNTIME_BILLING_METHOD", billing_method);
    }
    if let Some(approval) = &target.subscriber_approval {
        cmd.env("DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL", approval);
    } else {
        cmd.env("DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL", "unverified");
    }
    cmd
}

fn output_with_stdin_bounded(
    cmd: &mut Command,
    input: &str,
    timeout: Duration,
) -> Result<Output, String> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("spawn claude sdk: {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "claude sdk stdin unavailable".to_string())?;
    let payload = input.as_bytes().to_vec();
    let writer = std::thread::spawn(move || stdin.write_all(&payload));

    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    let waiter = std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });

    let result = match rx.recv_timeout(timeout) {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(err)) => Err(format!("wait claude sdk: {err}")),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            terminate_timed_out_pid(pid);
            Err(format!("claude sdk rerank timed out after {}ms", timeout.as_millis()))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("claude sdk waiter thread exited unexpectedly".into())
        }
    };

    let _ = writer.join();
    if result.is_ok() {
        let _ = waiter.join();
    }
    result
}

fn terminate_timed_out_pid(pid: u32) {
    #[cfg(windows)]
    {
        let mut kill = Command::new("taskkill");
        kill.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        codeterm_util::process_util::no_window_std(&mut kill);
        let _ = kill.status();
    }
    #[cfg(unix)]
    {
        // SAFETY: `pid` is a child process spawned by this process and not yet reaped.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

fn invoke_claude_sdk_one_shot(
    target: &ClaudeSdkRerankTarget,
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
    let mut cmd = prepare_claude_sdk_command(target);
    let output = output_with_stdin_bounded(
        &mut cmd,
        &request,
        Duration::from_millis(timeout_ms + SDK_PROCESS_GRACE_MS),
    )?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let envelope: serde_json::Value = serde_json::from_str(stdout.trim()).map_err(|e| {
        if !output.status.success() {
            format!(
                "claude sdk exit {}: {}",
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
            .unwrap_or("isolated claude sdk rerank rejected");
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
