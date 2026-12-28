pub(super) use super::super::identity::{forget, stamp};
use super::*;

pub(super) fn empty(svc: &ServiceContext, tab: &str, binding: &super::super::LoginBinding) -> u64 {
    let mut state = json!({"login":null,"codeSubmission":null,"startId":null});
    super::super::failure::project(svc, tab, "none", binding, &mut state);
    state["loginIdentity"]["revision"]
        .as_u64()
        .unwrap_or_default()
}

pub(super) fn project(
    svc: &ServiceContext,
    tab: &str,
    job: &Job,
    _refresh: bool,
) -> Result<Value, String> {
    let (account, nonce, _) = tab_identity(svc, tab)?;
    let binding = shared::view_binding(svc, tab, job)?;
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
