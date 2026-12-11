//! `host.fetch` backend — an allowlisted HTTP request returning `{status, headers, body}`
//! (the caller enforces `network.allow` via `PluginSandbox::can_reach`). The sync VM
//! call runs the request on a dedicated OS thread, never a blocking client on a tokio worker.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use codeterm_decision::physical;
use futures_util::StreamExt;
use parking_lot::Mutex;
use serde::Deserialize;
#[cfg(any(test, feature = "test-support"))]
pub mod fetch_test_port;
#[cfg(test)]
mod observation_tests;

const MAX_STREAM_JOBS: usize = 128;
const MAX_STREAM_JOB_BUFFERED_BYTES: usize = 4 * 1024 * 1024;
const MAX_FETCH_BODY_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS: u64 = 5_000;
const MAX_FETCH_TIMEOUT_MS: u64 = 30_000;
const MAX_STREAM_TIMEOUT_MS: u64 = 600_000;
const FETCH_CLIENT_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const FETCH_CLIENT_TCP_KEEPALIVE: Duration = Duration::from_secs(60);

static FETCH_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(build_fetch_client);
static DECISION_FETCH_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    fetch_client_builder()
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| "decision HTTP client unavailable".into())
});

#[derive(Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
struct FetchOpts {
    url: String,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(serde::Serialize, ts_rs::TS)]
struct FetchResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    error: Option<String>,
}

#[derive(Default)]
struct StreamJob {
    plugin_id: String,
    vm_instance: Option<String>,
    chunks: Vec<String>,
    buffered_bytes: usize,
    done: bool,
    status: Option<u16>,
    error: Option<String>,
    wake: Option<std::sync::Arc<tokio::sync::Notify>>,
}

static STREAM_JOBS: LazyLock<Mutex<HashMap<String, StreamJob>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
#[cfg(test)]
static FETCH_CLIENT_BUILDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn err(msg: &str) -> String {
    serde_json::to_string(&codeterm_wire::plugin_host::HostError { error: msg.into() })
        .unwrap_or_else(|_| "null".into())
}

/// `host[:port]` of a URL, for the allowlist check. `None` if unparseable.
pub(super) fn host_of(opts_json: &str) -> Option<String> {
    let url = serde_json::from_str::<serde_json::Value>(opts_json)
        .ok()?
        .get("url")?
        .as_str()?
        .to_string();
    let rest = url.split("://").nth(1).unwrap_or(&url);
    rest.split('/').next().map(|s| s.to_string())
}

/// Perform the request described by `opts_json`. The host is already allowlisted.
///
/// Runs on a dedicated OS thread with its own current-thread runtime. The caller
/// blocks on `join`, which is fine because the VM call is synchronous anyway.
#[cfg(test)]
pub(super) fn run(opts_json: &str) -> String {
    let owned = opts_json.to_string();
    let observer = physical::current();
    match std::thread::spawn(move || {
        let _scope = observer.map(physical::RequestScope::enter);
        run_sync(&owned)
    })
    .join()
    {
        Ok(s) => s,
        Err(_) => err("fetch worker panicked"),
    }
}

pub(super) fn start(plugin_id: &str, vm_instance: Option<&str>, opts_json: &str) -> String {
    if let Err(error) = serde_json::from_str::<FetchOpts>(opts_json) {
        return err(&format!("bad fetch opts: {error}"));
    }
    let owned = opts_json.to_string();
    let observer = physical::current();
    match super::host_exec::start_json_job(plugin_id, vm_instance, move || {
        let _scope = observer.map(physical::RequestScope::enter);
        run_sync(&owned)
    }) {
        Ok(job_id) => serde_json::to_string(&codeterm_wire::plugin_host::HostJobStart { job_id })
            .unwrap_or_else(|_| "null".into()),
        Err(error) => err(&error),
    }
}

/// Start an HTTP stream. The caller must run the same allowlist gate as `run`.
pub(super) fn stream(plugin_id: &str, vm_instance: Option<&str>, opts_json: &str) -> String {
    if let Err(e) = serde_json::from_str::<FetchOpts>(opts_json) {
        return err(&format!("bad fetch opts: {e}"));
    }

    let job_id = match start_stream_job(plugin_id, vm_instance) {
        Ok(job_id) => job_id,
        Err(e) => return err(&e),
    };

    let owned = opts_json.to_string();
    let worker_job_id = job_id.clone();
    let observer = physical::current();
    std::thread::spawn(move || {
        let _scope = observer.map(physical::RequestScope::enter);
        run_stream_worker(worker_job_id, owned)
    });

    serde_json::to_string(&codeterm_wire::plugin_host::HostJobStart { job_id })
        .unwrap_or_else(|_| "null".into())
}

pub(super) fn stream_poll(plugin_id: &str, job_id: &str) -> String {
    let response = {
        let plugin_id = normalize_plugin_id(plugin_id);
        let mut jobs = STREAM_JOBS.lock();
        let Some(job) = jobs
            .get_mut(job_id)
            .filter(|job| job.plugin_id == plugin_id)
        else {
            return serde_json::json!({
                "chunks": [],
                "done": true,
                "error": "job not found",
            })
            .to_string();
        };

        let chunks = std::mem::take(&mut job.chunks);
        job.buffered_bytes = 0;
        let response = StreamPollResponse {
            chunks,
            done: job.done,
            status: job.status,
            error: job.error.clone(),
        };
        if job.done {
            jobs.remove(job_id);
        }
        response
    };

    let mut out = serde_json::Map::new();
    out.insert("chunks".to_string(), serde_json::json!(response.chunks));
    out.insert("done".to_string(), serde_json::json!(response.done));
    if let Some(status) = response.status {
        out.insert("status".to_string(), serde_json::json!(status));
    }
    if let Some(error) = response.error {
        out.insert("error".to_string(), serde_json::json!(error));
    }
    serde_json::Value::Object(out).to_string()
}

pub(super) fn stream_close(plugin_id: &str, job_id: &str) {
    let plugin_id = normalize_plugin_id(plugin_id);
    STREAM_JOBS
        .lock()
        .retain(|id, job| id != job_id || job.plugin_id != plugin_id);
}

/// A dropped VM ends only its own streams, so a reloaded VM's streams outlive the one it replaced;
/// an unowned stream is left to a plugin-wide close.
pub(super) fn drop_vm_jobs(plugin_id: &str, vm_instance: &str) {
    let plugin_id = normalize_plugin_id(plugin_id);
    STREAM_JOBS.lock().retain(|_, job| {
        job.plugin_id != plugin_id || job.vm_instance.as_deref() != Some(vm_instance)
    });
}

/// Disable, reload or unload ends every stream of the plugin; its workers stop at their next chunk.
pub(super) fn drop_plugin_jobs(plugin_id: &str) {
    let plugin_id = normalize_plugin_id(plugin_id);
    STREAM_JOBS
        .lock()
        .retain(|_, job| job.plugin_id != plugin_id);
}

pub(super) fn drop_all_jobs() {
    STREAM_JOBS.lock().clear();
}

fn build_fetch_client() -> Result<reqwest::Client, String> {
    #[cfg(test)]
    FETCH_CLIENT_BUILDS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

    fetch_client_builder()
        .build()
        .map_err(|e| format!("client: {e}"))
}

fn fetch_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .pool_idle_timeout(FETCH_CLIENT_IDLE_TIMEOUT)
        .tcp_keepalive(Some(FETCH_CLIENT_TCP_KEEPALIVE))
}

fn fetch_client() -> Result<&'static reqwest::Client, String> {
    if physical::current().is_some() {
        DECISION_FETCH_CLIENT.as_ref()
    } else {
        FETCH_CLIENT.as_ref()
    }
    .map_err(Clone::clone)
}

fn request_build_error(error: reqwest::Error) -> String {
    if physical::current().is_some() {
        "invalid fetch request".into()
    } else {
        format!("request failed: {error}")
    }
}

fn transport_error(stage: &str, error: reqwest::Error) -> String {
    if physical::current().is_some() {
        stage.into()
    } else {
        format!("{stage}: {error}")
    }
}

fn fetch_timeout(opts: &FetchOpts) -> Duration {
    Duration::from_millis(
        opts.timeout_ms
            .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
            .clamp(1, MAX_FETCH_TIMEOUT_MS),
    )
}

fn request_builder(client: &reqwest::Client, opts: &FetchOpts) -> reqwest::RequestBuilder {
    request_builder_with_timeout(client, opts, fetch_timeout(opts))
}

fn stream_timeout(opts: &FetchOpts) -> Duration {
    Duration::from_millis(
        opts.timeout_ms
            .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
            .clamp(1, MAX_STREAM_TIMEOUT_MS),
    )
}

fn request_builder_with_timeout(
    client: &reqwest::Client,
    opts: &FetchOpts,
    timeout: Duration,
) -> reqwest::RequestBuilder {
    let timeout = physical::deadline().map_or(timeout, |deadline| {
        timeout.min(deadline.saturating_duration_since(std::time::Instant::now()))
    });
    let method = reqwest::Method::from_bytes(
        opts.method
            .as_deref()
            .unwrap_or("GET")
            .to_uppercase()
            .as_bytes(),
    )
    .unwrap_or(reqwest::Method::GET);
    let mut req = client.request(method, &opts.url).timeout(timeout);
    for (k, v) in &opts.headers {
        req = match reqwest::header::HeaderValue::from_str(v) {
            Ok(mut value) => {
                value.set_sensitive(true);
                req.header(k, value)
            }
            Err(_) => req.header(k, v),
        };
    }
    if let Some(b) = &opts.body {
        req = req.body(b.clone());
    }
    req
}

fn run_sync(opts_json: &str) -> String {
    let result = std::panic::catch_unwind(|| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("fetch runtime: {e}"))?;
        runtime.block_on(run_async(opts_json))
    });

    match result {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => err(&e),
        Err(_) => err("fetch worker panicked"),
    }
}

async fn run_async(opts_json: &str) -> Result<String, String> {
    let opts: FetchOpts = match serde_json::from_str(opts_json) {
        Ok(o) => o,
        Err(e) => return Ok(err(&format!("bad fetch opts: {e}"))),
    };
    let req = request_builder(fetch_client()?, &opts)
        .build()
        .map_err(request_build_error)?;
    physical::before_request().map_err(|_| "decision request refused".to_string())?;
    #[cfg(any(test, feature = "test-support"))]
    if let Some(reply) = fetch_test_port::answer(&req) {
        return Ok(reply);
    }
    match fetch_client()?.execute(req).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let headers: HashMap<String, String> = resp
                .headers()
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
                .collect();
            let mut body = Vec::new();
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = match chunk {
                    Ok(chunk) => chunk,
                    Err(error) => return Ok(err(&transport_error("response read failed", error))),
                };
                if body.len().saturating_add(chunk.len()) > MAX_FETCH_BODY_BYTES {
                    return Ok(err("fetch response exceeds the 4 MiB limit"));
                }
                body.extend_from_slice(&chunk);
            }
            let body = String::from_utf8_lossy(&body).into_owned();
            Ok(serde_json::to_string(&FetchResult {
                status: Some(status),
                headers: Some(headers),
                body: Some(body),
                error: None,
            })
            .unwrap_or_else(|_| "null".into()))
        }
        Err(e) => Ok(err(&transport_error("request failed", e))),
    }
}

fn run_stream_worker(job_id: String, opts_json: String) {
    let result = std::panic::catch_unwind(|| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("stream runtime: {e}"))?;
        runtime.block_on(run_stream_async(job_id.clone(), opts_json))
    });

    let error = match result {
        Ok(Ok(())) => None,
        Ok(Err(e)) => Some(e),
        Err(_) => Some("fetch stream worker panicked".to_string()),
    };
    if let Some(error) = error {
        finish_stream_job(&job_id, Some(error));
    }
}

async fn run_stream_async(job_id: String, opts_json: String) -> Result<(), String> {
    let opts: FetchOpts =
        serde_json::from_str(&opts_json).map_err(|e| format!("bad fetch opts: {e}"))?;
    let req = request_builder_with_timeout(fetch_client()?, &opts, stream_timeout(&opts))
        .build()
        .map_err(request_build_error)?;
    physical::before_request().map_err(|_| "decision request refused".to_string())?;

    let resp = fetch_client()?
        .execute(req)
        .await
        .map_err(|e| transport_error("request failed", e))?;
    set_stream_status(&job_id, resp.status().as_u16());

    let mut stream = resp.bytes_stream();
    let mut pending_utf8 = Vec::new();
    while let Some(next) = stream.next().await {
        match next {
            Ok(bytes) => {
                if let Some(chunk) = decode_utf8_prefix(&mut pending_utf8, &bytes) {
                    if !push_stream_chunk(&job_id, chunk) {
                        return Ok(());
                    }
                }
            }
            Err(e) => return Err(transport_error("stream failed", e)),
        }
    }
    if let Some(chunk) = flush_utf8_remainder(&mut pending_utf8) {
        if !push_stream_chunk(&job_id, chunk) {
            return Ok(());
        }
    }
    finish_stream_job(&job_id, None);
    Ok(())
}

#[derive(ts_rs::TS)]
struct StreamPollResponse {
    chunks: Vec<String>,
    done: bool,
    #[ts(optional)]
    status: Option<u16>,
    #[ts(optional)]
    error: Option<String>,
}

fn normalize_plugin_id(plugin_id: &str) -> String {
    if plugin_id.is_empty() {
        "anonymous".to_string()
    } else {
        plugin_id.to_string()
    }
}

fn start_stream_job(plugin_id: &str, vm_instance: Option<&str>) -> Result<String, String> {
    let plugin_id = normalize_plugin_id(plugin_id);
    let mut jobs = STREAM_JOBS.lock();
    jobs.retain(|_, job| !job.done || !job.chunks.is_empty());
    if jobs.len() >= MAX_STREAM_JOBS {
        return Err("too many fetch stream jobs".to_string());
    }

    let job_id = format!("fetch:{plugin_id}:{}", uuid::Uuid::new_v4().simple());
    let owner = super::chatbackend::session::current_session_owner(&plugin_id)
        .or_else(|| vm_instance.map(str::to_owned));
    jobs.insert(
        job_id.clone(),
        StreamJob {
            plugin_id,
            vm_instance: owner,
            wake: super::chatbackend::session::current_wake(),
            ..StreamJob::default()
        },
    );
    Ok(job_id)
}

fn decode_utf8_prefix(pending: &mut Vec<u8>, frame: &[u8]) -> Option<String> {
    pending.extend_from_slice(frame);
    match std::str::from_utf8(pending) {
        Ok(valid) => {
            let out = valid.to_string();
            pending.clear();
            (!out.is_empty()).then_some(out)
        }
        Err(e) if e.error_len().is_none() => {
            let valid_up_to = e.valid_up_to();
            if valid_up_to == 0 {
                return None;
            }
            let out = std::str::from_utf8(&pending[..valid_up_to])
                .unwrap_or_default()
                .to_string();
            let tail = pending[valid_up_to..].to_vec();
            *pending = tail;
            Some(out)
        }
        Err(_) => {
            let out = String::from_utf8_lossy(pending).to_string();
            pending.clear();
            (!out.is_empty()).then_some(out)
        }
    }
}

fn flush_utf8_remainder(pending: &mut Vec<u8>) -> Option<String> {
    if pending.is_empty() {
        None
    } else {
        let out = String::from_utf8_lossy(pending).to_string();
        pending.clear();
        Some(out)
    }
}

fn set_stream_status(job_id: &str, status: u16) {
    if let Some(job) = STREAM_JOBS.lock().get_mut(job_id) {
        job.status = Some(status);
    }
}

fn push_stream_chunk(job_id: &str, chunk: String) -> bool {
    if let Some(job) = STREAM_JOBS.lock().get_mut(job_id) {
        if job.done {
            return false;
        }
        wake_stream_session(job);
        let chunk_bytes = chunk.len();
        if job.buffered_bytes.saturating_add(chunk_bytes) > MAX_STREAM_JOB_BUFFERED_BYTES {
            job.done = true;
            job.error = Some("fetch stream buffer limit exceeded".to_string());
            return false;
        }
        job.buffered_bytes += chunk_bytes;
        job.chunks.push(chunk);
        true
    } else {
        false
    }
}

fn finish_stream_job(job_id: &str, error: Option<String>) {
    if let Some(job) = STREAM_JOBS.lock().get_mut(job_id) {
        job.done = true;
        job.error = error;
        wake_stream_session(job);
    }
}

/// A stored permit survives until the session's poll loop next waits, so no chunk is missed.
fn wake_stream_session(job: &StreamJob) {
    if let Some(wake) = &job.wake {
        wake.notify_one();
    }
}

#[cfg(test)]
mod physical_tests;
#[cfg(test)]
mod tests;

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    FetchOpts::export_all(config)?;
    FetchResult::export_all(config)?;
    StreamPollResponse::export_all(config)?;
    Ok(())
}
