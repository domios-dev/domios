//! The single authority for Workspace App web origins.
//!
//! Every app (and every remote Mesh app) is its own origin. Where the webview resolves
//! `*.localhost` itself (Chromium/WebView2) each app is also its own site, so it runs in its
//! own renderer process. See the per-platform strategy below.

use std::net::Ipv4Addr;

use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppSiteStrategy {
    /// `http://<label>.localhost:<port>` on one shared listener: Chromium resolves `*.localhost`
    /// internally and treats each label as its own site.
    LocalhostSubdomain,
    /// `http://127.0.x.y:<port>`: Linux routes all of 127.0.0.0/8 to loopback, and WebKitGTK uses
    /// the system resolver, which may not resolve `*.localhost`.
    LoopbackAddress,
    /// `http://127.0.0.1:<own port>`: macOS configures only 127.0.0.1 on lo0, so apps differ by port.
    LoopbackPort,
}

impl AppSiteStrategy {
    pub const fn for_platform() -> Self {
        if cfg!(windows) {
            Self::LocalhostSubdomain
        } else if cfg!(target_os = "linux") {
            Self::LoopbackAddress
        } else {
            Self::LoopbackPort
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LocalhostSubdomain => "localhost_subdomain",
            Self::LoopbackAddress => "loopback_address",
            Self::LoopbackPort => "loopback_port",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum SiteKey {
    App(String),
    MeshApp { peer: String, app: String },
}

const LOCALHOST_SUFFIX: &str = ".localhost";
/// Label shapes never overlap: `app-<8 hex>` only for canonical ids, `apph-<32 hex>` for every
/// other app id and `mesh-<32 hex>` for remote apps, so no id can claim another site's label.
const CANONICAL_APP_PREFIX: &str = "app_";
const CANONICAL_LABEL_PREFIX: &str = "app-";
const HASHED_APP_LABEL_PREFIX: &str = "apph-";
const MESH_HOST_PREFIX: &str = "mesh-";
const CANONICAL_ID_HEX: usize = 8;
const LABEL_DIGEST_BYTES: usize = 16;
const STABLE_PORT_OFFSET: u16 = 10_000;
const FIRST_LOOPBACK_SLOT: u32 = 2;
const LOOPBACK_SLOTS: u32 = 0xFEFE;

/// DNS label of an app id. Canonical ids (`app_` + 8 lowercase hex) keep a readable label; any
/// other id gets a SHA-256 label in its own reserved shape.
pub fn app_host_label(app_id: &str) -> String {
    match canonical_app_hex(app_id) {
        Some(hex) => format!("{CANONICAL_LABEL_PREFIX}{hex}"),
        None => format!(
            "{HASHED_APP_LABEL_PREFIX}{}",
            hex_digest(&site_key_bytes(&SiteKey::App(app_id.to_string())))
        ),
    }
}

pub fn mesh_app_host_label(peer: &str, app: &str) -> String {
    let key = SiteKey::MeshApp {
        peer: peer.to_string(),
        app: app.to_string(),
    };
    format!("{MESH_HOST_PREFIX}{}", hex_digest(&site_key_bytes(&key)))
}

pub fn localhost_site_host(key: &SiteKey) -> String {
    let label = match key {
        SiteKey::App(app_id) => app_host_label(app_id),
        SiteKey::MeshApp { peer, app } => mesh_app_host_label(peer, app),
    };
    format!("{label}{LOCALHOST_SUFFIX}")
}

/// Linux loopback address for a site key; `attempt` probes past addresses already taken.
pub fn loopback_site_address(key: &SiteKey, attempt: u32) -> Ipv4Addr {
    let digest = Sha256::digest(site_key_bytes(key));
    let seed = u64::from_be_bytes(digest[..8].try_into().expect("8 digest bytes"));
    let slot = FIRST_LOOPBACK_SLOT
        + ((seed % u64::from(LOOPBACK_SLOTS)) as u32 + attempt) % LOOPBACK_SLOTS;
    Ipv4Addr::new(127, 0, (slot >> 8) as u8, (slot & 0xFF) as u8)
}

/// Default port reused across restarts so restored apps keep their origin (and storage).
pub fn stable_site_port(api_port: u16) -> Option<u16> {
    api_port
        .checked_add(STABLE_PORT_OFFSET)
        .filter(|_| api_port > 0)
}

/// Port the app sites try first: `apps.origin_port` when set (`0` = always ephemeral),
/// else the stable default derived from the instance's API port.
pub fn preferred_site_port(configured: Option<u16>, api_port: u16) -> Option<u16> {
    match configured {
        Some(0) => None,
        Some(port) => Some(port),
        None => stable_site_port(api_port),
    }
}

pub fn site_origin(host: &str, port: u16) -> String {
    format!("http://{host}:{port}")
}

pub fn app_serve_url(origin: &str, app_id: &str, entry: &str) -> String {
    format!("{origin}/apps/{app_id}/{entry}")
}

/// Process-facing base URL of an app (`.../apps/<id>/`) from its `serve_url`; none for apps not
/// served under the app tree (external URL apps). Given to its managed backend as `DOMIOS_APP_URL`.
pub fn app_base_url(serve_url: &str, app_id: &str) -> Option<String> {
    let mount = format!("/apps/{app_id}/");
    let end = serve_url.find(&mount)? + mount.len();
    Some(serve_url[..end].to_string())
}

/// Every app has two URLs for the same content. `serve_url` is for processes (app CLIs, agents,
/// curl): it names a loopback IP the OS resolver always resolves. `frame_url` is for the webview
/// only: on the shared listener it names the app's own `*.localhost` site, which only the
/// browser engine resolves. Dedicated sites are already their own IP origin, so both coincide.
pub fn frame_url(
    strategy: AppSiteStrategy,
    app_id: &str,
    serve_url: &str,
    site_port: Option<u16>,
) -> String {
    if strategy != AppSiteStrategy::LocalhostSubdomain {
        return serve_url.to_string();
    }
    let Ok(mut parsed) = url::Url::parse(serve_url) else {
        return serve_url.to_string();
    };
    // Only the app tree Domios serves moves; an external `url` app keeps its own server's URL.
    let served_here = site_port.is_some()
        && parsed.port() == site_port
        && parsed.host_str().is_some_and(is_loopback_literal)
        && app_base_url(serve_url, app_id).is_some();
    if !served_here {
        return serve_url.to_string();
    }
    let host = localhost_site_host(&SiteKey::App(app_id.to_string()));
    match parsed.set_host(Some(&host)) {
        Ok(()) => parsed.to_string(),
        Err(_) => serve_url.to_string(),
    }
}

/// Browser and tooling origins of one site (identical for dedicated sites).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteOrigins {
    pub frame: String,
    pub tooling: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ListenerBinding {
    /// One listener serves every site; the Host names the site.
    Shared,
    /// The listener serves exactly one site at `host`.
    Dedicated { key: SiteKey, host: String },
}

/// Who sent a request, judged from its Fetch Metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestKind {
    /// Local tooling (curl, Node fetch, app CLIs, agents): no `Sec-Fetch-Site`, no `Origin`.
    Tooling,
    /// A browser loading a page or frame (a GET/HEAD navigation).
    BrowserPage,
    /// Any other browser request (a subresource, a fetch, a write).
    BrowserResource,
}

/// The gate's decision for one request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Admission {
    Admit,
    /// A browser page asked for on another host of this listener: load it on its own site
    /// (this origin) instead, so every app document lives on its own site.
    Redirect(String),
    Misdirected,
}

/// Request admission for one listener. An app's documents load only on its own site's Host, so
/// apps never share an origin. On the shared listener a loopback literal also serves local tooling
/// (whose resolver may not resolve `*.localhost`) and cross-origin browser reads, and a page
/// opened there is redirected to its own site. Host routing separates browser sites; it is not
/// authentication against local processes, which are trusted.
#[derive(Clone, Debug)]
pub struct SiteGate {
    pub binding: ListenerBinding,
    pub port: u16,
}

impl SiteGate {
    pub fn admission(
        &self,
        authority: Option<&str>,
        key: &SiteKey,
        kind: RequestKind,
    ) -> Admission {
        let Some(host) = self.request_host(authority) else {
            return Admission::Misdirected;
        };
        let own_site = match &self.binding {
            ListenerBinding::Shared => host == localhost_site_host(key),
            ListenerBinding::Dedicated {
                key: own,
                host: own_host,
            } => own == key && &host == own_host,
        };
        if own_site {
            return Admission::Admit;
        }
        let shared = self.binding == ListenerBinding::Shared;
        let loopback = shared && is_loopback_literal(&host);
        match kind {
            // A read from another origin: the same-origin policy keeps the response from the page.
            RequestKind::Tooling | RequestKind::BrowserResource if loopback => Admission::Admit,
            RequestKind::BrowserPage if loopback || (shared && is_site_host(&host)) => {
                Admission::Redirect(format!("http://{}:{}", localhost_site_host(key), self.port))
            }
            _ => Admission::Misdirected,
        }
    }

    #[cfg(test)]
    pub fn admits(&self, authority: Option<&str>, key: &SiteKey, kind: RequestKind) -> bool {
        self.admission(authority, key, kind) == Admission::Admit
    }

    /// Shared assets (the bridge script) are served on every host of this listener.
    pub fn admits_any_site(&self, authority: Option<&str>) -> bool {
        let Some(host) = self.request_host(authority) else {
            return false;
        };
        match &self.binding {
            ListenerBinding::Shared => is_loopback_literal(&host) || is_site_host(&host),
            ListenerBinding::Dedicated { host: own_host, .. } => &host == own_host,
        }
    }

    fn request_host(&self, authority: Option<&str>) -> Option<String> {
        let (host, port) = split_authority(authority?)?;
        (port == self.port).then(|| host.to_ascii_lowercase())
    }
}

fn is_site_host(host: &str) -> bool {
    host.strip_suffix(LOCALHOST_SUFFIX)
        .is_some_and(is_dns_label)
}

fn is_loopback_literal(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}

fn split_authority(authority: &str) -> Option<(&str, u16)> {
    let (host, port) = if authority.starts_with('[') {
        let end = authority.find(']')?;
        (&authority[..=end], authority[end + 1..].strip_prefix(':')?)
    } else {
        authority.rsplit_once(':')?
    };
    Some((host, port.parse().ok()?))
}

fn canonical_app_hex(app_id: &str) -> Option<&str> {
    let hex = app_id.strip_prefix(CANONICAL_APP_PREFIX)?;
    let canonical = hex.len() == CANONICAL_ID_HEX
        && hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    canonical.then_some(hex)
}

/// Unambiguous encoding of a site key: a kind tag, then the length-prefixed peer, then the app.
fn site_key_bytes(key: &SiteKey) -> Vec<u8> {
    match key {
        SiteKey::App(app) => [b"app\0".as_slice(), app.as_bytes()].concat(),
        SiteKey::MeshApp { peer, app } => [
            b"mesh\0".as_slice(),
            &(peer.len() as u64).to_be_bytes(),
            peer.as_bytes(),
            app.as_bytes(),
        ]
        .concat(),
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)[..LABEL_DIGEST_BYTES]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn is_dns_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
mod tests;
