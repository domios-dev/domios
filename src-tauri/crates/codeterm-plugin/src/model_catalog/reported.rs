//! The model list a running agent reports about itself. It knows the signed-in account,
//! so it outranks the list discovery reads from files until those files change.

use super::*;

type Stamps = HashMap<String, String>;

fn stamps() -> &'static crate::provider_account::cache::ScopedCache<Stamps> {
    static CACHE: crate::provider_account::cache::ScopedCache<Stamps> =
        crate::provider_account::cache::ScopedCache::new();
    &CACHE
}

/// Publishes the reported list for the account in scope; false when it names no chat model
/// or when `reporter`, the CLI file the agent was started from, is no longer the installed one.
pub async fn publish_reported(
    provider: Arc<dyn AgentProvider>,
    reporter: Option<BinaryFingerprint>,
    models: Vec<ModelInfo>,
) -> bool {
    crate::js_runtime::spawn_blocking(move || publish(provider.as_ref(), reporter, models))
        .await
        .unwrap_or(false)
}

fn publish(
    provider: &dyn AgentProvider,
    reporter: Option<BinaryFingerprint>,
    models: Vec<ModelInfo>,
) -> bool {
    let models = sanitize_live(models);
    if models.is_empty() {
        return false;
    }
    let stamp = discovery_stamp(provider);
    let default = resolve_live_default(&models, None);
    let binary = fingerprint_provider_bin(provider);
    if binary != reporter {
        return false;
    }
    let credentials = credential_fingerprints(provider);
    let id = provider.id().to_string();
    let published = inputs::publish_current(provider, &stamp, || {
        put_live_with_credentials(&id, models, default, binary, credentials);
    })
    .is_some();
    if published {
        stamps().write().insert(id, stamp);
    }
    published
}

/// The reported list, while nothing it was captured against has changed.
pub(super) fn current(provider_id: &str, stamp: &str) -> Option<Vec<ModelInfo>> {
    let held = stamps().read().get(provider_id).map(String::as_str) == Some(stamp);
    if !held {
        return None;
    }
    registry()
        .read()
        .get(provider_id)
        .filter(|snapshot| snapshot.source == Source::Live)
        .map(|snapshot| snapshot.models.clone())
}
