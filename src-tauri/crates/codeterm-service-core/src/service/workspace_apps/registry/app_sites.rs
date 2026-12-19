use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use super::super::app_server::origin::{
    self, app_serve_url, ListenerBinding, SiteGate, SiteKey, SiteOrigins,
};
use super::super::app_server::{
    AppServerState, AppServerTarget, BackendProxyTarget, OriginPortStatus,
};
use super::super::core_apps;
use super::super::types::{WorkspaceAppError, WorkspaceAppSource};
use super::super::validation::validate_path_segment;
use super::WorkspaceAppsRegistry;
use crate::service::ServiceContext;
use crate::MeshStateHandle;

fn preferred_origin_port(svc: &ServiceContext) -> Option<u16> {
    svc.try_ext::<crate::config::ConfigState>().and_then(|cfg| {
        let cfg = cfg.lock();
        origin::preferred_site_port(cfg.apps.origin_port, cfg.api.port)
    })
}

impl WorkspaceAppsRegistry {
    /// `serve_url` (for processes) of a locally served app: its site's tooling origin, then the
    /// `/apps/<id>/` tree. Frames use [`Self::app_frame_url`] of the same URL.
    pub(in super::super) fn app_serve_url(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        entry: &str,
    ) -> Result<String, WorkspaceAppError> {
        let origin = self.ensure_app_origin(svc, app_id)?;
        Ok(app_serve_url(&origin, app_id, entry))
    }

    /// The webview-only URL of an app instance (its own browser site); see `origin::frame_url`.
    pub(in super::super) fn app_frame_url(&self, app_id: &str, serve_url: &str) -> String {
        let site_port = self.sites.site_port(&SiteKey::App(app_id.to_string()));
        origin::frame_url(self.sites.strategy(), app_id, serve_url, site_port)
    }

    pub(super) fn restore_serve_url(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        entry: &str,
    ) -> Option<String> {
        self.app_serve_url(svc, app_id, entry)
            .inspect_err(|err| {
                log::warn!(
                    "[workspace-apps] cannot start app site while restoring '{app_id}': {err}"
                );
            })
            .ok()
    }

    pub(in super::super) fn ensure_app_origin(
        &self,
        svc: &ServiceContext,
        app_id: &str,
    ) -> Result<String, WorkspaceAppError> {
        self.reclaim_sites();
        Ok(self
            .ensure_site(svc, SiteKey::App(app_id.to_string()))?
            .tooling)
    }

    /// Browser origin under which this machine frames `peer`'s remote app `app`. Only paired
    /// peers get a site; remote-app sites are bounded and the least recently used go first,
    /// except sites a live `frame` holds (released with [`Self::release_mesh_app_frame`]).
    pub fn ensure_mesh_app_origin(
        &self,
        svc: &ServiceContext,
        mesh: Option<MeshStateHandle>,
        peer: &str,
        app: &str,
        frame: Option<&str>,
    ) -> Result<String, WorkspaceAppError> {
        validate_path_segment(peer, "peer")?;
        validate_path_segment(app, "app")?;
        if let Some(frame_id) = frame {
            validate_frame_id(frame_id)?;
        }
        if let Some(handle) = mesh {
            *self.mesh.lock() = Some(handle);
        }
        let paired = self.paired_peers();
        if !paired.as_ref().is_some_and(|peers| peers.contains(peer)) {
            return Err(WorkspaceAppError::NotFound(format!(
                "Peer '{peer}' is not paired"
            )));
        }
        self.reclaim_sites();
        let key = SiteKey::MeshApp {
            peer: peer.to_string(),
            app: app.to_string(),
        };
        let origin = self.ensure_site(svc, key.clone())?.frame;
        if let Some(frame_id) = frame {
            self.sites.hold(&key, frame_id);
        }
        Ok(origin)
    }

    /// A frame stopped showing `peer`'s remote app; its site may be evicted again.
    pub fn release_mesh_app_frame(
        &self,
        peer: &str,
        app: &str,
        frame: &str,
    ) -> Result<(), WorkspaceAppError> {
        validate_path_segment(peer, "peer")?;
        validate_path_segment(app, "app")?;
        validate_frame_id(frame)?;
        let key = SiteKey::MeshApp {
            peer: peer.to_string(),
            app: app.to_string(),
        };
        self.sites.unhold(&key, frame);
        Ok(())
    }

    /// Stops the listeners of sites whose app is gone or whose peer is no longer paired.
    fn reclaim_sites(&self) {
        let paired = self.paired_peers().unwrap_or_default();
        let inner = Arc::clone(&self.inner);
        self.sites.reclaim(|key| match key {
            SiteKey::App(id) => inner.lock().active.contains_key(id),
            SiteKey::MeshApp { peer, .. } => paired.contains(peer),
        });
    }

    fn paired_peers(&self) -> Option<HashSet<String>> {
        let handle = self.mesh.lock().clone()?;
        let mesh = handle.lock();
        Some(mesh.paired_peers.keys().cloned().collect())
    }

    /// Called once a registration attempt finishes, so the app's site is reclaimed when the app is gone.
    pub(in super::super) fn publish_app_site(&self, app_id: &str) {
        self.sites.publish(&SiteKey::App(app_id.to_string()));
    }

    /// Stops a closed app's own listener (Linux/macOS) and revokes its remote frame tickets right away.
    pub(in super::super) fn release_app_site(&self, app_id: &str) {
        self.remote_frames.revoke_app(app_id);
        self.sites.release(&SiteKey::App(app_id.to_string()));
    }

    /// Guard for an open/launch in progress: if the attempt ends without registering `app_id`,
    /// the site started for it is released instead of lingering until the next reclaim.
    pub(in super::super) fn app_site_lease(&self, app_id: &str) -> AppSiteLease<'_> {
        AppSiteLease {
            registry: self,
            app_id: app_id.to_string(),
        }
    }

    pub fn app_site_port(&self, app_id: &str) -> Option<u16> {
        self.sites.site_port(&SiteKey::App(app_id.to_string()))
    }

    pub fn mesh_app_site_port(&self, peer: &str, app: &str) -> Option<u16> {
        self.sites.site_port(&SiteKey::MeshApp {
            peer: peer.to_string(),
            app: app.to_string(),
        })
    }

    pub fn origin_port_status(&self, svc: &ServiceContext) -> OriginPortStatus {
        self.sites.origin_port_status(preferred_origin_port(svc))
    }

    fn ensure_site(
        &self,
        svc: &ServiceContext,
        key: SiteKey,
    ) -> Result<SiteOrigins, WorkspaceAppError> {
        self.sites.ensure(
            &svc.rt,
            self.app_server_state(svc),
            key,
            preferred_origin_port(svc),
        )
    }

    fn app_server_state(&self, svc: &ServiceContext) -> AppServerState {
        {
            let mut mesh_slot = self.mesh.lock();
            if mesh_slot.is_none() {
                *mesh_slot = svc.try_ext::<MeshStateHandle>().cloned();
            }
        }
        let inner = Arc::clone(&self.inner);
        let lookup = Arc::new(move |app_id: &str| {
            let (source, scope, backend, spec_mount, runtime_err, core_backend) = {
                let guard = inner.lock();
                let entry = guard.active.get(app_id)?;
                (
                    entry.instance.source.clone(),
                    entry.instance.scope.clone(),
                    entry.backend.clone(),
                    entry.instance.backend.as_ref().map(|b| b.mount.clone()),
                    entry
                        .instance
                        .backend_runtime
                        .as_ref()
                        .and_then(|r| r.error.clone()),
                    core_apps::instance_core_backend(&entry.instance),
                )
            };
            let proxy_target = match backend {
                Some(b) => Some(b.proxy_target()),
                None => spec_mount.map(|mount| BackendProxyTarget::Unavailable {
                    mount,
                    error: runtime_err,
                }),
            };
            match source {
                WorkspaceAppSource::Dir { path, entry } => Some(AppServerTarget::Dir {
                    root: PathBuf::from(path),
                    entry,
                    backend: proxy_target,
                    core_backend,
                    scope,
                }),
                WorkspaceAppSource::Backend => Some(AppServerTarget::Backend {
                    backend: proxy_target.unwrap_or_else(|| BackendProxyTarget::Unavailable {
                        mount: "/".to_string(),
                        error: None,
                    }),
                }),
                WorkspaceAppSource::Builtin { id } => Some(AppServerTarget::Builtin { id }),
                WorkspaceAppSource::Core { slug, entry } => Some(AppServerTarget::Core {
                    slug,
                    entry,
                    scope,
                    backend: proxy_target,
                }),
                WorkspaceAppSource::Url { .. } | WorkspaceAppSource::Surface { .. } => None,
            }
        });
        AppServerState {
            lookup,
            mesh: Arc::clone(&self.mesh),
            svc: svc.weak_self(),
            gate: Arc::new(SiteGate {
                binding: ListenerBinding::Shared,
                port: 0,
            }),
        }
    }
}

pub(in super::super) struct AppSiteLease<'a> {
    registry: &'a WorkspaceAppsRegistry,
    app_id: String,
}

impl Drop for AppSiteLease<'_> {
    fn drop(&mut self) {
        let registered = self.registry.inner.lock().active.contains_key(&self.app_id);
        if registered {
            self.registry.publish_app_site(&self.app_id);
        } else {
            self.registry.release_app_site(&self.app_id);
        }
    }
}

/// Frame ids are opaque client tokens: 1..=128 visible ASCII characters.
fn validate_frame_id(frame_id: &str) -> Result<(), WorkspaceAppError> {
    let valid = !frame_id.is_empty()
        && frame_id.len() <= 128
        && frame_id.bytes().all(|b| b.is_ascii_graphic());
    if valid {
        Ok(())
    } else {
        Err(WorkspaceAppError::BadRequest(
            "frame must be 1..=128 visible ASCII characters".into(),
        ))
    }
}
