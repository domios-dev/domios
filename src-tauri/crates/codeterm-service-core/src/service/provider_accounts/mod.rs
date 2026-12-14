//! Account availability and switch claims; runtime lifecycle owns process and turn delivery.

pub(crate) mod admission;
pub(crate) mod attendance;
mod billing;
mod closing;
pub mod policy;
mod removal;
#[cfg(test)]
pub(crate) use billing::normalize_billing_method;
pub(crate) use billing::{
    advance_scope_generation, billing_answer, binding_for, clear_confirmed_billing_method,
    confirm_billing_selection, confirm_bound_billing_selection, confirmed_billing_method,
    current_scope_generation, selected_billing_answer, BillingAnswer, BillingConfirmationRequest,
};
pub(crate) use closing::{closed as tab_closed, prepare as prepare_tab_close};
mod credentials;
mod home_writer;
mod receipt;
pub mod refusal;
pub mod roster;
mod scheduler;
mod sign_in;
mod storage;
pub(crate) use storage::ProvisionError;
pub(crate) mod provisioning;
pub mod switching;
mod work;
pub use attendance::WhenSignedOut;
pub use scheduler::{
    account_turn_boundary, can_try_now, select, transition, PtyInputRevision, SelectRequest,
    Transition,
};
pub(crate) use scheduler::{
    admit_pty_input, admit_pty_write, invalidate_boundary, pty_input_witness, runtime_observe,
    successful_turn, transcript_limit, PtyInputWitness,
};

use codeterm_plugin::provider_account::{storage::AccountCapability, InvocationContext};
use codeterm_types::config::provider_accounts::{ProviderAccountsConfig, IMPLICIT_ACCOUNT};
use std::sync::Arc;

pub(crate) struct State {
    #[cfg(any(test, feature = "test-support"))]
    config_path: Option<std::path::PathBuf>,
    #[cfg(any(test, feature = "test-support"))]
    work: tokio::sync::watch::Sender<usize>,
    root: std::path::PathBuf,
    /// Shared by provisioning, exclusive for removing saved sign-ins.
    provisioning: parking_lot::RwLock<()>,
    provisioning_job: parking_lot::Mutex<Option<Arc<provisioning::Owner>>>,
    provisioning_waiters: parking_lot::Mutex<Vec<Arc<provisioning::Waiter>>>,
    abandoned_provisioning: std::sync::atomic::AtomicUsize,
    /// Account homes with a live writer, which can outlive its provisioning turn.
    writing_homes: parking_lot::Mutex<std::collections::HashSet<std::path::PathBuf>>,
    observations:
        parking_lot::Mutex<std::collections::BTreeMap<(String, String), roster::Observation>>,
    operations: parking_lot::Mutex<
        std::collections::BTreeMap<(String, String), std::sync::Weak<parking_lot::Mutex<()>>>,
    >,
    rechecks: parking_lot::Mutex<
        std::collections::BTreeMap<(String, String), Arc<std::sync::OnceLock<()>>>,
    >,
    sign_ins: parking_lot::Mutex<std::collections::BTreeMap<String, sign_in::Entry>>,
    feedback: parking_lot::Mutex<std::collections::BTreeMap<String, roster::Feedback>>,
    admissions: parking_lot::Mutex<admission::Admissions>,
    closing: parking_lot::Mutex<closing::PendingCloses>,
    scheduler: parking_lot::Mutex<scheduler::Scheduler>,
    continuation_refusals: parking_lot::Mutex<std::collections::BTreeSet<String>>,
    billing_generations: parking_lot::Mutex<std::collections::HashMap<String, u64>>,
}

impl State {
    /// Recursive, so a removal stuck behind an abandoned job cannot block launches.
    fn share_credentials(&self) -> Result<parking_lot::RwLockReadGuard<'_, ()>, String> {
        self.provisioning
            .try_read_recursive_for(CREDENTIAL_WAIT)
            .ok_or_else(|| {
                "account_provisioning_busy: a saved sign-in is still being removed; start the tab again"
                    .into()
            })
    }

    fn own_credentials(&self) -> Result<parking_lot::RwLockWriteGuard<'_, ()>, String> {
        self.provisioning
            .try_write_for(CREDENTIAL_WAIT)
            .ok_or_else(|| {
                "An account is still being prepared for a launch; credentials were retained, try again"
                    .into()
            })
    }
}

const CREDENTIAL_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

pub(crate) fn first_run_scope_generation(
    svc: &super::ServiceContext,
    installation: Option<&str>,
    provider: &str,
    account: &str,
    profile: Option<&str>,
) -> u64 {
    if svc.try_ext::<State>().is_none() {
        return 0;
    }
    current_scope_generation(svc, installation, provider, account, profile)
}

pub(crate) fn first_run_probe_permit() -> Option<tokio::sync::OwnedSemaphorePermit> {
    roster::PROBES.clone().try_acquire_owned().ok()
}

impl Default for State {
    fn default() -> Self {
        Self {
            #[cfg(any(test, feature = "test-support"))]
            config_path: None,
            #[cfg(any(test, feature = "test-support"))]
            work: tokio::sync::watch::channel(0).0,
            root: crate::paths::data_dir_path(),
            provisioning: Default::default(),
            provisioning_job: Default::default(),
            provisioning_waiters: Default::default(),
            abandoned_provisioning: Default::default(),
            writing_homes: Default::default(),
            observations: Default::default(),
            operations: Default::default(),
            rechecks: Default::default(),
            sign_ins: Default::default(),
            feedback: Default::default(),
            admissions: Default::default(),
            closing: Default::default(),
            scheduler: Default::default(),
            continuation_refusals: Default::default(),
            billing_generations: Default::default(),
        }
    }
}

pub(super) fn mutate_config(
    svc: &super::ServiceContext,
    update: impl FnOnce(&mut crate::config::schema::AppConfig) -> Result<(), String>,
) -> Result<crate::config::schema::AppConfig, String> {
    let config = svc
        .try_ext::<crate::config::ConfigState>()
        .ok_or("Configuration is unavailable")?;
    #[cfg(any(test, feature = "test-support"))]
    if let Some(path) = svc
        .ext_or_init::<State>(State::default)
        .config_path
        .as_ref()
    {
        return crate::config::update_config_and_apply_at(path, config, update);
    }
    crate::config::update_config_and_apply(config, update)
}

#[cfg(any(test, feature = "test-support"))]
pub mod test_support {
    pub(crate) fn credential_store_root(
        svc: &crate::service::ServiceContext,
    ) -> Option<std::path::PathBuf> {
        let state = svc.try_ext::<super::State>()?;
        state.config_path.as_ref().map(|_| state.root.clone())
    }

    /// Subscribe before applying provider events; wait after their stream acknowledgement.
    pub fn work_receipt(
        svc: &crate::service::ServiceContext,
    ) -> tokio::sync::watch::Receiver<usize> {
        svc.ext_or_init::<super::State>(Default::default)
            .work
            .subscribe()
    }
    pub async fn settled(receipt: &mut tokio::sync::watch::Receiver<usize>) -> Result<(), String> {
        tokio::time::timeout(
            std::time::Duration::from_secs(30),
            receipt.wait_for(|pending| *pending == 0),
        )
        .await
        .map_err(|_| "The account worker did not settle".to_owned())?
        .map(|_| ())
        .map_err(|_| "The account worker receipt closed".to_owned())
    }
    pub fn configure(
        svc: &crate::service::ServiceContext,
        root: std::path::PathBuf,
        config_path: std::path::PathBuf,
    ) -> Result<(), String> {
        if !root.is_absolute() || !config_path.is_absolute() {
            return Err("The account fixture requires absolute isolated paths".into());
        }
        std::fs::create_dir_all(&root).map_err(|error| error.to_string())?;
        svc.set_ext(super::State {
            root,
            config_path: Some(config_path),
            ..Default::default()
        })
        .map_err(|_| "The account fixture was already configured".into())
    }
}

fn operation(
    svc: &super::ServiceContext,
    provider: &str,
    account: &str,
) -> Arc<parking_lot::Mutex<()>> {
    let mut operations = svc.ext_or_init::<State>(State::default).operations.lock();
    operations.retain(|_, operation| operation.strong_count() > 0);
    let key = (provider.to_owned(), account.to_owned());
    if let Some(operation) = operations.get(&key).and_then(std::sync::Weak::upgrade) {
        return operation;
    }
    let operation = Arc::new(parking_lot::Mutex::new(()));
    operations.insert(key, Arc::downgrade(&operation));
    operation
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    revision: String,
    #[serde(default, rename = "signInId")]
    sign_in_id: Option<String>,
    operation: policy::PolicyAction,
}

pub fn update(
    svc: &super::ServiceContext,
    provider: &str,
    request: Request,
) -> Result<roster::Snapshot, String> {
    let cancellation = matches!(
        &request.operation,
        policy::PolicyAction::CancelAdd
            | policy::PolicyAction::RetryAdd
            | policy::PolicyAction::CancelSignIn { .. }
    );
    if !cancellation && policy::revision(&policy(svc, provider))? != request.revision {
        return Err("The account list changed. Refresh it before trying again.".into());
    }
    match &request.operation {
        policy::PolicyAction::Add => sign_in::begin(svc, provider, None)?,
        policy::PolicyAction::RetryAdd => {
            sign_in::retry(svc, provider, request.sign_in_id.as_deref())?
        }
        policy::PolicyAction::CancelAdd => {
            sign_in::cancel(svc, provider, None, request.sign_in_id.as_deref())?
        }
        policy::PolicyAction::SignIn { account_id } => {
            sign_in::begin(svc, provider, Some(account_id))?
        }
        policy::PolicyAction::CancelSignIn { account_id } => sign_in::cancel(
            svc,
            provider,
            Some(account_id),
            request.sign_in_id.as_deref(),
        )?,
        policy::PolicyAction::Check { account_id } => roster::check(svc, provider, account_id)?,
        policy::PolicyAction::Remove { account_id } => removal::request(svc, provider, account_id)?,
        policy::PolicyAction::DismissRemovalNotice {
            account_id,
            notice_id,
        } => removal::dismiss(svc, provider, account_id, notice_id),
        action => policy::update(svc, provider, &request.revision, action)?,
    }
    roster::snapshot(svc, provider)
}

pub(crate) fn login_permitted(svc: &super::ServiceContext, tab: &str) -> bool {
    let named_work_tab = svc.mux.read().get_tab(tab).is_some_and(|tab| {
        selected_account(tab) != IMPLICIT_ACCOUNT
            && tab.description.as_deref() != Some("domios:provider-account-sign-in")
    });
    !named_work_tab && sign_in::permits_login(svc, tab)
}
pub(crate) fn remember_login_method(
    svc: &super::ServiceContext,
    tab: &str,
    request: &super::agent_runtime::login::LoginRequest,
) {
    sign_in::remember_method(svc, tab, request);
}

pub(crate) fn login_changed(svc: &super::ServiceContext, tab: &str) {
    sign_in::changed(svc, tab);
    scheduler::auth_changed(svc, tab);
}

pub(crate) fn invocation_matches(
    context: Option<&InvocationContext>,
    provider: &str,
    account: &str,
) -> bool {
    match context {
        Some(context) => {
            context.provider() == provider
                && context.account() == account
                && account != IMPLICIT_ACCOUNT
        }
        None => account == IMPLICIT_ACCOUNT,
    }
}

pub fn selected_account(tab: &crate::multiplexer::types::Tab) -> &str {
    tab.restorable_launch
        .account_id
        .as_deref()
        .unwrap_or(codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT)
}

fn capability(svc: &super::ServiceContext, provider: &str) -> Option<AccountCapability> {
    svc.agent_registry
        .with_provider(provider, |provider| {
            let mut capability = provider.account_capability()?;
            if let Some(runtime) = provider.agent_runtime() {
                for profile in runtime
                    .launch_profiles
                    .iter()
                    .flat_map(|profiles| profiles.values())
                {
                    capability.secret_environment.extend(
                        profile
                            .auth_env
                            .keys()
                            .chain(profile.secret_env.keys())
                            .cloned(),
                    );
                }
            }
            capability.secret_environment.sort();
            capability.secret_environment.dedup();
            Some(capability)
        })
        .flatten()
}

fn continuation(
    svc: &super::ServiceContext,
    provider: &str,
) -> codeterm_plugin::provider_account::storage::AccountContinuation {
    receipt::effective(svc, provider)
}

pub(crate) fn runtime_boundary(
    svc: &super::ServiceContext,
    session: &Arc<super::agent_runtime::engine::Session>,
) {
    let tab = session.context.lock().tab_id.clone();
    if !svc
        .try_ext::<State>()
        .is_some_and(|state| state.scheduler.lock().pending.contains_key(&tab))
    {
        return;
    }
    let owner = svc.clone();
    let receipt = work::Receipt::capture(svc);
    crate::async_runtime::spawn(async move {
        let _ = codeterm_plugin::js_runtime::spawn_blocking(move || {
            let _receipt = receipt;
            scheduler::dispatch(&owner, &tab)
        })
        .await;
    });
}

pub fn refresh_login(
    svc: &super::ServiceContext,
    tab: &str,
    nonce: &str,
    epoch: Option<u64>,
) -> Result<Option<Transition>, String> {
    let (provider, account) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("The account tab is unavailable")?;
        if target.session_binding_nonce.as_deref() != Some(nonce)
            || super::agent_runtime::engine::for_tab(tab)
                .map(|session| session.context.lock().epoch)
                != epoch
        {
            return Err("The sign-in tab binding changed".into());
        }
        (
            target
                .agent_type
                .clone()
                .ok_or("The account harness is unavailable")?,
            selected_account(target).to_owned(),
        )
    };
    scheduler::reauthenticated(svc, &provider, &account);
    Ok(transition(svc, tab))
}

pub(crate) fn usual_home_for_login(capability: &AccountCapability) -> Result<String, String> {
    storage::usual_home(capability).map(|path| path.to_string_lossy().into_owned())
}

pub fn credential_home(
    svc: &super::ServiceContext,
    tab: &str,
) -> Result<std::path::PathBuf, String> {
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|tab| tab.agent_type.clone())
        .ok_or("The sign-in harness is unavailable")?;
    let capability = capability(svc, &provider)
        .ok_or("This harness does not declare account credential storage")?;
    match for_tab(svc, tab)? {
        Some(context) => context
            .environment_entries()
            .find(|(name, _)| *name == capability.home_environment)
            .and_then(|(_, value)| value.map(std::path::PathBuf::from))
            .ok_or_else(|| "The selected credential home is unavailable".into()),
        None => storage::usual_home(&capability),
    }
}

fn tabs_in_use(svc: &super::ServiceContext, provider: &str, account: &str) -> usize {
    svc.mux
        .read()
        .all_tabs()
        .filter(|tab| {
            tab.agent_type.as_deref() == Some(provider)
                && selected_account(tab) == account
                && tab.description.as_deref() != Some("domios:provider-account-sign-in")
        })
        .count()
}

fn policy(svc: &super::ServiceContext, provider: &str) -> ProviderAccountsConfig {
    svc.configuration()
        .agents
        .get(provider)
        .and_then(|config| config.accounts.clone())
        .unwrap_or_default()
}

pub fn starting_account(
    svc: &super::ServiceContext,
    provider: &str,
    workspace: Option<&str>,
    requested: Option<&str>,
    when_signed_out: WhenSignedOut,
) -> Result<Option<String>, String> {
    if capability(svc, provider).is_none() {
        return if requested.is_none_or(|account| account == IMPLICIT_ACCOUNT) {
            Ok(None)
        } else {
            Err("This harness does not support isolated accounts".into())
        };
    }
    let policy = policy(svc, provider);
    let starting = policy.starting_account(workspace, requested)?;
    roster::starting_account(
        svc,
        provider,
        &policy,
        starting,
        requested.is_some(),
        when_signed_out,
    )
    .map(Some)
}

pub(crate) fn spawn_params(
    svc: &super::ServiceContext,
    mut params: super::SpawnAgentParams,
) -> Result<
    (
        super::SpawnAgentParams,
        Option<Arc<InvocationContext>>,
        admission::Reservation,
    ),
    String,
> {
    let provider = params
        .agent
        .clone()
        .unwrap_or_else(|| svc.configuration().general_agent.agent_provider);
    let workspace = {
        let mux = svc.mux.read();
        super::spawn::resolve_spawn_workspace_id(
            params.workspace_id.clone(),
            params.parent_tab_id.as_deref(),
            super::spawn::params_caller_tab_id(&params),
            |tab| mux.find_workspace_for_tab(tab),
            mux.get_active_workspace()
                .map(|workspace| workspace.id.clone()),
            mux.list_workspaces()
                .first()
                .map(|workspace| workspace.id.clone()),
        )?
    };
    params.account_id = starting_account(
        svc,
        &provider,
        Some(&workspace),
        params.account_id.as_deref(),
        attendance::for_params(svc, &params),
    )?;
    let namespace = credential_namespace(
        svc,
        &provider,
        params.account_id.as_deref(),
        params.account_namespace.as_deref(),
    )?;
    let reservation = admission::reserve(svc, &provider, params.account_id.as_deref())?;
    let context = invocation_at(
        svc,
        &provider,
        params.account_id.as_deref(),
        namespace.as_deref(),
    )?;
    params.account_namespace = namespace;
    params.workspace_id = Some(workspace);
    Ok((params, context, reservation))
}

/// Call from a blocking operation; provisioning never changes daemon environment or the usual home.
#[track_caller]
pub fn invocation(
    svc: &super::ServiceContext,
    provider: &str,
    account: Option<&str>,
) -> Result<Option<Arc<InvocationContext>>, String> {
    let namespace = credential_namespace(svc, provider, account, None)?;
    invocation_at(svc, provider, account, namespace.as_deref())
}

/// Reopen a recorded account context only while its credential namespace remains valid.
pub fn recorded_invocation(
    svc: &super::ServiceContext,
    provider: &str,
    account: Option<&str>,
    namespace: Option<&str>,
) -> Result<Option<Arc<InvocationContext>>, String> {
    let implicit = account.is_none_or(|id| id == IMPLICIT_ACCOUNT);
    if implicit != namespace.is_none() {
        return Err("Recorded account credential namespace is unavailable".into());
    }
    let validated = credential_namespace(svc, provider, account, namespace)?;
    invocation_at(svc, provider, account, validated.as_deref())
}

pub(crate) fn credential_namespace(
    svc: &super::ServiceContext,
    provider: &str,
    account: Option<&str>,
    requested: Option<&str>,
) -> Result<Option<String>, String> {
    let account = account.unwrap_or(IMPLICIT_ACCOUNT);
    if account == IMPLICIT_ACCOUNT {
        return if requested.is_none() {
            Ok(None)
        } else {
            Err("The usual sign-in has no private credential namespace".into())
        };
    }
    let policy = policy(svc, provider);
    if let Some(profile) = policy.profiles.get(account) {
        let current = profile.credential_namespace.as_deref().unwrap_or(account);
        let namespace = requested.unwrap_or(current);
        if namespace != current
            && !profile
                .retained_namespaces
                .iter()
                .any(|retained| retained == namespace)
        {
            return Err("The saved account credential context no longer exists".into());
        }
        return Ok(Some(namespace.into()));
    }
    if sign_in::draft_allows(svc, provider, account)
        && requested.is_none_or(|namespace| namespace == account)
    {
        return Ok(Some(account.into()));
    }
    Err("The selected harness account no longer exists".into())
}

#[track_caller]
pub(crate) fn invocation_at(
    svc: &super::ServiceContext,
    provider: &str,
    account: Option<&str>,
    namespace: Option<&str>,
) -> Result<Option<Arc<InvocationContext>>, String> {
    if account.unwrap_or(IMPLICIT_ACCOUNT) == IMPLICIT_ACCOUNT {
        provisioning::require_running()?;
        return invocation_at_typed(svc, provider, account, namespace)
            .map_err(|error| error.to_string());
    }
    let owner = svc.clone();
    let provider = provider.to_owned();
    let account = account.map(str::to_owned);
    let namespace = namespace.map(str::to_owned);
    provisioning::invocation(svc, move || {
        invocation_at_typed(&owner, &provider, account.as_deref(), namespace.as_deref())
            .map_err(|error| error.to_string())
    })
}

#[track_caller]
pub(crate) fn login_invocation(
    svc: &super::ServiceContext,
    provider: &str,
    account: &str,
) -> Result<Option<Arc<InvocationContext>>, ProvisionError> {
    let namespace = credential_namespace(svc, provider, Some(account), None)?;
    let owner = svc.clone();
    let provider = provider.to_owned();
    let account = account.to_owned();
    provisioning::typed_invocation(svc, move || {
        invocation_at_typed(&owner, &provider, Some(&account), namespace.as_deref())
    })
}

pub(crate) fn implicit_launch_invocation(
    svc: &super::ServiceContext,
    provider: &str,
) -> Result<Option<Arc<InvocationContext>>, String> {
    invocation_at_typed(svc, provider, Some(IMPLICIT_ACCOUNT), None)
        .map_err(|error| error.to_string())
}

fn require_available(
    svc: &super::ServiceContext,
    provider: &str,
    account: &str,
) -> Result<(), String> {
    if !admission::available(svc, provider, account) && tabs_in_use(svc, provider, account) == 0 {
        return Err("This account is being removed".into());
    }
    Ok(())
}

fn invocation_at_typed(
    svc: &super::ServiceContext,
    provider: &str,
    account: Option<&str>,
    namespace: Option<&str>,
) -> Result<Option<Arc<InvocationContext>>, ProvisionError> {
    let account = account.unwrap_or(IMPLICIT_ACCOUNT);
    require_available(svc, provider, account)?;
    if account == IMPLICIT_ACCOUNT {
        return Ok(None);
    }
    let capability =
        capability(svc, provider).ok_or("This harness does not support isolated accounts")?;
    let namespace = namespace.ok_or("The selected account credential context is unavailable")?;
    let state = svc.ext_or_init::<State>(State::default);
    let home = storage::home_path(&state.root, provider, namespace)?;
    let invocation = home_writer::write_home(svc, home, || -> Result<_, ProvisionError> {
        // Checked here because a removal may have finished while this job waited.
        require_available(svc, provider, account)?;
        let policy = policy(svc, provider);
        policy.validate()?;
        if !policy.profiles.contains_key(account) && !sign_in::draft_allows(svc, provider, account)
        {
            return Err("The selected harness account no longer exists".into());
        }
        let usual = storage::usual_home(&capability)?;
        storage::provision_namespace(
            &state.root,
            provider,
            account,
            namespace,
            &capability,
            &usual,
        )
    })?;
    Ok(Some(invocation))
}

#[track_caller]
pub(crate) fn prepare_named_session_hook(
    svc: &super::ServiceContext,
    invocation: &InvocationContext,
) -> Result<Option<bool>, String> {
    let provider = invocation.provider().to_owned();
    let Some(capability) = capability(svc, &provider) else {
        return Ok(None);
    };
    let Some(home) = invocation
        .environment_entries()
        .find(|(key, _)| *key == capability.home_environment)
        .and_then(|(_, value)| value)
        .map(str::to_owned)
    else {
        return Ok(None);
    };
    if super::provider_hooks::integration_consent(svc, &provider) == Some(false) {
        return Ok(Some(false));
    }
    if svc.agent_registry.provider_arc(&provider).is_none() {
        return Ok(None);
    }
    let owner = svc.clone();
    provisioning::hook(svc, move || {
        let home = std::path::PathBuf::from(home);
        let run_hook = |repair: bool| {
            owner
                .agent_registry
                .with_provider(&provider, |provider| {
                    provider.named_account_session_hook(&home, repair)
                })
                .transpose()
                .map(Option::flatten)
        };
        let consent = super::provider_hooks::integration_consent(&owner, &provider);
        if consent == Some(false) {
            return Ok(Some(false));
        }
        let available = {
            let _credentials = owner
                .ext_or_init::<State>(State::default)
                .share_credentials()?;
            run_hook(false)?
        };
        if available != Some(false) || consent != Some(true) {
            return Ok(available);
        }
        home_writer::write_home(&owner, home.clone(), || {
            // Withdrawal records its refusal before it takes the credentials, so this read is final.
            let consent = super::provider_hooks::integration_consent(&owner, &provider);
            if consent == Some(false) {
                return Ok(Some(false));
            }
            run_hook(consent == Some(true))
        })
    })
}

pub(super) fn uninstall_named_integrations(
    svc: &super::ServiceContext,
    provider_id: &str,
) -> Result<(), String> {
    let Some(provider) = svc.agent_registry.provider_arc(provider_id) else {
        return Err(format!("Unknown provider: {provider_id}"));
    };
    if provider.account_capability().is_none() {
        return Ok(());
    }
    let state = svc.ext_or_init::<State>(State::default);
    let _provisioning = state.own_credentials()?;
    storage::visit_existing_homes(&state.root, provider_id, |home| {
        provider.uninstall_named_account_integration(home)
    })
}

#[track_caller]
pub fn for_tab(
    svc: &super::ServiceContext,
    tab: &str,
) -> Result<Option<Arc<InvocationContext>>, String> {
    let selection = || {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Account tab is unavailable")?;
        Ok::<_, String>((
            target
                .agent_type
                .clone()
                .ok_or("Account tab has no harness")?,
            selected_account(target).to_owned(),
            target.session_binding_nonce.clone(),
            target.restorable_launch.account_namespace.clone(),
        ))
    };
    let before = selection()?;
    let context = if provisioning::in_startup(svc, tab) && before.1 != IMPLICIT_ACCOUNT {
        let owner = svc.clone();
        let (provider, account, _, saved_namespace) = before.clone();
        provisioning::invocation(svc, move || {
            let namespace = credential_namespace(
                &owner,
                &provider,
                Some(&account),
                saved_namespace.as_deref(),
            )?;
            let context = invocation_at(&owner, &provider, Some(&account), namespace.as_deref())?;
            if namespace
                != credential_namespace(
                    &owner,
                    &provider,
                    Some(&account),
                    saved_namespace.as_deref(),
                )?
            {
                return Err("Account credential context changed during provisioning".into());
            }
            Ok(context)
        })?
    } else {
        let namespace = credential_namespace(svc, &before.0, Some(&before.1), before.3.as_deref())?;
        invocation_at(svc, &before.0, Some(&before.1), namespace.as_deref())?
    };
    if selection()? != before {
        return Err("Account selection changed during provisioning".into());
    }
    Ok(context)
}
