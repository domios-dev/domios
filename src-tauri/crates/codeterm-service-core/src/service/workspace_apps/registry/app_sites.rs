use std::path::PathBuf;
use std::sync::Arc;

use super::super::app_server::origin::{self, app_serve_url, ListenerBinding, SiteGate, SiteKey};
use super::super::app_server::{
    AppServerState, AppServerTarget, BackendProxyTarget, OriginPortStatus,
};
use super::super::core_apps;
use super::super::types::{WorkspaceAppError, WorkspaceAppSource};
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
    /// `serve_url` for a locally served app: its own site, then the `/apps/<id>/` tree.
    pub(in super::super) fn app_serve_url(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        entry: &str,
    ) -> Result<String, WorkspaceAppError> {
        let origin = self.ensure_app_origin(svc, app_id)?;
        Ok(app_serve_url(&origin, app_id, entry))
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
        let inner = Arc::clone(&self.inner);
        self.sites.reclaim(|key| match key {
            SiteKey::App(id) => inner.lock().active.contains_key(id),
            SiteKey::MeshApp { .. } => false,
        });
        self.ensure_site(svc, SiteKey::App(app_id.to_string()))
    }

    /// Origin under which this machine shows `peer`'s remote app `app`.
    pub fn ensure_mesh_app_origin(
        &self,
        svc: &ServiceContext,
        mesh: Option<MeshStateHandle>,
        peer: &str,
        app: &str,
    ) -> Result<String, WorkspaceAppError> {
        if let Some(handle) = mesh {
            *self.mesh.lock() = Some(handle);
        }
        self.ensure_site(
            svc,
            SiteKey::MeshApp {
                peer: peer.to_string(),
                app: app.to_string(),
            },
        )
    }

    /// Called once a registration attempt finishes, so the app's site is reclaimed when the app is gone.
    pub(in super::super) fn publish_app_site(&self, app_id: &str) {
        self.sites.publish(&SiteKey::App(app_id.to_string()));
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

    fn ensure_site(&self, svc: &ServiceContext, key: SiteKey) -> Result<String, WorkspaceAppError> {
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
