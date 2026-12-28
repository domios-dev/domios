use super::{
    build_login_binding, local_installation_id, now_ms, validate_binding_fields,
    CodeSubmissionRecord, CodeSubmissionStatus, LoginRequest,
};
use crate::service::{MuxEmitCause, ServiceContext};
use codeterm_plugin::provider::{AgentProvider, CliLoginCapability};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock,
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, watch, Semaphore};
use zeroize::Zeroizing;
type CodeSubmission = (
    Zeroizing<String>,
    oneshot::Sender<process::CodeWriteOutcome>,
);

mod authority;
mod completion;
mod identity;
mod process;
mod retirement;
pub(super) mod send_scope;
pub(super) mod shared;
pub(in crate::service::agent_runtime) use authority::shareable_check;
#[cfg(test)]
use authority::{auth_authority_blocks_inference, classify_auth_authority};
use authority::{
    base_cli_login_state as state, classify_auth_authority_for_scope, classify_billing_mode,
    clear_billing_async, empty_cli_login_show, extract_browser_action, live_session_for_tab,
    mark_login_expired, probe_auth_observation, project_job_state, refresh_live_session_authority,
    validate_code_submission_status, CliAuthObservation,
};
pub(super) use authority::{
    classify_prewrite_auth_refusal, parse_runtime_auth_authority, probe_authenticated,
};
#[cfg(test)]
pub(in crate::service::agent_runtime) use authority::{
    refresh_live_session_authority as refresh_live_session_authority_for_test, LiveRefreshScope,
};
pub use authority::{PendingCliBrowserAction, PendingCliLoginBinding};
pub(super) use completion::has_credential_recovery;
use completion::{finish, observe};

static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);
static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(1);

struct Job {
    service: Active,
    job_id: u64,
    installation_id: Option<String>,
    provider: String,
    account: String,
    profile: Option<String>,
    owner_profile: Option<String>,
    attempt_generation: u64,
    session_id: Option<String>,
    nonce: Option<String>,
    epoch: u64,
    expires_at_ms: Option<u64>,
    code_submission: Option<CodeSubmissionRecord>,
    state: Value,
    stop: Option<watch::Sender<bool>>,
    notification: Option<String>,
    input: Option<mpsc::Sender<CodeSubmission>>,
    credential_recovery: Option<super::LoginBinding>,
}

struct Run {
    job_id: u64,
    active: Active,
    id: String,
    provider: String,
    account: String,
    nonce: Option<String>,
    stop: watch::Sender<bool>,
    finished: watch::Receiver<bool>,
}

static RUNS: LazyLock<Mutex<HashMap<String, Arc<Run>>>> = LazyLock::new(Default::default);

type Active = Arc<Mutex<HashMap<(String, String), u64>>>;
#[derive(Default)]
struct AccountControls {
    active: Active,
}
fn controls(svc: &ServiceContext) -> &AccountControls {
    svc.ext_or_init(AccountControls::default)
}
struct Permit(Active, (String, String), u64);
impl Drop for Permit {
    fn drop(&mut self) {
        let mut active = self.0.lock();
        if active.get(&self.1) == Some(&self.2) {
            active.remove(&self.1);
        }
    }
}

static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Default::default);

fn provider_for(
    svc: &ServiceContext,
    tab: &str,
    requested: Option<&str>,
) -> Result<Arc<dyn AgentProvider>, String> {
    let remembered = JOBS.lock().get(tab).map(|job| job.provider.clone());
    let requested = requested.or(remembered.as_deref());
    let id = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Sign-in tab is unavailable")?;
        if let Some(requested) = requested {
            if target.description.as_deref()
                != Some(crate::service::general_agent::FIRST_RUN_TAB_MARKER)
                && target.agent_type.as_deref() != Some(requested)
            {
                return Err("Provider selection requires a Get started tab".into());
            }
            requested.to_owned()
        } else {
            target
                .agent_type
                .clone()
                .ok_or("Sign-in provider is unavailable")?
        }
    };
    svc.agent_registry
        .provider_arc(&id)
        .ok_or("Sign-in provider is unavailable".into())
}

fn matches_tab(job: &Job, target: &crate::multiplexer::types::Tab) -> bool {
    target.session_binding_nonce == job.nonce
        && target.agent_session_id == job.session_id
        && crate::service::agent_runtime::launch_profile::of_tab(target) == job.owner_profile
        && target
            .restorable_launch
            .account_id
            .as_deref()
            .unwrap_or("default")
            == job.account
        && (target.tab_type == crate::multiplexer::types::TabType::Choice
            || target.agent_type.as_deref() == Some(job.provider.as_str()))
}

fn tab_profile(svc: &ServiceContext, tab: &str) -> Option<String> {
    svc.mux
        .read()
        .get_tab(tab)
        .and_then(crate::service::agent_runtime::launch_profile::of_tab)
}

fn tab_identity(
    svc: &ServiceContext,
    tab: &str,
) -> Result<(String, Option<String>, Option<String>), String> {
    let mux = svc.mux.read();
    let target = mux.get_tab(tab).ok_or("Sign-in tab is unavailable")?;
    Ok((
        target
            .restorable_launch
            .account_id
            .clone()
            .unwrap_or_else(|| "default".into()),
        target.session_binding_nonce.clone(),
        target.agent_session_id.clone(),
    ))
}

fn selected(svc: &ServiceContext, tab: &str) -> Result<(String, Option<String>), String> {
    let (account, nonce, _) = tab_identity(svc, tab)?;
    Ok((account, nonce))
}

pub(super) fn invocation(
    svc: &ServiceContext,
    tab: &str,
    requested: Option<&str>,
) -> Result<Option<Arc<codeterm_plugin::provider_account::InvocationContext>>, String> {
    let provider = provider_for(svc, tab, requested)?;
    if svc
        .mux
        .read()
        .get_tab(tab)
        .is_some_and(|target| target.agent_type.as_deref() == Some(provider.id()))
    {
        return crate::service::provider_accounts::for_tab(svc, tab);
    }
    let account = selected(svc, tab)?.0;
    crate::service::provider_accounts::invocation(svc, provider.id(), Some(&account))
}

pub(super) fn cleanup(svc: &ServiceContext) {
    shared::cleanup(svc);
}

#[cfg(test)]
pub(super) fn close(tab: &str) {
    identity::forget(tab);
    if let Some(run) = RUNS.lock().get(tab) {
        run.stop.send_replace(true);
    }
    JOBS.lock().remove(tab);
}

pub(super) async fn close_and_wait(
    tab: &str,
    provider: &str,
    account: &str,
    nonce: Option<&str>,
) -> Result<(), String> {
    let run = RUNS.lock().get(tab).cloned();
    if let Some(run) = &run {
        if run.provider != provider || run.account != account || run.nonce.as_deref() != nonce {
            return Err("Sign-in process ownership changed; credentials were retained".into());
        }
        run.stop.send_replace(true);
    }
    let id = {
        let mut jobs = JOBS.lock();
        if let Some(job) = jobs.get_mut(tab) {
            if let Some(stop) = &job.stop {
                stop.send_replace(true);
            }
            job.input = None;
            let id = job.state["login"]["loginId"].as_str().map(str::to_owned);
            if let Some(login) = job.state.get_mut("login").and_then(Value::as_object_mut) {
                login.insert("status".into(), json!("canceled"));
                for field in ["url", "userCode", "instructions", "choice"] {
                    login.remove(field);
                }
            }
            id
        } else {
            run.as_ref().map(|run| run.id.clone())
        }
    };
    if let Some(run) = &run {
        let mut finished = run.finished.clone();
        tokio::time::timeout(Duration::from_secs(2), finished.wait_for(|done| *done))
            .await
            .map_err(|_| "Sign-in process cleanup timed out; account credentials were retained")?
            .map_err(|_| {
                "Sign-in process cleanup is unconfirmed; account credentials were retained"
            })?;
    }
    let mut jobs = JOBS.lock();
    if jobs
        .get(tab)
        .is_some_and(|job| job.state["login"]["loginId"].as_str() != id.as_deref())
    {
        return Err("Sign-in changed during cleanup; account credentials were retained".into());
    }
    jobs.remove(tab);
    drop(jobs);
    if let Some(run) = run {
        let mut runs = RUNS.lock();
        if runs.get(tab).is_some_and(|current| current.id == run.id) {
            runs.remove(tab);
        }
    }
    Ok(())
}

pub(super) fn has(tab: &str) -> bool {
    JOBS.lock().contains_key(tab)
}

pub(super) fn supported(svc: &ServiceContext, tab: &str, provider: Option<&str>) -> bool {
    provider_for(svc, tab, provider).is_ok_and(|provider| provider.cli_login().is_some())
}

pub(super) fn tab_scope(
    svc: &ServiceContext,
    tab: &str,
) -> Result<(String, Option<String>), String> {
    let (account, _, _) = tab_identity(svc, tab)?;
    Ok((account, tab_profile(svc, tab)))
}

#[allow(clippy::too_many_arguments)]
fn store_idle_job(
    svc: &ServiceContext,
    tab: &str,
    provider: &dyn AgentProvider,
    cap: &CliLoginCapability,
    installation_id: Option<String>,
    account: String,
    profile: Option<String>,
    session_id: Option<String>,
    nonce: Option<String>,
    obs: &CliAuthObservation,
    confirmed_billing: Option<&str>,
    expected_gate: Option<&Arc<Semaphore>>,
) -> Result<(u64, u64, Value), String> {
    let live_session = live_session_for_tab(tab, provider.id(), &account, nonce.as_deref());
    let epoch = live_session
        .as_ref()
        .map(|session| session.context.lock().epoch)
        .unwrap_or_else(|| NEXT_EPOCH.fetch_add(1, Ordering::Relaxed));
    let job_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let binding = build_login_binding(
        svc,
        tab,
        provider.id(),
        Some(account.as_str()),
        session_id.as_deref(),
        nonce.as_deref().unwrap_or(""),
        epoch,
    );
    let mut snapshot = state(provider, cap, obs.logged_in, epoch);
    snapshot["startId"] = json!(super::starts::current_id());
    snapshot["loginBinding"] = serde_json::to_value(&binding).unwrap_or(Value::Null);
    let authority = classify_auth_authority_for_scope(
        obs,
        installation_id.as_deref(),
        &account,
        confirmed_billing,
        false,
        send_scope::tab_id_supports_local_owner_subscription(svc, tab),
    );
    snapshot["authAuthority"] = authority.clone();
    let mut jobs = JOBS.lock();
    validate_start(svc, provider.id(), &account, expected_gate)?;
    jobs.insert(
        tab.into(),
        Job {
            service: controls(svc).active.clone(),
            job_id,
            installation_id,
            provider: provider.id().into(),
            account,
            owner_profile: profile.clone(),
            profile,
            attempt_generation: 0,
            session_id,
            nonce,
            epoch,
            expires_at_ms: None,
            code_submission: None,
            state: snapshot,
            stop: None,
            notification: None,
            input: None,
            credential_recovery: None,
        },
    );
    drop(jobs);
    if live_session.is_none() {
        publish(svc, tab);
    }
    Ok((job_id, epoch, authority))
}

fn validate_start(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
    expected: Option<&Arc<Semaphore>>,
) -> Result<(), String> {
    super::starts::validate()?;
    if expected.is_some_and(|expected| {
        !super::account_pending::gate_is_current(svc, provider, account, expected)
    }) {
        return Err("This sign-in has ended. Start again.".into());
    }
    Ok(())
}

fn job_binding(job: &Job, tab: &str) -> super::LoginBinding {
    super::LoginBinding {
        installation_id: job.installation_id.clone(),
        tab_id: Some(tab.to_owned()),
        provider_id: Some(job.provider.clone()),
        account: Some(job.account.clone()),
        session_id: job.session_id.clone(),
        nonce: job.nonce.clone().unwrap_or_default(),
        epoch: job.epoch,
    }
}

fn matching_pending_job<'a>(
    jobs: &'a HashMap<String, Job>,
    svc: &ServiceContext,
    tab: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<&'a Job> {
    let job = jobs.get(tab)?;
    if svc
        .mux
        .read()
        .get_tab(tab)
        .is_none_or(|t| !matches_tab(job, t))
    {
        return None;
    }
    if provider_id.is_some_and(|p| p != job.provider)
        || account.is_some_and(|a| a != job.account)
        || login_id.is_some_and(|id| job.state["login"]["loginId"].as_str() != Some(id))
        || nonce.is_some_and(|n| job.nonce.as_deref() != Some(n))
        || epoch.is_some_and(|e| job.epoch != e)
        || job.state["login"]["status"] != "pending"
        || job.expires_at_ms.is_some_and(|expiry| expiry <= now_ms())
    {
        return None;
    }
    Some(job)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pending_browser_action(
    svc: &ServiceContext,
    tab: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<PendingCliBrowserAction> {
    let jobs = JOBS.lock();
    let job = matching_pending_job(
        &jobs,
        svc,
        tab,
        provider_id,
        account,
        login_id,
        nonce,
        epoch,
    )?;
    let url = job.state["login"]["url"].as_str()?.to_owned();
    Some(extract_browser_action(
        &job.provider,
        &job.account,
        &job.state,
        url,
    ))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pending_login_binding(
    svc: &ServiceContext,
    tab: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<PendingCliLoginBinding> {
    let jobs = JOBS.lock();
    let job = matching_pending_job(
        &jobs,
        svc,
        tab,
        provider_id,
        account,
        login_id,
        nonce,
        epoch,
    )?;
    authority::extract_login_binding(
        &job.provider,
        &job.account,
        job.nonce.as_deref(),
        job.epoch,
        &job.state,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pending_official_url(
    svc: &ServiceContext,
    tab: &str,
    provider_id: Option<&str>,
    account: Option<&str>,
    login_id: Option<&str>,
    nonce: Option<&str>,
    epoch: Option<u64>,
) -> Option<String> {
    pending_browser_action(svc, tab, provider_id, account, login_id, nonce, epoch).map(|a| a.url)
}

fn publish(svc: &ServiceContext, tab: &str) {
    shared::publish(svc, tab);
}

fn publish_local(svc: &ServiceContext, tab: &str) {
    let jobs = JOBS.lock();
    let Some(job) = jobs.get(tab) else {
        return;
    };
    let live_session = live_session_for_tab(tab, &job.provider, &job.account, job.nonce.as_deref());
    if let Some(session) = live_session {
        let authority = (job.credential_recovery.is_none()
            && job.state["login"]["status"] != "pending")
            .then(|| job.state.get("authAuthority").cloned())
            .flatten();
        drop(jobs);
        if let Some(authority) = authority {
            let mut login = session.login.lock();
            if login.auth_authority.is_none() {
                login.auth_authority = Some(authority);
            }
        }
        super::engine::publish(svc, tab, &session);
        super::notify_provider_login_browser_action_changed(svc, tab);
        return;
    }
    drop(jobs);
    let Ok(reply) = show_local(svc, tab) else {
        return;
    };
    let state = reply["state"].clone();
    super::publication::publish(svc, tab, &state);
    crate::service::provider_accounts::login_changed(svc, tab);
    super::notify_provider_login_browser_action_changed(svc, tab);
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
}

pub(super) fn show(svc: &ServiceContext, tab: &str) -> Result<Value, String> {
    shared::show(svc, tab)
}

fn show_local(svc: &ServiceContext, tab: &str) -> Result<Value, String> {
    let jobs = JOBS.lock();
    let own = jobs.get(tab).filter(|job| {
        Arc::ptr_eq(&job.service, &controls(svc).active)
            && svc
                .mux
                .read()
                .get_tab(tab)
                .is_some_and(|target| matches_tab(job, target))
    });
    if let Some(job) = own {
        if let Ok(login) = serde_json::from_value::<codeterm_plugin::agent_runtime::RuntimeLoginState>(
            project_job_state(&job.state, job.expires_at_ms, now_ms())["login"].clone(),
        ) {
            super::failure::note(
                svc,
                tab,
                &job_binding(job, tab),
                job.state["startId"].as_str(),
                &login,
            );
        }
    }
    let Some(job) = own.filter(|job| shared::open(job)) else {
        let auth = own.map(|job| {
            (
                job.state["auth"].clone(),
                job.state["authAuthority"].clone(),
            )
        });
        drop(jobs);
        let provider = provider_for(svc, tab, None)?;
        let cap = provider.cli_login().ok_or("CLI sign-in unsupported")?;
        let (account, nonce, _) = tab_identity(svc, tab)?;
        let mut reply = empty_cli_login_show(
            svc,
            tab,
            provider.as_ref(),
            &cap,
            &account,
            nonce.as_deref(),
        )?;
        if reply["state"]["auth"] == "unknown" {
            if let Some((auth, authority)) = auth {
                reply["state"]["auth"] = auth;
                reply["state"]["authAuthority"] = authority;
            }
        }
        reply["failure"] = super::failure::view(svc, tab);
        return Ok(reply);
    };
    if svc
        .mux
        .read()
        .get_tab(tab)
        .is_none_or(|target| !matches_tab(job, target))
    {
        return Err("Sign-in tab binding changed".into());
    }
    let projected = identity::project(svc, tab, job, true)?;
    let binding = shared::view_binding(svc, tab, job)?;
    let mut payload = json!({
        "login": projected.get("login"),
        "loginIdentity": projected.get("loginIdentity"),
        "state": projected,
        "loginBinding": binding,
    });
    if let Some(submission) = &job.code_submission {
        payload["codeSubmission"] = serde_json::to_value(submission).unwrap_or(Value::Null);
    }
    Ok(payload)
}

fn apply_live_refresh_to_job(
    svc: &ServiceContext,
    scope: &authority::LiveRefreshScope<'_>,
    expected_job_id: u64,
    new_epoch: u64,
    live_auth: Value,
) -> Result<(), String> {
    let mut jobs = JOBS.lock();
    let Some(job) = jobs.get_mut(scope.tab) else {
        return Err("The sign-in changed during the check. Check again.".into());
    };
    if job.job_id != expected_job_id
        || job.provider != scope.provider
        || job.account != scope.account
        || job.profile.as_deref() != scope.profile
        || job.nonce.as_deref() != scope.nonce
        || svc
            .mux
            .read()
            .get_tab(scope.tab)
            .is_none_or(|target| !matches_tab(job, target))
    {
        return Err("The sign-in changed during the check. Check again.".into());
    }
    job.epoch = new_epoch;
    job.state["epoch"] = json!(new_epoch);
    job.state["authAuthority"] = live_auth;
    if let Some(b) = job
        .state
        .get_mut("loginBinding")
        .and_then(Value::as_object_mut)
    {
        b.insert("epoch".into(), json!(new_epoch));
    }
    Ok(())
}

async fn sync_live_session(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    account: &str,
    profile: Option<&str>,
    nonce: Option<&str>,
    refresh: (u64, u64, &Value, bool),
) -> Result<(), String> {
    let (expected_job_id, expected_epoch, cli_authority, force_respawn) = refresh;
    let scope = authority::LiveRefreshScope {
        tab,
        provider,
        account,
        profile,
        nonce,
        expected_epoch,
    };
    let Some(session) = live_session_for_tab(tab, provider, account, nonce) else {
        return Ok(());
    };
    let (new_epoch, live_auth) =
        refresh_live_session_authority(svc, &session, &scope, cli_authority, force_respawn).await?;
    apply_live_refresh_to_job(svc, &scope, expected_job_id, new_epoch, live_auth)
}

fn set_code_submission(
    svc: &ServiceContext,
    tab: &str,
    login_id: &str,
    status: CodeSubmissionStatus,
    reason: Option<String>,
) {
    shared::cleanup(svc);
    let target = JOBS
        .lock()
        .get(tab)
        .filter(|job| job.state["login"]["loginId"].as_str() == Some(login_id))
        .map(|_| tab.to_owned());
    let Some(target) = target.or_else(|| shared::run_tab(svc, login_id)) else {
        return;
    };
    let mut jobs = JOBS.lock();
    if let Some(job) = jobs.get_mut(&target).filter(|job| {
        job.state["login"]["loginId"].as_str() == Some(login_id)
            && job.state["login"]["status"] == "pending"
    }) {
        let record = CodeSubmissionRecord {
            status,
            login_id: login_id.to_owned(),
            reason,
        };
        job.code_submission = Some(record.clone());
        job.state["codeSubmission"] = serde_json::to_value(&record).unwrap_or(Value::Null);
        drop(jobs);
        publish(svc, &target);
    }
}

#[allow(clippy::too_many_arguments)]
async fn finish_idle_cli_action(
    svc: &ServiceContext,
    tab: &str,
    provider: &dyn AgentProvider,
    cap: &CliLoginCapability,
    installation_id: Option<String>,
    account: String,
    profile: Option<String>,
    session_id: Option<String>,
    nonce: Option<String>,
    obs: &CliAuthObservation,
    confirmed_billing: Option<&str>,
    force_respawn: bool,
    expected_gate: Option<&Arc<Semaphore>>,
) -> Result<Value, String> {
    let (job_id, expected_epoch, cli_authority) = store_idle_job(
        svc,
        tab,
        provider,
        cap,
        installation_id,
        account.clone(),
        profile.clone(),
        session_id,
        nonce.clone(),
        obs,
        confirmed_billing,
        expected_gate,
    )?;
    sync_live_session(
        svc,
        tab,
        provider.id(),
        &account,
        profile.as_deref(),
        nonce.as_deref(),
        (job_id, expected_epoch, &cli_authority, force_respawn),
    )
    .await?;
    show(svc, tab)
}

fn require_challenge(
    svc: &ServiceContext,
    tab: &str,
    job: &Job,
    request: &LoginRequest,
) -> Result<(), String> {
    if request
        .start_id
        .as_deref()
        .is_some_and(|id| job.state["startId"] != id)
        || request
            .login_id
            .as_deref()
            .is_none_or(|id| job.state["login"]["loginId"].as_str() != Some(id))
        || svc
            .mux
            .read()
            .get_tab(tab)
            .is_none_or(|target| !matches_tab(job, target))
    {
        return Err("Sign-in challenge is no longer current".into());
    }
    Ok(())
}

#[cfg(test)]
async fn operate(svc: &ServiceContext, tab: &str, request: LoginRequest) -> Result<Value, String> {
    operate_scoped(svc, tab, request, None).await
}

pub(super) async fn operate_scoped(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    shared::operate(svc, tab, request, expected_scope).await
}

mod actions;
use actions::operate_local;
#[cfg(test)]
pub(in crate::service::agent_runtime) mod test_support;
#[cfg(test)]
pub(super) mod tests;

#[cfg(test)]
pub(super) use completion::observe as observe_for_start_test;
#[cfg(test)]
pub(super) use process::StartPort;
