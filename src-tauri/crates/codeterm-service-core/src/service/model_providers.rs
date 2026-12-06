use super::ServiceContext;
use crate::secrets::{SaveRequest, SecretError, SecretStoreState, SecretString, SecretValue};
use codeterm_plugin::{
    model_providers::{EndpointKind, ModelProviderConfig, ModelProviderDefinition},
    AgentProvider,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    path::Path,
    sync::Arc,
    time::Duration,
};

mod connection;
pub(crate) mod presets;
#[cfg(test)]
mod tests;

pub struct ModelProviderCaller {
    caller: super::tab_credentials::TabCaller,
    session: String,
}

pub trait ModelProviderClient: Send + Sync {
    fn models(
        &self,
        provider: &ModelProviderDefinition,
        key: &SecretString,
    ) -> Result<Vec<String>, ModelProviderError>;
    fn models_no_auth(
        &self,
        provider: &ModelProviderDefinition,
    ) -> Result<Vec<String>, ModelProviderError> {
        connection::test_no_auth(provider)
    }
}

pub struct ModelProviderClientState(pub Arc<dyn ModelProviderClient>);

struct HttpModelProviderClient;

impl ModelProviderClient for HttpModelProviderClient {
    fn models(
        &self,
        provider: &ModelProviderDefinition,
        key: &SecretString,
    ) -> Result<Vec<String>, ModelProviderError> {
        connection::test(provider, key)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelProviderError {
    Unsupported,
    Ambiguous,
    InvalidRequest,
    Conflict,
    HarnessIdCollision,
    NotFound,
    Config,
    Busy,
    SecretLocked,
    SecretUnavailable,
    SecretOwnership,
    AuthorityChanged,
    CleanupFailed,
    Timeout,
    Unauthorized,
    Connection,
    InvalidResponse,
    LaunchSetup(String),
    LaunchSecretNotFound {
        model: String,
        endpoint_id: String,
        secret_name: String,
    },
}

impl std::fmt::Display for ModelProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if let Self::LaunchSetup(message) = self {
            return f.write_str(message);
        }
        if let Self::LaunchSecretNotFound {
            model,
            endpoint_id,
            secret_name,
        } = self
        {
            return write!(
                f,
                "launch secret lookup for model '{model}' on model-provider endpoint '{endpoint_id}' secret '{secret_name}' failed (not_found)"
            );
        }
        write!(
            f,
            "model provider operation failed ({})",
            serde_json::to_value(self)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default()
        )
    }
}

pub use codeterm_secrets::model_provider_request::ModelProviderRequest;

pub fn select_owner(
    providers: &[Arc<dyn AgentProvider>],
) -> Result<Arc<dyn AgentProvider>, ModelProviderError> {
    let mut owners = providers
        .iter()
        .filter(|p| p.model_provider_config().is_some());
    let owner = owners
        .next()
        .cloned()
        .ok_or(ModelProviderError::Unsupported)?;
    if owners.next().is_some() {
        return Err(ModelProviderError::Ambiguous);
    }
    Ok(owner)
}

pub fn select_owner_for(
    providers: &[Arc<dyn AgentProvider>],
    requested: Option<&str>,
) -> Result<Arc<dyn AgentProvider>, ModelProviderError> {
    let Some(id) = requested else {
        return select_owner(providers);
    };
    providers
        .iter()
        .find(|p| p.id() == id && p.model_provider_config().is_some())
        .cloned()
        .ok_or(ModelProviderError::Unsupported)
}

#[derive(Debug)]
struct ConfigLock(File);

impl Drop for ConfigLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

fn config_lock(path: &Path, read_only: bool) -> Result<ConfigLock, ModelProviderError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| ModelProviderError::Config)?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("domios.lock"))
        .map_err(|_| ModelProviderError::Config)?;
    if read_only {
        file.try_lock_shared()
    } else {
        file.try_lock()
    }
    .map_err(|_| ModelProviderError::Busy)?;
    Ok(ConfigLock(file))
}

fn read_config(path: &Path) -> Result<Value, ModelProviderError> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
            .ok()
            .filter(Value::is_object)
            .ok_or(ModelProviderError::Config),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(_) => Err(ModelProviderError::Config),
    }
}

fn write_config(
    adapter: &dyn ModelProviderConfig,
    path: &Path,
    config: &Value,
    providers: &[ModelProviderDefinition],
) -> Result<(), ModelProviderError> {
    let update = adapter
        .apply(config, providers)
        .map_err(|_| ModelProviderError::Config)?;
    if !update.conflicts.is_empty() {
        return Err(ModelProviderError::Conflict);
    }
    if update.changed {
        let bytes =
            serde_json::to_vec_pretty(&update.config).map_err(|_| ModelProviderError::Config)?;
        codeterm_util::atomic_write::write_atomic(path, bytes)
            .map_err(|_| ModelProviderError::Config)?;
    }
    Ok(())
}

fn secret_error(error: SecretError) -> ModelProviderError {
    match error {
        SecretError::Locked | SecretError::LoggedOut => ModelProviderError::SecretLocked,
        SecretError::AlreadyExists => ModelProviderError::Conflict,
        SecretError::NotFound => ModelProviderError::NotFound,
        _ => ModelProviderError::SecretUnavailable,
    }
}

fn ownership(owner: &str, id: &str) -> String {
    format!("domios:model-provider:{owner}:{id}")
}

fn get_secret(
    store: &SecretStoreState,
    owner: &str,
    provider: &ModelProviderDefinition,
) -> Result<SecretValue, ModelProviderError> {
    let id = provider
        .secret_name
        .as_deref()
        .ok_or(ModelProviderError::SecretOwnership)?;
    let secret = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(10), async {
            store.read().await.get(id).await
        })
        .await
    })
    .map_err(|_| ModelProviderError::Timeout)?
    .map_err(secret_error)?;
    if secret.name != id || secret.notes.as_deref() != Some(ownership(owner, &provider.id).as_str())
    {
        return Err(ModelProviderError::SecretOwnership);
    }
    Ok(secret)
}

fn delete_secret(store: &SecretStoreState, id: &str) -> Result<(), ModelProviderError> {
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(10), async {
            store.read().await.delete(id).await
        })
        .await
    })
    .map_err(|_| ModelProviderError::Timeout)?
    .map_err(secret_error)
}

fn read_secret_value(
    store: &SecretStoreState,
    name: &str,
) -> Result<SecretString, ModelProviderError> {
    if name.trim().is_empty() {
        return Err(ModelProviderError::InvalidRequest);
    }
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(10), async {
            store.read().await.get(name).await
        })
        .await
    })
    .map_err(|_| ModelProviderError::Timeout)?
    .map(|secret| secret.value)
    .map_err(secret_error)
}

fn valid_key(value: &SecretString) -> bool {
    !value.is_empty() && value.len() <= 65536
}

fn valid_models(models: &[String]) -> bool {
    !models
        .iter()
        .any(|m| m.is_empty() || m.len() > 256 || m.chars().any(char::is_control))
}

fn discover(
    client: &dyn ModelProviderClient,
    store: &SecretStoreState,
    kind: EndpointKind,
    base_url: String,
    value: Option<SecretString>,
    source_secret: Option<String>,
) -> Result<Value, ModelProviderError> {
    let key = match (value, source_secret) {
        (Some(value), None) if valid_key(&value) => value,
        (None, Some(name)) => read_secret_value(store, &name)?,
        (None, None) => {
            let probe = ModelProviderDefinition {
                id: "discover".into(),
                kind,
                base_url,
                models: Vec::new(),
                key_env: None,
                name: None,
                secret_name: None,
            };
            connection::validate_url(&probe.base_url)?;
            return Ok(json!({ "models": client.models_no_auth(&probe)? }));
        }
        _ => return Err(ModelProviderError::InvalidRequest),
    };
    let probe = ModelProviderDefinition {
        id: "discover".into(),
        kind,
        base_url,
        models: Vec::new(),
        key_env: None,
        name: None,
        secret_name: None,
    };
    Ok(json!({ "models": client.models(&probe, &key)? }))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_lowercase()
        && id.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn env_name(adapter: &dyn ModelProviderConfig, id: &str) -> Result<String, ModelProviderError> {
    let name = adapter
        .key_env_name(id)
        .map_err(|_| ModelProviderError::Config)?;
    if !name.starts_with("DOMIOS_PROVIDER_")
        || !name.ends_with("_KEY")
        || !name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(ModelProviderError::Config);
    }
    Ok(name)
}

pub fn execute(
    store: &SecretStoreState,
    owner: &str,
    adapter: &dyn ModelProviderConfig,
    request: ModelProviderRequest,
) -> Result<Value, ModelProviderError> {
    execute_with_client(
        store,
        owner,
        adapter,
        request,
        &HttpModelProviderClient,
        None,
    )
}

fn execute_with_client(
    store: &SecretStoreState,
    owner: &str,
    adapter: &dyn ModelProviderConfig,
    request: ModelProviderRequest,
    client: &dyn ModelProviderClient,
    caller: Option<(&ServiceContext, &super::tab_credentials::TabCaller, &str)>,
) -> Result<Value, ModelProviderError> {
    let request = match request {
        ModelProviderRequest::AddFromSecret {
            mut provider,
            source_secret,
        } => {
            if !valid_id(&provider.id) {
                return Err(ModelProviderError::InvalidRequest);
            }
            let value = read_secret_value(store, &source_secret)?;
            provider.secret_name = Some(format!("domios/model-provider/{}", provider.id));
            ModelProviderRequest::Add { provider, value }
        }
        ModelProviderRequest::Discover {
            kind,
            base_url,
            value,
            source_secret,
        } => return discover(client, store, kind, base_url, value, source_secret),
        request => request,
    };
    let path = adapter.path().map_err(|_| ModelProviderError::Config)?;
    let read_only = matches!(
        &request,
        ModelProviderRequest::List
            | ModelProviderRequest::PresetList
            | ModelProviderRequest::Test { .. }
    );
    let _lock = config_lock(&path, read_only)?;
    let config = read_config(&path)?;
    if matches!(
        &request,
        ModelProviderRequest::PresetAdd { .. }
            | ModelProviderRequest::PresetRemove { .. }
            | ModelProviderRequest::PresetList
    ) {
        return presets::execute(adapter, &path, &config, &request);
    }
    let mut providers = adapter
        .read(&config)
        .map_err(|_| ModelProviderError::Config)?;
    match request {
        ModelProviderRequest::AddFromSecret { .. }
        | ModelProviderRequest::Discover { .. }
        | ModelProviderRequest::PresetAdd { .. }
        | ModelProviderRequest::PresetRemove { .. }
        | ModelProviderRequest::PresetList => unreachable!(),
        ModelProviderRequest::AddNoAuth { mut provider } => {
            if !valid_id(&provider.id)
                || provider.secret_name.is_some()
                || provider.key_env.is_some()
            {
                return Err(ModelProviderError::InvalidRequest);
            }
            connection::validate_url(&provider.base_url)?;
            if providers.iter().any(|p| p.id == provider.id) {
                return Err(ModelProviderError::Conflict);
            }
            if provider.models.is_empty() {
                provider.models = client.models_no_auth(&provider)?;
            }
            if !valid_models(&provider.models) {
                return Err(ModelProviderError::InvalidRequest);
            }
            providers.push(provider.clone());
            if let Some((svc, caller, session)) = caller {
                svc.with_model_provider_admission(caller, session, || {
                    write_config(adapter, &path, &config, &providers)
                })?;
            } else {
                write_config(adapter, &path, &config, &providers)?;
            }
            Ok(json!({ "provider": provider }))
        }
        ModelProviderRequest::List => Ok(json!({ "providers": providers })),
        ModelProviderRequest::Test { name } => {
            let provider = providers
                .iter()
                .find(|p| p.id == name)
                .ok_or(ModelProviderError::NotFound)?;
            let models = if provider.secret_name.is_some() {
                let key = get_secret(store, owner, provider)?;
                client.models(provider, &key.value)?
            } else {
                connection::validate_url(&provider.base_url)?;
                client.models_no_auth(provider)?
            };
            Ok(json!({ "models": models }))
        }
        ModelProviderRequest::Add {
            mut provider,
            value,
        } => {
            if !valid_id(&provider.id)
                || !valid_key(&value)
                || provider
                    .secret_name
                    .as_ref()
                    .is_none_or(|name| name.trim().is_empty())
                || provider.key_env.is_some()
            {
                return Err(ModelProviderError::InvalidRequest);
            }
            connection::validate_url(&provider.base_url)?;
            if providers.iter().any(|p| p.id == provider.id) {
                return Err(ModelProviderError::Conflict);
            }
            provider.key_env = Some(env_name(adapter, &provider.id)?);
            if providers.iter().any(|p| p.key_env == provider.key_env) {
                return Err(ModelProviderError::Conflict);
            }
            if provider.models.is_empty() {
                provider.models = client.models(&provider, &value)?;
            }
            if !valid_models(&provider.models) {
                return Err(ModelProviderError::InvalidRequest);
            }
            providers.push(provider.clone());
            let preview = adapter
                .apply(&config, &providers)
                .map_err(|_| ModelProviderError::Config)?;
            if !preview.conflicts.is_empty() {
                return Err(ModelProviderError::Conflict);
            }
            let saved = crate::async_runtime::block_on(async {
                tokio::time::timeout(Duration::from_secs(10), async {
                    store
                        .read()
                        .await
                        .save(SaveRequest {
                            name: provider.secret_name.clone().unwrap_or_default(),
                            value,
                            notes: Some(ownership(owner, &provider.id)),
                            folder: None,
                            organization: None,
                            collection: None,
                            overwrite: false,
                        })
                        .await
                })
                .await
            })
            .map_err(|_| ModelProviderError::Timeout)?
            .map_err(secret_error)?;
            if let Err(error) = write_config(adapter, &path, &config, &providers) {
                delete_secret(store, &saved.item_id)
                    .map_err(|_| ModelProviderError::CleanupFailed)?;
                return Err(error);
            }
            Ok(json!({ "provider": provider }))
        }
        ModelProviderRequest::Update { provider, value } => {
            let index = providers
                .iter()
                .position(|p| p.id == provider.id)
                .ok_or(ModelProviderError::NotFound)?;
            if value.as_ref().is_some_and(|v| !valid_key(v)) {
                return Err(ModelProviderError::InvalidRequest);
            }
            connection::validate_url(&provider.base_url)?;
            let original = providers.clone();
            let current = providers[index].clone();
            if current.secret_name.is_none() {
                if value.is_some() {
                    return Err(ModelProviderError::InvalidRequest);
                }
                connection::validate_url(&provider.base_url)?;
                let mut next = ModelProviderDefinition {
                    kind: provider.kind,
                    base_url: provider.base_url,
                    models: provider.models,
                    ..current
                };
                if next.models.is_empty() {
                    next.models = client.models_no_auth(&next)?;
                }
                if !valid_models(&next.models) {
                    return Err(ModelProviderError::InvalidRequest);
                }
                providers[index] = next.clone();
                write_config(adapter, &path, &config, &providers)?;
                return Ok(json!({ "provider": next }));
            }
            let stored = get_secret(store, owner, &current)?;
            let mut next = ModelProviderDefinition {
                kind: provider.kind,
                base_url: provider.base_url,
                models: provider.models,
                ..current.clone()
            };
            if next.models.is_empty() {
                next.models = client.models(&next, value.as_ref().unwrap_or(&stored.value))?;
            }
            if !valid_models(&next.models) {
                return Err(ModelProviderError::InvalidRequest);
            }
            providers[index] = next.clone();
            write_config(adapter, &path, &config, &providers)?;
            if let Some(value) = value {
                let saved = crate::async_runtime::block_on(async {
                    tokio::time::timeout(Duration::from_secs(10), async {
                        store
                            .read()
                            .await
                            .save(SaveRequest {
                                name: stored.name.clone(),
                                value,
                                notes: Some(ownership(owner, &current.id)),
                                folder: None,
                                organization: None,
                                collection: None,
                                overwrite: true,
                            })
                            .await
                    })
                    .await
                })
                .map_err(|_| ModelProviderError::Timeout)
                .and_then(|saved| saved.map_err(secret_error));
                if let Err(error) = saved {
                    let current_config = read_config(&path)?;
                    write_config(adapter, &path, &current_config, &original)
                        .map_err(|_| ModelProviderError::CleanupFailed)?;
                    return Err(error);
                }
            }
            Ok(json!({ "provider": next }))
        }
        ModelProviderRequest::Remove { name } => {
            let provider = providers
                .iter()
                .find(|p| p.id == name)
                .cloned()
                .ok_or(ModelProviderError::NotFound)?;
            let secret = if provider.secret_name.is_some() {
                match get_secret(store, owner, &provider) {
                    Ok(secret) => Some(secret),
                    Err(ModelProviderError::NotFound) => None,
                    Err(error) => return Err(error),
                }
            } else {
                None
            };
            providers.retain(|p| p.id != name);
            write_config(adapter, &path, &config, &providers)?;
            if secret.is_some_and(|secret| delete_secret(store, &secret.item_id).is_err()) {
                providers.push(provider);
                let current = read_config(&path)?;
                write_config(adapter, &path, &current, &providers)
                    .map_err(|_| ModelProviderError::CleanupFailed)?;
                return Err(ModelProviderError::SecretUnavailable);
            }
            Ok(json!({ "removed": name }))
        }
    }
}

impl ServiceContext {
    pub fn model_provider_command(
        &self,
        provider: Option<&str>,
        request: ModelProviderRequest,
    ) -> Result<Value, ModelProviderError> {
        self.model_provider_command_as(provider, request, None)
    }

    pub fn model_provider_command_as(
        &self,
        provider: Option<&str>,
        request: ModelProviderRequest,
        actor: Option<&ModelProviderCaller>,
    ) -> Result<Value, ModelProviderError> {
        let caller = actor.map(|actor| &actor.caller);
        let session = actor.map(|actor| actor.session.as_str());
        if let Some(caller) = caller {
            self.with_model_provider_admission(caller, session.unwrap_or_default(), || Ok(()))?;
            if !matches!(
                &request,
                ModelProviderRequest::AddNoAuth { .. }
                    | ModelProviderRequest::List
                    | ModelProviderRequest::Test { .. }
                    | ModelProviderRequest::Discover {
                        value: None,
                        source_secret: None,
                        ..
                    }
            ) {
                return Err(ModelProviderError::AuthorityChanged);
            }
        }
        if let ModelProviderRequest::Add { provider, .. }
        | ModelProviderRequest::AddNoAuth { provider }
        | ModelProviderRequest::AddFromSecret { provider, .. } = &request
        {
            if self
                .agent_registry
                .provider_ids()
                .iter()
                .any(|id| id.eq_ignore_ascii_case(&provider.id))
                || self
                    .chatbackend_registry
                    .ids()
                    .iter()
                    .any(|id| id.eq_ignore_ascii_case(&provider.id))
            {
                return Err(ModelProviderError::HarnessIdCollision);
            }
        }
        let owner = select_owner_for(&self.agent_registry.all_provider_arcs(), provider)?;
        let adapter = owner
            .model_provider_config()
            .ok_or(ModelProviderError::Unsupported)?;
        let changes = matches!(
            &request,
            ModelProviderRequest::PresetAdd { .. }
                | ModelProviderRequest::PresetRemove { .. }
                | ModelProviderRequest::Add { .. }
                | ModelProviderRequest::AddNoAuth { .. }
                | ModelProviderRequest::AddFromSecret { .. }
                | ModelProviderRequest::Update { .. }
                | ModelProviderRequest::Remove { .. }
        );
        let preset_list = matches!(&request, ModelProviderRequest::PresetList);
        let client = self.try_ext::<ModelProviderClientState>();
        let client: &dyn ModelProviderClient = client
            .map(|state| state.0.as_ref())
            .unwrap_or(&HttpModelProviderClient);
        let overlay =
            super::agent_runtime::session_store::default_overlay_for_provider(self, owner.id());
        let mut result = super::agent_runtime::session_store::with_provider_store_env(
            self,
            owner.id(),
            || {
                execute_with_client(
                    &self.secrets,
                    owner.id(),
                    &*adapter,
                    request,
                    client,
                    caller.map(|caller| (self, caller, session.unwrap_or_default())),
                )
            },
        )?;
        if preset_list {
            result["provider"] = json!(owner.id());
        }
        if changes {
            crate::agent::model_catalog::invalidate_inputs(owner.id());
            crate::agent::model_binary_watch::install(owner.clone());
            // Endpoint models answer this change now; the live probe can take seconds
            // on a slow provider CLI, so it publishes in the background.
            let refresh_overlay = overlay.clone();
            crate::async_runtime::block_on(
                codeterm_plugin::provider_account::scope_store_environment(
                    refresh_overlay,
                    crate::agent::model_catalog::refresh_endpoints(owner.clone()),
                ),
            );
            crate::async_runtime::spawn(
                codeterm_plugin::provider_account::scope_store_environment(overlay, async move {
                    let _ = crate::agent::model_catalog::refresh_models(owner, true).await;
                }),
            );
        }
        Ok(result)
    }

    pub fn model_provider_caller(
        &self,
        caller: super::tab_credentials::TabCaller,
    ) -> ModelProviderCaller {
        let session = self
            .mux
            .read()
            .get_tab(&caller.tab_id)
            .and_then(|tab| tab.agent_session_id.clone())
            .unwrap_or_default();
        ModelProviderCaller { caller, session }
    }

    fn with_model_provider_admission<T>(
        &self,
        caller: &super::tab_credentials::TabCaller,
        session: &str,
        commit: impl FnOnce() -> Result<T, ModelProviderError>,
    ) -> Result<T, ModelProviderError> {
        let snapshot = {
            let mux = self.mux.read();
            let tab = mux
                .get_tab(&caller.tab_id)
                .ok_or(ModelProviderError::AuthorityChanged)?;
            serde_json::to_value(&tab.restorable_launch)
                .map_err(|_| ModelProviderError::AuthorityChanged)?
        };
        if !self.effective_full_access(&caller.tab_id) {
            return Err(ModelProviderError::AuthorityChanged);
        }
        let mux = self.mux.read();
        let tab = mux
            .get_tab(&caller.tab_id)
            .ok_or(ModelProviderError::AuthorityChanged)?;
        if tab.session_binding_nonce.as_deref() != Some(caller.binding_nonce.as_str())
            || tab.reported_session_binding_nonce.as_deref() != Some(caller.binding_nonce.as_str())
            || session.is_empty()
            || tab.agent_session_id.as_deref() != Some(session)
            || tab.neighbor_authority.is_some()
            || tab
                .agent_type
                .as_deref()
                .is_none_or(|id| self.agent_registry.provider_arc(id).is_none())
            || serde_json::to_value(&tab.restorable_launch).ok().as_ref() != Some(&snapshot)
        {
            return Err(ModelProviderError::AuthorityChanged);
        }
        commit()
    }

    pub fn link_provider_launch_pty(
        &self,
        claim: &super::pty_ownership::TabPtyClaim,
        tab_id: &str,
        candidate: String,
        displaced: Option<&str>,
        fresh_pty: bool,
    ) -> super::pty_ownership::PtySelection {
        if fresh_pty {
            if let Some(previous) = displaced {
                self.pty_ownership.release_pty(previous);
            }
        }
        let selection = self.link_pty_with_claim(claim, tab_id, candidate, true);
        if selection.linked {
            self.attach_visible_cron_pty(tab_id, &selection.pty_id);
        }
        selection
    }
    pub fn model_provider_requires_fresh_pty(&self, provider_id: &str) -> bool {
        self.agent_registry
            .provider_arc(provider_id)
            .is_some_and(|provider| requires_fresh_pty(&*provider))
    }
    pub(crate) fn model_provider_launch_env(
        &self,
        provider_id: &str,
    ) -> Result<HashMap<String, String>, ModelProviderError> {
        self.model_provider_launch_env_for_model(provider_id, None)
    }

    pub(crate) fn model_provider_launch_env_for_model(
        &self,
        provider_id: &str,
        model: Option<&str>,
    ) -> Result<HashMap<String, String>, ModelProviderError> {
        let Some(adapter) = self
            .agent_registry
            .provider_arc(provider_id)
            .and_then(|p| p.model_provider_config())
        else {
            return Ok(HashMap::new());
        };
        let mut env = super::agent_runtime::session_store::with_provider_store_env(
            self,
            provider_id,
            || {
                let path = adapter.path().map_err(|_| {
                    ModelProviderError::LaunchSetup(format!(
                        "launch model-provider config path lookup for '{provider_id}' failed"
                    ))
                })?;
                let providers = adapter
                    .read(&read_config(&path).map_err(|_| {
                        ModelProviderError::LaunchSetup(format!(
                            "launch model-provider config read for '{provider_id}' failed"
                        ))
                    })?)
                    .map_err(|_| {
                        ModelProviderError::LaunchSetup(format!(
                            "launch model-provider config lookup for '{provider_id}' failed"
                        ))
                    })?;
                launch_env(&self.secrets, provider_id, &*adapter, &providers, model)
            },
        )?;
        // When a tab runs under a custom recorded store overlay, still expose any
        // Domios-owned endpoint secrets registered in this instance's default store.
        if codeterm_plugin::provider_account::current_store_environment().is_some() {
            if let Some(default_overlay) =
                super::agent_runtime::session_store::default_overlay_for_provider(self, provider_id)
            {
                let extra = codeterm_plugin::provider_account::with_store_environment(
                    Some(default_overlay),
                    || {
                        let Ok(path) = adapter.path() else {
                            return Ok(HashMap::new());
                        };
                        let Ok(config) = read_config(&path) else {
                            return Ok(HashMap::new());
                        };
                        let Ok(providers) = adapter.read(&config) else {
                            return Ok(HashMap::new());
                        };
                        launch_env(&self.secrets, provider_id, &*adapter, &providers, model)
                    },
                )?;
                for (key, value) in extra {
                    env.entry(key).or_insert(value);
                }
            }
        }
        Ok(env)
    }
}

fn launch_env(
    store: &SecretStoreState,
    owner: &str,
    adapter: &dyn ModelProviderConfig,
    providers: &[ModelProviderDefinition],
    model: Option<&str>,
) -> Result<HashMap<String, String>, ModelProviderError> {
    let mut env = HashMap::new();
    for provider in providers.iter().filter(|provider| {
        provider.secret_name.is_some()
            && model.is_none_or(|model| model_uses_provider(model, provider))
    }) {
        let name = env_name(adapter, &provider.id).map_err(|_| {
            ModelProviderError::LaunchSetup(format!(
                "launch credential environment lookup for model-provider endpoint '{}' failed",
                provider.id
            ))
        })?;
        if provider.key_env.as_deref() != Some(&name) || env.contains_key(&name) {
            return Err(ModelProviderError::LaunchSetup(format!(
                "launch credential environment validation for model-provider endpoint '{}' failed",
                provider.id
            )));
        }
        let secret = match get_secret(store, owner, provider) {
            Ok(secret) => secret,
            Err(ModelProviderError::NotFound) if model.is_none() => {
                log::debug!(
                    "[model-provider] skipped unavailable launch secret for endpoint '{}'",
                    provider.id
                );
                continue;
            }
            Err(ModelProviderError::NotFound) => {
                return Err(ModelProviderError::LaunchSecretNotFound {
                    model: model.unwrap_or("<unspecified>").to_owned(),
                    endpoint_id: provider.id.clone(),
                    secret_name: provider.secret_name.clone().unwrap_or_default(),
                });
            }
            Err(error) => {
                return Err(ModelProviderError::LaunchSetup(format!(
                    "launch secret lookup for model '{}' on model-provider endpoint '{}' secret '{}' failed ({error})",
                    model.unwrap_or("<unspecified>"),
                    provider.id,
                    provider.secret_name.as_deref().unwrap_or_default()
                )));
            }
        };
        env.insert(name, secret.value.into_inner());
    }
    Ok(env)
}

fn model_uses_provider(model: &str, provider: &ModelProviderDefinition) -> bool {
    let Some((provider_id, model_id)) = model.split_once('/') else {
        return false;
    };
    provider_id == provider.id
        && provider
            .models
            .iter()
            .any(|candidate| candidate == model_id)
}

fn requires_fresh_pty(provider: &dyn AgentProvider) -> bool {
    provider.model_provider_config().is_some()
}
