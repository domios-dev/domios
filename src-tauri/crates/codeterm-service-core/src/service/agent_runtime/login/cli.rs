use super::{
    build_login_binding, local_installation_id, now_ms, validate_binding_fields,
    CodeSubmissionRecord, CodeSubmissionStatus, Completion, LoginRequest,
};
use crate::service::{MuxEmitCause, ServiceContext};
use codeterm_plugin::provider::{AgentProvider, CliLoginCapability};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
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
mod process;
pub(super) mod send_scope;
#[cfg(test)]
use authority::{auth_authority_blocks_inference, classify_auth_authority};
use authority::{
    base_cli_login_state as state, classify_auth_authority_for_scope, classify_billing_mode,
    clear_billing_async, confirm_billing_async, empty_cli_login_show, expected_non_code_binding,
    extract_browser_action, live_session_for_tab, mark_login_expired, probe_auth_observation,
    project_job_state, refresh_live_session_authority, validate_code_submission_status,
    validate_confirm_billing_choice, CliAuthObservation,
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
    job_id: u64,
    installation_id: Option<String>,
    provider: String,
    account: String,
    profile: Option<String>,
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
    id: String,
    provider: String,
    account: String,
    nonce: Option<String>,
    stop: watch::Sender<bool>,
    finished: watch::Receiver<bool>,
}

static RUNS: LazyLock<Mutex<HashMap<String, Arc<Run>>>> = LazyLock::new(Default::default);

static ACTIVE: LazyLock<Mutex<HashSet<(String, String)>>> = LazyLock::new(Default::default);
struct Permit((String, String));
impl Drop for Permit {
    fn drop(&mut self) {
        ACTIVE.lock().remove(&self.0);
    }
}

static START_GATE: Semaphore = Semaphore::const_new(1);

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
        && crate::service::agent_runtime::launch_profile::of_tab(target) == job.profile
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
    JOBS.lock().retain(|tab, job| {
        let current = svc
            .mux
            .read()
            .get_tab(tab)
            .is_some_and(|target| matches_tab(job, target));
        if !current {
            if let Some(stop) = &job.stop {
                stop.send_replace(true);
            }
        }
        current
    });
}

pub(super) fn close(tab: &str) {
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
        tokio::time::timeout(Duration::from_secs(30), finished.wait_for(|done| *done))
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
) -> (u64, u64, Value) {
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
    JOBS.lock().insert(
        tab.into(),
        Job {
            job_id,
            installation_id,
            provider: provider.id().into(),
            account,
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
    if live_session.is_none() {
        publish(svc, tab);
    }
    (job_id, epoch, authority)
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
    let jobs = JOBS.lock();
    let Some(job) = jobs.get(tab) else {
        return;
    };
    let live_idle_session = (job.credential_recovery.is_none()
        && job.state["login"]["status"] != "pending")
        .then(|| live_session_for_tab(tab, &job.provider, &job.account, job.nonce.as_deref()))
        .flatten();
    if let Some(session) = live_idle_session {
        let authority = job.state.get("authAuthority").cloned();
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
    let mut mux = svc.mux.write();
    let Some(target) = mux
        .get_tab_mut(tab)
        .filter(|target| matches_tab(job, target))
    else {
        return;
    };
    target.agent_runtime_state = Some(super::with_account_in_use(target, &job.state));
    let event = json!({"tab_id":tab,"session_binding_nonce":job.nonce,"state":job.state});
    drop(mux);
    drop(jobs);
    svc.ui.emit("agent-runtime-state", event);
    crate::service::provider_accounts::login_changed(svc, tab);
    super::notify_provider_login_browser_action_changed(svc, tab);
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
}

pub(super) fn show(svc: &ServiceContext, tab: &str) -> Result<Value, String> {
    let jobs = JOBS.lock();
    let Some(job) = jobs.get(tab) else {
        drop(jobs);
        let provider = provider_for(svc, tab, None)?;
        let cap = provider.cli_login().ok_or("CLI sign-in unsupported")?;
        let (account, nonce, session_id) = tab_identity(svc, tab)?;
        return Ok(empty_cli_login_show(
            svc,
            tab,
            provider.as_ref(),
            &cap,
            &account,
            nonce.as_deref(),
            session_id.as_deref(),
        ));
    };
    if svc
        .mux
        .read()
        .get_tab(tab)
        .is_none_or(|target| !matches_tab(job, target))
    {
        return Err("Sign-in tab binding changed".into());
    }
    let projected = project_job_state(&job.state, job.expires_at_ms, now_ms());
    let binding = job_binding(job, tab);
    let mut payload = json!({
        "login": projected.get("login"),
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
    tab: &str,
    login_id: &str,
    status: CodeSubmissionStatus,
    reason: Option<String>,
) {
    let mut jobs = JOBS.lock();
    if let Some(job) = jobs
        .get_mut(tab)
        .filter(|job| job.state["login"]["loginId"].as_str() == Some(login_id))
    {
        let record = CodeSubmissionRecord {
            status,
            login_id: login_id.to_owned(),
            reason,
        };
        job.code_submission = Some(record.clone());
        job.state["codeSubmission"] = serde_json::to_value(&record).unwrap_or(Value::Null);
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
    );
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
    mut request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    let provider = provider_for(svc, tab, request.provider_id.as_deref())?;
    let cap = provider.cli_login().ok_or("CLI sign-in unsupported")?;
    let (account, nonce, session_id) = tab_identity(svc, tab)?;
    if let Some((exp_account, exp_profile)) = expected_scope {
        if account != exp_account || tab_profile(svc, tab).as_deref() != exp_profile {
            return Err(
                "Target tab account or profile does not match owner-authorized scope".into(),
            );
        }
    }
    if request.action.as_deref() != Some("code") {
        if let Some(binding) = request.binding.as_ref() {
            let (pending_binding, idle_binding) = {
                let jobs = JOBS.lock();
                let job = jobs.get(tab);
                (
                    job.filter(|j| j.state["login"]["status"] == "pending")
                        .map(|j| job_binding(j, tab)),
                    job.map(|j| job_binding(j, tab)),
                )
            };
            let expected = expected_non_code_binding(
                svc,
                tab,
                provider.id(),
                &account,
                session_id.as_deref(),
                nonce.as_deref(),
                (pending_binding, idle_binding),
            );
            validate_binding_fields(&expected, binding, false)?;
        }
    }
    match request.action.as_deref() {
        Some("code") => {
            if !cap.code_input {
                return Err("Provider does not accept a sign-in code".into());
            }
            if request.api_key.is_some() || request.method_id.is_some() || request.method.is_some()
            {
                return Err("Invalid sign-in code request".into());
            }
            let code = request
                .code
                .take()
                .filter(|code| {
                    !code.trim().is_empty() && code.len() <= 16384 && !code.contains(['\r', '\n'])
                })
                .ok_or("Invalid sign-in code")?;
            let binding = request
                .binding
                .as_ref()
                .ok_or("Sign-in code submission requires an active login binding")?;
            let (input, login_id) = {
                let mut jobs = JOBS.lock();
                let job = jobs.get_mut(tab).ok_or("No pending CLI sign-in")?;
                if request
                    .provider_id
                    .as_deref()
                    .is_some_and(|id| id != job.provider)
                {
                    return Err("Sign-in belongs to a different provider".into());
                }
                let expected = job_binding(job, tab);
                validate_binding_fields(&expected, binding, true)?;
                require_challenge(svc, tab, job, &request)?;
                if job.state["login"]["status"] != "pending" {
                    return Err("No sign-in accepts a code".into());
                }
                if job.expires_at_ms.is_some_and(|expiry| expiry <= now_ms()) {
                    job.input = None;
                    mark_login_expired(&mut job.state);
                    drop(jobs);
                    publish(svc, tab);
                    return Err("Sign-in expired. Cancel it and try again.".into());
                }
                validate_code_submission_status(job.code_submission.as_ref())?;
                let input = job.input.take().ok_or("No sign-in accepts a code")?;
                let login_id = job.state["login"]["loginId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let record = CodeSubmissionRecord {
                    status: CodeSubmissionStatus::Submitted,
                    login_id: login_id.clone(),
                    reason: None,
                };
                job.code_submission = Some(record.clone());
                job.state["codeSubmission"] = serde_json::to_value(&record).unwrap_or(Value::Null);
                (input, login_id)
            };
            publish(svc, tab);
            let (sent, receipt) = oneshot::channel();
            if input.try_send((code.into_zeroizing(), sent)).is_err() {
                let reason = "Sign-in code input is unavailable".to_owned();
                set_code_submission(
                    tab,
                    &login_id,
                    CodeSubmissionStatus::Failed,
                    Some(reason.clone()),
                );
                publish(svc, tab);
                return Err(reason);
            }
            let write_outcome = match tokio::time::timeout(Duration::from_secs(30), receipt).await {
                Ok(Ok(outcome)) => outcome,
                Ok(Err(_)) => process::CodeWriteOutcome::Uncertain(
                    "Sign-in code acknowledgement channel closed; delivery is uncertain and was not replayed".into(),
                ),
                Err(_) => process::CodeWriteOutcome::Uncertain(
                    "Sign-in code acknowledgement timed out; delivery is uncertain and was not replayed".into(),
                ),
            };
            match write_outcome {
                process::CodeWriteOutcome::Written => {
                    let signed_in = JOBS.lock().get(tab).is_some_and(|job| {
                        job.state["login"]["loginId"].as_str() == Some(&login_id)
                            && job.state["auth"] == "signedIn"
                    });
                    let outcome = if signed_in {
                        "completed"
                    } else {
                        set_code_submission(tab, &login_id, CodeSubmissionStatus::Accepted, None);
                        "accepted"
                    };
                    publish(svc, tab);
                    let mut response = show(svc, tab)?;
                    response["outcome"] = json!(outcome);
                    return Ok(response);
                }
                process::CodeWriteOutcome::FailedBeforeWrite(reason) => {
                    set_code_submission(
                        tab,
                        &login_id,
                        CodeSubmissionStatus::Failed,
                        Some(reason.clone()),
                    );
                    publish(svc, tab);
                    return Err(reason);
                }
                process::CodeWriteOutcome::Uncertain(reason) => {
                    set_code_submission(
                        tab,
                        &login_id,
                        CodeSubmissionStatus::Uncertain,
                        Some(reason.clone()),
                    );
                    publish(svc, tab);
                    let mut response = show(svc, tab)?;
                    response["outcome"] = json!("uncertain");
                    response["reason"] = json!(reason);
                    return Ok(response);
                }
            }
        }
        Some("cancel") => {
            let mut jobs = JOBS.lock();
            let job = jobs.get_mut(tab).ok_or("No pending CLI sign-in")?;
            require_challenge(svc, tab, job, &request)?;
            if let Some(stop) = &job.stop {
                let _ = stop.send(true);
            }
            job.input = None;
            job.code_submission = None;
            if let Some(obj) = job.state.as_object_mut() {
                obj.remove("codeSubmission");
            }
            job.state["login"]["status"] = json!("canceled");
            if let Some(login) = job.state["login"].as_object_mut() {
                login.remove("url");
                login.remove("userCode");
                login.remove("choice");
            }
            let (inst_id, provider_id, acct, prof) = (
                job.installation_id.clone(),
                job.provider.clone(),
                job.account.clone(),
                job.profile.clone(),
            );
            drop(jobs);
            crate::service::provider_accounts::advance_scope_generation(
                svc,
                inst_id.as_deref(),
                &provider_id,
                &acct,
                prof.as_deref(),
            );
            publish(svc, tab);
            return show(svc, tab);
        }
        Some("notify") => {
            let mut jobs = JOBS.lock();
            let job = jobs.get_mut(tab).ok_or("No pending CLI sign-in")?;
            require_challenge(svc, tab, job, &request)?;
            if let Some(id) = &job.notification {
                return Ok(json!({"notificationId":id}));
            }
            let login = serde_json::from_value(job.state["login"].clone())
                .map_err(|_| "Invalid sign-in state")?;
            let body = super::relay::phone_body(&login)?;
            let id = svc.create_login_notification(tab, body)?;
            job.notification = Some(id.clone());
            return Ok(json!({"notificationId":id}));
        }
        Some("logout") => {
            if request.api_key.is_some() || request.code.is_some() {
                return Err("Sign-out cannot carry credentials or codes".into());
            }
            let logout_args = cap
                .logout_args
                .clone()
                .filter(|args| !args.is_empty())
                .ok_or("Provider does not declare CLI sign-out")?;
            close_and_wait(tab, provider.id(), &account, nonce.as_deref()).await?;
            process::run_logout(provider.clone(), logout_args).await?;
            let obs = probe_auth_observation(provider.clone())
                .await
                .unwrap_or_default();
            let installation_id = local_installation_id(svc);
            let profile = tab_profile(svc, tab);
            if !obs.logged_in {
                clear_billing_async(
                    svc,
                    installation_id.clone(),
                    provider.id().to_owned(),
                    account.clone(),
                    profile.clone(),
                )
                .await?;
            }
            let confirmed_billing = crate::service::provider_accounts::confirmed_billing_method(
                svc,
                installation_id.as_deref(),
                provider.id(),
                &account,
                profile.as_deref(),
            );
            return finish_idle_cli_action(
                svc,
                tab,
                provider.as_ref(),
                &cap,
                installation_id,
                account,
                profile,
                session_id,
                nonce,
                &obs,
                confirmed_billing.as_deref(),
                true,
            )
            .await;
        }
        Some("confirm_billing") => {
            let choice = validate_confirm_billing_choice(&request)?.to_owned();
            let profile = tab_profile(svc, tab);
            let installation_id = local_installation_id(svc);
            let expected_generation = crate::service::provider_accounts::current_scope_generation(
                svc,
                installation_id.as_deref(),
                provider.id(),
                &account,
                profile.as_deref(),
            );
            let obs = probe_auth_observation(provider.clone()).await?;
            if !obs.logged_in {
                return Err("Account is signed out; complete provider sign-in first".into());
            }
            if tab_identity(svc, tab)? != (account.clone(), nonce.clone(), session_id.clone())
                || tab_profile(svc, tab) != profile
            {
                return Err("Sign-in tab binding changed during billing confirmation".into());
            }
            let live = live_session_for_tab(tab, provider.id(), &account, nonce.as_deref())
                .and_then(|session| session.login.lock().auth_authority.clone());
            let observed_mode = authority::offered_billing_mode(live.as_ref(), &choice)
                .unwrap_or_else(|| classify_billing_mode(&obs));
            let committed = confirm_billing_async(
                svc,
                installation_id.clone(),
                provider.id().to_owned(),
                account.clone(),
                profile.clone(),
                choice,
                observed_mode,
                expected_generation,
            )
            .await?;
            send_scope::share_billing_choice(svc, tab, provider.id(), &account);
            return finish_idle_cli_action(
                svc,
                tab,
                provider.as_ref(),
                &cap,
                installation_id,
                account,
                profile,
                session_id,
                nonce,
                &obs,
                Some(committed.as_str()),
                true,
            )
            .await;
        }
        None | Some("start" | "check" | "recover_send_login") => {}
        _ => return Err("Unsupported CLI sign-in action".into()),
    }
    if request.api_key.is_some() || request.code.is_some() {
        return Err("Sign-in start cannot carry credentials or codes".into());
    }
    let _permit = tokio::time::timeout(Duration::from_secs(30), START_GATE.acquire())
        .await
        .map_err(|_| "Sign-in request timed out")?
        .map_err(|_| "Sign-in unavailable")?;
    let owner_key = (provider.id().to_owned(), account.clone());
    if ACTIVE.lock().contains(&owner_key) {
        return Err(
            "A sign-in is already pending for this account. Cancel it before trying again.".into(),
        );
    }
    if RUNS
        .lock()
        .values()
        .any(|run| run.provider == provider.id() && run.account == account)
    {
        return Err("A sign-in process is still finishing for this account".into());
    }
    let profile = tab_profile(svc, tab);
    if let Some((exp_account, exp_profile)) = expected_scope {
        if tab_identity(svc, tab)?.0 != exp_account || profile.as_deref() != exp_profile {
            return Err(
                "Target tab account or profile does not match owner-authorized scope".into(),
            );
        }
    }
    let credential_recovery = (request.action.as_deref() == Some("recover_send_login"))
        .then(|| send_scope::credential_login_start(svc, tab, &request))
        .transpose()?;
    let obs = if credential_recovery.is_some() {
        CliAuthObservation::default()
    } else {
        probe_auth_observation(provider.clone()).await?
    };
    let signed_in = obs.logged_in;
    if tab_identity(svc, tab)? != (account.clone(), nonce.clone(), session_id.clone())
        || tab_profile(svc, tab) != profile
    {
        return Err("Sign-in tab binding changed during authentication".into());
    }
    let installation_id = local_installation_id(svc);
    let confirmed_billing = crate::service::provider_accounts::confirmed_billing_method(
        svc,
        installation_id.as_deref(),
        provider.id(),
        &account,
        profile.as_deref(),
    );
    if signed_in || request.action.as_deref() == Some("check") {
        return finish_idle_cli_action(
            svc,
            tab,
            provider.as_ref(),
            &cap,
            installation_id,
            account,
            profile,
            session_id,
            nonce,
            &obs,
            confirmed_billing.as_deref(),
            false,
        )
        .await;
    }
    let _ = store_idle_job(
        svc,
        tab,
        provider.as_ref(),
        &cap,
        installation_id.clone(),
        account.clone(),
        profile.clone(),
        session_id.clone(),
        nonce.clone(),
        &obs,
        confirmed_billing.as_deref(),
    );
    if request.account.is_some()
        && request.method_id.is_some()
        && request.account != request.method_id
    {
        return Err("Conflicting CLI sign-in method selection".into());
    }
    let selected_choice = request.account.as_deref().or(request.method_id.as_deref());
    let browser_requested = matches!(
        request.method,
        Some(codeterm_plugin::agent_runtime::RuntimeLoginMethod::Browser)
    ) || (request.method.is_none() && selected_choice.is_some());
    if !browser_requested {
        return Err("This provider supports browser sign-in".into());
    }
    let method = match selected_choice.or(credential_recovery.as_ref().map(|_| "subscription")) {
        Some(id) => cap.methods.iter().find(|method| method.id == id),
        None => cap.methods.first(),
    }
    .ok_or("Unsupported provider sign-in method")?;
    if !ACTIVE.lock().insert(owner_key.clone()) {
        return Err("A provider sign-in is already pending".into());
    }
    let permit = Permit(owner_key);
    let (stop, stopping) = watch::channel(false);
    let (completed, finished) = watch::channel(false);
    let (input, codes) = mpsc::channel(1);
    let id = uuid::Uuid::new_v4().to_string();
    let expires_at_ms = now_ms().saturating_add(cap.timeout_ms.clamp(1000, 900_000));
    let attempt_generation = crate::service::provider_accounts::advance_scope_generation(
        svc,
        installation_id.as_deref(),
        provider.id(),
        &account,
        profile.as_deref(),
    );
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(tab).ok_or("Sign-in tab is unavailable")?;
        RUNS.lock().insert(
            tab.into(),
            Arc::new(Run {
                id: id.clone(),
                provider: provider.id().into(),
                account: account.clone(),
                nonce: nonce.clone(),
                stop: stop.clone(),
                finished,
            }),
        );
        job.attempt_generation = attempt_generation;
        job.stop = Some(stop);
        job.input = Some(input);
        job.expires_at_ms = Some(expires_at_ms);
        job.credential_recovery = credential_recovery;
        job.state["login"] = json!({
            "status": "pending",
            "loginId": id,
            "method": "browser",
            "choice": method.id,
            "expiresAtMs": expires_at_ms
        });
    }
    publish(svc, tab);
    let owner = svc.clone();
    let target = tab.to_owned();
    let response = show(svc, tab)?;
    let args = method.args.clone();
    let invocation = codeterm_plugin::provider_account::current();
    crate::async_runtime::spawn(codeterm_plugin::provider_account::scope(
        invocation,
        async move {
            let permit = permit;
            let completion = Completion(completed);
            let result = process::run(
                &owner,
                &target,
                &id,
                process::Request {
                    provider: provider.clone(),
                    capability: cap,
                    args,
                    stop: stopping,
                    codes,
                },
            )
            .await;
            let cleanup_confirmed = result.cleanup_confirmed;
            let verified = match result.outcome {
                Ok(()) => probe_auth_observation(provider).await,
                Err(error) => Err(error),
            };
            finish(&owner, &target, &id, verified).await;
            if cleanup_confirmed {
                drop(permit);
                completion.complete();
                let mut runs = RUNS.lock();
                if runs.get(&target).is_some_and(|run| run.id == id) {
                    runs.remove(&target);
                }
            }
        },
    ));
    Ok(response)
}

#[cfg(test)]
mod tests;
