pub(super) use super::super::identity::{forget, stamp};
use super::*;

pub(super) fn empty(svc: &ServiceContext, tab: &str) -> u64 {
    let (account, nonce, session) = tab_identity(svc, tab).unwrap_or_default();
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|target| target.agent_type.clone())
        .unwrap_or_default();
    let binding = build_login_binding(
        svc,
        tab,
        &provider,
        Some(&account),
        session.as_deref(),
        nonce.as_deref().unwrap_or_default(),
        0,
    );
    super::super::identity::revision(tab, "none", &binding, &Value::Null)
}

pub(super) fn project(
    svc: &ServiceContext,
    tab: &str,
    job: &Job,
    _refresh: bool,
) -> Result<Value, String> {
    let (account, nonce, session) = tab_identity(svc, tab)?;
    let mut binding = build_login_binding(
        svc,
        tab,
        &job.provider,
        Some(&account),
        session.as_deref(),
        nonce.as_deref().unwrap_or_default(),
        job.epoch,
    );
    binding.installation_id = binding
        .installation_id
        .or_else(|| job.installation_id.clone());
    let mut state = project_job_state(&job.state, job.expires_at_ms, now_ms());
    if let Some(state) = state.as_object_mut() {
        state.remove("loginBinding");
    }
    super::super::identity::project(tab, &format!("cli:{}", job.job_id), &binding, &mut state);
    if let Some(session) = live_session_for_tab(tab, &job.provider, &account, nonce.as_deref()) {
        let mut view = svc
            .mux
            .read()
            .get_tab(tab)
            .and_then(|target| target.agent_runtime_state.clone())
            .unwrap_or_else(|| json!({}));
        for field in [
            "startId",
            "login",
            "loginBinding",
            "loginIdentity",
            "codeSubmission",
            "loginCodeInput",
            "loginProviderName",
            "loginChoices",
            "loginMethods",
        ] {
            view[field] = state[field].clone();
        }
        let snapshot = super::super::engine::snapshot(&session);
        view["state"] = if state["login"]["status"] == "pending" {
            json!("loginPending")
        } else {
            json!(snapshot.state)
        };
        view["epoch"] = json!(snapshot.epoch);
        view["auth"] = json!(session.auth.lock().clone());
        return Ok(view);
    }
    Ok(state)
}
