use super::{
    external_link, navigation_allowed, same_navigation_document, start_failure_url, starting_url,
    ShellSupervisor,
};
use codeterm_client_shell::app_runtime::{AppHandle, WebviewWindow};
use parking_lot::Mutex;
use std::collections::HashSet;
use std::net::Ipv4Addr;
use tauri::Manager;
use url::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum GuardedShellDocument {
    Starting,
    Reconnecting,
    StartFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct NavigationPermit {
    document: GuardedShellDocument,
    operation: u64,
}

/// Workspace App sites the frontend frames, bounded; they outlive view reloads.
const MAX_APP_FRAME_ORIGINS: usize = 1024;

#[derive(Default)]
struct GuardState {
    frontend_active: bool,
    permit: Option<NavigationPermit>,
    current_guarded_document: Option<GuardedShellDocument>,
    next_operation: u64,
    app_frame_origins: HashSet<String>,
}

#[derive(Default)]
pub(super) struct ShellNavigationGuard {
    state: Mutex<GuardState>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ShellNavigationState {
    pub(super) frontend_active: bool,
    pub(super) permit: Option<GuardedShellDocument>,
    /// The target is an admitted Workspace App site (see [`app_frame_origin`]).
    pub(super) app_frame: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ShellNavigationDecision {
    pub(super) allowed: bool,
    pub(super) open_externally: bool,
}

impl ShellNavigationGuard {
    pub(super) fn reset(&self) {
        let mut state = self.state.lock();
        state.frontend_active = false;
        state.permit = None;
        state.current_guarded_document = None;
    }

    pub(super) fn mark_frontend_active(&self) {
        let mut state = self.state.lock();
        state.frontend_active = true;
        state.permit = None;
        state.current_guarded_document = None;
    }

    pub(super) fn grant_for_navigation(
        &self,
        document: GuardedShellDocument,
        same_document: bool,
    ) -> Option<u64> {
        let mut state = self.state.lock();
        if same_document
            || state.current_guarded_document == Some(document)
            || !state.frontend_active
        {
            return None;
        }
        state.next_operation = state.next_operation.wrapping_add(1).max(1);
        let operation = state.next_operation;
        state.permit = Some(NavigationPermit {
            document,
            operation,
        });
        Some(operation)
    }

    /// Admits a Workspace App site for frame navigations; false when `raw` is not one.
    pub(super) fn admit_app_frame_origin(&self, raw: &str, url_source: bool) -> bool {
        let Some(origin) = app_frame_origin(raw, url_source) else {
            return false;
        };
        let mut state = self.state.lock();
        if !state.app_frame_origins.contains(&origin)
            && state.app_frame_origins.len() >= MAX_APP_FRAME_ORIGINS
        {
            return false;
        }
        state.app_frame_origins.insert(origin);
        true
    }

    pub(super) fn revoke_operation(&self, operation: u64) {
        let mut state = self.state.lock();
        if state
            .permit
            .is_some_and(|permit| permit.operation == operation)
        {
            state.permit = None;
        }
    }

    pub(super) fn decide(
        &self,
        url: &Url,
        origin: Option<&str>,
        api_origin: Option<&str>,
        unavailable: &Url,
        fallback: &Url,
    ) -> ShellNavigationDecision {
        if is_srcdoc_subframe_url(url) {
            return ShellNavigationDecision {
                allowed: true,
                open_externally: false,
            };
        }
        let mut state = self.state.lock();
        let app_frame =
            tuple_origin(url).is_some_and(|origin| state.app_frame_origins.contains(&origin));
        let guard = guarded_shell_document(url, unavailable);
        let permit = guard.and_then(|document| {
            if state
                .permit
                .is_some_and(|permit| permit.document == document)
            {
                state.permit = None;
                Some(document)
            } else if state.current_guarded_document == Some(document) {
                Some(document)
            } else {
                None
            }
        });
        let decision = shell_navigation_decision(
            url,
            origin,
            api_origin,
            unavailable,
            fallback,
            ShellNavigationState {
                frontend_active: state.frontend_active,
                permit,
                app_frame,
            },
        );
        if decision.allowed {
            state.current_guarded_document = guard;
        }
        decision
    }

    /// An admitted Workspace App site; its navigations are app frames wherever they happen.
    #[cfg(not(windows))]
    pub(super) fn is_app_frame(&self, url: &Url) -> bool {
        tuple_origin(url)
            .is_some_and(|origin| self.state.lock().app_frame_origins.contains(&origin))
    }

    #[cfg(test)]
    pub(super) fn pending_permit(&self) -> Option<GuardedShellDocument> {
        self.state.lock().permit.map(|permit| permit.document)
    }

    #[cfg(test)]
    pub(super) fn is_frontend_active(&self) -> bool {
        self.state.lock().frontend_active
    }
}

pub(super) fn same_document_without_fragment(current: &Url, target: &Url) -> bool {
    let mut current = current.clone();
    current.set_fragment(None);
    let mut target = target.clone();
    target.set_fragment(None);
    current == target
}

pub(super) fn guarded_shell_document(url: &Url, unavailable: &Url) -> Option<GuardedShellDocument> {
    if starting_url().is_ok_and(|starting| same_navigation_document(url, &starting)) {
        Some(GuardedShellDocument::Starting)
    } else if same_navigation_document(url, unavailable) {
        Some(GuardedShellDocument::Reconnecting)
    } else if start_failure_url(None).is_ok_and(|failed| same_navigation_document(url, &failed)) {
        Some(GuardedShellDocument::StartFailed)
    } else {
        None
    }
}

/// WKWebView and WebKitGTK pass sandboxed `<iframe srcdoc>` subframe navigations (`about:srcdoc`)
/// through `on_navigation`; allowing this opaque-origin URL keeps chat previews working without weakening main-frame confinement.
fn is_srcdoc_subframe_url(url: &Url) -> bool {
    url.scheme() == "about"
        && url.path() == "srcdoc"
        && url.host().is_none()
        && url.query().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

/// The origin of a Workspace App site the daemon serves: `http`, an explicit port, no
/// credentials, and a loopback IPv4 literal (Linux own addresses, macOS own ports) or an
/// `app-`/`mesh-` `*.localhost` label (Windows). A `url` app pointing at a local dev server may
/// also name `localhost` or `[::1]`. Anything else (external sites) is never admitted.
pub(super) fn app_frame_origin(raw: &str, url_source: bool) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    url.port()?;
    let host = url.host_str()?;
    let app_site = match host.parse::<Ipv4Addr>() {
        Ok(ip) => ip.is_loopback(),
        Err(_) if url_source && matches!(host, "localhost" | "[::1]") => true,
        Err(_) => host.strip_suffix(".localhost").is_some_and(|label| {
            (label.starts_with("app-") || label.starts_with("mesh-")) && !label.contains('.')
        }),
    };
    if !app_site {
        return None;
    }
    tuple_origin(&url)
}

fn tuple_origin(url: &Url) -> Option<String> {
    let origin = url.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

pub(super) fn shell_navigation_decision(
    url: &Url,
    origin: Option<&str>,
    api_origin: Option<&str>,
    unavailable: &Url,
    fallback: &Url,
    state: ShellNavigationState,
) -> ShellNavigationDecision {
    // App frames are sandboxed without top navigation, so an app site reaching this guard is a
    // subframe (WKWebView and WebKitGTK route those here); it never leaves for the OS browser.
    if is_srcdoc_subframe_url(url) || state.app_frame {
        return ShellNavigationDecision {
            allowed: true,
            open_externally: false,
        };
    }
    if let Some(document) = guarded_shell_document(url, unavailable) {
        let permitted = state.permit == Some(document);
        if state.frontend_active && !permitted {
            // Windows starting document is http; cancelling it must not open a browser.
            return ShellNavigationDecision {
                allowed: false,
                open_externally: false,
            };
        }
        return ShellNavigationDecision {
            allowed: true,
            open_externally: false,
        };
    }
    let allowed = navigation_allowed(url, origin, api_origin, unavailable, fallback);
    ShellNavigationDecision {
        allowed,
        open_externally: !allowed && external_link(url, origin, api_origin).is_some(),
    }
}

/// A child app-surface webview loads its embed document; after that only app frames (admitted
/// sites and srcdoc previews, which WKWebView and WebKitGTK route here as subframes) navigate.
#[cfg(any(not(windows), test))]
pub(super) fn app_surface_navigation_decision(
    url: &Url,
    embed: &Url,
    api_origin: Option<&str>,
    app_frame: bool,
) -> ShellNavigationDecision {
    let allowed = is_srcdoc_subframe_url(url) || app_frame || same_embed_document(url, embed);
    let embed_origin = tuple_origin(embed);
    ShellNavigationDecision {
        allowed,
        open_externally: !allowed
            && external_link(url, embed_origin.as_deref(), api_origin).is_some(),
    }
}

/// The embed page comes from the frontend's origin, or as a bundled asset through the app
/// protocol, which WebKit reports as `tauri://localhost` and the host URL as `tauri.localhost`.
#[cfg(any(not(windows), test))]
fn same_embed_document(url: &Url, embed: &Url) -> bool {
    let bundled = |url: &Url| {
        url.host_str() == Some("tauri.localhost")
            || (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
    };
    let same_origin = tuple_origin(url).is_some_and(|origin| Some(origin) == tuple_origin(embed));
    url.path() == embed.path()
        && url.username().is_empty()
        && url.password().is_none()
        && (same_origin || (bundled(url) && bundled(embed)))
}

pub(super) fn evaluate_main_navigation(
    app: &AppHandle,
    url: &Url,
    origin: Option<&str>,
    api_origin: Option<&str>,
    unavailable: &Url,
    fallback: &Url,
) -> ShellNavigationDecision {
    if let Some(supervisor) = app.try_state::<ShellSupervisor>() {
        supervisor
            .navigation_guard
            .decide(url, origin, api_origin, unavailable, fallback)
    } else {
        shell_navigation_decision(
            url,
            origin,
            api_origin,
            unavailable,
            fallback,
            ShellNavigationState {
                frontend_active: false,
                permit: None,
                app_frame: false,
            },
        )
    }
}

pub(super) fn mark_frontend_active(app: &AppHandle) {
    if let Some(supervisor) = app.try_state::<ShellSupervisor>() {
        supervisor.navigation_guard.mark_frontend_active();
    }
}

pub(super) fn navigate_main_guarded(
    window: &WebviewWindow,
    url: Url,
    document: GuardedShellDocument,
) -> Result<(), String> {
    let main = window.label() == "main";
    let operation = if main {
        let same_document = window
            .url()
            .ok()
            .is_some_and(|current| same_document_without_fragment(&current, &url));
        window
            .app_handle()
            .try_state::<ShellSupervisor>()
            .and_then(|supervisor| {
                supervisor
                    .navigation_guard
                    .grant_for_navigation(document, same_document)
            })
    } else {
        None
    };
    match window.navigate(url) {
        Ok(()) => Ok(()),
        Err(error) => {
            if let Some(operation) = operation {
                if let Some(supervisor) = window.app_handle().try_state::<ShellSupervisor>() {
                    supervisor.navigation_guard.revoke_operation(operation);
                }
            }
            Err(error.to_string())
        }
    }
}
