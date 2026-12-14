use codeterm_plugin::js_runtime::{forget_resolved_bin, probe_bin_with_extra_dirs, BinResolution};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const MIN_NODE_VERSION: &str = "22.14.0";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeRuntimeRequirement {
    pub runtime: String,
    pub min_version: String,
    pub found_version: Option<String>,
    pub install_supported: bool,
}

fn requirement(found_version: Option<String>) -> NodeRuntimeRequirement {
    NodeRuntimeRequirement {
        runtime: "node".into(),
        min_version: MIN_NODE_VERSION.into(),
        found_version,
        install_supported: cfg!(any(windows, target_os = "macos", target_os = "linux")),
    }
}

fn evaluate(version: Option<&str>) -> Result<Option<NodeRuntimeRequirement>, String> {
    let Some(version) = version else {
        return Ok(Some(requirement(None)));
    };
    let parsed = semver::Version::parse(version)
        .map_err(|_| format!("Unable to interpret Node version '{version}'"))?;
    let minimum = semver::Version::new(22, 14, 0);
    Ok((parsed < minimum).then(|| requirement(Some(parsed.to_string()))))
}

fn managed_node(root: &Path, executable: &str) -> Option<PathBuf> {
    std::fs::read_dir(root)
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let version = semver::Version::parse(name.to_str()?.strip_prefix('v')?).ok()?;
            let path = entry.path().join(executable);
            (version.major == 22 && path.is_file()).then_some((version, path))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, path)| path)
}

/// Domios' verified copy, else the one its Workspace Apps installer got.
fn managed() -> Option<PathBuf> {
    if let Some(path) = super::node_install::installed() {
        return Some(path);
    }
    let (root, executable) = if cfg!(windows) {
        (".domios/node-fnm/node-versions", "installation/node.exe")
    } else {
        (".domios/node-nvm/versions/node", "bin/node")
    };
    managed_node(&dirs::home_dir()?.join(root), executable)
}

/// The person's own Node.js comes first; Domios' copy serves only when that one is missing or old.
fn preferred(
    own: Option<PathBuf>,
    recent: impl FnOnce(&Path) -> bool,
    managed: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    match own {
        Some(own) if recent(&own) => Some(own),
        own => managed().or(own),
    }
}

pub fn resolved_node() -> Result<Option<PathBuf>, String> {
    forget_resolved_bin("node");
    let (own, searched) = match probe_bin_with_extra_dirs("node", &[]).resolution {
        BinResolution::Found(path) => (Some(path), true),
        BinResolution::Missing => (None, true),
        BinResolution::Unknown => (None, false),
    };
    let recent = |path: &Path| {
        let version = codeterm_plugin::provider_version::refresh(path).version;
        version.is_some_and(|version| matches!(evaluate(Some(&version)), Ok(None)))
    };
    match preferred(own, recent, managed) {
        None if !searched => Err("Unable to search for Node.js".into()),
        node => Ok(node),
    }
}

pub fn admission() -> Result<Option<NodeRuntimeRequirement>, String> {
    let Some(path) = resolved_node()? else {
        return evaluate(None);
    };
    let observation = codeterm_plugin::provider_version::refresh(&path);
    let version = observation.version.ok_or_else(|| {
        format!(
            "Unable to read Node.js version from {} ({:?})",
            path.display(),
            observation.status
        )
    })?;
    evaluate(Some(&version))
}

pub fn for_backend(
    source: &super::types::WorkspaceAppSource,
    core: bool,
    spec: Option<&super::types::AppBackendSpec>,
) -> Result<Option<NodeRuntimeRequirement>, String> {
    if spec.is_some_and(|spec| is_node_core_backend(source, core, &spec.command)) {
        admission()
    } else {
        Ok(None)
    }
}

type LaunchedBackend = (
    Option<std::sync::Arc<super::backend::ManagedBackend>>,
    Option<PathBuf>,
    Option<super::types::AppBackendRuntimeInfo>,
);

pub(super) fn launch_backend(
    spec: Option<&super::types::AppBackendSpec>,
    source: &super::types::WorkspaceAppSource,
    core: bool,
    app_id: &str,
    slug: &str,
    app_dir: Option<PathBuf>,
    data_dir: &std::path::Path,
    serve_url: &str,
) -> Result<LaunchedBackend, super::types::WorkspaceAppError> {
    let requirement = for_backend(source, core, spec)
        .map_err(super::types::WorkspaceAppError::BackendStartFailed)?;
    if let Some(requirement) = requirement {
        return Ok((None, app_dir, Some(runtime_info(requirement))));
    }
    let Some(spec) = spec else {
        return Ok((None, app_dir, None));
    };
    let (backend, base) = super::backend::start_admitted_backend_for_app(
        spec,
        source,
        core,
        app_id,
        Some(slug),
        app_dir.as_deref(),
        None,
        data_dir,
        Some(serve_url),
    )?;
    let runtime = backend.runtime_info();
    Ok((Some(backend), Some(base), Some(runtime)))
}

pub fn runtime_info(requirement: NodeRuntimeRequirement) -> super::types::AppBackendRuntimeInfo {
    super::types::AppBackendRuntimeInfo {
        status: super::types::AppBackendStatus::NeedsRuntime,
        requirement: Some(requirement),
        port: None,
        exit_code: None,
        error: None,
    }
}

pub fn is_node_core_backend(
    source: &super::types::WorkspaceAppSource,
    core: bool,
    command: &str,
) -> bool {
    (core || matches!(source, super::types::WorkspaceAppSource::Core { .. }))
        && matches!(command, "node" | "node.exe")
}

#[cfg(test)]
mod tests;
