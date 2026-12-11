use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use codeterm_browser::runtime_settings::{
    self, BrowserChoice, BrowserInstallFailure, BrowserRuntimeView, RuntimeSettings,
};
use md5::{Digest, Md5};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::io::Write;

use super::surface::SurfaceRuntimeRegistry;
use super::ServiceContext;

const MAX_ARCHIVE: u64 = 1024 * 1024 * 1024;
const MANIFEST: &str =
    "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json";

#[derive(Clone, Serialize)]
pub struct InstallResponse {
    pub operation_id: String,
}

#[derive(Clone)]
struct Job {
    response: InstallResponse,
    phase: &'static str,
    cancel: Arc<InstallCancel>,
}

struct InstallCancel {
    state: AtomicU8,
    signal: tokio::sync::watch::Sender<bool>,
}

impl InstallCancel {
    fn new() -> Self {
        Self {
            state: AtomicU8::new(0),
            signal: tokio::sync::watch::channel(false).0,
        }
    }
    fn cancel(&self) -> bool {
        if self
            .state
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            self.signal.send_replace(true);
            true
        } else {
            false
        }
    }
    fn is_cancelled(&self) -> bool {
        self.state.load(Ordering::Acquire) == 1
    }
    fn commit(&self) -> bool {
        self.state
            .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
}

#[derive(Default)]
struct Jobs {
    active: Mutex<Option<Job>>,
    last_failure: Mutex<Option<BrowserInstallFailure>>,
}

#[derive(Deserialize)]
struct Metadata {
    size: String,
    #[serde(rename = "md5Hash")]
    md5: String,
    crc32c: String,
}

struct InstallContext<'a> {
    svc: &'a ServiceContext,
    job: &'a InstallResponse,
    client: &'a reqwest::Client,
    root: &'a Path,
    stage: &'a Path,
    platform: &'a str,
    cancel: &'a InstallCancel,
    deadline: tokio::time::Instant,
}

impl ServiceContext {
    fn browser_registry(&self) -> &Arc<SurfaceRuntimeRegistry> {
        self.ext::<Arc<SurfaceRuntimeRegistry>>()
    }

    fn browser_settings(&self) -> Result<Arc<RuntimeSettings>, String> {
        self.browser_registry()
            .browser_settings()
            .ok_or_else(|| "Browser runtime is unavailable".into())
    }

    fn resume_waiting_browsers(&self) {
        let registry = self.browser_registry().clone();
        crate::async_runtime::spawn(async move {
            registry.recheck_browsers().await;
        });
    }

    pub fn browser_runtime_view(&self) -> Result<BrowserRuntimeView, String> {
        let mut view = self.browser_settings()?.view();
        if let Some(job) = self.ext_or_init(Jobs::default).active.lock().as_ref() {
            if view.status == "needs_browser" {
                view.status = "installing";
            }
            view.operation_id = Some(job.response.operation_id.clone());
            view.phase = Some(job.phase.to_string());
        }
        if view.status == "needs_browser" {
            view.failure = self.ext_or_init(Jobs::default).last_failure.lock().clone();
        }
        Ok(view)
    }

    pub fn browser_runtime_choice(
        &self,
        choice: BrowserChoice,
        path: Option<PathBuf>,
    ) -> Result<BrowserRuntimeView, String> {
        self.browser_settings()?.set(choice, path)?;
        *self.ext_or_init(Jobs::default).last_failure.lock() = None;
        self.resume_waiting_browsers();
        self.browser_runtime_view()
    }

    pub fn browser_runtime_recheck(&self) -> Result<BrowserRuntimeView, String> {
        let view = self.browser_runtime_view()?;
        self.resume_waiting_browsers();
        Ok(view)
    }

    pub fn browser_runtime_install(&self) -> Result<InstallResponse, String> {
        let settings = self.browser_settings()?;
        let jobs = self.ext_or_init(Jobs::default);
        let mut active = jobs.active.lock();
        if let Some(job) = active.as_ref() {
            return Ok(job.response.clone());
        }
        let view = settings.view();
        if runtime_settings::platform().is_none() {
            return Err("Browser installation is not supported on this platform".into());
        }
        let next_choice = install_choice(view.choice, view.status == "needs_browser")
            .ok_or("Choose an unavailable Domios browser before installing")?;
        if next_choice != view.choice {
            settings.set(next_choice, None)?;
        }
        let response = InstallResponse {
            operation_id: uuid::Uuid::new_v4().to_string(),
        };
        let cancel = Arc::new(InstallCancel::new());
        *jobs.last_failure.lock() = None;
        *active = Some(Job {
            response: response.clone(),
            phase: "downloading",
            cancel: cancel.clone(),
        });
        drop(active);
        emit(self, &response, "downloading", None, None);
        let service = self.clone();
        let task = response.clone();
        crate::async_runtime::spawn(async move {
            let worker_service = service.clone();
            let worker_task = task.clone();
            let cleanup_stage = settings.root().join(format!("stage-{}", task.operation_id));
            let result = match tokio::task::spawn_blocking(move || {
                crate::async_runtime::block_on(install(
                    &worker_service,
                    &settings,
                    &worker_task,
                    cancel,
                ))
            })
            .await
            {
                Ok(result) => result,
                Err(error) => {
                    let _ =
                        tokio::task::spawn_blocking(move || std::fs::remove_dir_all(cleanup_stage))
                            .await;
                    Err(format!("Browser installer worker failed: {error}"))
                }
            };
            let failure = result.as_ref().err().map(|error| {
                let cancelled = error.contains("cancelled");
                let message = if cancelled {
                    "Browser installation was cancelled."
                } else if error.contains("checksum") {
                    "The browser download failed verification. Please try again."
                } else {
                    "Could not install the browser. Check your connection and try again."
                };
                BrowserInstallFailure {
                    code: if cancelled {
                        "browser_install_cancelled"
                    } else {
                        "browser_install_failed"
                    },
                    message: message.into(),
                    operation_id: task.operation_id.clone(),
                }
            });
            {
                let jobs = service.ext_or_init(Jobs::default);
                let mut active = jobs.active.lock();
                *jobs.last_failure.lock() = failure.clone();
                *active = None;
            }
            match result {
                Ok(version) => {
                    service.resume_waiting_browsers();
                    emit(&service, &task, "completed", Some(&version), None);
                }
                Err(error) => {
                    log::debug!("[browser] installation failed: {error}");
                    emit(
                        &service,
                        &task,
                        "failed",
                        None,
                        failure.as_ref().map(|failure| failure.message.as_str()),
                    );
                }
            }
        });
        Ok(response)
    }

    pub fn browser_runtime_cancel(&self) -> bool {
        self.ext_or_init(Jobs::default)
            .active
            .lock()
            .as_ref()
            .is_some_and(|job| job.cancel.cancel())
    }
}

fn emit(
    svc: &ServiceContext,
    job: &InstallResponse,
    phase: &'static str,
    version: Option<&str>,
    error: Option<&str>,
) {
    if let Some(active) = svc
        .ext_or_init(Jobs::default)
        .active
        .lock()
        .as_mut()
        .filter(|active| active.response.operation_id == job.operation_id)
    {
        active.phase = phase;
    }
    svc.ui.emit("browser-runtime-install", serde_json::json!({"operation_id": job.operation_id, "phase": phase, "version": version, "error": error}));
}

fn valid_version(version: &str) -> bool {
    let parts: Vec<_> = version.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|part| {
            !part.is_empty() && part.len() <= 6 && part.bytes().all(|b| b.is_ascii_digit())
        })
}

fn install_choice(choice: BrowserChoice, missing: bool) -> Option<BrowserChoice> {
    if !missing {
        return None;
    }
    match choice {
        BrowserChoice::Auto | BrowserChoice::Bundled => Some(choice),
        BrowserChoice::System => Some(BrowserChoice::Bundled),
        BrowserChoice::Custom => None,
    }
}

async fn bounded(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    response = response
        .error_for_status()
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if bytes.len().saturating_add(chunk.len()) > max {
            return Err("download metadata is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn crc_table() -> [u32; 256] {
    let mut table = [0; 256];
    for (index, entry) in table.iter_mut().enumerate() {
        let mut value = index as u32;
        for _ in 0..8 {
            value = if value & 1 == 1 {
                (value >> 1) ^ 0x82f63b78
            } else {
                value >> 1
            };
        }
        *entry = value;
    }
    table
}

fn crc_update(mut crc: u32, bytes: &[u8], table: &[u32; 256]) -> u32 {
    for byte in bytes {
        crc = table[((crc as u8) ^ *byte) as usize] ^ (crc >> 8);
    }
    crc
}

fn checksums_match(received: u64, size: u64, md5: &[u8], crc: u32, metadata: &Metadata) -> bool {
    received == size
        && STANDARD.encode(md5) == metadata.md5
        && STANDARD.encode((!crc).to_be_bytes()) == metadata.crc32c
}

async fn install(
    svc: &ServiceContext,
    settings: &RuntimeSettings,
    job: &InstallResponse,
    cancel: Arc<InstallCancel>,
) -> Result<String, String> {
    let platform = runtime_settings::platform().ok_or("unsupported platform")?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|error| error.to_string())?;
    codeterm_util::private_file::create_dir_all(settings.root())
        .map_err(|error| error.to_string())?;
    let stage = settings.root().join(format!("stage-{}", job.operation_id));
    std::fs::create_dir(&stage).map_err(|error| error.to_string())?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(900);
    let context = InstallContext {
        svc,
        job,
        client: &client,
        root: settings.root(),
        stage: &stage,
        platform,
        cancel: &cancel,
        deadline,
    };
    let result = prepare_and_install(&context).await;
    if let Err(error) = std::fs::remove_dir_all(&stage) {
        log::warn!("[browser] could not remove installer staging directory: {error}");
    }
    result
}

async fn cancellable<T>(
    cancel: &InstallCancel,
    deadline: tokio::time::Instant,
    work: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    if cancel.is_cancelled() {
        return Err("installation cancelled".into());
    }
    let mut cancelled = cancel.signal.subscribe();
    tokio::select! {
        _ = cancelled.wait_for(|value| *value) => Err("installation cancelled".into()),
        _ = tokio::time::sleep_until(deadline) => Err("browser installation exceeded its deadline".into()),
        result = work => result,
    }
}

async fn prepare_and_install(context: &InstallContext<'_>) -> Result<String, String> {
    let manifest = cancellable(context.cancel, context.deadline, async {
        bounded(
            context
                .client
                .get(MANIFEST)
                .send()
                .await
                .map_err(|error| error.to_string())?,
            1024 * 1024,
        )
        .await
    })
    .await?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&manifest).map_err(|error| error.to_string())?;
    let version = manifest
        .pointer("/channels/Stable/version")
        .and_then(serde_json::Value::as_str)
        .filter(|version| valid_version(version))
        .ok_or("Invalid Chrome for Testing version")?
        .to_string();
    let object = format!(
        "{version}/{}/chrome-{}.zip",
        context.platform, context.platform
    );
    let metadata_url = format!(
        "https://storage.googleapis.com/storage/v1/b/chrome-for-testing-public/o/{}",
        object.replace('/', "%2F")
    );
    let metadata = cancellable(context.cancel, context.deadline, async {
        bounded(
            context
                .client
                .get(metadata_url)
                .send()
                .await
                .map_err(|error| error.to_string())?,
            1024 * 1024,
        )
        .await
    })
    .await?;
    let metadata: Metadata =
        serde_json::from_slice(&metadata).map_err(|error| error.to_string())?;
    let size: u64 = metadata
        .size
        .parse()
        .map_err(|_| "Invalid browser archive size")?;
    if size == 0 || size > MAX_ARCHIVE {
        return Err("Browser archive exceeds the download limit".into());
    }
    install_staged(context, &object, &metadata, size, &version).await?;
    Ok(version)
}

async fn install_staged(
    context: &InstallContext<'_>,
    object: &str,
    metadata: &Metadata,
    size: u64,
    version: &str,
) -> Result<(), String> {
    let url = format!("https://storage.googleapis.com/chrome-for-testing-public/{object}");
    let mut response = cancellable(context.cancel, context.deadline, async {
        context
            .client
            .get(url)
            .send()
            .await
            .map_err(|error| error.to_string())?
            .error_for_status()
            .map_err(|error| error.to_string())
    })
    .await?;
    let archive = context.stage.join("download.zip");
    let mut file = std::fs::File::create(&archive).map_err(|error| error.to_string())?;
    let mut digest = Md5::new();
    let table = crc_table();
    let mut crc = !0u32;
    let mut received = 0u64;
    while let Some(chunk) = cancellable(context.cancel, context.deadline, async {
        response.chunk().await.map_err(|error| error.to_string())
    })
    .await?
    {
        received = received
            .checked_add(chunk.len() as u64)
            .ok_or("archive size overflow")?;
        if received > size || received > MAX_ARCHIVE {
            return Err("Browser archive exceeds the expected size".into());
        }
        digest.update(&chunk);
        crc = crc_update(crc, &chunk, &table);
        file.write_all(&chunk).map_err(|error| error.to_string())?;
    }
    file.flush().map_err(|error| error.to_string())?;
    drop(file);
    emit(context.svc, context.job, "verifying", Some(version), None);
    if !checksums_match(received, size, &digest.finalize(), crc, metadata) {
        return Err("Browser download failed its published checksum verification".into());
    }
    emit(context.svc, context.job, "installing", Some(version), None);
    let destination = context.stage.join("current");
    std::fs::create_dir(&destination).map_err(|error| error.to_string())?;
    let extraction =
        codeterm_team_package::safe_extract::extract_zip_file(&archive, &destination, || {
            context.cancel.is_cancelled() || tokio::time::Instant::now() >= context.deadline
        });
    if extraction.is_err()
        && !context.cancel.is_cancelled()
        && tokio::time::Instant::now() >= context.deadline
    {
        return Err("browser installation exceeded its deadline".into());
    }
    extraction?;
    emit(context.svc, context.job, "verifying", Some(version), None);
    let binary = runtime_settings::installed_binary(context.stage, context.platform);
    let found = codeterm_browser::identity::probe_binary_version(
        codeterm_browser::locator::HostOs::current(),
        &binary,
    )
    .await;
    if found.as_deref() != Some(version) {
        return Err("The installed browser did not report the expected version".into());
    }
    let mut version_file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination.join("version"))
        .map_err(|error| error.to_string())?;
    version_file
        .write_all(version.as_bytes())
        .map_err(|error| error.to_string())?;
    drop(version_file);
    if tokio::time::Instant::now() >= context.deadline {
        return Err("browser installation exceeded its deadline".into());
    }
    if !context.cancel.commit() {
        return Err("installation cancelled".into());
    }
    let active = context.root.join("current");
    let previous = context
        .root
        .join(format!("previous-{}", context.job.operation_id));
    let had_previous = match std::fs::symlink_metadata(&active) {
        Ok(_) => {
            std::fs::rename(&active, &previous)
                .map_err(|error| format!("Could not preserve the previous browser: {error}"))?;
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(format!("Could not inspect the previous browser: {error}")),
    };
    if let Err(error) = std::fs::rename(&destination, &active) {
        if had_previous {
            std::fs::rename(&previous, &active).map_err(|rollback| format!("Could not activate browser: {error}; could not restore previous browser: {rollback}"))?;
        }
        return Err(format!("Could not activate browser: {error}"));
    }
    if had_previous {
        let removal = if std::fs::symlink_metadata(&previous)
            .is_ok_and(|metadata| metadata.file_type().is_symlink())
        {
            std::fs::remove_file(&previous)
        } else {
            std::fs::remove_dir_all(&previous)
        };
        if let Err(error) = removal {
            log::warn!("[browser] could not remove previous browser directory: {error}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
