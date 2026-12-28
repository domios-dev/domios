use super::{
    engine::{self, Session},
    model::RuntimeFailure,
};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Weak},
    time::Duration,
};
use zeroize::{Zeroize, Zeroizing};
mod account_context;
mod account_pending;
mod cli;
mod credential_recovery;
mod declared;
mod failure;
pub(super) use failure::record_exit as record_login_exit;
mod identity;
mod publication;
mod relay;
mod starts;
mod view;
pub(crate) use account_context::OpenedContext;
pub(crate) use account_context::{close as close_account_context, open as open_account_context};
pub(crate) use cli::send_scope::OWNER_SUBSCRIPTION_SCOPE;
pub(in crate::service::agent_runtime) use cli::send_scope::{
    billing_choice::billing_choice_changed, identity as account, probe_reply_authority,
    subscription_scope_for_tab, verify_send_auth_authority, verify_send_auth_authority_sync,
    AUTH_REFUSED_BEFORE_WRITE,
};
pub use cli::send_scope::{preflight_chat_send_auth_authority, refuse_unconfirmed_paid_access};
#[cfg(test)]
pub(in crate::service::agent_runtime) use cli::test_support;
struct Completion(tokio::sync::watch::Sender<bool>);
impl Completion {
    fn complete(self) {
        self.0.send_replace(true);
    }
}
pub(crate) fn close_cli(svc: &ServiceContext, tab: &str) {
    cli::shared::tab_closed(svc, tab);
    account_pending::tab_closed(svc, tab);
}

pub(in crate::service::agent_runtime) fn project_account_login(
    svc: &ServiceContext,
    tab: &str,
    state: &mut Value,
) {
    account_pending::project(svc, tab, state);
}
pub(in crate::service::agent_runtime) fn publish_account_views(svc: &ServiceContext, tab: &str) {
    account_pending::publish_views(svc, tab);
}
pub(super) fn resume_account_waiters(svc: &ServiceContext, session: &Session) {
    account_pending::resume_waiting(svc, session);
}
pub(in crate::service::agent_runtime) fn public_login_state(state: &mut Value) {
    publication::redact(state);
}
pub(in crate::service::agent_runtime) fn merge_public_login(
    target: &crate::multiplexer::types::Tab,
    state: &mut Value,
) {
    publication::merge_latest(target, state);
}
#[path = "login/terminal.rs"]
mod terminal;

static OWNERS: LazyLock<Mutex<HashMap<(String, String), Weak<Session>>>> =
    LazyLock::new(Default::default);

#[derive(Default, Clone)]
pub struct SecretString(String);

impl SecretString {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_zeroizing(mut self) -> Zeroizing<String> {
        Zeroizing::new(std::mem::take(&mut self.0))
    }
}

impl From<&str> for SecretString {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl From<String> for SecretString {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl std::ops::Deref for SecretString {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::fmt::Debug for SecretString {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        String::deserialize(deserializer).map(Self)
    }
}

/// Zeroizes `code` and `apiKey` strings before the JSON value is dropped.
pub fn zeroize_login_json_value(value: &mut Value) {
    if let Value::Object(map) = value {
        for key in ["code", "apiKey"] {
            if let Some(Value::String(secret)) = map.get_mut(key) {
                secret.zeroize();
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoginRequest {
    #[serde(default)]
    pub start_id: Option<String>,
    #[serde(default)]
    pub replaces_start_id: Option<String>,
    #[serde(default)]
    pub binding: Option<LoginBinding>,
    #[serde(default)]
    pub login_id: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub owner_confirmed: bool,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub code: Option<SecretString>,
    #[serde(default)]
    pub method_id: Option<String>,
    pub method: Option<RuntimeLoginMethod>,
    #[serde(default)]
    pub api_key: Option<SecretString>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoginBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub nonce: String,
    pub epoch: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CodeSubmissionStatus {
    Submitted,
    Accepted,
    Completed,
    Uncertain,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodeSubmissionRecord {
    pub status: CodeSubmissionStatus,
    pub login_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LoginState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_id: Option<String>,
    #[serde(skip)]
    selected_method: Option<String>,
    pub login: Option<RuntimeLoginState>,
    #[serde(skip)]
    pub phone_notification: Option<String>,
    #[serde(skip)]
    declared: Option<declared::Claim>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_submission: Option<CodeSubmissionRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_authority: Option<Value>,
    #[serde(skip)]
    pub auth_authority_seq: u64,
    #[serde(skip)]
    pub initial_auth_authority: Option<Value>,
    /// The billing answer given in this tab, until the agent confirms it.
    #[serde(skip)]
    pub chosen_billing: Option<String>,
    /// The agent's last account check, for tabs that start at the same moment.
    #[serde(skip)]
    pub shared_check: Option<Value>,
    #[serde(skip)]
    pub lost_subscription_scope: Option<Value>,
    #[serde(skip)]
    pub temporary_subscription_scope: Option<Value>,
}

pub(super) use account_pending::{begin_declared_login, end_declared_login};

/// The account this conversation used before its agent slept, forked or restarted.
pub(super) fn account_before_restart(svc: &ServiceContext, tab: &str) -> Option<Value> {
    let mux = svc.mux.read();
    mux.get_tab(tab)?
        .restorable_launch
        .conversation_account
        .clone()
        .filter(account::usable)
}

pub(super) use cli::shareable_check;

pub(super) fn parse_runtime_auth_authority(
    svc: &ServiceContext,
    session: &Session,
    auth_state: &RuntimeAuthState,
    billing_mode: Option<codeterm_usage::contract::BillingMode>,
    detail: Option<&str>,
) -> Option<Value> {
    cli::parse_runtime_auth_authority(svc, session, auth_state, billing_mode, detail)
}

#[cfg(test)]
pub(in crate::service::agent_runtime) use cli::{
    refresh_live_session_authority_for_test, LiveRefreshScope,
};

pub(super) fn classify_prewrite_auth_refusal(
    svc: &ServiceContext,
    session: &Session,
    reply: &RpcReply,
    code: RuntimeFailureCode,
    before_acceptance: bool,
    input_only: bool,
    observed: bool,
) -> Option<RuntimeFailure> {
    cli::classify_prewrite_auth_refusal(
        svc,
        session,
        reply,
        code,
        before_acceptance,
        input_only,
        observed,
    )
}

pub(crate) fn local_installation_id(svc: &ServiceContext) -> Option<String> {
    svc.try_ext::<crate::MeshStateHandle>()
        .map(|mesh| mesh.lock().status().instance_id)
        .filter(|id| !id.trim().is_empty())
}

pub(crate) fn build_login_binding(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: &str,
    account: Option<&str>,
    session_id: Option<&str>,
    nonce: &str,
    epoch: u64,
) -> LoginBinding {
    LoginBinding {
        installation_id: local_installation_id(svc),
        tab_id: Some(tab_id.to_owned()),
        provider_id: Some(provider_id.to_owned()),
        account: account.filter(|s| !s.is_empty()).map(str::to_owned),
        session_id: session_id.filter(|s| !s.is_empty()).map(str::to_owned),
        nonce: nonce.to_owned(),
        epoch,
    }
}

pub(crate) fn session_login_binding(
    svc: &ServiceContext,
    tab_id: &str,
    session: &Session,
) -> LoginBinding {
    // Restore takes session locks under `mux.write()`, so none may be held while waiting for mux.
    let (thread_id, nonce, epoch) = {
        let context = session.context.lock();
        (
            context.thread_id.clone(),
            context.binding_nonce.clone(),
            context.epoch,
        )
    };
    let account = session.account.lock().clone();
    #[cfg(any(test, feature = "test-support"))]
    engine::expected_launch_commit(svc, "login_binding");
    let tab_session_id = svc
        .mux
        .read()
        .get_tab(tab_id)
        .and_then(|target| target.agent_session_id.clone());
    build_login_binding(
        svc,
        tab_id,
        &session.provider,
        Some(account.as_str()),
        thread_id.as_deref().or(tab_session_id.as_deref()),
        &nonce,
        epoch,
    )
}

pub use cli::{PendingCliBrowserAction, PendingCliLoginBinding};

#[allow(clippy::too_many_arguments)]
pub fn pending_cli_browser_action(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<PendingCliBrowserAction> {
    cli::pending_browser_action(svc, tab_id, provider_id, account, login_id, nonce, epoch)
}

pub fn tab_login_scope(
    svc: &ServiceContext,
    tab_id: &str,
) -> Result<(String, Option<String>), String> {
    cli::tab_scope(svc, tab_id)
}

pub async fn probe_cli_authenticated(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: Option<&str>,
    expected_account: Option<&str>,
    expected_profile: Option<&str>,
) -> Result<bool, String> {
    cli::probe_authenticated(svc, tab_id, provider_id, expected_account, expected_profile).await
}

#[allow(clippy::too_many_arguments)]
pub fn pending_cli_login_binding(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<PendingCliLoginBinding> {
    cli::pending_login_binding(svc, tab_id, provider_id, account, login_id, nonce, epoch)
}

#[allow(clippy::too_many_arguments)]
pub fn pending_cli_official_url(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<String> {
    cli::pending_official_url(svc, tab_id, provider_id, account, login_id, nonce, epoch)
}

pub(super) fn validate_binding_fields(
    expected: &LoginBinding,
    provided: &LoginBinding,
    require_exact_context: bool,
) -> Result<(), String> {
    if provided.nonce != expected.nonce || provided.epoch != expected.epoch {
        return Err("Sign-in belongs to a different runtime session".into());
    }
    if let Some(provided_inst) = provided.installation_id.as_deref() {
        if expected.installation_id.as_deref() != Some(provided_inst) {
            return Err("Sign-in belongs to a different installation".into());
        }
    } else if require_exact_context && expected.installation_id.is_some() {
        return Err("Sign-in code requires an exact installation binding".into());
    }
    if let Some(provided_tab) = provided.tab_id.as_deref() {
        if expected.tab_id.as_deref() != Some(provided_tab) {
            return Err("Sign-in belongs to a different tab".into());
        }
    }
    if let Some(provided_provider) = provided.provider_id.as_deref() {
        if expected.provider_id.as_deref() != Some(provided_provider) {
            return Err("Sign-in belongs to a different provider".into());
        }
    }
    if let Some(provided_account) = provided.account.as_deref() {
        if expected.account.as_deref() != Some(provided_account) {
            return Err("Sign-in belongs to a different account".into());
        }
    }
    if require_exact_context {
        if provided.session_id != expected.session_id {
            return Err("Sign-in belongs to a different agent session".into());
        }
    } else if let Some(provided_session) = provided.session_id.as_deref() {
        if expected.session_id.as_deref() != Some(provided_session) {
            return Err("Sign-in belongs to a different agent session".into());
        }
    }
    Ok(())
}

fn validate_request(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    request: &LoginRequest,
) -> Result<(), String> {
    starts::validate()?;
    if matches!(
        request.action.as_deref(),
        Some("code" | "cancel" | "notify")
    ) && request
        .start_id
        .as_deref()
        .is_some_and(|id| session.login.lock().start_id.as_deref() != Some(id))
    {
        return Err("This sign-in has ended. Start again.".into());
    }
    if let Some(binding) = request.binding.as_ref() {
        let expected = session_login_binding(svc, tab, session);
        validate_binding_fields(&expected, binding, false)?;
    }
    if let Some(id) = request.login_id.as_deref() {
        if session
            .login
            .lock()
            .login
            .as_ref()
            .and_then(|login| login.login_id.as_deref())
            != Some(id)
        {
            return Err("Sign-in challenge is no longer current".into());
        }
    }
    Ok(())
}

pub(super) fn validate_login_binding(
    session: &Session,
    binding: Option<&LoginBinding>,
) -> Result<(), String> {
    let context = session.context.lock();
    if binding.is_some_and(|binding| {
        binding.nonce != context.binding_nonce || binding.epoch != context.epoch
    }) {
        return Err("Sign-in belongs to a different runtime session".into());
    }
    Ok(())
}

pub(super) fn declared_operation_witness(operation: &RuntimeOperation) -> Option<(String, String)> {
    let RuntimeOperation::Control { action, value, .. } = operation else {
        return None;
    };
    if action != "login" {
        return None;
    }
    Some((
        value.get("methodId")?.as_str()?.into(),
        value.get("loginId")?.as_str()?.into(),
    ))
}

pub(super) fn validate_declared_witness(
    session: &Session,
    witness: &(String, String),
) -> Result<(), RuntimeFailure> {
    declared::validate_witness(session, witness)
}

pub fn forget(session: &Arc<Session>) {
    let key = (session.provider.clone(), session.account.lock().clone());
    let mut owners = OWNERS.lock();
    if owners
        .get(&key)
        .and_then(Weak::upgrade)
        .is_some_and(|owner| Arc::ptr_eq(&owner, session))
    {
        owners.remove(&key);
    }
}
/// One account sign-in may be pending across tabs; a finished or expired claim no longer blocks a new one.
fn claim_refusal(
    owner_tab: Option<&str>,
    owner_login: Option<&RuntimeLoginState>,
    tab: &str,
    now: u64,
) -> Option<String> {
    let owner_tab = owner_tab?;
    let live = owner_login.is_some_and(|login| {
        login.status == RuntimeLoginStatus::Pending
            && login.expires_at_ms.is_none_or(|expiry| expiry > now)
    });
    if !live {
        return None;
    }
    Some(if owner_tab == tab {
        "A sign-in is already pending in this tab. Finish or cancel it before trying again.".into()
    } else {
        format!("A sign-in for this provider is already pending in tab {owner_tab}. Finish or cancel it there before trying again.")
    })
}
pub(super) fn has_live_pending(session: &Session) -> bool {
    let now = now_ms();
    session.login.lock().login.as_ref().is_some_and(|login| {
        login.status == RuntimeLoginStatus::Pending
            && login.expires_at_ms.is_none_or(|expiry| expiry > now)
    })
}
fn claim(session: &Arc<Session>, tab: &str) -> Result<(), String> {
    let key = (session.provider.clone(), session.account.lock().clone());
    let mut owners = OWNERS.lock();
    if let Some(owner) = owners.get(&key).and_then(Weak::upgrade) {
        let owner_tab = owner.context.lock().tab_id.clone();
        let owner_login = owner.login.lock().login.clone();
        if let Some(refusal) = claim_refusal(Some(&owner_tab), owner_login.as_ref(), tab, now_ms())
        {
            return Err(refusal);
        }
    }
    owners.insert(key, Arc::downgrade(session));
    Ok(())
}
/// Login failures reach the card and the log; a submitted key never does, and provider text stays bounded.
fn safe_reason(reason: &str, secret: Option<&str>) -> String {
    let mut reason = reason
        .split_whitespace()
        .map(|word| {
            if word.contains('@') {
                "<account>"
            } else {
                word
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(secret) = secret.map(str::trim).filter(|secret| !secret.is_empty()) {
        reason = reason.replace(secret, "<redacted>");
    }
    if reason.chars().count() > 300 {
        reason = reason.chars().take(299).chain(['…']).collect();
    }
    if reason.is_empty() {
        "Sign-in failed. Try again.".into()
    } else {
        reason
    }
}
fn run_failure_reason(failure: &RuntimeFailure) -> String {
    let RuntimeFailure::Refused(reason) = failure else {
        return format!("Sign-in failed: {failure}");
    };
    if reason.starts_with("Sign-in") {
        reason.to_owned()
    } else {
        format!("Sign-in failed: {reason}")
    }
}
use identity::matching_completion;

pub async fn operate(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
) -> Result<Value, String> {
    operate_with_expected_scope(svc, tab, request, None).await
}

pub fn requires_local_credential_recovery(
    svc: &ServiceContext,
    tab: &str,
    request: &LoginRequest,
) -> bool {
    matches!(
        request.action.as_deref(),
        Some("recheck_send_access" | "recover_send_login" | "accept_account")
    ) || cli::has_credential_recovery(svc, tab)
}

/// Runs `operate` pinned to an exact owner-authorized `(account, profile)` scope, verifying the
/// bound tab before resolving its credential invocation and again inside `cli::operate_scoped`.
pub async fn operate_for_exact_scope(
    svc: &ServiceContext,
    tab: &str,
    expected_account: &str,
    expected_profile: Option<&str>,
    request: LoginRequest,
) -> Result<Value, String> {
    operate_with_expected_scope(
        svc,
        tab,
        request,
        Some((expected_account, expected_profile)),
    )
    .await
}

async fn operate_with_expected_scope(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    starts::operate(svc, tab, request, expected_scope).await
}

async fn operate_scoped_inner(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    let secret = request
        .api_key
        .as_ref()
        .or(request.code.as_ref())
        .map(|value| Zeroizing::new(value.as_str().to_owned()));
    cli::cleanup(svc);
    if request.action.as_deref() == Some("backupCredentials") {
        if request.api_key.is_some()
            || request.code.is_some()
            || request.method.is_some()
            || request.method_id.is_some()
            || request.account.is_some()
        {
            return Err("Credential recovery cannot include sign-in values".into());
        }
        let binding = request
            .binding
            .clone()
            .ok_or("The sign-in session binding is required")?;
        let login_id = request
            .login_id
            .clone()
            .ok_or("The failed sign-in identity is required")?;
        let owner = svc.clone();
        let target = tab.to_owned();
        return codeterm_plugin::js_runtime::spawn_blocking(move || {
            credential_recovery::recover(
                &owner,
                &target,
                &binding,
                &login_id,
                request.owner_confirmed,
            )
        })
        .await
        .map_err(|_| "Credential recovery could not finish".to_owned())?;
    }
    if !crate::service::provider_accounts::login_permitted(svc, tab) {
        return Err("This account sign-in is finishing; refresh its account card".into());
    }
    let owner = svc.clone();
    let target = tab.to_owned();
    let requested = request.provider_id.clone();
    let owned_expected =
        expected_scope.map(|(acc, prof)| (acc.to_owned(), prof.map(str::to_owned)));
    let invocation = codeterm_plugin::js_runtime::spawn_blocking(move || {
        if let Some((exp_account, exp_profile)) = owned_expected {
            let (actual_account, actual_profile) = cli::tab_scope(&owner, &target)?;
            if actual_account != exp_account || actual_profile != exp_profile {
                return Err(
                    "Target tab account or profile does not match owner-authorized scope".into(),
                );
            }
        }
        cli::invocation(&owner, &target, requested.as_deref())
    })
    .await
    .map_err(|error| error.to_string())??;
    if !matches!(
        request.action.as_deref(),
        Some("recover_send_login" | "accept_account")
    ) {
        crate::service::provider_accounts::remember_login_method(svc, tab, &request);
    }
    codeterm_plugin::provider_account::scope(
        invocation,
        operate_unlogged(svc, tab, request, expected_scope),
    )
    .await
    .map_err(|reason| {
        let reason = safe_reason(&reason, secret.as_deref().map(String::as_str));
        log::warn!("[agent_runtime.login] tab={tab} class=request_refused");
        reason
    })
}

async fn operate_unlogged(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    cli::cleanup(svc);
    if request.action.as_deref() == Some("recheck_send_access") {
        return cli::send_scope::recheck_send_access(svc, tab, request).await;
    }
    if request.action.as_deref() == Some("accept_account") {
        return cli::send_scope::accept_account(svc, tab, request).await;
    }
    account_pending::operate_scoped(svc, tab, request, expected_scope).await
}

async fn operate_native_local(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
) -> Result<Value, String> {
    if request.account.is_some() {
        return Err("This provider does not support CLI account sign-in".into());
    }
    let session = match engine::for_tab(tab) {
        Some(session) => session,
        None => {
            let _ = engine::ensure(svc, tab).await;
            engine::for_tab(tab).ok_or("Runtime binding unavailable")?
        }
    };
    if request
        .provider_id
        .as_deref()
        .is_some_and(|provider| provider != session.provider)
    {
        return Err("The sign-in request belongs to a different harness".into());
    }
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    validate_request(svc, tab, &session, &request)?;
    if declared::handles(&session, &request) {
        return declared::operate(svc, tab, &session, request).await;
    }
    if request.code.is_some() {
        return Err("This provider does not accept a browser sign-in code".into());
    }
    if let Some(method) = request.method_id.as_deref() {
        if request.action.is_some() || request.method.is_some() {
            return Err("Invalid declared sign-in request".into());
        }
        if let Some(key) = request.api_key.as_deref() {
            return super::auth_env::sign_in_with_key(svc, tab, &session, method, key).await;
        }
        if session.login.lock().declared.is_some() {
            claim(&session, tab)?;
            session.login.lock().declared = None;
            forget(&session);
        }
        return super::declared_controls::authenticate(
            svc,
            tab,
            &session,
            method,
            request.binding.as_ref(),
        )
        .await;
    }
    let capability = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|provider| provider.agent_runtime())
        .and_then(|runtime| runtime.login);
    let Some(capability) = capability else {
        if request.method == Some(RuntimeLoginMethod::ApiKey)
            && request
                .action
                .as_deref()
                .is_none_or(|action| action == "start")
        {
            let methods = super::auth_env::selected_profile(svc, tab, &session)
                .map(|profile| super::auth_env::api_key_methods(&profile))
                .unwrap_or_default();
            let method = super::auth_env::default_api_key_method(&methods)?;
            let key = request.api_key.as_deref().unwrap_or_default();
            return super::auth_env::sign_in_with_key(svc, tab, &session, method, key).await;
        }
        return Err("Runtime sign-in is unsupported".into());
    };
    if request.action.as_deref() == Some("terminal") {
        return terminal::launch(svc, tab, &session, capability.terminal_command).await;
    }
    let _permit = tokio::time::timeout(Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| "Sign-in deadline exceeded")?
        .map_err(|_| "Runtime unavailable")?;
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    validate_request(svc, tab, &session, &request)?;
    if request.action.as_deref() == Some("notify") {
        return relay::notify(svc, tab, &session);
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("Runtime unavailable")?;
    let context = session.context.lock().clone();
    let cancel = request.action.as_deref() == Some("cancel");
    let value = if cancel {
        let id = session
            .login
            .lock()
            .login
            .as_ref()
            .filter(|login| login.status == RuntimeLoginStatus::Pending)
            .and_then(|login| login.login_id.clone())
            .ok_or("No cancelable sign-in is pending")?;
        json!({"action":"cancel","loginId":id})
    } else {
        if request
            .action
            .as_deref()
            .is_some_and(|action| action != "start")
        {
            return Err("Invalid sign-in action".into());
        }
        let method = request.method.ok_or("Sign-in method required")?;
        if !capability.methods.contains(&method) {
            return Err("Sign-in method unsupported".into());
        }
        if method == RuntimeLoginMethod::ApiKey
            && request
                .api_key
                .as_ref()
                .is_none_or(|key| key.trim().is_empty() || key.len() > 16384)
        {
            return Err("API key required (maximum 16 KiB)".into());
        }
        claim(&session, tab)?;
        {
            let mut state = session.login.lock();
            state.declared = None;
            state.phone_notification = None;
            state.code_submission = None;
            state.login = Some(RuntimeLoginState {
                instructions: None,
                code_input: None,
                status: RuntimeLoginStatus::Pending,
                method: Some(method.clone()),
                login_id: None,
                url: None,
                user_code: None,
                expires_at_ms: None,
                error: None,
            });
        }
        engine::publish(svc, tab, &session);
        json!({"action":"start","method":method,"apiKey":request.api_key.as_deref()})
    };
    let result = engine::run(
        svc,
        &session.provider,
        &session,
        &process,
        RuntimeOperation::Control {
            thread_id: context.thread_id,
            action: "login".into(),
            value,
        },
    )
    .await;
    if session.gate.is_closed() {
        return Err("This sign-in has ended. Start again.".into());
    }
    if let Err(failure) = result {
        if cancel {
            return Err(format!("Cancel failed: {failure}. Try Cancel again."));
        }
        forget(&session);
        let reason = safe_reason(&run_failure_reason(&failure), request.api_key.as_deref());
        session.login.lock().login = Some(RuntimeLoginState {
            instructions: None,
            code_input: None,
            status: RuntimeLoginStatus::Failed,
            method: None,
            login_id: None,
            url: None,
            user_code: None,
            expires_at_ms: None,
            error: Some(reason.clone()),
        });
        engine::publish(svc, tab, &session);
        return Err(reason);
    }
    show(svc, tab)
}

pub fn apply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    mut login: RuntimeLoginState,
) {
    if session.gate.is_closed() || session.context.lock().epoch != epoch {
        return;
    }
    let start_id = session.login.lock().start_id.clone();
    let account = session.account.lock().clone();
    if !starts::active(svc, &session.provider, &account, start_id.as_deref()) {
        return;
    }
    if !declared::accepts(session, &login) {
        return;
    }
    account_pending::observe(svc, session);
    if login.status == RuntimeLoginStatus::Pending {
        let now = now_ms();
        let mut expiry = login
            .expires_at_ms
            .unwrap_or(u64::MAX)
            .min(now.saturating_add(15 * 60 * 1000));
        let state = session.login.lock();
        if state.declared.is_some() {
            expiry = expiry.min(
                state
                    .login
                    .as_ref()
                    .and_then(|login| login.expires_at_ms)
                    .unwrap_or(expiry),
            );
        }
        login.expires_at_ms = Some(expiry);
    } else {
        login.url = None;
        login.user_code = None;
        login.instructions = None;
        login.code_input = None;
        login.expires_at_ms = None;
    }
    if matches!(
        login.status,
        RuntimeLoginStatus::Pending | RuntimeLoginStatus::Canceled
    ) {
        if login.status == RuntimeLoginStatus::Canceled {
            if !matching_completion(session.login.lock().login.as_ref(), &login) {
                return;
            }
            session.login.lock().code_submission = None;
            forget(session);
        }
        {
            let context = session.context.lock();
            if context.epoch != epoch || session.gate.is_closed() {
                return;
            }
            session.login.lock().login = Some(login);
        }
        let tab = session.context.lock().tab_id.clone();
        engine::publish(svc, &tab, session);
        declared::start_callback(svc, session);
        return;
    }
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let result = finish(&owner, &session, epoch, login).await;
            if let Err(reason) = result {
                if session.context.lock().epoch == epoch {
                    if let Some(login) = session.login.lock().login.as_mut() {
                        login.error = Some(safe_reason(&reason.to_string(), None));
                    }
                    session
                        .state
                        .lock()
                        .degrade(epoch, &RuntimeFailure::SignInRequired);
                    let tab = session.context.lock().tab_id.clone();
                    engine::publish(&owner, &tab, &session);
                }
            }
        });
    crate::async_runtime::spawn(task);
}
async fn finish(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    login: RuntimeLoginState,
) -> Result<(), RuntimeFailure> {
    let permit = tokio::time::timeout(Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| RuntimeFailure::Deadline)?
        .map_err(|_| RuntimeFailure::Superseded)?;
    engine::validate_binding(svc, session)?;
    if session.context.lock().epoch != epoch
        || !matching_completion(session.login.lock().login.as_ref(), &login)
    {
        return Ok(());
    }
    let successful = login.status == RuntimeLoginStatus::Completed;
    {
        let mut state = session.login.lock();
        if let Some(submission) = state.code_submission.as_mut() {
            if successful {
                submission.status = CodeSubmissionStatus::Completed;
                submission.reason = None;
            } else if submission.status != CodeSubmissionStatus::Uncertain {
                submission.status = CodeSubmissionStatus::Failed;
                submission.reason = login.error.clone();
            }
        }
        state.login = Some(login);
    }
    forget(session);
    let context = session.context.lock().clone();
    engine::publish(svc, &context.tab_id, session);
    if !successful {
        return Ok(());
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    engine::run(
        svc,
        &session.provider,
        session,
        &process,
        RuntimeOperation::Control {
            thread_id: context.thread_id,
            action: "auth".into(),
            value: Value::Null,
        },
    )
    .await?;
    if *session.auth.lock() != RuntimeAuthState::SignedIn {
        return Err(RuntimeFailure::SignInRequired);
    }
    drop(permit);
    if svc
        .refresh_remote_task_environments(&session.provider)
        .await
        .is_err()
    {
        log::warn!("[agent_runtime.login] class=environment_refresh_failed");
    }
    engine::ensure(svc, &context.tab_id).await?;
    account_pending::resume_waiting(svc, session);
    Ok(())
}

#[cfg(test)]
mod tests;

pub fn show(svc: &ServiceContext, tab: &str) -> Result<Value, String> {
    if cli::has(tab) || cli::supported(svc, tab, None) {
        return cli::show(svc, tab);
    }
    account_pending::show(svc, tab).ok_or_else(|| "Runtime binding unavailable".into())
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default)]
struct ProviderLoginChangeHook(parking_lot::Mutex<Option<Weak<dyn Fn() + Send + Sync>>>);

/// Registers a non-owning (`Weak`) metadata-free notification callback fired whenever local CLI
/// login state changes (URL observed, cancelled, finished, or expired) so paired Full-access owner
/// peers can refresh or clear pending remote sign-in browser actions without retaining `ServiceContext`.
pub fn register_provider_login_change_hook(
    svc: &ServiceContext,
    hook: Weak<dyn Fn() + Send + Sync>,
) {
    let slot = svc.ext_or_init::<ProviderLoginChangeHook>(ProviderLoginChangeHook::default);
    *slot.0.lock() = Some(hook);
}

pub(super) fn notify_provider_login_browser_action_changed(svc: &ServiceContext, tab: &str) {
    let now = crate::service::secure_input::now_ms();
    let pending = svc
        .secure_input()
        .pending_provider_login_requests(None, Some(tab), now);
    let mut any_changed = false;
    for req in pending {
        let crate::service::secure_input::SecureInputConsumer::ProviderLogin {
            tab_id,
            provider_id,
            account,
            login_id,
            nonce,
            epoch,
            ..
        } = &req.consumer
        else {
            continue;
        };
        let next_action = pending_cli_browser_action(
            svc,
            tab_id,
            provider_id.as_deref(),
            account.as_deref(),
            login_id.as_deref(),
            nonce.as_deref(),
            *epoch,
        )
        .and_then(|local| {
            let provider = svc.agent_registry.provider_arc(&local.provider_id)?;
            let cli_login = provider.cli_login()?;
            let (url, destination_host) =
                crate::service::secure_input::validate_official_provider_login_url(
                    &local.url,
                    &cli_login.url_pattern,
                )
                .ok()?;
            Some(crate::service::secure_input::SecureInputBrowserAction {
                url,
                destination_host,
                account_label: local.account_label,
                billing_mode: local.billing_mode,
                cli_auth_state: local.cli_auth_state,
                sdk_auth_state: local.sdk_auth_state,
                entitlement_state: local.entitlement_state,
                next_action: None,
                recovery_action: None,
                callback_supported: local.callback_supported.or(Some(cli_login.code_input)),
            })
        });
        if let Some((_, changed)) =
            svc.secure_input()
                .update_browser_action(&req.request_id, next_action, now)
        {
            any_changed |= changed;
        }
    }
    if any_changed {
        crate::service::secure_input::emit_requests_changed(svc);
    }
    if let Some(slot) = svc.try_ext::<ProviderLoginChangeHook>() {
        let upgraded = slot.0.lock().as_ref().and_then(Weak::upgrade);
        if let Some(hook) = upgraded {
            hook();
        }
    }
}

pub(super) fn project(login: Option<&RuntimeLoginState>, now: u64) -> Option<RuntimeLoginState> {
    let mut login = login?.clone();
    if login.status != RuntimeLoginStatus::Pending
        || login.expires_at_ms.is_some_and(|expiry| expiry <= now)
    {
        login.url = None;
        login.user_code = None;
        login.instructions = None;
        login.code_input = None;
        if login.status == RuntimeLoginStatus::Pending {
            login.status = RuntimeLoginStatus::Failed;
            login.error = Some("Sign-in expired. Cancel it and try again.".into());
        }
    }
    Some(login)
}
