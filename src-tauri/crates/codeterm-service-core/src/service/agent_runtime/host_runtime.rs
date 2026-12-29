//! The Node.js an SDK-hosted agent runs on: the person's own when it is new enough, else Domios' copy.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, LazyLock},
};

use codeterm_plugin::{js_runtime::BinResolution, provider::AgentProvider};
use parking_lot::Mutex;

use super::{engine, model::RuntimeFailure, sdk_runtime_preflight};
use crate::service::{workspace_apps::node_install, ServiceContext};

const NODE: &str = "node";
const NOTE_STEP: u8 = 5;

/// The minimum version last met, so later starts skip the check until one finds no usable Node.js.
static MET: Mutex<Option<String>> = Mutex::new(None);
static NOTES: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// What a tab that has not started yet is waiting for, in words for the person.
pub(super) fn note(tab: &str) -> Option<String> {
    NOTES.lock().get(tab).cloned()
}

struct Note<'a>(&'a str);

impl Note<'_> {
    fn set(&self, text: String) {
        NOTES.lock().insert(self.0.to_owned(), text);
    }
}

impl Drop for Note<'_> {
    fn drop(&mut self) {
        NOTES.lock().remove(self.0);
    }
}

/// Domios' own copy of the declared host runtime, when it has one.
fn managed(binary: &str) -> Option<PathBuf> {
    (binary == NODE).then(node_install::installed).flatten()
}

/// The first usable host runtime and its version: the one found on this computer, then Domios' copy.
pub(crate) fn select(
    found: Option<PathBuf>,
    binary: &str,
    min_version: &str,
) -> Option<(PathBuf, String)> {
    let usable = found.into_iter().chain(managed(binary)).find_map(|path| {
        sdk_runtime_preflight::verify_executable_binary(&path, "Node.js")
            .and_then(|()| sdk_runtime_preflight::probe_host_runtime_version(&path, min_version))
            .inspect_err(|reason| log::info!("[host-runtime] {}: {reason}", path.display()))
            .ok()
            .map(|version| (path, version))
    });
    *MET.lock() = usable.is_some().then(|| min_version.to_owned());
    usable
}

/// Gets Domios' own Node.js before a start that has none. Runs outside the bounded start attempt,
/// because a download may take longer than a start is allowed to.
pub(super) async fn prepare(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<engine::Session>,
) -> Result<(), RuntimeFailure> {
    #[cfg(any(test, feature = "test-support"))]
    engine::expected_launch_commit(svc, "runtime_before_adapter");
    let running = session
        .process
        .lock()
        .as_ref()
        .is_some_and(|process| process.ended.borrow().is_none());
    if running {
        return Ok(());
    }
    let Some(adapter) = svc.agent_registry.provider_arc(&session.provider) else {
        return Ok(());
    };
    let Some(runtime) = adapter.agent_runtime() else {
        return Ok(());
    };
    let Some(sdk) = runtime
        .sdk_runtime
        .filter(|_| runtime.command.binary == NODE)
    else {
        return Ok(());
    };
    if MET.lock().as_deref() == Some(sdk.min_host_runtime_version.as_str()) {
        return Ok(());
    }
    let (svc, tab, session) = (svc.clone(), tab.to_owned(), session.clone());
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        let min_version = &sdk.min_host_runtime_version;
        codeterm_plugin::js_runtime::forget_resolved_bin(NODE);
        if select(found(adapter.as_ref(), NODE), NODE, min_version).is_some() {
            return Ok(());
        }
        // Without the agent itself Node.js helps nobody; the start reports that instead.
        if sdk
            .required_cli_binary
            .as_deref()
            .is_some_and(|cli| found(adapter.as_ref(), cli).is_none())
        {
            return Ok(());
        }
        let note = Note(&tab);
        let name = adapter.display_name().to_owned();
        let shown = std::cell::Cell::new(None);
        let show = |percent: u8| {
            let step = percent / NOTE_STEP * NOTE_STEP;
            if shown.replace(Some(step)) != Some(step) {
                note.set(format!("Getting Node.js for {name}… {step}%"));
                engine::publish(&svc, &tab, &session);
            }
        };
        show(0);
        node_install::ensure(min_version, &show)
            .map(|_| ())
            .map_err(|failure| {
                log::warn!("[host-runtime] no Node.js copy: {failure:?}");
                let reason = match failure {
                    node_install::Failure::Unsupported => {
                        sdk_runtime_preflight::unsupported_host_runtime_diagnostic(
                            &name,
                            min_version,
                        )
                    }
                    node_install::Failure::Blocked(reason) => format!(
                        "{} ({reason})",
                        sdk_runtime_preflight::blocked_host_runtime_diagnostic(&name)
                    ),
                    node_install::Failure::Failed(reason) => format!(
                        "{} ({reason})",
                        sdk_runtime_preflight::missing_host_runtime_diagnostic(&name)
                    ),
                };
                RuntimeFailure::SpawnFailed { reason }
            })
    })
    .await
    .map_err(|error| RuntimeFailure::SpawnFailed {
        reason: error.to_string(),
    })?
}

fn found(adapter: &dyn AgentProvider, binary: &str) -> Option<PathBuf> {
    match adapter.probe_cli_binary(binary).resolution {
        BinResolution::Found(path) => Some(path),
        BinResolution::Missing | BinResolution::Unknown => None,
    }
}
