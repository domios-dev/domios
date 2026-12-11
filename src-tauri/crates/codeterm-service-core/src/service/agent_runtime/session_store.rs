use super::{
    launch_profile::ResolvedLaunch,
    model::{RuntimeFailure, RuntimeStoreMismatch, RuntimeStoreRootRole},
};
use crate::{
    multiplexer::types::{SessionStoreBinding, SessionStoreEntry, SessionStoreRootRole},
    service::ServiceContext,
};
use codeterm_plugin::{
    agent_runtime::{
        RuntimeStoreEnvironmentEntry, RuntimeStorePathKind,
        RuntimeStoreRootRole as PluginStoreRootRole,
    },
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
    fn is_dev_instance(&self) -> bool {
        crate::paths::is_dev_instance()
    }
    fn instance_data_dir(&self) -> PathBuf {
        crate::paths::data_dir_path()
    }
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
pub(crate) struct TestStoreEnv(pub(crate) Arc<dyn StoreEnvPort>);

fn port_for(_svc: &ServiceContext) -> Arc<dyn StoreEnvPort> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(test_env) = _svc.try_ext::<TestStoreEnv>() {
        return test_env.0.clone();
    }
    Arc::new(SystemStoreEnv)
}

fn store_overrides_for(svc: &ServiceContext, provider: &str) -> BTreeMap<String, String> {
    svc.try_ext::<crate::config::ConfigState>()
        .and_then(|state| {
            state
                .lock()
                .agents
                .get(provider)
                .map(|cfg| cfg.store_overrides.clone())
        })
        .unwrap_or_default()
}

fn role_from_plugin(role: Option<PluginStoreRootRole>) -> SessionStoreRootRole {
    match role.unwrap_or_default() {
        PluginStoreRootRole::Data => SessionStoreRootRole::Data,
        PluginStoreRootRole::Config => SessionStoreRootRole::Config,
    }
}

fn role_to_runtime(role: SessionStoreRootRole) -> RuntimeStoreRootRole {
    match role {
        SessionStoreRootRole::Data => RuntimeStoreRootRole::Data,
        SessionStoreRootRole::Config => RuntimeStoreRootRole::Config,
    }
}

fn is_instance_managed(declared: &[RuntimeStoreEnvironmentEntry]) -> bool {
    declared.iter().any(|entry| entry.instance_subdir.is_some())
}

fn lookup_override(overrides: &BTreeMap<String, String>, variable: &str) -> Option<String> {
    overrides
        .iter()
        .find(|(key, _)| env_name_matches(key, variable))
        .map(|(_, value)| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

#[derive(Debug, Default)]
pub(super) struct PreparedStore {
    overrides: BTreeMap<String, String>,
    removals: Vec<String>,
    overlay: Option<Arc<BTreeMap<String, Option<String>>>>,
    pending_binding: Option<SessionStoreBinding>,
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

    pub(super) fn take_pending_binding(&mut self) -> Option<SessionStoreBinding> {
        self.pending_binding.take()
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
    let declared = launch
        .capability
        .effective_store_environment(launch.profile());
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
        let recorded = tab.restorable_launch.session_store.clone().filter(|store| {
            store.provider == provider && store.profile.as_deref() == launch.profile()
        });
        let existing = tab.restored_from_snapshot
            || tab
                .agent_session_id
                .as_deref()
                .is_some_and(|id| !id.is_empty());
        (recorded, existing)
    };
    let port = port_for(svc);
    let overrides = store_overrides_for(svc, provider);
    if let Some(recorded) = recorded.filter(|_| is_existing_session) {
        validate_recorded_binding(&recorded, &declared, port.as_ref(), &overrides, invocation)?;
        return Ok(build_prepared(&recorded, invocation));
    }
    // Legacy existing sessions without a recorded store must not create empty dev dirs
    // or persist a store binding until resume actually succeeds (avoids trapping the tab).
    let defer_persist = is_existing_session;
    let captured = capture_binding_with_policy(
        provider,
        launch.profile(),
        &declared,
        port.as_ref(),
        &overrides,
        invocation,
        !defer_persist,
    );
    let Some(binding) = captured else {
        return Ok(PreparedStore::default());
    };
    let mut prepared = build_prepared(&binding, invocation);
    if defer_persist {
        prepared.pending_binding = Some(binding);
    } else {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(tab_id).ok_or(RuntimeFailure::Superseded)?;
        if tab.agent_type.as_deref() != Some(provider)
            || tab.session_binding_nonce.as_deref() != Some(nonce)
        {
            return Err(RuntimeFailure::Superseded);
        }
        tab.restorable_launch.session_store = Some(binding);
    }
    Ok(prepared)
}

/// Commits any deferred legacy store binding and refreshes `existed_at_bind` outside
/// `svc.mux` locks so filesystem probes never block the multiplexer lock.
pub(super) fn finalize_bound_tab(
    svc: &ServiceContext,
    tab_id: &str,
    nonce: &str,
    pending_binding: Option<SessionStoreBinding>,
) {
    let probes: Vec<(usize, String, bool)> = {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(tab_id) else {
            return;
        };
        if tab.session_binding_nonce.as_deref() != Some(nonce) {
            return;
        }
        if tab.restorable_launch.session_store.is_none() {
            if let Some(binding) = pending_binding {
                tab.restorable_launch.session_store = Some(binding);
            }
        }
        let Some(binding) = tab.restorable_launch.session_store.as_ref() else {
            return;
        };
        binding
            .entries
            .iter()
            .enumerate()
            .filter_map(|(idx, entry)| {
                entry
                    .resolved_path
                    .as_ref()
                    .filter(|_| !entry.existed_at_bind)
                    .map(|path| (idx, path.clone(), entry.is_file))
            })
            .collect()
    };
    if probes.is_empty() {
        return;
    }
    let accessible: Vec<usize> = probes
        .into_iter()
        .filter_map(|(idx, path, is_file)| {
            path_accessible(Path::new(&path), is_file)
                .unwrap_or(false)
                .then_some(idx)
        })
        .collect();
    if accessible.is_empty() {
        return;
    }
    let mut mux = svc.mux.write();
    let Some(tab) = mux.get_tab_mut(tab_id) else {
        return;
    };
    if tab.session_binding_nonce.as_deref() != Some(nonce) {
        return;
    }
    if let Some(binding) = tab.restorable_launch.session_store.as_mut() {
        for idx in accessible {
            if let Some(entry) = binding.entries.get_mut(idx) {
                entry.existed_at_bind = true;
            }
        }
    }
}

#[cfg(test)]
pub(super) fn refresh_bound_tab(tab: &mut crate::multiplexer::types::Tab) {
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

fn policy_overlay_for_entries(
    provider: &str,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    store_overrides: &BTreeMap<String, String>,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    if declared.is_empty() {
        return None;
    }
    let instance_managed = is_instance_managed(declared);
    if !instance_managed && store_overrides.is_empty() {
        return None;
    }
    let home = port.home_dir();
    let map = declared
        .iter()
        .map(|entry| {
            let value = resolve_policy_value(
                provider,
                entry,
                port,
                store_overrides,
                home.as_deref(),
                instance_managed,
            );
            (entry.variable.clone(), value)
        })
        .collect::<BTreeMap<_, _>>();
    (!map.is_empty()).then(|| Arc::new(map))
}

/// Deterministic per-instance store overlay for a provider (used by `domios model-provider`
/// and model catalogue discovery so Domios-owned endpoints stay visible regardless of launch env).
/// Pure policy computation — performs no filesystem metadata probes.
pub fn default_overlay_for_provider(
    svc: &ServiceContext,
    provider: &str,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    let declared = svc.agent_registry.with_provider(provider, |adapter| {
        adapter
            .agent_runtime()
            .map(|cap| cap.effective_store_environment(None))
            .unwrap_or_default()
    })?;
    let overrides = store_overrides_for(svc, provider);
    let port = port_for(svc);
    policy_overlay_for_entries(provider, &declared, port.as_ref(), &overrides)
}

pub fn default_overlay_for_adapter(
    adapter: &dyn crate::agent::provider::AgentProvider,
    config: &crate::config::schema::AppConfig,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    let declared = adapter
        .agent_runtime()
        .map(|cap| cap.effective_store_environment(None))
        .unwrap_or_default();
    let overrides = config
        .agents
        .get(adapter.id())
        .map(|cfg| cfg.store_overrides.clone())
        .unwrap_or_default();
    policy_overlay_for_entries(adapter.id(), &declared, &SystemStoreEnv, &overrides)
}

pub async fn default_overlay_for_adapter_async(
    adapter: Arc<dyn crate::agent::provider::AgentProvider>,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        let config = crate::config::load_config();
        default_overlay_for_adapter(adapter.as_ref(), &config)
    })
    .await
    .ok()
    .flatten()
}

/// Merged deterministic default store overlay across all registered instance-managed or
/// explicitly configured providers (used for fallback SQLite lookups when no tab store exists).
pub fn default_overlay_for_registry(
    svc: &ServiceContext,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    let mut merged = BTreeMap::new();
    for provider_id in svc.agent_registry.provider_ids() {
        if let Some(overlay) = default_overlay_for_provider(svc, &provider_id) {
            for (key, value) in overlay.iter() {
                merged.entry(key.clone()).or_insert_with(|| value.clone());
            }
        }
    }
    (!merged.is_empty()).then(|| Arc::new(merged))
}

/// Resolves the tab's recorded session store overlay, falling back to the provider's (or
/// registry's) deterministic instance default overlay when the tab has no recorded store yet.
pub fn overlay_for_tab_or_default(
    svc: &ServiceContext,
    tab_id: &str,
) -> Option<Arc<BTreeMap<String, Option<String>>>> {
    if let Some(overlay) = overlay_for_tab_any_provider(svc, tab_id) {
        return Some(overlay);
    }
    let provider = svc
        .mux
        .read()
        .get_tab(tab_id)
        .and_then(|tab| tab.agent_type.clone());
    if let Some(provider) = provider {
        return default_overlay_for_provider(svc, &provider);
    }
    default_overlay_for_registry(svc)
}

/// Runs `work` under the provider's deterministic instance store environment unless a
/// tab-specific recorded store overlay is already active on the current thread.
pub fn with_provider_store_env<R>(
    svc: &ServiceContext,
    provider: &str,
    work: impl FnOnce() -> R,
) -> R {
    if codeterm_plugin::provider_account::current_store_environment().is_some() {
        return work();
    }
    let overlay = default_overlay_for_provider(svc, provider);
    codeterm_plugin::provider_account::with_store_environment(overlay, work)
}

/// Returns true when a tab's recorded session store binding is currently reachable on disk.
pub fn binding_is_reachable(svc: &ServiceContext, tab_id: &str) -> bool {
    let Some(binding) = binding_for_tab(svc, tab_id) else {
        return false;
    };
    let declared = svc
        .agent_registry
        .with_provider(&binding.provider, |adapter| {
            adapter
                .agent_runtime()
                .map(|cap| cap.effective_store_environment(binding.profile.as_deref()))
                .unwrap_or_default()
        })
        .unwrap_or_default();
    if declared.is_empty() {
        return false;
    }
    let port = port_for(svc);
    let overrides = store_overrides_for(svc, &binding.provider);
    validate_recorded_binding(&binding, &declared, port.as_ref(), &overrides, None).is_ok()
}

/// When a restored session fails with `ModelUnavailable`, checks whether the tab's recorded
/// config (or data) store root is missing or drifted from the current provider roots.
pub(super) fn diagnose_model_unavailable_mismatch(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &str,
    model: &str,
) -> Option<RuntimeFailure> {
    let binding = binding_for_tab(svc, tab_id)?;
    if binding.provider != provider {
        return None;
    }
    let declared = svc
        .agent_registry
        .with_provider(provider, |adapter| {
            adapter
                .agent_runtime()
                .map(|cap| cap.effective_store_environment(binding.profile.as_deref()))
                .unwrap_or_default()
        })
        .unwrap_or_default();
    if declared.is_empty() {
        return None;
    }
    let port = port_for(svc);
    let overrides = store_overrides_for(svc, provider);
    let home = port.home_dir();
    let instance_managed = is_instance_managed(&declared);
    let mut mismatches = collect_binding_mismatches(
        &binding,
        &declared,
        port.as_ref(),
        &overrides,
        home.as_deref(),
        None,
        true,
    );
    // Also detect when the recorded config root differs from the current instance config root
    // even if both exist (e.g. custom provider definitions lived only in the other config root).
    if mismatches.is_empty() {
        for entry in &binding.entries {
            if entry.role != SessionStoreRootRole::Config {
                continue;
            }
            let Some(expected_path) = entry.resolved_path.as_deref() else {
                continue;
            };
            let actual = current_actual_display(
                &binding.provider,
                entry,
                &declared,
                port.as_ref(),
                &overrides,
                home.as_deref(),
                instance_managed,
            );
            if actual != expected_path {
                mismatches.push(RuntimeStoreMismatch {
                    variable: entry.variable.clone(),
                    role: RuntimeStoreRootRole::Config,
                    expected: expected_path.to_owned(),
                    actual,
                    reason: format!(
                        "recorded config root differs from current config root while loading model '{model}'"
                    ),
                });
            }
        }
    }
    if mismatches.is_empty() {
        return None;
    }
    let primary = &mismatches[0];
    Some(RuntimeFailure::SessionStoreUnavailable {
        variable: primary.variable.clone(),
        role: primary.role,
        expected: primary.expected.clone(),
        actual: primary.actual.clone(),
        reason: primary.reason.clone(),
        mismatches,
        missing_model: Some(model.to_owned()),
    })
}

#[cfg(test)]
fn capture_binding(
    provider: &str,
    profile: Option<&str>,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    invocation: Option<&InvocationContext>,
) -> Option<SessionStoreBinding> {
    capture_binding_with_policy(
        provider,
        profile,
        declared,
        port,
        &BTreeMap::new(),
        invocation,
        false,
    )
}

pub(crate) fn capture_binding_with_policy(
    provider: &str,
    profile: Option<&str>,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    store_overrides: &BTreeMap<String, String>,
    invocation: Option<&InvocationContext>,
    ensure_dev_dirs: bool,
) -> Option<SessionStoreBinding> {
    if declared.is_empty() {
        return None;
    }
    let home = port.home_dir();
    let instance_managed = is_instance_managed(declared);
    let mut entries = Vec::with_capacity(declared.len());
    for entry in declared {
        if invocation_owns(invocation, &entry.variable) {
            continue;
        }
        let value = resolve_policy_value(
            provider,
            entry,
            port,
            store_overrides,
            home.as_deref(),
            instance_managed,
        );
        let is_file = entry.kind == Some(RuntimeStorePathKind::File);
        let resolved = resolve_entry_path(value.as_deref(), entry, home.as_deref());
        if ensure_dev_dirs
            && !is_file
            && instance_managed
            && port.is_dev_instance()
            && entry.instance_subdir.is_some()
            && lookup_override(store_overrides, &entry.variable).is_none()
        {
            if let Some(path) = resolved.as_deref() {
                let _ = std::fs::create_dir_all(path);
            }
        }
        let existed_at_bind = resolved
            .as_deref()
            .is_some_and(|path| path_accessible(path, is_file).unwrap_or(false));
        entries.push(SessionStoreEntry {
            variable: entry.variable.clone(),
            role: role_from_plugin(entry.role),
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
    store_overrides: &BTreeMap<String, String>,
    invocation: Option<&InvocationContext>,
) -> Result<(), RuntimeFailure> {
    let home = port.home_dir();
    let mismatches = collect_binding_mismatches(
        binding,
        declared,
        port,
        store_overrides,
        home.as_deref(),
        invocation,
        false,
    );
    if mismatches.is_empty() {
        return Ok(());
    }
    let primary = &mismatches[0];
    Err(RuntimeFailure::SessionStoreUnavailable {
        variable: primary.variable.clone(),
        role: primary.role,
        expected: primary.expected.clone(),
        actual: primary.actual.clone(),
        reason: primary.reason.clone(),
        mismatches,
        missing_model: None,
    })
}

fn collect_binding_mismatches(
    binding: &SessionStoreBinding,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    store_overrides: &BTreeMap<String, String>,
    home: Option<&Path>,
    invocation: Option<&InvocationContext>,
    include_optional_config: bool,
) -> Vec<RuntimeStoreMismatch> {
    let instance_managed = is_instance_managed(declared);
    let mut mismatches = Vec::new();
    for entry in &binding.entries {
        if invocation_owns(invocation, &entry.variable) {
            continue;
        }
        let must_exist = entry.existed_at_bind
            || (entry.required && entry.value.is_some())
            || (include_optional_config
                && entry.role == SessionStoreRootRole::Config
                && entry.value.is_some());
        if !must_exist {
            continue;
        }
        let Some(expected_path) = entry.resolved_path.as_deref() else {
            continue;
        };
        let role = role_to_runtime(entry.role);
        match path_accessible(Path::new(expected_path), entry.is_file) {
            Ok(true) => {}
            Ok(false) => {
                let actual = current_actual_display(
                    &binding.provider,
                    entry,
                    declared,
                    port,
                    store_overrides,
                    home,
                    instance_managed,
                );
                let kind_label = match (entry.role, entry.is_file) {
                    (SessionStoreRootRole::Config, true) => "recorded config file is missing",
                    (SessionStoreRootRole::Config, false) => "recorded config directory is missing",
                    (SessionStoreRootRole::Data, true) => "recorded store file is missing",
                    (SessionStoreRootRole::Data, false) => "recorded store directory is missing",
                };
                mismatches.push(RuntimeStoreMismatch {
                    variable: entry.variable.clone(),
                    role,
                    expected: expected_path.to_owned(),
                    actual,
                    reason: kind_label.to_owned(),
                });
            }
            Err(reason) => {
                let actual = current_actual_display(
                    &binding.provider,
                    entry,
                    declared,
                    port,
                    store_overrides,
                    home,
                    instance_managed,
                );
                mismatches.push(RuntimeStoreMismatch {
                    variable: entry.variable.clone(),
                    role,
                    expected: expected_path.to_owned(),
                    actual,
                    reason,
                });
            }
        }
    }
    mismatches
}

fn resolve_policy_value(
    provider: &str,
    entry: &RuntimeStoreEnvironmentEntry,
    port: &dyn StoreEnvPort,
    store_overrides: &BTreeMap<String, String>,
    home: Option<&Path>,
    instance_managed: bool,
) -> Option<String> {
    if let Some(configured) = lookup_override(store_overrides, &entry.variable) {
        return Some(configured);
    }
    if instance_managed {
        // Deterministic per-instance root policy: never inherit ambient shell env.
        if port.is_dev_instance() {
            if let Some(sub) = entry.instance_subdir.as_deref().filter(|s| !s.is_empty()) {
                let mut root = port
                    .instance_data_dir()
                    .join("provider-stores")
                    .join(provider);
                for part in sub.split('/') {
                    if !part.is_empty() {
                        root.push(part);
                    }
                }
                return Some(display_path(&root));
            }
            return None;
        }
        return entry
            .default_path
            .as_deref()
            .map(|raw| display_path(&expand_path(raw, home)));
    }
    port.env_var(&entry.variable)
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
        pending_binding: None,
    }
}

fn current_actual_display(
    provider: &str,
    entry: &SessionStoreEntry,
    declared: &[RuntimeStoreEnvironmentEntry],
    port: &dyn StoreEnvPort,
    store_overrides: &BTreeMap<String, String>,
    home: Option<&Path>,
    instance_managed: bool,
) -> String {
    let decl = declared
        .iter()
        .find(|item| env_name_matches(&item.variable, &entry.variable));
    let current_val = decl
        .map(|item| {
            resolve_policy_value(
                provider,
                item,
                port,
                store_overrides,
                home,
                instance_managed,
            )
        })
        .unwrap_or_else(|| port.env_var(&entry.variable));
    let resolved = decl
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
        Ok(meta) => Ok(if is_file {
            meta.is_file()
        } else {
            meta.is_dir()
        }),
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
