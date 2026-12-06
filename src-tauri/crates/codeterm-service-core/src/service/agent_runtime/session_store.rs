use super::{launch_profile::ResolvedLaunch, model::RuntimeFailure};
use crate::{
    multiplexer::types::{SessionStoreBinding, SessionStoreEntry, Tab},
    service::ServiceContext,
};
use codeterm_plugin::{
    agent_runtime::{RuntimeStoreEnvironmentEntry, RuntimeStorePathKind},
    provider_account::InvocationContext,
};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
};

pub(crate) trait StoreEnvPort: Send + Sync {
    fn env_var(&self, name: &str) -> Option<String>;
    fn home_dir(&self) -> Option<PathBuf>;
}

struct SystemStoreEnv;

impl StoreEnvPort for SystemStoreEnv {
    fn env_var(&self, name: &str) -> Option<String> {
        std::env::var_os(name)
            .and_then(|value| value.into_string().ok())
            .filter(|value| !value.is_empty())
    }

    fn home_dir(&self) -> Option<PathBuf> {
        dirs::home_dir()
    }
}

#[cfg(any(test, feature = "test-support"))]
pub struct TestStoreEnv(pub Arc<dyn StoreEnvPort>);

fn port_for(svc: &ServiceContext) -> Arc<dyn StoreEnvPort> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(test_env) = svc.try_ext::<TestStoreEnv>() {
        return test_env.0.clone();
    }
    Arc::new(SystemStoreEnv)
}

#[derive(Debug, Default)]
pub(super) struct PreparedStore {
    overrides: BTreeMap<String, String>,
    removals: Vec<String>,
    overlay: Option<Arc<BTreeMap<String, Option<String>>>>,
}

impl PreparedStore {
    pub(super) fn apply_to_env(&self, env: &mut HashMap<String, String>) {
        for key in &self.removals {
            env.retain(|existing, _| !env_name_matches(existing, key));
        }
        for (key, value) in &self.overrides {
            env.retain(|existing, _| !env_name_matches(existing, key));
            env.insert(key.clone(), value.clone());
        }
    }

    pub(super) fn removals(&self) -> &[String] {
        &self.removals
    }

    pub(super) fn scope_sync<R>(&self, work: impl FnOnce() -> R) -> R {
        codeterm_plugin::provider_account::with_store_environment(self.overlay.clone(), work)
    }
}

pub(super) fn prepare_launch(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &str,
    nonce: &str,
    launch: &ResolvedLaunch,
    invocation: Option<&InvocationContext>,
) -> Result<PreparedStore, RuntimeFailure> {
    let declared = launch.capability.effective_store_environment(launch.profile());
    if declared.is_empty() {
        return Ok(PreparedStore::default());
    }
    let (recorded, is_existing_session) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or(RuntimeFailure::Superseded)?;
        if tab.agent_type.as_deref() != Some(provider)
            || tab.session_binding_nonce.as_deref() != Some(nonce)
        {
            return Err(RuntimeFailure::Superseded);
        }
        let recorded = tab
            .restorable_launch
            .session_store
            .clone()
            .filter(|store| store.provider == provider && store.profile.as_deref() == launch.profile());
        let existing = tab.restored_from_snapshot
            || tab
                .agent_session_id
                .as_deref()
                .is_some_and(|id| !id.is_empty());
        (recorded, existing)
    };
    let port = port_for(svc);
    let binding = if let Some(recorded) = recorded.filter(|_| is_existing_session) {
        validate_recorded_binding(&recorded, &declared, port.as_ref(), invocation)?;
        recorded
    } else {
        let captured = capture_binding(provider, launch.profile(), &declared, port.as_ref(), invocation);
        if let Some(captured_binding) = captured.as_ref() {
            let mut mux = svc.mux.write();
            let tab = mux.get_tab_mut(tab_id).ok_or(RuntimeFailure::Superseded)?;
            if tab.agent_type.as_deref() != Some(provider)
                || tab.session_binding_nonce.as_deref() != Some(nonce)
            {
                return Err(RuntimeFailure::Superseded);
            }
            tab.restorable_launch.session_store = Some(captured_binding.clone());
        }
        match captured {
            Some(binding) => binding,
            None => return Ok(PreparedStore::default()),
        }
    };
    Ok(build_prepared(&binding, invocation))
}

pub(super) fn refresh_bound_tab(tab: &mut Tab) {
    let Some(binding) = tab.restorable_launch.session_store.as_mut() else {
        return;
    };
    for entry in &mut binding.entries {
        if let Some(path) = entry.resolved_path.as_deref() {
            if path_accessible(Path::new(path), entry.is_file).unwrap_or(false) {
                entry.existed_at_bind = true;
            }
        }
    }
}

pub fn overlay_for_binding(
    binding: Option<&SessionStoreBinding>,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    let binding = binding?;
    if binding.entries.is_empty() {
        return None;
    }
    let map = binding
        .entries
        .iter()
        .map(|entry| (entry.variable.clone(), entry.value.clone()))
        .collect::<BTreeMap<_, _>>();
    Some(Arc::new(map))
}

pub fn binding_for_tab(svc: &ServiceContext, tab_id: &str) -> Option<SessionStoreBinding> {
    let mux = svc.mux.read();
    let tab = mux.get_tab(tab_id)?;
    let binding = tab.restorable_launch.session_store.as_ref()?;
    if tab
        .agent_type
        .as_deref()
        .is_some_and(|provider| provider != binding.provider)
    {
        return None;
    }
    Some(binding.clone())
}

pub fn overlay_for_tab_any_provider(
    svc: &ServiceContext,
    tab_id: &str,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    let binding = binding_for_tab(svc, tab_id)?;
    overlay_for_binding(Some(&binding))
}

pub(crate) fn overlay_for_tab(
    svc: &ServiceContext,
    tab_id: &str,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    let mux = svc.mux.read();
    let tab = mux.get_tab(tab_id)?;
    let provider = tab.agent_type.as_deref()?;
    let binding = tab
        .restorable_launch
        .session_store
        .as_ref()
        .filter(|store| store.provider == provider)?;
    overlay_for_binding(Some(binding))
}

pub(crate) fn capture_binding(
    provider: &str,
    profile: Option<&str>,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    invocation: Option<&InvocationContext>,
) -> Option<SessionStoreBinding> {
    if declared.is_empty() {
        return None;
    }
    let home = port.home_dir();
    let mut entries = Vec::with_capacity(declared.len());
    for entry in declared {
        if invocation_owns(invocation, &entry.variable) {
            continue;
        }
        let value = port.env_var(&entry.variable);
        let is_file = entry.kind == Some(RuntimeStorePathKind::File);
        let resolved = resolve_entry_path(value.as_deref(), entry, home.as_deref());
        let existed_at_bind = resolved
            .as_deref()
            .is_some_and(|path| path_accessible(path, is_file).unwrap_or(false));
        entries.push(SessionStoreEntry {
            variable: entry.variable.clone(),
            value,
            resolved_path: resolved.map(|path| display_path(&path)),
            existed_at_bind,
            required: entry.required,
            is_file,
        });
    }
    (!entries.is_empty()).then(|| SessionStoreBinding {
        provider: provider.to_owned(),
        profile: profile.map(str::to_owned),
        entries,
    })
}

pub(crate) fn validate_recorded_binding(
    binding: &SessionStoreBinding,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    invocation: Option<&InvocationContext>,
) -> Result<(), RuntimeFailure> {
    let home = port.home_dir();
    for entry in &binding.entries {
        if invocation_owns(invocation, &entry.variable) {
            continue;
        }
        let must_exist = entry.existed_at_bind || (entry.required && entry.value.is_some());
        if !must_exist {
            continue;
        }
        let Some(expected_path) = entry.resolved_path.as_deref() else {
            continue;
        };
        match path_accessible(Path::new(expected_path), entry.is_file) {
            Ok(true) => {}
            Ok(false) => {
                let actual = current_actual_display(entry, declared, port, home.as_deref());
                let reason = if entry.is_file {
                    "recorded store file is missing".to_owned()
                } else {
                    "recorded store directory is missing".to_owned()
                };
                return Err(RuntimeFailure::SessionStoreUnavailable {
                    variable: entry.variable.clone(),
                    expected: expected_path.to_owned(),
                    actual,
                    reason,
                });
            }
            Err(reason) => {
                let actual = current_actual_display(entry, declared, port, home.as_deref());
                return Err(RuntimeFailure::SessionStoreUnavailable {
                    variable: entry.variable.clone(),
                    expected: expected_path.to_owned(),
                    actual,
                    reason,
                });
            }
        }
    }
    Ok(())
}

fn build_prepared(
    binding: &SessionStoreBinding,
    invocation: Option<&InvocationContext>,
) -> PreparedStore {
    let mut overrides = BTreeMap::new();
    let mut removals = Vec::new();
    let mut overlay = BTreeMap::new();
    for entry in &binding.entries {
        if invocation_owns(invocation, &entry.variable) {
            continue;
        }
        overlay.insert(entry.variable.clone(), entry.value.clone());
        match &entry.value {
            Some(value) => {
                overrides.insert(entry.variable.clone(), value.clone());
            }
            None => {
                removals.push(entry.variable.clone());
            }
        }
    }
    PreparedStore {
        overrides,
        removals,
        overlay: (!overlay.is_empty()).then(|| Arc::new(overlay)),
    }
}

fn current_actual_display(
    entry: &SessionStoreEntry,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    home: Option<&Path>,
) -> String {
    let current_val = port.env_var(&entry.variable);
    let resolved = declared
        .iter()
        .find(|item| env_name_matches(&item.variable, &entry.variable))
        .and_then(|item| resolve_entry_path(current_val.as_deref(), item, home))
        .or_else(|| current_val.as_deref().map(|raw| expand_path(raw, home)));
    resolved
        .map(|path| display_path(&path))
        .unwrap_or_else(|| "(unset)".to_owned())
}

fn resolve_entry_path(
    value: Option<&str>,
    entry: &RuntimeStoreEnvironmentEntry,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let mut base = match value.filter(|v| !v.is_empty()) {
        Some(raw) => expand_path(raw, home),
        None => expand_path(entry.default_path.as_deref()?, home),
    };
    if let Some(subdir) = entry.subdir.as_deref().filter(|s| !s.is_empty()) {
        for part in subdir.split('/') {
            if !part.is_empty() {
                base.push(part);
            }
        }
    }
    Some(base)
}

fn expand_path(raw: &str, home: Option<&Path>) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = home {
            let mut path = home.to_path_buf();
            for part in rest.split('/') {
                if !part.is_empty() {
                    path.push(part);
                }
            }
            return path;
        }
    } else if raw == "~" {
        if let Some(home) = home {
            return home.to_path_buf();
        }
    }
    PathBuf::from(raw)
}

fn path_accessible(path: &Path, is_file: bool) -> Result<bool, String> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(if is_file { meta.is_file() } else { meta.is_dir() }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn invocation_owns(invocation: Option<&InvocationContext>, variable: &str) -> bool {
    invocation.is_some_and(|context| {
        context
            .environment_entries()
            .any(|(key, _)| env_name_matches(key, variable))
    })
}

fn env_name_matches(left: &str, right: &str) -> bool {
    left == right || (cfg!(windows) && left.eq_ignore_ascii_case(right))
}

fn display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

#[cfg(test)]
mod tests;
