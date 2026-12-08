use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener};
use std::sync::Arc;

use axum::{
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use parking_lot::Mutex;

use super::origin::{
    self, Admission, AppSiteStrategy, ListenerBinding, RequestKind, SiteGate, SiteKey, SiteOrigins,
};
use super::{build_router, text_status, AppServerHandle, AppServerState};
use crate::service::workspace_apps::types::WorkspaceAppError;

const EPHEMERAL_BIND_ATTEMPTS: usize = 8;
const LOOPBACK_ADDRESS_ATTEMPTS: u32 = 16;
const MAX_IDLE_UNPUBLISHED_SITES: usize = 256;
/// Remote (Mesh) apps shown at once with their own listener; least recently used go first.
const MAX_MESH_SITES: usize = 32;
/// Live frames remembered per remote-app site (and sites held at once); a held site is never evicted.
const MAX_HELD_FRAMES_PER_SITE: usize = 64;
const MAX_HELD_SITES: usize = 4 * MAX_MESH_SITES;

/// Refuses a request for `key` sent to another app's site, and a browser write from another
/// origin. A browser page asked for on another host of this listener is redirected to its own site.
pub(super) fn refuse_foreign_site(
    gate: &SiteGate,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    key: &SiteKey,
) -> Option<Response> {
    match gate.admission(
        request_authority(headers),
        key,
        request_kind(method, headers),
    ) {
        Admission::Admit => refuse_cross_site(method, headers),
        Admission::Redirect(origin) => Some(redirect_to_site(&origin, uri)),
        Admission::Misdirected => Some(misdirected()),
    }
}

pub(super) fn refuse_foreign_asset(
    gate: &SiteGate,
    method: &Method,
    headers: &HeaderMap,
) -> Option<Response> {
    if !gate.admits_any_site(request_authority(headers)) {
        return Some(misdirected());
    }
    refuse_cross_site(method, headers)
}

/// A dedicated site is addressed by its own IP, which browsers and the OS resolver both reach.
fn dedicated_origins(origin: &str) -> SiteOrigins {
    SiteOrigins {
        frame: origin.to_string(),
        tooling: origin.to_string(),
    }
}

fn misdirected() -> Response {
    text_status(StatusCode::MISDIRECTED_REQUEST, "Not this app's site")
}

fn redirect_to_site(origin: &str, uri: &Uri) -> Response {
    let path = uri.path_and_query().map_or("/", |pq| pq.as_str());
    let mut response = StatusCode::TEMPORARY_REDIRECT.into_response();
    if let Ok(location) = HeaderValue::from_str(&format!("{origin}{path}")) {
        response.headers_mut().insert(header::LOCATION, location);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn cross_site_refused() -> Response {
    text_status(StatusCode::FORBIDDEN, "Cross-site request refused")
}

fn request_authority(headers: &HeaderMap) -> Option<&str> {
    header_str(headers, header::HOST.as_str())
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

/// Browsers send `Sec-Fetch-Site` on every request to a loopback origin, and `Origin` on every
/// cross-origin write. Local tooling sends neither (Node's fetch adds only `Sec-Fetch-Mode`).
pub(super) fn from_browser(headers: &HeaderMap) -> bool {
    headers.contains_key("sec-fetch-site") || headers.contains_key(header::ORIGIN)
}

pub(super) fn request_kind(method: &Method, headers: &HeaderMap) -> RequestKind {
    if !from_browser(headers) {
        RequestKind::Tooling
    } else if is_read_only(method) && is_navigation(headers) {
        RequestKind::BrowserPage
    } else {
        RequestKind::BrowserResource
    }
}

/// CSRF rule: a browser write (anything but GET/HEAD) must come from the app's own origin, so a
/// web page elsewhere cannot change an app. Reads stay open across sites (the same-origin policy
/// keeps responses from other pages; CORS grants are stripped), so apps, the host and Canvas may
/// load each other's media and pages. Without Fetch Metadata, `Origin` is checked against Host.
pub(super) fn refuse_cross_site(method: &Method, headers: &HeaderMap) -> Option<Response> {
    if is_read_only(method) {
        return None;
    }
    let allowed = match header_str(headers, "sec-fetch-site") {
        Some(site) => site.eq_ignore_ascii_case("same-origin"),
        None => match header_str(headers, header::ORIGIN.as_str()) {
            None => true,
            Some(origin) => request_authority(headers).is_some_and(|authority| {
                origin.eq_ignore_ascii_case(&format!("http://{authority}"))
            }),
        },
    };
    (!allowed).then(cross_site_refused)
}

fn is_read_only(method: &Method) -> bool {
    method == Method::GET || method == Method::HEAD
}

fn is_navigation(headers: &HeaderMap) -> bool {
    let mode = header_str(headers, "sec-fetch-mode").unwrap_or_default();
    let dest = header_str(headers, "sec-fetch-dest").unwrap_or_default();
    matches!(mode, "navigate" | "nested-navigate")
        || matches!(dest, "document" | "iframe" | "frame")
}

/// The configured origin port could not be bound, so a listener runs on an ephemeral port.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct OriginPortFallback {
    pub preferred: u16,
    pub reason: String,
}

/// Diagnostics for `apps.origin_port`.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct OriginPortStatus {
    /// Port the app sites try first (`apps.origin_port`, default `api.port + 10000`); none = ephemeral.
    #[serde(default)]
    pub preferred: Option<u16>,
    /// How app sites are told apart on this platform: `localhost_subdomain` (Windows),
    /// `loopback_address` (Linux) or `loopback_port` (macOS).
    #[serde(default)]
    pub strategy: String,
    /// Whether app origins (and so app storage) survive a restart. False on macOS, where every
    /// app has its own ephemeral port, and while any listener runs on a fallback port.
    #[serde(default)]
    pub stable_across_restarts: bool,
    /// Port of the shared `*.localhost` listener, once started (Windows).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_port: Option<u16>,
    /// Failure to bind the configured port on the shared listener, or on the most recent
    /// dedicated listener that fell back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<OriginPortFallback>,
    /// Dedicated listeners currently on a fallback port (Linux).
    #[serde(default)]
    pub fallback_sites: usize,
}

/// Result of binding one listener: its sockets and, when the preferred port was unavailable,
/// why it runs on an ephemeral port instead.
struct Bound {
    listeners: Vec<TcpListener>,
    fallback: Option<OriginPortFallback>,
}

fn start_listener(
    rt: &tokio::runtime::Handle,
    state: AppServerState,
    binding: ListenerBinding,
    listeners: Vec<TcpListener>,
) -> Result<AppServerHandle, WorkspaceAppError> {
    let port = listeners
        .first()
        .and_then(|listener| listener.local_addr().ok())
        .map(|addr| addr.port())
        .ok_or_else(|| WorkspaceAppError::Internal("read app site port".into()))?;
    let router = build_router(AppServerState {
        gate: Arc::new(SiteGate { binding, port }),
        ..state
    });
    let _guard = rt.enter();
    let mut shutdown = Vec::with_capacity(listeners.len());
    for std_listener in listeners {
        std_listener
            .set_nonblocking(true)
            .map_err(|e| WorkspaceAppError::Internal(format!("configure app site socket: {e}")))?;
        let listener = tokio::net::TcpListener::from_std(std_listener)
            .map_err(|e| WorkspaceAppError::Internal(format!("adopt app site listener: {e}")))?;
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let router = router.clone();
        rt.spawn(async move {
            let server = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = rx.await;
            });
            if let Err(error) = server.await {
                log::warn!("[workspace-apps] app site listener exited: {error}");
            }
        });
        shutdown.push(tx);
    }
    Ok(AppServerHandle { port, shutdown })
}

/// Binds `v4` (and `[::1]` on the same port when `v6_loopback`: Chromium tries `::1` first for
/// `*.localhost`) on the preferred port when free, else on an ephemeral one.
fn bind_with_fallback(
    v4: Ipv4Addr,
    v6_loopback: bool,
    preferred_port: Option<u16>,
) -> Result<Bound, WorkspaceAppError> {
    let mut fallback = None;
    if let Some(port) = preferred_port {
        let reason = match bind_port(v4, v6_loopback, port) {
            Ok(PortBind::Bound(listeners)) => {
                return Ok(Bound {
                    listeners,
                    fallback: None,
                })
            }
            Ok(PortBind::Ipv6Refused(reason)) => reason,
            Err(error) => format!("{v4}: {error}"),
        };
        log::warn!(
            "[workspace-apps] app origin port {port} on {v4} unavailable ({reason}); using an ephemeral port, so these app origins (and their storage) differ for this run. Free the port or set apps.origin_port."
        );
        fallback = Some(OriginPortFallback {
            preferred: port,
            reason,
        });
    }
    for _ in 0..EPHEMERAL_BIND_ATTEMPTS {
        let bound = bind_port(v4, v6_loopback, 0)
            .map_err(|e| WorkspaceAppError::Internal(format!("bind app site {v4}: {e}")))?;
        if let PortBind::Bound(listeners) = bound {
            return Ok(Bound {
                listeners,
                fallback,
            });
        }
    }
    log::warn!("[workspace-apps] no port free on both loopbacks; app site is IPv4-only");
    let listener = TcpListener::bind(SocketAddr::from((v4, 0)))
        .map_err(|e| WorkspaceAppError::Internal(format!("bind app site {v4}: {e}")))?;
    Ok(Bound {
        listeners: vec![listener],
        fallback,
    })
}

enum PortBind {
    Bound(Vec<TcpListener>),
    /// IPv4 bound but `[::1]` refused the same port; the reason says whether it was taken or denied.
    Ipv6Refused(String),
}

fn bind_port(v4: Ipv4Addr, v6_loopback: bool, port: u16) -> std::io::Result<PortBind> {
    let v4_listener = TcpListener::bind(SocketAddr::from((v4, port)))?;
    if !v6_loopback {
        return Ok(PortBind::Bound(vec![v4_listener]));
    }
    let bound = v4_listener.local_addr()?.port();
    match TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, bound))) {
        Ok(v6) => Ok(PortBind::Bound(vec![v4_listener, v6])),
        Err(e) if e.kind() == ErrorKind::AddrInUse => {
            Ok(PortBind::Ipv6Refused(format!("[::1]:{bound} is in use")))
        }
        Err(e) if e.kind() == ErrorKind::PermissionDenied => Ok(PortBind::Ipv6Refused(format!(
            "[::1]:{bound} permission denied (excluded port range or security policy)"
        ))),
        Err(e) => {
            log::debug!("[workspace-apps] IPv6 loopback unavailable for app sites: {e}");
            Ok(PortBind::Bound(vec![v4_listener]))
        }
    }
}

struct DedicatedSite {
    handle: AppServerHandle,
    origin: String,
    address: Ipv4Addr,
    fallback: Option<OriginPortFallback>,
    published: bool,
    /// Last use; the least recently used remote-app sites are evicted first.
    seq: u64,
}

#[derive(Default)]
struct PoolInner {
    shared: Option<AppServerHandle>,
    shared_fallback: Option<OriginPortFallback>,
    dedicated: HashMap<SiteKey, DedicatedSite>,
    /// Live frames showing a remote-app site.
    held: HashMap<SiteKey, HashSet<String>>,
    seq: u64,
}

impl PoolInner {
    fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    /// Drops the least recently used remote-app sites beyond the bound; a site a live frame
    /// still shows counts toward the bound but is never dropped.
    fn evict_mesh_sites(&mut self, keep: usize) -> Vec<DedicatedSite> {
        let total = self
            .dedicated
            .keys()
            .filter(|key| matches!(key, SiteKey::MeshApp { .. }))
            .count();
        if total <= keep {
            return Vec::new();
        }
        let mut idle: Vec<(u64, SiteKey)> = self
            .dedicated
            .iter()
            .filter(|(key, _)| {
                matches!(key, SiteKey::MeshApp { .. }) && !self.held.contains_key(*key)
            })
            .map(|(key, site)| (site.seq, key.clone()))
            .collect();
        idle.sort_unstable_by_key(|(seq, _)| *seq);
        idle.into_iter()
            .take(total - keep)
            .filter_map(|(_, key)| self.dedicated.remove(&key))
            .collect()
    }
}

/// Listeners for app sites: one shared listener (Host-routed `*.localhost` sites) or one
/// dedicated listener per site where the webview cannot resolve `*.localhost`.
pub struct AppSitePool {
    strategy: AppSiteStrategy,
    inner: Mutex<PoolInner>,
}

impl Default for AppSitePool {
    fn default() -> Self {
        Self::new(AppSiteStrategy::for_platform())
    }
}

impl AppSitePool {
    pub fn new(strategy: AppSiteStrategy) -> Self {
        Self {
            strategy,
            inner: Mutex::new(PoolInner::default()),
        }
    }

    /// Origins of `key`'s site, starting its listener on first use.
    pub(in crate::service::workspace_apps) fn ensure(
        &self,
        rt: &tokio::runtime::Handle,
        state: AppServerState,
        key: SiteKey,
        preferred_port: Option<u16>,
    ) -> Result<SiteOrigins, WorkspaceAppError> {
        let mut inner = self.inner.lock();
        if self.strategy == AppSiteStrategy::LocalhostSubdomain {
            let port = match &inner.shared {
                Some(handle) => handle.port(),
                None => {
                    let bound = bind_with_fallback(Ipv4Addr::LOCALHOST, true, preferred_port)?;
                    let handle =
                        start_listener(rt, state, ListenerBinding::Shared, bound.listeners)?;
                    let port = handle.port();
                    inner.shared = Some(handle);
                    inner.shared_fallback = bound.fallback;
                    port
                }
            };
            return Ok(SiteOrigins {
                frame: origin::site_origin(&origin::localhost_site_host(&key), port),
                tooling: origin::site_origin(&Ipv4Addr::LOCALHOST.to_string(), port),
            });
        }
        let seq = inner.next_seq();
        if let Some(site) = inner.dedicated.get_mut(&key) {
            site.seq = seq;
            return Ok(dedicated_origins(&site.origin));
        }
        let started = self.start_dedicated(rt, &inner, state, &key, preferred_port)?;
        let site_origin = origin::site_origin(&started.address.to_string(), started.handle.port());
        let is_mesh = matches!(key, SiteKey::MeshApp { .. });
        inner.dedicated.insert(
            key,
            DedicatedSite {
                handle: started.handle,
                origin: site_origin.clone(),
                address: started.address,
                fallback: started.fallback,
                published: false,
                seq,
            },
        );
        let evicted = if is_mesh {
            inner.evict_mesh_sites(MAX_MESH_SITES)
        } else {
            Vec::new()
        };
        drop(inner);
        drop(evicted);
        Ok(dedicated_origins(&site_origin))
    }

    fn start_dedicated(
        &self,
        rt: &tokio::runtime::Handle,
        inner: &PoolInner,
        state: AppServerState,
        key: &SiteKey,
        preferred_port: Option<u16>,
    ) -> Result<StartedSite, WorkspaceAppError> {
        if self.strategy == AppSiteStrategy::LoopbackAddress {
            match self.bind_own_address(inner, key, preferred_port) {
                Ok((address, listener)) => {
                    let binding = ListenerBinding::Dedicated {
                        key: key.clone(),
                        host: address.to_string(),
                    };
                    let handle = start_listener(rt, state, binding, vec![listener])?;
                    return Ok(StartedSite {
                        handle,
                        address,
                        fallback: None,
                    });
                }
                Err(reason) => {
                    log::warn!(
                        "[workspace-apps] no own loopback address for an app site ({reason}); it falls back to 127.0.0.1 on its own ephemeral port, so its origin (and storage) differs for this run"
                    );
                    let fallback =
                        preferred_port.map(|preferred| OriginPortFallback { preferred, reason });
                    return self.start_on_own_port(rt, state, key, fallback);
                }
            }
        }
        // macOS: one address, so every app is its own (ephemeral) port; this is not a fallback.
        self.start_on_own_port(rt, state, key, None)
    }

    /// Linux: the key's own 127.0.x.y on the preferred port, probing the next address while
    /// another site or another process holds one.
    fn bind_own_address(
        &self,
        inner: &PoolInner,
        key: &SiteKey,
        preferred_port: Option<u16>,
    ) -> Result<(Ipv4Addr, TcpListener), String> {
        let taken: HashSet<Ipv4Addr> = inner.dedicated.values().map(|site| site.address).collect();
        let port = preferred_port.unwrap_or(0);
        let mut last_error = String::from("every probed address is used by another app site");
        for attempt in 0..LOOPBACK_ADDRESS_ATTEMPTS {
            let address = origin::loopback_site_address(key, attempt);
            if taken.contains(&address) {
                continue;
            }
            match TcpListener::bind(SocketAddr::from((address, port))) {
                Ok(listener) => return Ok((address, listener)),
                Err(error) if error.kind() == ErrorKind::AddrInUse => {
                    last_error = format!("{address}:{port} is in use by another process");
                }
                Err(error) => return Err(format!("{address}:{port}: {error}")),
            }
        }
        Err(last_error)
    }

    fn start_on_own_port(
        &self,
        rt: &tokio::runtime::Handle,
        state: AppServerState,
        key: &SiteKey,
        fallback: Option<OriginPortFallback>,
    ) -> Result<StartedSite, WorkspaceAppError> {
        let address = Ipv4Addr::LOCALHOST;
        let bound = bind_with_fallback(address, false, None)?;
        let binding = ListenerBinding::Dedicated {
            key: key.clone(),
            host: address.to_string(),
        };
        Ok(StartedSite {
            handle: start_listener(rt, state, binding, bound.listeners)?,
            address,
            fallback,
        })
    }

    /// Marks an app's dedicated site as owned by a finished registration, so it is reclaimed
    /// once the app is gone.
    pub fn publish(&self, key: &SiteKey) {
        if let Some(site) = self.inner.lock().dedicated.get_mut(key) {
            site.published = true;
        }
    }

    /// Stops a site's listener now (the app closed, or its open/launch failed).
    pub fn release(&self, key: &SiteKey) {
        let removed = self.inner.lock().dedicated.remove(key);
        drop(removed);
    }

    /// Marks a remote-app site as shown by a live frame, so it is not evicted while shown.
    pub fn hold(&self, key: &SiteKey, frame_id: &str) {
        if self.strategy == AppSiteStrategy::LocalhostSubdomain {
            return;
        }
        let mut inner = self.inner.lock();
        if !inner.held.contains_key(key) && inner.held.len() >= MAX_HELD_SITES {
            return;
        }
        let frames = inner.held.entry(key.clone()).or_default();
        if frames.len() < MAX_HELD_FRAMES_PER_SITE {
            frames.insert(frame_id.to_string());
        }
    }

    /// The frame no longer shows the site; it may be evicted again once no frame holds it.
    pub fn unhold(&self, key: &SiteKey, frame_id: &str) {
        let mut inner = self.inner.lock();
        let unheld = match inner.held.get_mut(key) {
            Some(frames) => {
                frames.remove(frame_id);
                frames.is_empty()
            }
            None => false,
        };
        if unheld {
            inner.held.remove(key);
        }
    }

    /// Stops dedicated listeners whose site is gone. `is_active` runs outside the pool lock.
    /// App sites without a finished registration (launches in flight) are kept up to a bound,
    /// newest first; remote-app sites live while `is_active` holds (their peer is paired).
    pub fn reclaim(&self, is_active: impl Fn(&SiteKey) -> bool) {
        let snapshot: Vec<(SiteKey, bool, u64)> = self
            .inner
            .lock()
            .dedicated
            .iter()
            .map(|(key, site)| (key.clone(), site.published, site.seq))
            .collect();
        let inactive: Vec<&(SiteKey, bool, u64)> = snapshot
            .iter()
            .filter(|(key, ..)| !is_active(key))
            .collect();
        let gone: HashSet<&SiteKey> = inactive
            .iter()
            .filter(|(key, published, _)| *published || matches!(key, SiteKey::MeshApp { .. }))
            .map(|(key, ..)| key)
            .collect();
        let mut in_flight: Vec<(u64, &SiteKey)> = inactive
            .iter()
            .filter(|(key, published, _)| !*published && matches!(key, SiteKey::App(_)))
            .map(|(key, _, seq)| (*seq, key))
            .collect();
        in_flight.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        let stale: HashSet<&SiteKey> = in_flight
            .into_iter()
            .skip(MAX_IDLE_UNPUBLISHED_SITES)
            .map(|(_, key)| key)
            .collect();
        if gone.is_empty() && stale.is_empty() {
            return;
        }
        let removed: Vec<DedicatedSite> = {
            let mut inner = self.inner.lock();
            inner.held.retain(|key, _| !gone.contains(key));
            let keys: Vec<SiteKey> = inner
                .dedicated
                .iter()
                .filter(|(key, site)| {
                    gone.contains(key) || (!site.published && stale.contains(key))
                })
                .map(|(key, _)| key.clone())
                .collect();
            keys.iter()
                .filter_map(|key| inner.dedicated.remove(key))
                .collect()
        };
        drop(removed);
    }

    pub fn strategy(&self) -> AppSiteStrategy {
        self.strategy
    }

    pub fn site_port(&self, key: &SiteKey) -> Option<u16> {
        let inner = self.inner.lock();
        match self.strategy {
            AppSiteStrategy::LocalhostSubdomain => inner.shared.as_ref().map(AppServerHandle::port),
            _ => inner.dedicated.get(key).map(|site| site.handle.port()),
        }
    }

    pub fn origin_port_status(&self, preferred: Option<u16>) -> OriginPortStatus {
        let inner = self.inner.lock();
        let dedicated_fallbacks: Vec<(&u64, &OriginPortFallback)> = inner
            .dedicated
            .values()
            .filter_map(|site| site.fallback.as_ref().map(|fallback| (&site.seq, fallback)))
            .collect();
        let latest_dedicated = dedicated_fallbacks
            .iter()
            .max_by_key(|(seq, _)| **seq)
            .map(|(_, fallback)| (*fallback).clone());
        let fallback = inner.shared_fallback.clone().or(latest_dedicated);
        let stable_across_restarts = self.strategy != AppSiteStrategy::LoopbackPort
            && preferred.is_some()
            && fallback.is_none();
        OriginPortStatus {
            preferred,
            strategy: self.strategy.as_str().to_string(),
            stable_across_restarts,
            shared_port: inner.shared.as_ref().map(AppServerHandle::port),
            fallback,
            fallback_sites: dedicated_fallbacks.len(),
        }
    }

    pub fn dedicated_site_count(&self) -> usize {
        self.inner.lock().dedicated.len()
    }
}

struct StartedSite {
    handle: AppServerHandle,
    address: Ipv4Addr,
    fallback: Option<OriginPortFallback>,
}

#[cfg(test)]
mod tests;
