use super::cdp::{CdpClient, PageChannel, CONNECT_DEADLINE};
use super::cdp_wire::{parse_targets, pick_page_target, EventFilter, SessionFilter};
use super::identity::{
    chrome_identity, family_for_binary, launch_user_agent, parse_browser_version_reply,
    probe_binary_version, HostIdentity,
};
use super::launch::{launch_args, validate_loopback_endpoint, LaunchSpec};
use super::locator::{locate, HostOs, LocatedBrowser};
#[cfg(test)]
use super::process::CLOSE_DEADLINE;
use super::process::{BrowserProcess, CloseOutcome, KILL_DEADLINE, READY_DEADLINE};
use super::profile::{
    foreign_profile_error, ProfileKind, ProfileLayout, ProfileLease, SharedBrowser,
};
use super::screencast::{FrameHub, ScreencastDriver};
use super::viewport::Viewport;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrowserMode {
    Launched { profile: ProfileKind },
    Attached { http_base: String },
}

impl BrowserMode {
    pub fn profile_label(&self) -> &str {
        match self {
            Self::Launched { profile } => profile.label(),
            Self::Attached { .. } => "attached",
        }
    }
}

/// One browser connection: a launched or attached Chromium, its CDP socket and tracked page.
pub struct Runtime {
    pub mode: BrowserMode,
    pub endpoint: String,
    pub binary: Option<PathBuf>,
    pub process: Option<Arc<BrowserProcess>>,
    pub client: CdpClient,
    pub page: PageChannel,
    pub window_id: Option<i64>,
    lease: Mutex<Option<ProfileLease>>,
    _screencast: ScreencastDriver,
}

impl Runtime {
    pub fn is_alive(&self) -> bool {
        self.client.close_reason().is_none()
            && self
                .process
                .as_ref()
                .is_none_or(|process| process.exit_status().is_none())
    }
}

pub(super) async fn launch(
    configured_binary: Option<PathBuf>,
    selected: Option<LocatedBrowser>,
    layout: &ProfileLayout,
    profile: ProfileKind,
    exclusive: bool,
    viewport: Viewport,
    frames: Arc<FrameHub>,
) -> Result<Runtime, String> {
    let layout = layout.clone();
    tokio::spawn(async move {
        let dir = layout.dir_for(&profile);
        let launch_profile = profile.clone();
        let launch_dir = dir.clone();
        let lease = ProfileLease::acquire_with(dir, exclusive, move || async move {
            launch_shared(
                configured_binary,
                selected,
                launch_dir,
                launch_profile,
                exclusive,
                viewport,
            )
            .await
        })
        .await?;
        from_lease(lease, viewport, frames).await
    })
    .await
    .map_err(|error| format!("browser surface launch task failed: {error}"))?
}

async fn launch_shared(
    configured_binary: Option<PathBuf>,
    selected: Option<LocatedBrowser>,
    profile_dir: PathBuf,
    profile: ProfileKind,
    exclusive: bool,
    viewport: Viewport,
) -> Result<SharedBrowser, String> {
    let located = match selected {
        Some(located) => located,
        None => tokio::task::spawn_blocking(move || locate(configured_binary.as_deref()))
            .await
            .map_err(|error| format!("browser lookup task failed: {error}"))?
            .map_err(|error| error.to_string())?,
    };
    match &profile {
        ProfileKind::Clean { .. } => tokio::fs::create_dir_all(&profile_dir)
            .await
            .map_err(|error| format!("create temporary browser session: {error}"))?,
        ProfileKind::Named { name } => {
            let metadata = tokio::fs::symlink_metadata(&profile_dir)
                .await
                .map_err(|_| format!("profile {name} does not exist; ask the user to create it"))?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(format!("profile {name} must be a real profile directory"));
            }
            if exclusive && super::profile::instance::is_ephemeral(&profile_dir).await {
                return Err("Blueprints require a persistent named browser profile".into());
            }
        }
    }
    let host_os = HostOs::current();
    let family = family_for_binary(located.family, &located.binary);
    let launch_ua = probe_binary_version(host_os, &located.binary)
        .await
        .and_then(|version| launch_user_agent(&version, host_os, family));
    let args = launch_args(&LaunchSpec {
        profile_dir: &profile_dir,
        width: viewport.width,
        height: viewport.height,
        initial_url: "about:blank",
        user_agent: launch_ua.as_deref(),
        os: host_os,
        family,
    });
    let process = match BrowserProcess::spawn(&located.binary, &args, READY_DEADLINE).await {
        Ok(process) => Arc::new(process),
        Err(error) => {
            if !error.process_may_be_running {
                discard_profile(&profile, &profile_dir).await;
            }
            if !error.process_may_be_running {
                let binary = located.binary.clone();
                let still_usable =
                    tokio::task::spawn_blocking(move || super::runtime_settings::usable(&binary))
                        .await
                        .unwrap_or(false);
                if error.executable_unavailable() || !still_usable {
                    return Err("browser_runtime_missing: The selected browser is no longer available; choose a browser in Settings and recheck.".into());
                }
            }
            let detail = foreign_profile_error(&profile_dir, &error.to_string());
            return Err(format!(
                "{detail} (binary {}; profile {})",
                located.binary.display(),
                profile_dir.display(),
            ));
        }
    };
    let client = match CdpClient::connect(process.endpoint()).await {
        Ok(client) => client,
        Err(error) => {
            process.kill();
            let confirmed_exit = process
                .wait_exit_until(Instant::now() + KILL_DEADLINE)
                .await
                .is_some();
            if confirmed_exit || !cfg!(target_os = "macos") {
                discard_profile(&profile, &profile_dir).await;
            }
            return Err(error);
        }
    };
    let startup_targets = collect_startup_page_targets(&client).await;
    let mut exit = process.exit_watch();
    let mut closed = client.closed();
    let monitor = client.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = exit.wait_for(Option::is_some) => monitor.close("shared Chromium process exited"),
            _ = closed.wait_for(Option::is_some) => {},
        }
    });
    Ok(SharedBrowser {
        client,
        process: Some(process),
        binary: Some(located.binary),
        profile,
        dir: profile_dir,
        startup_targets: Mutex::new(startup_targets),
    })
}

pub(crate) async fn collect_startup_page_targets(client: &CdpClient) -> Vec<String> {
    let Ok(result) = client.send("Target.getTargets", json!({})).await else {
        return Vec::new();
    };
    parse_targets(&result)
        .into_iter()
        .filter(|target| target.kind == "page" && !target.url.starts_with("devtools://"))
        .map(|target| target.target_id)
        .collect()
}

pub(crate) async fn from_lease(
    mut lease: ProfileLease,
    viewport: Viewport,
    frames: Arc<FrameHub>,
) -> Result<Runtime, String> {
    let browser = lease.browser.clone();
    let (page, window_id) = prepare(&browser.client, Some(viewport)).await?;
    lease
        .bind_target(page.target_id().to_string(), page.session_id().to_string())
        .await;
    let screencast = ScreencastDriver::spawn(page.clone(), frames);
    Ok(Runtime {
        mode: BrowserMode::Launched {
            profile: browser.profile.clone(),
        },
        endpoint: browser.client.endpoint().to_string(),
        binary: browser.binary.clone(),
        process: browser.process.clone(),
        client: browser.client.clone(),
        page,
        window_id,
        lease: Mutex::new(Some(lease)),
        _screencast: screencast,
    })
}

pub(super) async fn attach(http_base: &str, frames: Arc<FrameHub>) -> Result<Runtime, String> {
    validate_loopback_endpoint(http_base, &["http"])?;
    let version_url = format!("{}/json/version", http_base.trim_end_matches('/'));
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(CONNECT_DEADLINE)
        .build()
        .map_err(|error| format!("http client: {error}"))?;
    let body: Value = http
        .get(&version_url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("GET {version_url}: {error}"))?
        .json()
        .await
        .map_err(|error| format!("GET {version_url}: {error}"))?;
    let endpoint = version_endpoint(&body)?;
    let (client, page, window_id) = connect(&endpoint, None).await?;
    let screencast = ScreencastDriver::spawn(page.clone(), frames);
    Ok(Runtime {
        mode: BrowserMode::Attached {
            http_base: http_base.to_string(),
        },
        endpoint,
        binary: None,
        process: None,
        client,
        page,
        window_id,
        lease: Mutex::new(None),
        _screencast: screencast,
    })
}

/// `/json/version` body → the browser WebSocket endpoint, loopback only.
pub fn version_endpoint(body: &Value) -> Result<String, String> {
    let endpoint = body
        .get("webSocketDebuggerUrl")
        .and_then(Value::as_str)
        .ok_or("/json/version has no webSocketDebuggerUrl")?;
    validate_loopback_endpoint(endpoint, &["ws"])?;
    Ok(endpoint.to_string())
}

/// `owned_viewport` is `None` for an attached app, whose window and emulation we never touch.
async fn connect(
    endpoint: &str,
    owned_viewport: Option<Viewport>,
) -> Result<(CdpClient, PageChannel, Option<i64>), String> {
    let client = CdpClient::connect(endpoint).await?;
    let prepared = prepare(&client, owned_viewport).await;
    if prepared.is_err() {
        client.close("page setup failed");
    }
    prepared.map(|(page, window_id)| (client, page, window_id))
}

async fn prepare(
    client: &CdpClient,
    owned_viewport: Option<Viewport>,
) -> Result<(PageChannel, Option<i64>), String> {
    let cdp = |error: super::cdp::CdpError| error.to_string();
    let target_id = if owned_viewport.is_some() {
        match create_target(client).await {
            Ok(target) => target,
            Err(error) => {
                client.close("owned target creation failed");
                return Err(error);
            }
        }
    } else {
        let targets = parse_targets(
            &client
                .send("Target.getTargets", json!({}))
                .await
                .map_err(cdp)?,
        );
        match pick_page_target(&targets) {
            Some(target) => target.target_id.clone(),
            None => client
                .send("Target.createTarget", json!({ "url": "about:blank" }))
                .await
                .map_err(cdp)?
                .get("targetId")
                .and_then(Value::as_str)
                .ok_or("Target.createTarget returned no targetId")?
                .to_string(),
        }
    };
    let prepared = prepare_target(client, &target_id, owned_viewport).await;
    if prepared.is_err() && owned_viewport.is_some() {
        let closed = client
            .send("Target.closeTarget", json!({ "targetId": target_id }))
            .await;
        if !matches!(closed, Ok(ref result) if result.get("success").and_then(Value::as_bool) == Some(true))
        {
            client.close("owned target setup failed and its target could not be closed");
        }
    }
    prepared
}

async fn create_target(client: &CdpClient) -> Result<String, String> {
    let mut events = client.subscribe(EventFilter {
        session: SessionFilter::Browser,
        methods: vec!["Target.targetCreated".into()],
    });
    client
        .send("Target.setDiscoverTargets", json!({ "discover": true }))
        .await
        .map_err(|error| error.to_string())?;
    let created = client
        .send(
            "Target.createTarget",
            json!({ "url": "about:blank", "newWindow": true }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let target_id = created
        .get("targetId")
        .and_then(Value::as_str)
        .ok_or("Target.createTarget returned no targetId")?
        .to_string();
    let ready = tokio::time::timeout(CONNECT_DEADLINE, async {
        while let Some(event) = events.recv().await {
            if event
                .params
                .get("targetInfo")
                .and_then(|info| info.get("targetId"))
                .and_then(Value::as_str)
                == Some(target_id.as_str())
            {
                return Ok(());
            }
        }
        Err("CDP closed before target creation was observed")
    })
    .await;
    if !matches!(ready, Ok(Ok(()))) {
        let _ = client
            .send("Target.closeTarget", json!({ "targetId": target_id }))
            .await;
        return Err("target creation event did not arrive before its deadline".into());
    }
    Ok(target_id)
}

async fn prepare_target(
    client: &CdpClient,
    target_id: &str,
    owned_viewport: Option<Viewport>,
) -> Result<(PageChannel, Option<i64>), String> {
    let cdp = |error: super::cdp::CdpError| error.to_string();
    let mut attached = client.subscribe(EventFilter {
        session: SessionFilter::Browser,
        methods: vec!["Target.attachedToTarget".into()],
    });
    let page = client.attach_page(target_id).await.map_err(cdp)?;
    if owned_viewport.is_some() {
        tokio::time::timeout(CONNECT_DEADLINE, async {
            while let Some(event) = attached.recv().await {
                if event.params.get("sessionId").and_then(Value::as_str) == Some(page.session_id())
                {
                    return if event.params["targetInfo"]["targetId"].as_str() == Some(target_id) {
                        Ok(())
                    } else {
                        Err("CDP session was attached to a different target")
                    };
                }
            }
            Err("CDP closed before target attachment was observed")
        })
        .await
        .map_err(|_| "target attachment event did not arrive before its deadline")??;
    }
    page.send("Page.enable", json!({})).await.map_err(cdp)?;
    client
        .send("Target.setDiscoverTargets", json!({ "discover": true }))
        .await
        .map_err(cdp)?;
    let Some(viewport) = owned_viewport else {
        return Ok((page, None));
    };
    let version = client
        .send("Browser.getVersion", json!({}))
        .await
        .map_err(cdp)?;
    if let Some(browser) = parse_browser_version_reply(&version) {
        let host = tokio::task::spawn_blocking(HostIdentity::current)
            .await
            .map_err(|error| format!("host identity task failed: {error}"))?;
        if let Some(override_spec) = chrome_identity(&browser, &host) {
            let params = serde_json::to_value(override_spec)
                .map_err(|error| format!("serialize user agent override: {error}"))?;
            page.send("Emulation.setUserAgentOverride", params)
                .await
                .map_err(cdp)?;
        }
    }
    let window_id = client
        .send(
            "Browser.getWindowForTarget",
            json!({ "targetId": target_id }),
        )
        .await
        .ok()
        .and_then(|result| result.get("windowId").and_then(Value::as_i64));
    apply_viewport(client, &page, window_id, viewport).await?;
    Ok((page, window_id))
}

pub(super) async fn apply_viewport(
    client: &CdpClient,
    page: &PageChannel,
    window_id: Option<i64>,
    viewport: Viewport,
) -> Result<(), String> {
    log::debug!(
        "[browser-viewport] emulation target={} viewport={viewport:?} device={:?}",
        page.target_id(),
        viewport.device_size()
    );
    if let Some(window_id) = window_id {
        let bounds = json!({ "windowId": window_id, "bounds": { "width": viewport.width, "height": viewport.height } });
        if let Err(error) = client.send("Browser.setWindowBounds", bounds).await {
            log::warn!("[browser] setWindowBounds failed: {error}");
        }
    }
    page.send(
        "Emulation.setDeviceMetricsOverride",
        json!({
            "width": viewport.width,
            "height": viewport.height,
            "deviceScaleFactor": viewport.dpr,
            "mobile": viewport.mobile,
            "screenWidth": viewport.width,
            "screenHeight": viewport.height,
        }),
    )
    .await
    .map_err(|error| error.to_string())?;
    let touch = if viewport.mobile {
        json!({"enabled":true,"maxTouchPoints":5})
    } else {
        json!({"enabled":false})
    };
    page.send("Emulation.setTouchEmulationEnabled", touch)
        .await
        .map_err(|error| error.to_string())?;
    page.send(
        "Emulation.setEmitTouchEventsForMouse",
        json!({"enabled":viewport.mobile,"configuration":"mobile"}),
    )
    .await
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// The URL worth reopening after a profile switch: only real web pages, never about:/data:/devtools.
pub fn carry_url(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| url.to_string())
}

pub(super) async fn current_url(runtime: &Runtime) -> Option<String> {
    runtime
        .client
        .send(
            "Target.getTargetInfo",
            json!({ "targetId": runtime.page.target_id() }),
        )
        .await
        .ok()?
        .get("targetInfo")?
        .get("url")?
        .as_str()
        .map(str::to_string)
}

/// Graceful close flushes cookies into a named profile; attach mode only disconnects.
#[cfg(test)]
pub(super) async fn stop(runtime: Arc<Runtime>) -> Option<CloseOutcome> {
    stop_within(runtime, CLOSE_DEADLINE).await
}

#[cfg(test)]
pub(super) async fn stop_discard(runtime: &Arc<Runtime>) -> Result<Option<CloseOutcome>, String> {
    stop_without_dialog_answer(runtime, CLOSE_DEADLINE).await
}

/// `stop` with the graceful window bounded by `deadline` before the tree is killed.
pub(super) async fn stop_within(runtime: Arc<Runtime>, deadline: Duration) -> Option<CloseOutcome> {
    let lease = runtime.lease.lock().take();
    match lease {
        Some(lease) => lease.release(deadline).await,
        None => {
            if matches!(runtime.mode, BrowserMode::Attached { .. }) {
                runtime
                    .client
                    .close("attached browser disconnected by host");
            }
            None
        }
    }
}

pub(super) async fn stop_without_dialog_answer(
    runtime: &Arc<Runtime>,
    deadline: Duration,
) -> Result<Option<CloseOutcome>, String> {
    let lease = runtime.lease.lock().take();
    match lease {
        Some(lease) => match lease.release_without_dialog_answer(deadline).await {
            Ok(outcome) => Ok(outcome),
            Err((lease, error)) => {
                *runtime.lease.lock() = Some(lease);
                Err(error)
            }
        },
        None => {
            if matches!(runtime.mode, BrowserMode::Attached { .. }) {
                runtime
                    .client
                    .close("attached browser disconnected by host");
            }
            Ok(None)
        }
    }
}

async fn discard_profile(profile: &ProfileKind, dir: &Path) {
    if profile.is_persistent() {
        return;
    }
    if let Err(error) = tokio::fs::remove_dir_all(dir).await {
        log::warn!(
            "[browser] throwaway profile {} not removed now, the startup sweep will: {error}",
            dir.display()
        );
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "runtime/shared_tests.rs"]
mod shared_tests;
