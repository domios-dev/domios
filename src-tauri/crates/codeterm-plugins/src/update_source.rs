use std::path::{Path, PathBuf};

pub mod github_release;

/// A published-nothing answer, such as a release that was never cut, rather than a failed source.
pub fn is_missing_release_asset(error: &str) -> bool {
    error == super::channel_failure::ASSET_NOT_FOUND
}

struct DirectFailure {
    cause: String,
    outage: bool,
}

impl DirectFailure {
    fn refused(cause: impl Into<String>) -> Self {
        Self {
            cause: cause.into(),
            outage: false,
        }
    }

    fn http(error: &reqwest::Error) -> Self {
        Self {
            cause: super::channel_failure::http_failure_cause(error),
            outage: github_release::is_outage_error(error),
        }
    }
}

fn fetch_direct(url: &str, limit: usize) -> Result<Vec<u8>, DirectFailure> {
    use std::io::Read;
    let client = reqwest::blocking::Client::builder()
        .user_agent("Domios-Updater")
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !discovery_url_allowed(attempt.url().as_str()) {
                attempt.error("Unsafe update redirect")
            } else {
                attempt.follow()
            }
        }))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| DirectFailure::refused(e.to_string()))?;
    let response = client
        .get(url)
        .query(&[("codeterm_cache_bust", uuid::Uuid::new_v4().to_string())])
        .header(reqwest::header::CACHE_CONTROL, "no-cache, no-store")
        .send()
        .map_err(|e| {
            log::warn!("update discovery fetch failed: {e}");
            DirectFailure::http(&e)
        })?;
    if let Some(error) = rate_limit_error(response.status().as_u16(), response.headers()) {
        return Err(DirectFailure::refused(error));
    }
    let response = response
        .error_for_status()
        .map_err(|e| DirectFailure::http(&e))?;
    let mut bytes = Vec::new();
    response
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| DirectFailure {
            cause: e.to_string(),
            outage: true,
        })?;
    if bytes.len() > limit {
        return Err(DirectFailure::refused("Update discovery exceeds limit"));
    }
    Ok(bytes)
}

pub trait UpdateDiscoverySource: Send + Sync {
    fn fetch(&self, url: &str, limit: usize) -> Result<Vec<u8>, String>;
    fn materialize_channel(
        &self,
        name: &str,
        url: &str,
        dest: &Path,
    ) -> Result<(), super::ChannelFailure>;
}

pub struct OfficialUpdateSource;

impl UpdateDiscoverySource for OfficialUpdateSource {
    fn fetch(&self, url: &str, limit: usize) -> Result<Vec<u8>, String> {
        if !discovery_url_allowed(url) {
            return Err("Update discovery requires HTTPS".into());
        }
        fetch_direct(url, limit).or_else(|failure| {
            if failure.outage {
                github_release::official_fallback(url, limit, &failure.cause)
            } else {
                Err(failure.cause)
            }
        })
    }

    fn materialize_channel(
        &self,
        _name: &str,
        url: &str,
        dest: &Path,
    ) -> Result<(), super::ChannelFailure> {
        let source = super::parse_channel_source(url);
        if super::looks_like_local_path(&source.base) {
            let dir = source.source_dir();
            if !dir.is_dir() {
                return Err(super::ChannelFailure::new(
                    super::ChannelFailureKind::FolderNotFound,
                    format!("channel folder not found: {}", dir.display()),
                    url,
                ));
            }
            return super::copy_dir_filtered(&dir, dest).map_err(|cause| {
                super::ChannelFailure::new(super::ChannelFailureKind::Other, cause, url)
            });
        }
        let result = if super::archive_channel::is_archive_url(url) {
            super::archive_channel::materialize(|url, limit| self.fetch(url, limit), url, dest)
        } else {
            super::clone_git_channel(&source, dest)
        };
        result.map_err(|cause| super::ChannelFailure::fetch(cause, url))
    }
}

fn rate_limit_error(status: u16, headers: &reqwest::header::HeaderMap) -> Option<String> {
    if !matches!(status, 403 | 429) || headers.get("x-ratelimit-remaining")?.to_str().ok()? != "0" {
        return None;
    }
    let reset = headers
        .get("x-ratelimit-reset")?
        .to_str()
        .ok()?
        .parse::<i64>()
        .ok()?;
    let reset = chrono::DateTime::from_timestamp(reset, 0)?;
    Some(format!(
        "GitHub rate limit, retry at {}",
        reset.with_timezone(&chrono::Local).format("%H:%M")
    ))
}

#[cfg(debug_assertions)]
pub struct FixtureUpdateSource {
    pub root: PathBuf,
}

#[cfg(debug_assertions)]
impl UpdateDiscoverySource for FixtureUpdateSource {
    fn fetch(&self, url: &str, limit: usize) -> Result<Vec<u8>, String> {
        let name = url
            .split('?')
            .next()
            .unwrap_or(url)
            .rsplit('/')
            .next()
            .unwrap_or_default();
        super::validate_relative_path(name)?;
        let bytes =
            std::fs::read(self.root.join(name)).map_err(|e| format!("fixture {name}: {e}"))?;
        if bytes.len() > limit {
            return Err("Update fixture exceeds limit".into());
        }
        Ok(bytes)
    }

    fn materialize_channel(
        &self,
        name: &str,
        url: &str,
        dest: &Path,
    ) -> Result<(), super::ChannelFailure> {
        super::validate_relative_path(name)
            .and_then(|()| super::copy_dir_filtered(&self.root.join("channels").join(name), dest))
            .map_err(|cause| {
                super::ChannelFailure::new(super::ChannelFailureKind::Other, cause, url)
            })
    }
}

#[cfg(test)]
static TEST_DISCOVERY_SOURCE: std::sync::Mutex<Option<std::sync::Arc<dyn UpdateDiscoverySource>>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
struct ArcDiscoverySource(std::sync::Arc<dyn UpdateDiscoverySource>);

#[cfg(test)]
impl UpdateDiscoverySource for ArcDiscoverySource {
    fn fetch(&self, url: &str, limit: usize) -> Result<Vec<u8>, String> {
        self.0.fetch(url, limit)
    }

    fn materialize_channel(
        &self,
        name: &str,
        url: &str,
        dest: &Path,
    ) -> Result<(), super::ChannelFailure> {
        self.0.materialize_channel(name, url, dest)
    }
}

#[cfg(test)]
pub(crate) fn with_test_discovery_source<T>(
    source: std::sync::Arc<dyn UpdateDiscoverySource>,
    operation: impl FnOnce() -> T,
) -> T {
    struct RestoreGuard(Option<std::sync::Arc<dyn UpdateDiscoverySource>>);
    impl Drop for RestoreGuard {
        fn drop(&mut self) {
            *TEST_DISCOVERY_SOURCE
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = self.0.take();
        }
    }
    let previous = TEST_DISCOVERY_SOURCE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(source);
    let _guard = RestoreGuard(previous);
    operation()
}

pub fn discovery_source() -> Box<dyn UpdateDiscoverySource> {
    #[cfg(test)]
    if let Some(source) = TEST_DISCOVERY_SOURCE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    {
        return Box::new(ArcDiscoverySource(source));
    }
    #[cfg(debug_assertions)]
    if let Some(root) = fixture_root() {
        return Box::new(FixtureUpdateSource { root });
    }
    Box::new(OfficialUpdateSource)
}

pub fn fixture_root() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("CODETERM_DEV_UPDATE_FIXTURES").map(PathBuf::from)
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

fn discovery_url_allowed(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.scheme() == "https" {
        return true;
    }
    #[cfg(debug_assertions)]
    if url.scheme() == "http"
        && url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        })
    {
        return true;
    }
    false
}

#[cfg(test)]
mod tests;
