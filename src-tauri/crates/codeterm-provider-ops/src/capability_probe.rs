use cache::{ProbeCache, Start};
use codeterm_plugin::{
    model_catalog,
    provider::{ModelInfo, ReasoningEffortInfo},
};
use codeterm_types::agent::capability_probe::{
    InitializeCapabilities, ProbeFailure, ProbeModel, ProbeSnapshot,
};
use parking_lot::Mutex;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};
mod cache;
mod executor;
mod process;
mod protocol;
#[cfg(test)]
mod tests;

pub struct ProbeTarget {
    pub provider: String,
    pub project: PathBuf,
    pub invocation: Option<Arc<codeterm_plugin::provider_account::InvocationContext>>,
}

pub trait CapabilityProbeHost: Send + Sync {
    fn validate(&self, tab: &str) -> Result<ProbeTarget, ProbeFailure>;
    fn cli_path(&self, provider: &str) -> Option<PathBuf>;
    fn matching_tabs(&self, provider: &str, project: Option<&Path>) -> Vec<String>;
    fn publish(&self, provider: &str, project: Option<&Path>, snapshot: Option<&ProbeSnapshot>);
}

#[derive(Clone)]
struct Request {
    host: Arc<dyn CapabilityProbeHost>,
    tab: String,
    provider: String,
    project: PathBuf,
    invocation: Option<Arc<codeterm_plugin::provider_account::InvocationContext>>,
}
fn cache() -> &'static Mutex<ProbeCache<Request>> {
    static CACHE: OnceLock<Mutex<ProbeCache<Request>>> = OnceLock::new();
    CACHE.get_or_init(Mutex::default)
}
fn request(host: Arc<dyn CapabilityProbeHost>, tab: &str) -> Result<Request, ProbeFailure> {
    let target = host.validate(tab)?;
    Ok(Request {
        host,
        tab: tab.into(),
        provider: target.provider,
        project: target.project,
        invocation: target.invocation,
    })
}
fn unavailable(reason: ProbeFailure) -> ProbeSnapshot {
    ProbeSnapshot::Unavailable { reason }
}
pub fn refresh(host: Arc<dyn CapabilityProbeHost>, tab: &str, force: bool) -> ProbeSnapshot {
    let request = match request(host.clone(), tab) {
        Ok(request) => request,
        Err(reason) => return unavailable(reason),
    };
    let invocation = request.invocation.clone();
    codeterm_plugin::provider_account::with_context(invocation, || refresh_request(request, force))
}
fn refresh_request(request: Request, force: bool) -> ProbeSnapshot {
    let host = &request.host;
    let Some(binary) = host.cli_path(&request.provider) else {
        let result = unavailable(ProbeFailure::BinaryUnavailable);
        publish(&request, &result);
        return result;
    };
    let Some(fingerprint) = model_catalog::fingerprint_path(&binary) else {
        let result = unavailable(ProbeFailure::BinaryUnavailable);
        publish(&request, &result);
        return result;
    };
    let Ok(project) = request.project.canonicalize() else {
        let result = unavailable(ProbeFailure::ProjectUnavailable);
        publish(&request, &result);
        return result;
    };
    let namespace = request
        .invocation
        .as_ref()
        .map(|context| format!("{}@{}", request.provider, context.cache_key()))
        .unwrap_or_else(|| request.provider.clone());
    let key = (namespace, project);
    let start = {
        cache()
            .lock()
            .begin(key.clone(), fingerprint.clone(), request.clone(), force)
    };
    let token = match start {
        Start::Cached(snapshot) => {
            publish(&request, &snapshot);
            return snapshot;
        }
        Start::Run(token) => token,
    };
    publish(&request, &ProbeSnapshot::Pending);
    let snapshot = match executor::capture(&binary, &request.project, Duration::from_secs(10)) {
        Ok(data) => ProbeSnapshot::Ready { data },
        Err(reason) => unavailable(reason),
    };
    if !cache().lock().finish(&key, token, snapshot.clone()) {
        return unavailable(ProbeFailure::Superseded);
    }
    if let ProbeSnapshot::Ready { data } = &snapshot {
        merge_models(&request.provider, &request.project, data);
    }
    publish(&request, &snapshot);
    snapshot
}
pub fn refresh_tab(host: Arc<dyn CapabilityProbeHost>, tab: &str) {
    let tab = tab.to_string();
    if let Err(error) = std::thread::Builder::new()
        .name("provider-initialize-probe".into())
        .spawn(move || {
            refresh(host, &tab, false);
        })
    {
        log::warn!("[capability-probe] worker could not start: {error}");
    }
}
pub fn invalidate_and_rebuild(provider: &str) {
    model_catalog::clear_capability_overlay(provider);
    let requests = cache().lock().invalidate(provider);
    for request in requests {
        codeterm_plugin::provider_account::with_context(request.invocation.clone(), || {
            model_catalog::clear_capability_overlay(provider)
        });
        request.host.publish(&request.provider, None, None);
        let tabs = request.host.matching_tabs(provider, Some(&request.project));
        publish(&request, &ProbeSnapshot::Pending);
        for tab in tabs {
            refresh_tab(request.host.clone(), &tab);
        }
    }
}

fn publish(request: &Request, snapshot: &ProbeSnapshot) {
    if request.host.validate(&request.tab).is_ok_and(|target| {
        target.provider == request.provider
            && target.project == request.project
            && target
                .invocation
                .as_ref()
                .map(|context| context.cache_key())
                == request
                    .invocation
                    .as_ref()
                    .map(|context| context.cache_key())
    }) {
        request
            .host
            .publish(&request.provider, Some(&request.project), Some(snapshot));
    }
}
fn merge_models(provider: &str, project: &std::path::Path, data: &InitializeCapabilities) {
    if let Some(live) = &data.models {
        merge_live(provider, project, live);
    }
}

/// A running session's own list does not need the opt-in probe process.
pub fn publish_session_models(
    provider: &str,
    project: &Path,
    invocation: Option<Arc<codeterm_plugin::provider_account::InvocationContext>>,
    live: &[ProbeModel],
) {
    codeterm_plugin::provider_account::with_context(invocation, || {
        merge_live(provider, project, live)
    });
}

fn merge_live(provider: &str, project: &Path, live: &[ProbeModel]) {
    let defaults = model_catalog::registered_snapshot(provider);
    let models = merge_model_entries(defaults.models, live)
        .into_iter()
        .filter(|model| live.iter().any(|item| item.id == model.id))
        .collect();
    model_catalog::put_capability_overlay(provider, &project.to_string_lossy(), models);
}
fn efforts(levels: &[String]) -> Vec<ReasoningEffortInfo> {
    levels
        .iter()
        .map(|level| ReasoningEffortInfo {
            id: level.clone(),
            display_name: level.clone(),
            description: None,
        })
        .collect()
}
pub(super) fn merge_model_entries(
    mut models: Vec<ModelInfo>,
    live: &[ProbeModel],
) -> Vec<ModelInfo> {
    for item in live {
        if item.id.is_empty() || item.id.len() > 256 {
            continue;
        }
        if let Some(model) = models.iter_mut().find(|model| model.id == item.id) {
            model.available = Some(true);
            model.availability = Some(codeterm_plugin::provider::ModelAvailability::Available);
            if let Some(name) = &item.display_name {
                model.display_name = name.clone();
            }
            if item.description.is_some() {
                model.description = item.description.clone();
            }
            if let Some(levels) = &item.effort_levels {
                model.reasoning_efforts = Some(efforts(levels));
                model
                    .default_reasoning_effort
                    .take_if(|id| !levels.contains(id));
            }
        } else {
            models.push(ModelInfo {
                id: item.id.clone(),
                display_name: item.display_name.clone().unwrap_or_else(|| item.id.clone()),
                description: item.description.clone(),
                available: Some(true),
                availability: Some(codeterm_plugin::provider::ModelAvailability::Available),
                reasoning_efforts: Some(efforts(item.effort_levels.as_deref().unwrap_or_default())),
                ..Default::default()
            });
        }
    }
    models
}
