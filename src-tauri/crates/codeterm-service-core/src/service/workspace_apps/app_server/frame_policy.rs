//! Which pages may frame an app and talk to its bridge: only this instance's Domios UI.
//! Opening an app top-level (an agent's Browser surface, a pasted link) is not affected.

use axum::{
    extract::{Request, State},
    http::{header, HeaderValue},
    middleware::Next,
    response::Response,
};

use super::AppServerState;
use crate::config::schema::ApiConfig;

/// Native shell origins on every platform (WebView2 serves `http(s)://tauri.localhost`, WebKit
/// `tauri://localhost`).
const SHELL_ORIGINS: [&str; 3] = [
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
];

/// Origins of this instance's Domios UI: the native shell, the daemon-served web UI and the DEV
/// frontend server. Set once at startup; derived from config when absent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AppHostOrigins(Vec<String>);

impl AppHostOrigins {
    pub fn from_config(api: &ApiConfig, dev_url: Option<&url::Url>) -> Self {
        let mut candidates = crate::startup::frontend_shell_declared_frontend_origins(api, dev_url);
        candidates.extend(SHELL_ORIGINS.iter().map(|origin| (*origin).to_string()));
        // The web UI on this machine, by any name it is reached under (loopback, bind or Tailnet host).
        let ui_hosts = ["127.0.0.1", "localhost", api.host.as_str()]
            .into_iter()
            .chain(api.mesh_tailnet_host.as_deref());
        for host in ui_hosts {
            candidates.push(format!("http://{}:{}", bracket_ipv6(host), api.port));
        }
        if let Some(url) = dev_url {
            candidates.push(url.origin().ascii_serialization());
        }
        candidates.extend(api.cors_allow_origins.iter().cloned());
        let mut origins: Vec<String> = Vec::new();
        for candidate in candidates {
            if let Some(origin) = concrete_origin(&candidate) {
                if !origins.contains(&origin) {
                    origins.push(origin);
                }
            }
        }
        Self(origins)
    }

    pub fn origins(&self) -> &[String] {
        &self.0
    }

    /// CSP sent with every app response: the app may be framed by itself and by Domios only.
    pub fn frame_ancestors(&self) -> String {
        let mut policy = String::from("frame-ancestors 'self'");
        for origin in &self.0 {
            policy.push(' ');
            policy.push_str(origin);
        }
        policy
    }
}

fn bracket_ipv6(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// An origin usable in CSP and `postMessage`: `scheme://host[:port]` without a path; `*`,
/// wildcards and opaque values are dropped.
fn concrete_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = url::Url::parse(trimmed).ok()?;
    let host = url.host_str()?;
    let unspecified = matches!(host, "0.0.0.0" | "[::]");
    if unspecified || host.contains('*') || !matches!(url.scheme(), "http" | "https" | "tauri") {
        return None;
    }
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

pub(super) fn host_origins(state: &AppServerState) -> AppHostOrigins {
    let Some(svc) = state.svc.upgrade() else {
        return AppHostOrigins::default();
    };
    if let Some(origins) = svc.try_ext::<AppHostOrigins>() {
        return origins.clone();
    }
    svc.try_ext::<crate::config::ConfigState>()
        .map(|config| AppHostOrigins::from_config(&config.lock().api, None))
        .unwrap_or_default()
}

/// Adds the frame-ancestors policy to every app response (HTML, SPA fallback, backend and Mesh
/// proxied pages alike); an app's own CSP header still applies alongside it.
pub(super) async fn add_frame_ancestors(
    State(state): State<AppServerState>,
    request: Request,
    next: Next,
) -> Response {
    let mut response = next.run(request).await;
    if let Ok(value) = HeaderValue::from_str(&host_origins(&state).frame_ancestors()) {
        response
            .headers_mut()
            .append(header::CONTENT_SECURITY_POLICY, value);
    }
    response
}

#[cfg(test)]
mod tests;
