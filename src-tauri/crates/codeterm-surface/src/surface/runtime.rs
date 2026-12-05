use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_core::Stream;
use parking_lot::Mutex;
use serde_json::Value;

use super::model::SurfaceError;
use codeterm_browser::screencast::ScreencastFrame;
use codeterm_browser::viewport::ViewportRequest;
use codeterm_browser::BrowserStatus;

pub use codeterm_wire::api_contracts::SurfaceState;

pub use codeterm_wire::api_contracts::NoticeTone;

/// Lets the viewer render a recurring condition in place instead of as a notice bar.
pub use codeterm_wire::api_contracts::NoticeKind;

pub use codeterm_wire::api_contracts::{SurfaceNotice, PREVIEW_PAUSED_TEXT};

#[derive(Debug, Clone)]
pub enum SurfaceEvent {
    State(SurfaceState),
    Frame(Arc<ScreencastFrame>),
    Notice(SurfaceNotice),
    Cursor(String),
}

/// Where a relaunched surface picks up: its last page and, for the browser, its profile.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SurfaceResume {
    pub url: Option<String>,
    pub profile: Option<String>,
}

impl SurfaceResume {
    pub fn is_empty(&self) -> bool {
        self.url.is_none() && self.profile.is_none()
    }
}

/// Dropping the stream disconnects the viewer; the last viewer leaving stops frame production.
pub type SurfaceEvents = Pin<Box<dyn Stream<Item = SurfaceEvent> + Send>>;

/// Who a call acts for: the surface owner, whose pad receives evidence files when it exists.
#[derive(Clone)]
pub struct SurfaceCallCtx {
    pub host: Arc<dyn crate::host::SurfaceHost>,
    pub owner_tab_id: Option<String>,
    pub caller_tab_id: Option<String>,
    pub data_dir: PathBuf,
    /// The calling agent's name when it is not the owner.
    pub actor: Option<String>,
}

impl SurfaceCallCtx {
    /// Blocking: probes the owner's pad on disk.
    pub fn evidence_dir(&self) -> PathBuf {
        evidence_dir(
            self.host.as_ref(),
            &self.data_dir,
            self.owner_tab_id.as_deref(),
        )
    }
}

pub fn evidence_dir(
    host: &dyn crate::host::SurfaceHost,
    data_dir: &Path,
    owner_tab_id: Option<&str>,
) -> PathBuf {
    owner_tab_id
        .and_then(|owner| host.agent_pad(owner))
        .map(|pad| pad.join("screenshots"))
        .unwrap_or_else(|| data_dir.join("browsers").join("screenshots"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AgentCloseMode {
    #[default]
    Normal,
    DiscardUnsaved,
}

/// Side effects a runtime asks core to perform after a call; it never reaches back into core itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SurfaceEffect {
    DeliverAnnotation { id: String, markdown: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceCallOutcome {
    pub result: Value,
    pub effects: Vec<SurfaceEffect>,
}

impl SurfaceCallOutcome {
    pub fn value(result: Value) -> Self {
        Self {
            result,
            effects: Vec::new(),
        }
    }
}

/// One live instance per stream surface tab, created lazily and disposed with the tab.
#[async_trait::async_trait]
pub trait SurfaceRuntime: Send + Sync {
    fn view_only_methods(&self) -> &[&str] {
        &[]
    }

    fn set_owner_name(&self, name: &str);
    fn state(&self) -> SurfaceState;
    /// Registers the viewer and applies its viewport only when it owns the shared page.
    async fn connect(
        self: Arc<Self>,
        viewport: Option<ViewportRequest>,
        viewer: Option<String>,
        viewer_target: Option<String>,
        interactive: bool,
    ) -> SurfaceEvents;
    async fn call(
        &self,
        ctx: &SurfaceCallCtx,
        method: &str,
        args: Value,
    ) -> Result<SurfaceCallOutcome, String>;
    async fn agent_verb(
        &self,
        ctx: &SurfaceCallCtx,
        verb: &str,
        args: &[String],
    ) -> Result<String, String>;
    /// An agent's annotation of an element for the surface owner; `ctx.actor` is its sender.
    async fn annotate(
        &self,
        ctx: &SurfaceCallCtx,
        args: &[String],
    ) -> Result<SurfaceCallOutcome, String> {
        let _ = (ctx, args);
        Err("this surface cannot annotate".into())
    }
    fn annotation_delivered(&self, id: &str);
    /// Resume points worth persisting; `None` when the runtime has nothing to resume.
    fn resume_updates(&self) -> Option<tokio::sync::watch::Receiver<SurfaceResume>> {
        None
    }
    fn browser_status(&self) -> BrowserStatus {
        BrowserStatus::Closed
    }
    async fn recheck_browser(self: Arc<Self>) {}
    fn retire(&self) {}
    async fn dispose(&self);
    async fn close(&self) -> Result<(), SurfaceError> {
        self.dispose().await;
        Ok(())
    }
    /// Agent-initiated close; runtimes may refuse if a dialog or owner Take control blocks it.
    async fn agent_close(
        &self,
        ctx: &SurfaceCallCtx,
        mode: AgentCloseMode,
    ) -> Result<Option<String>, SurfaceError> {
        let _ = (ctx, mode);
        self.close().await?;
        Ok(None)
    }
    /// Daemon exit: dispose with only `graceful` before a kill; false when something was killed.
    async fn shutdown(&self, graceful: Duration) -> bool {
        let _ = graceful;
        self.dispose().await;
        true
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ShutdownReport {
    pub graceful: usize,
    pub killed: usize,
}

/// Closes every runtime at once; one still running at `limit` counts as killed, its job reaps it.
pub async fn shutdown_all(
    runtimes: Vec<Arc<dyn SurfaceRuntime>>,
    graceful: Duration,
    limit: Duration,
) -> ShutdownReport {
    let closing = runtimes.into_iter().map(|runtime| async move {
        tokio::time::timeout(limit, runtime.shutdown(graceful))
            .await
            .unwrap_or(false)
    });
    let closed = futures_util::future::join_all(closing).await;
    let graceful = closed.iter().filter(|closed| **closed).count();
    ShutdownReport {
        graceful,
        killed: closed.len() - graceful,
    }
}

/// The SSE event name and JSON `data` line for one stream event.
pub fn sse_payload(event: &SurfaceEvent) -> (&'static str, String) {
    match event {
        SurfaceEvent::State(state) => ("state", serde_json::to_string(state).unwrap_or_default()),
        SurfaceEvent::Frame(frame) => (
            "frame",
            serde_json::json!({
                "data": frame.encoded_jpeg().as_ref(),
                "metadata": frame.metadata,
            })
            .to_string(),
        ),
        SurfaceEvent::Notice(notice) => {
            ("notice", serde_json::to_string(notice).unwrap_or_default())
        }
        SurfaceEvent::Cursor(cursor) => (
            "cursor",
            serde_json::json!({ "cursor": cursor }).to_string(),
        ),
    }
}

pub trait SurfaceRuntimeFactory: Send + Sync {
    /// Must stay cheap: nothing launches until the runtime is first used, which applies `resume`.
    fn create(
        &self,
        owner_name: &str,
        owner_scope: &str,
        resume: Option<SurfaceResume>,
    ) -> Arc<dyn SurfaceRuntime>;
}

struct Instance {
    runtime_name: String,
    runtime: Arc<dyn SurfaceRuntime>,
}

/// Core surface runtimes keyed by the name a manifest declares, and the live instance per tab.
pub struct SurfaceRuntimeRegistry {
    factories: HashMap<String, Arc<dyn SurfaceRuntimeFactory>>,
    instances: Mutex<HashMap<String, Instance>>,
    browser: Option<Arc<super::browser::BrowserRuntimeFactory>>,
    stopping: AtomicBool,
}

impl SurfaceRuntimeRegistry {
    pub fn new(factories: HashMap<String, Arc<dyn SurfaceRuntimeFactory>>) -> Self {
        Self {
            factories,
            instances: Mutex::new(HashMap::new()),
            browser: None,
            stopping: AtomicBool::new(false),
        }
    }

    pub fn with_builtin_runtimes(data_dir: &Path) -> Self {
        let mut factories: HashMap<String, Arc<dyn SurfaceRuntimeFactory>> = HashMap::new();
        let browser = Arc::new(super::browser::BrowserRuntimeFactory::new(data_dir));
        factories.insert(super::browser::BROWSER_RUNTIME.to_string(), browser.clone());
        Self {
            browser: Some(browser),
            ..Self::new(factories)
        }
    }

    pub async fn read_named_page(
        &self,
        read: super::NamedPageRead<'_>,
    ) -> Result<super::NamedPageResult, String> {
        let browser = self.browser.as_ref().ok_or("Browser runtime unavailable")?;
        Ok(browser.read_named_page(read).await)
    }

    pub async fn sweep_browsers(&self) {
        if let Some(browser) = &self.browser {
            browser.sweep().await;
        }
    }

    pub fn browser_settings(
        &self,
    ) -> Option<Arc<codeterm_browser::runtime_settings::RuntimeSettings>> {
        self.browser.as_ref().map(|browser| browser.settings())
    }

    pub async fn recheck_browsers(&self) {
        let runtimes: Vec<_> = self
            .instances
            .lock()
            .values()
            .filter(|instance| instance.runtime_name == super::browser::BROWSER_RUNTIME)
            .map(|instance| instance.runtime.clone())
            .collect();
        let _ = futures_util::future::join_all(
            runtimes
                .into_iter()
                .map(|runtime| runtime.recheck_browser()),
        )
        .await;
    }

    pub fn browser_status(&self, tab_id: &str) -> BrowserStatus {
        self.instances
            .lock()
            .get(tab_id)
            .map(|instance| instance.runtime.browser_status())
            .unwrap_or(BrowserStatus::Closed)
    }

    pub fn surface_state(&self, tab_id: &str) -> Option<SurfaceState> {
        self.instances
            .lock()
            .get(tab_id)
            .map(|instance| instance.runtime.state())
    }

    pub fn runtime_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.factories.keys().cloned().collect();
        names.sort();
        names
    }

    /// The tab's live instance, or a new one seeded with `resume`; the flag says it was created.
    pub fn get_or_create(
        &self,
        tab_id: &str,
        runtime_name: &str,
        owner_name: &str,
        owner_scope: &str,
        resume: Option<SurfaceResume>,
    ) -> Result<(Arc<dyn SurfaceRuntime>, bool), SurfaceError> {
        let factory = self
            .factories
            .get(runtime_name)
            .ok_or_else(|| SurfaceError::RuntimeUnavailable(runtime_name.to_string()))?;
        let mut instances = self.instances.lock();
        if self.stopping.load(Ordering::Acquire) {
            return Err(SurfaceError::Placement(
                "surface runtimes are stopping".into(),
            ));
        }
        if let Some(instance) = instances
            .get(tab_id)
            .filter(|instance| instance.runtime_name == runtime_name)
        {
            return Ok((instance.runtime.clone(), false));
        }
        let runtime = factory.create(owner_name, owner_scope, resume);
        instances.insert(
            tab_id.to_string(),
            Instance {
                runtime_name: runtime_name.to_string(),
                runtime: runtime.clone(),
            },
        );
        Ok((runtime, true))
    }

    /// Removes every instance; the caller disposes what it gets back.
    pub fn take_all(&self) -> Vec<Arc<dyn SurfaceRuntime>> {
        self.stopping.store(true, Ordering::Release);
        self.instances
            .lock()
            .drain()
            .map(|(_, instance)| {
                instance.runtime.retire();
                instance.runtime
            })
            .collect()
    }

    /// Removes every instance whose tab is gone; the caller disposes what it gets back.
    pub fn take_closed(&self, is_live: impl Fn(&str) -> bool) -> Vec<Arc<dyn SurfaceRuntime>> {
        let tab_ids: Vec<String> = self.instances.lock().keys().cloned().collect();
        let dead: Vec<String> = tab_ids.into_iter().filter(|id| !is_live(id)).collect();
        if dead.is_empty() {
            return Vec::new();
        }
        let mut instances = self.instances.lock();
        dead.iter()
            .filter_map(|id| instances.remove(id))
            .map(|instance| {
                instance.runtime.retire();
                instance.runtime
            })
            .collect()
    }
}

#[cfg(test)]
mod tests;
