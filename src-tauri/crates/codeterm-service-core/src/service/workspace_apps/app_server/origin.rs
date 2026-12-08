//! The single authority for Workspace App web origins.
//!
//! Every app (and every remote Mesh app) is its own origin. Where the webview resolves
//! `*.localhost` itself (Chromium/WebView2) each app is also its own site, so it runs in its
//! own renderer process. See the per-platform strategy below.

use std::net::Ipv4Addr;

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
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum SiteKey {
    App(String),
    MeshApp { peer: String, app: String },
}

const LOCALHOST_SUFFIX: &str = ".localhost";
const MESH_HOST_PREFIX: &str = "mesh-";
const STABLE_PORT_OFFSET: u16 = 10_000;
const FIRST_LOOPBACK_SLOT: u32 = 2;
const LOOPBACK_SLOTS: u32 = 0xFEFE;

/// DNS label for an app id; ids that are not already a clean label get a stable hashed label.
pub fn app_host_label(app_id: &str) -> String {
    let candidate = app_id.to_ascii_lowercase().replace('_', "-");
    if is_dns_label(&candidate) && !candidate.starts_with(MESH_HOST_PREFIX) {
        return candidate;
    }
    format!("app-{:016x}", fnv1a64(app_id.as_bytes()))
}

pub fn mesh_app_host_label(peer: &str, app: &str) -> String {
    format!(
        "{MESH_HOST_PREFIX}{:016x}",
        fnv1a64(site_key_bytes(peer, app).as_slice())
    )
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
    let seed = match key {
        SiteKey::App(app_id) => fnv1a64(app_id.as_bytes()),
        SiteKey::MeshApp { peer, app } => fnv1a64(site_key_bytes(peer, app).as_slice()),
    };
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

/// Same app URL addressed by IP, for in-process HTTP clients: the OS resolver (unlike Chromium)
/// may not resolve `*.localhost`, and the site gate accepts loopback literals from non-browsers.
pub fn loopback_equivalent(url: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(url) else {
        return url.to_string();
    };
    let is_localhost_site = parsed
        .host_str()
        .is_some_and(|host| host.ends_with(LOCALHOST_SUFFIX));
    if is_localhost_site && parsed.set_host(Some("127.0.0.1")).is_ok() {
        return parsed.to_string();
    }
    url.to_string()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ListenerBinding {
    /// One listener serves every site; the Host names the site.
    Shared,
    /// The listener serves exactly one site at `host`.
    Dedicated { key: SiteKey, host: String },
}

/// Request admission for one listener. A request is served only on its own site's Host. On the
/// shared listener a bare loopback literal is also accepted from non-browser clients (local
/// tooling), whose resolver may not resolve `*.localhost`; dedicated sites are already addressed by IP.
#[derive(Clone, Debug)]
pub struct SiteGate {
    pub binding: ListenerBinding,
    pub port: u16,
}

impl SiteGate {
    pub fn admits(&self, authority: Option<&str>, key: &SiteKey, from_browser: bool) -> bool {
        let Some(host) = self.request_host(authority) else {
            return false;
        };
        if self.admits_tooling(&host, from_browser) {
            return true;
        }
        match &self.binding {
            ListenerBinding::Shared => host == localhost_site_host(key),
            ListenerBinding::Dedicated {
                key: own,
                host: own_host,
            } => own == key && &host == own_host,
        }
    }

    /// Shared assets (the bridge script) are served on any site of this listener.
    pub fn admits_any_site(&self, authority: Option<&str>, from_browser: bool) -> bool {
        let Some(host) = self.request_host(authority) else {
            return false;
        };
        if self.admits_tooling(&host, from_browser) {
            return true;
        }
        match &self.binding {
            ListenerBinding::Shared => host
                .strip_suffix(LOCALHOST_SUFFIX)
                .is_some_and(is_dns_label),
            ListenerBinding::Dedicated { host: own_host, .. } => &host == own_host,
        }
    }

    fn admits_tooling(&self, host: &str, from_browser: bool) -> bool {
        self.binding == ListenerBinding::Shared && !from_browser && is_loopback_literal(host)
    }

    fn request_host(&self, authority: Option<&str>) -> Option<String> {
        let (host, port) = split_authority(authority?)?;
        (port == self.port).then(|| host.to_ascii_lowercase())
    }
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

fn site_key_bytes(peer: &str, app: &str) -> Vec<u8> {
    [peer.as_bytes(), &[0], app.as_bytes()].concat()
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

fn fnv1a64(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

#[cfg(test)]
mod tests;
