use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener};
use std::sync::Arc;

use axum::{
    http::{header, HeaderMap, StatusCode},
    response::Response,
};
use parking_lot::Mutex;

use super::origin::{self, AppSiteStrategy, ListenerBinding, SiteGate, SiteKey};
use super::{build_router, text_status, AppServerHandle, AppServerState};
use crate::service::workspace_apps::types::WorkspaceAppError;

const EPHEMERAL_BIND_ATTEMPTS: usize = 8;
const LOOPBACK_ADDRESS_ATTEMPTS: u32 = 16;
const MAX_IDLE_UNPUBLISHED_SITES: usize = 256;

pub(super) fn refuse_foreign_site(
    gate: &SiteGate,
    headers: &HeaderMap,
    key: &SiteKey,
) -> Option<Response> {
    (!gate.admits(request_authority(headers), key, from_browser(headers))).then(misdirected)
}

pub(super) fn refuse_foreign_asset(gate: &SiteGate, headers: &HeaderMap) -> Option<Response> {
    (!gate.admits_any_site(request_authority(headers), from_browser(headers))).then(misdirected)
}

fn misdirected() -> Response {
    text_status(StatusCode::MISDIRECTED_REQUEST, "Not this app's site")
}

fn request_authority(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
}

/// Browsers mark every fetch with Sec-Fetch-* metadata; local tooling does not.
fn from_browser(headers: &HeaderMap) -> bool {
    ["sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site"]
        .iter()
        .any(|name| headers.contains_key(*name))
}

struct BindPlan<'a> {
    v4: Ipv4Addr,
    v6_loopback: bool,
    preferred_port: Option<u16>,
    fallback: &'a Mutex<Option<OriginPortFallback>>,
}

/// The configured origin port could not be bound, so app sites run on an ephemeral port.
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
    /// Port of the shared `*.localhost` listener, once started (Windows).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_port: Option<u16>,
    /// Most recent failure to bind the configured port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<OriginPortFallback>,
}

fn start_listener(
    rt: &tokio::runtime::Handle,
    state: AppServerState,
    binding: ListenerBinding,
    plan: &BindPlan,
) -> Result<AppServerHandle, WorkspaceAppError> {
    let listeners = bind(plan)?;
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

/// Binds the preferred (stable) port when free, else an ephemeral one. With `v6_loopback`,
/// `[::1]` shares the port: Chromium tries `::1` first for `*.localhost`.
fn bind(plan: &BindPlan) -> Result<Vec<TcpListener>, WorkspaceAppError> {
    if let Some(port) = plan.preferred_port {
        let reason = match bind_port(plan, port) {
            Ok(Some(listeners)) => return Ok(listeners),
            Ok(None) => "in use on [::1]".to_string(),
            Err(error) => error.to_string(),
        };
        log::warn!(
            "[workspace-apps] app origin port {port} on {} unavailable ({reason}); using an ephemeral port, so these app origins (and their storage) differ for this run. Free the port or set apps.origin_port.",
            plan.v4
        );
        *plan.fallback.lock() = Some(OriginPortFallback {
            preferred: port,
            reason,
        });
    }
    for _ in 0..EPHEMERAL_BIND_ATTEMPTS {
        if let Some(listeners) = bind_port(plan, 0)? {
            return Ok(listeners);
        }
    }
    log::warn!("[workspace-apps] no port free on both loopbacks; app site is IPv4-only");
    let v4 = TcpListener::bind(SocketAddr::from((plan.v4, 0)))
        .map_err(|e| WorkspaceAppError::Internal(format!("bind app site {}: {e}", plan.v4)))?;
    Ok(vec![v4])
}

fn bind_port(plan: &BindPlan, port: u16) -> Result<Option<Vec<TcpListener>>, WorkspaceAppError> {
    let v4 = TcpListener::bind(SocketAddr::from((plan.v4, port)))
        .map_err(|e| WorkspaceAppError::Internal(format!("bind app site {}: {e}", plan.v4)))?;
    if !plan.v6_loopback {
        return Ok(Some(vec![v4]));
    }
    let bound = v4
        .local_addr()
        .map_err(|e| WorkspaceAppError::Internal(format!("read app site port: {e}")))?
        .port();
    match TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, bound))) {
        Ok(v6) => Ok(Some(vec![v4, v6])),
        Err(e) if matches!(e.kind(), ErrorKind::AddrInUse | ErrorKind::PermissionDenied) => {
            Ok(None)
        }
        Err(e) => {
            log::debug!("[workspace-apps] IPv6 loopback unavailable for app sites: {e}");
            Ok(Some(vec![v4]))
        }
    }
}

struct DedicatedSite {
    handle: AppServerHandle,
    origin: String,
    address: Ipv4Addr,
    published: bool,
    seq: u64,
}

#[derive(Default)]
struct PoolInner {
    shared: Option<AppServerHandle>,
    dedicated: HashMap<SiteKey, DedicatedSite>,
    seq: u64,
}

/// Listeners for app sites: one shared listener (Host-routed `*.localhost` sites) or one
/// dedicated listener per site where the webview cannot resolve `*.localhost`.
pub struct AppSitePool {
    strategy: AppSiteStrategy,
    inner: Mutex<PoolInner>,
    origin_port_fallback: Mutex<Option<OriginPortFallback>>,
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
            origin_port_fallback: Mutex::new(None),
        }
    }

    /// Origin of `key`'s site, starting its listener on first use.
    pub(in crate::service::workspace_apps) fn ensure(
        &self,
        rt: &tokio::runtime::Handle,
        state: AppServerState,
        key: SiteKey,
        preferred_port: Option<u16>,
    ) -> Result<String, WorkspaceAppError> {
        let mut inner = self.inner.lock();
        if self.strategy == AppSiteStrategy::LocalhostSubdomain {
            let port = match &inner.shared {
                Some(handle) => handle.port(),
                None => {
                    let plan = BindPlan {
                        v4: Ipv4Addr::LOCALHOST,
                        v6_loopback: true,
                        preferred_port,
                        fallback: &self.origin_port_fallback,
                    };
                    let handle = start_listener(rt, state, ListenerBinding::Shared, &plan)?;
                    let port = handle.port();
                    inner.shared = Some(handle);
                    port
                }
            };
            return Ok(origin::site_origin(
                &origin::localhost_site_host(&key),
                port,
            ));
        }
        if let Some(site) = inner.dedicated.get(&key) {
            return Ok(site.origin.clone());
        }
        let (handle, address) = self.start_dedicated(rt, &inner, state, &key, preferred_port)?;
        let site_origin = origin::site_origin(&address.to_string(), handle.port());
        inner.seq += 1;
        let seq = inner.seq;
        inner.dedicated.insert(
            key,
            DedicatedSite {
                handle,
                origin: site_origin.clone(),
                address,
                published: false,
                seq,
            },
        );
        Ok(site_origin)
    }

    fn start_dedicated(
        &self,
        rt: &tokio::runtime::Handle,
        inner: &PoolInner,
        state: AppServerState,
        key: &SiteKey,
        preferred_port: Option<u16>,
    ) -> Result<(AppServerHandle, Ipv4Addr), WorkspaceAppError> {
        if self.strategy == AppSiteStrategy::LoopbackAddress {
            let taken: HashSet<Ipv4Addr> =
                inner.dedicated.values().map(|site| site.address).collect();
            let free = (0..LOOPBACK_ADDRESS_ATTEMPTS)
                .map(|attempt| origin::loopback_site_address(key, attempt))
                .find(|address| !taken.contains(address));
            if let Some(address) = free {
                let plan = BindPlan {
                    v4: address,
                    v6_loopback: false,
                    preferred_port,
                    fallback: &self.origin_port_fallback,
                };
                let binding = ListenerBinding::Dedicated {
                    key: key.clone(),
                    host: address.to_string(),
                };
                match start_listener(rt, state.clone(), binding, &plan) {
                    Ok(handle) => return Ok((handle, address)),
                    Err(error) => log::warn!(
                        "[workspace-apps] loopback address {address} unavailable ({error}); app site falls back to its own port"
                    ),
                }
            }
        }
        let address = Ipv4Addr::LOCALHOST;
        let plan = BindPlan {
            v4: address,
            v6_loopback: false,
            preferred_port: None,
            fallback: &self.origin_port_fallback,
        };
        let binding = ListenerBinding::Dedicated {
            key: key.clone(),
            host: address.to_string(),
        };
        Ok((start_listener(rt, state, binding, &plan)?, address))
    }

    /// Marks an app's dedicated site as owned by a finished registration, so it is reclaimed
    /// once the app is gone.
    pub fn publish(&self, key: &SiteKey) {
        if let Some(site) = self.inner.lock().dedicated.get_mut(key) {
            site.published = true;
        }
    }

    /// Stops dedicated listeners whose site is gone. `is_active` runs outside the pool lock.
    /// Sites without a finished registration (launches in flight, remote apps) are kept up to
    /// a bound, newest first.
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
        let gone_published: HashSet<&SiteKey> = inactive
            .iter()
            .filter(|(_, published, _)| *published)
            .map(|(key, ..)| key)
            .collect();
        let mut idle_unpublished: Vec<(u64, &SiteKey)> = inactive
            .iter()
            .filter(|(_, published, _)| !*published)
            .map(|(key, _, seq)| (*seq, key))
            .collect();
        idle_unpublished.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        let stale_unpublished: HashSet<&SiteKey> = idle_unpublished
            .into_iter()
            .skip(MAX_IDLE_UNPUBLISHED_SITES)
            .map(|(_, key)| key)
            .collect();
        if gone_published.is_empty() && stale_unpublished.is_empty() {
            return;
        }
        let removed: Vec<DedicatedSite> = {
            let mut inner = self.inner.lock();
            let keys: Vec<SiteKey> = inner
                .dedicated
                .iter()
                .filter(|(key, site)| {
                    gone_published.contains(key)
                        || (!site.published && stale_unpublished.contains(key))
                })
                .map(|(key, _)| key.clone())
                .collect();
            keys.iter()
                .filter_map(|key| inner.dedicated.remove(key))
                .collect()
        };
        drop(removed);
    }

    pub fn site_port(&self, key: &SiteKey) -> Option<u16> {
        let inner = self.inner.lock();
        match self.strategy {
            AppSiteStrategy::LocalhostSubdomain => inner.shared.as_ref().map(AppServerHandle::port),
            _ => inner.dedicated.get(key).map(|site| site.handle.port()),
        }
    }

    pub fn origin_port_status(&self, preferred: Option<u16>) -> OriginPortStatus {
        let shared_port = self.inner.lock().shared.as_ref().map(AppServerHandle::port);
        OriginPortStatus {
            preferred,
            shared_port,
            fallback: self.origin_port_fallback.lock().clone(),
        }
    }

    pub fn dedicated_site_count(&self) -> usize {
        self.inner.lock().dedicated.len()
    }
}

#[cfg(test)]
mod tests;
