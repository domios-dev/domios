use super::*;

pub(super) fn open(job: &Job) -> bool {
    job.state["login"]["status"] == "pending"
        && job.expires_at_ms.is_none_or(|expiry| expiry > now_ms())
}

fn same_account(job: &Job, tab: &crate::multiplexer::types::Tab) -> bool {
    tab.agent_type.as_deref() == Some(job.provider.as_str())
        && tab
            .restorable_launch
            .account_id
            .as_deref()
            .unwrap_or("default")
            == job.account
}

fn same_owner_account(job: &Job, tab: &crate::multiplexer::types::Tab) -> bool {
    same_account(job, tab)
        || (tab.tab_type == crate::multiplexer::types::TabType::Choice
            && tab.agent_type.is_none()
            && tab
                .restorable_launch
                .account_id
                .as_deref()
                .unwrap_or("default")
                == job.account)
}

pub(super) fn run_tab(svc: &ServiceContext, id: &str) -> Option<String> {
    JOBS.lock()
        .iter()
        .find(|(tab, job)| {
            Arc::ptr_eq(&job.service, &controls(svc).active)
                && job.state["login"]["loginId"] == id
                && svc
                    .mux
                    .read()
                    .get_tab(tab)
                    .is_some_and(|target| matches_tab(job, target))
        })
        .map(|(tab, _)| tab.clone())
}

pub(in crate::service::agent_runtime::login) fn owner(
    svc: &ServiceContext,
    tab: &str,
    requested: Option<&str>,
) -> Option<String> {
    let jobs = JOBS.lock();
    owner_in(&jobs, svc, tab, requested)
}

fn owner_in(
    jobs: &HashMap<String, Job>,
    svc: &ServiceContext,
    tab: &str,
    requested: Option<&str>,
) -> Option<String> {
    let mux = svc.mux.read();
    let target = mux.get_tab(tab)?;
    jobs.iter()
        .filter(|(id, job)| {
            Arc::ptr_eq(&job.service, &controls(svc).active)
                && open(job)
                && (same_account(job, target)
                    || (*id == tab && same_owner_account(job, target) && matches_tab(job, target)))
                && requested.is_none_or(|provider| provider == job.provider)
                && mux.get_tab(id).is_some_and(|tab| matches_tab(job, tab))
        })
        .max_by_key(|(_, job)| (job.stop.is_some(), job.job_id))
        .map(|(id, _)| id.clone())
}

pub(super) fn view_binding(
    svc: &ServiceContext,
    tab: &str,
    job: &Job,
) -> Result<super::super::LoginBinding, String> {
    let mut binding = super::super::view::binding(svc, tab, &job.provider, &job.account)?;
    binding.installation_id = binding
        .installation_id
        .or_else(|| job.installation_id.clone());
    Ok(binding)
}

pub(in crate::service::agent_runtime::login) fn tab_closed(svc: &ServiceContext, closed: &str) {
    super::super::failure::forget(svc, closed);
    identity::forget(closed);
    let mut jobs = JOBS.lock();
    let Some(mut job) = jobs.remove(closed) else {
        return;
    };
    let replacement = {
        let mux = svc.mux.read();
        let replacement = mux
            .all_tabs()
            .find(|tab| tab.id != closed && same_account(&job, tab))
            .map(|tab| {
                (
                    tab.id.clone(),
                    tab.session_binding_nonce.clone(),
                    tab.agent_session_id.clone(),
                    crate::service::agent_runtime::launch_profile::of_tab(tab),
                )
            });
        replacement
    };
    let Some((tab, nonce, session, profile)) = replacement else {
        if let Some(stop) = job.stop {
            stop.send_replace(true);
        }
        return;
    };
    if jobs
        .get(&tab)
        .is_some_and(|existing| existing.job_id > job.job_id)
    {
        if let Some(stop) = job.stop {
            stop.send_replace(true);
        }
        return;
    }
    job.nonce = nonce.clone();
    job.session_id = session;
    job.owner_profile = profile;
    job.notification = None;
    job.state["loginBinding"] =
        serde_json::to_value(job_binding(&job, &tab)).unwrap_or(Value::Null);
    let mut runs = RUNS.lock();
    if let Some(run) = runs.remove(closed) {
        runs.insert(
            tab.clone(),
            Arc::new(Run {
                job_id: run.job_id,
                active: run.active.clone(),
                id: run.id.clone(),
                provider: run.provider.clone(),
                account: run.account.clone(),
                nonce,
                stop: run.stop.clone(),
                finished: run.finished.clone(),
            }),
        );
    }
    let attempt = (
        job.provider.clone(),
        job.account.clone(),
        job.state["startId"].as_str().map(str::to_owned),
    );
    jobs.insert(tab.clone(), job);
    drop(runs);
    drop(jobs);
    if let Some(start) = attempt.2 {
        let _ = super::super::failure::begin(svc, &tab, &attempt.0, &attempt.1, &start);
    }
    publish(svc, &tab);
}

pub(super) fn cleanup(svc: &ServiceContext) {
    let stale = {
        let jobs = JOBS.lock();
        let mux = svc.mux.read();
        jobs.iter()
            .filter(|(tab, job)| {
                Arc::ptr_eq(&job.service, &controls(svc).active)
                    && mux
                        .get_tab(tab)
                        .is_none_or(|tab| !matches_tab(job, tab) || !same_owner_account(job, tab))
            })
            .map(|(tab, _)| tab.clone())
            .collect::<Vec<_>>()
    };
    for tab in stale {
        let current = {
            let jobs = JOBS.lock();
            let mux = svc.mux.read();
            jobs.get(&tab)
                .and_then(|job| {
                    mux.get_tab(&tab)
                        .filter(|target| same_owner_account(job, target))
                })
                .map(|target| {
                    (
                        target.session_binding_nonce.clone(),
                        target.agent_session_id.clone(),
                        crate::service::agent_runtime::launch_profile::of_tab(target),
                    )
                })
        };
        if let Some((nonce, session, profile)) = current {
            let mut jobs = JOBS.lock();
            if let Some(job) = jobs.get_mut(&tab) {
                job.nonce = nonce.clone();
                job.session_id = session;
                job.owner_profile = profile;
                job.state["loginBinding"] =
                    serde_json::to_value(job_binding(job, &tab)).unwrap_or(Value::Null);
                let mut runs = RUNS.lock();
                if let Some(run) = runs.get(&tab).cloned() {
                    runs.insert(
                        tab.clone(),
                        Arc::new(Run {
                            job_id: run.job_id,
                            active: run.active.clone(),
                            id: run.id.clone(),
                            provider: run.provider.clone(),
                            account: run.account.clone(),
                            nonce,
                            stop: run.stop.clone(),
                            finished: run.finished.clone(),
                        }),
                    );
                }
            }
        } else {
            tab_closed(svc, &tab);
        }
    }
}

pub(super) fn show(svc: &ServiceContext, tab: &str) -> Result<Value, String> {
    cleanup(svc);
    let jobs = JOBS.lock();
    if let Some(owner) = owner_in(&jobs, svc, tab, None) {
        let job = jobs
            .get(&owner)
            .ok_or("The sign-in changed. Check again.")?;
        let state = identity::project(svc, tab, job, true)?;
        return Ok(
            json!({"login":state["login"],"loginBinding":state["loginBinding"],"loginIdentity":state["loginIdentity"],
            "codeSubmission":state["codeSubmission"],"startId":state["startId"],"state":state}),
        );
    }
    drop(jobs);
    show_local(svc, tab)
}

pub(in crate::service::agent_runtime::login) fn overlay(
    svc: &ServiceContext,
    tab: &str,
    state: &mut Value,
) {
    cleanup(svc);
    let jobs = JOBS.lock();
    let Some(owner) = owner_in(&jobs, svc, tab, None) else {
        let scope = svc.mux.read().get_tab(tab).and_then(|target| {
            Some((
                target.agent_type.clone()?,
                target
                    .restorable_launch
                    .account_id
                    .clone()
                    .unwrap_or_else(|| "default".into()),
            ))
        });
        let Some((provider, account)) = scope else {
            return;
        };
        let Ok(binding) = super::super::view::binding(svc, tab, &provider, &account) else {
            return;
        };
        let mut empty = json!({"login":null,"codeSubmission":null,"startId":null});
        super::super::failure::project(svc, tab, "none", &binding, &mut empty);
        for field in [
            "login",
            "codeSubmission",
            "startId",
            "loginBinding",
            "loginIdentity",
        ] {
            state[field] = empty[field].clone();
        }
        return;
    };
    let Some(job) = jobs.get(&owner) else {
        return;
    };
    let Ok(projected) = identity::project(svc, tab, job, false) else {
        return;
    };
    state["loginIdentity"] = projected["loginIdentity"].clone();
    state["startId"] = projected["startId"].clone();
    if !job.state["login"].is_object() {
        return;
    }
    state["login"] = projected["login"].clone();
    state["loginBinding"] = projected["loginBinding"].clone();
    state["codeSubmission"] = job
        .state
        .get("codeSubmission")
        .cloned()
        .unwrap_or(Value::Null);
    state["loginCodeInput"] = job.state["loginCodeInput"].clone();
}

pub(super) fn publish(svc: &ServiceContext, tab: &str) {
    if owner(svc, tab, None).as_deref() == Some(tab) {
        publish_local(svc, tab);
    }
    let tabs = {
        let jobs = JOBS.lock();
        let Some(job) = jobs.get(tab) else {
            return;
        };
        let include_origin = owner_in(&jobs, svc, tab, None).as_deref() != Some(tab);
        let mux = svc.mux.read();
        mux.all_tabs()
            .filter(|target| {
                (target.id != tab && same_account(job, target))
                    || (target.id == tab && include_origin)
            })
            .map(|target| target.id.clone())
            .collect::<Vec<_>>()
    };
    for tab in tabs {
        let Ok(reply) = show(svc, &tab) else {
            continue;
        };
        super::super::publication::publish(svc, &tab, &reply["state"]);
        super::super::notify_provider_login_browser_action_changed(svc, &tab);
    }
}

pub(super) async fn operate(
    svc: &ServiceContext,
    tab: &str,
    mut request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    if let Some((account, profile)) = expected_scope {
        if tab_scope(svc, tab)? != (account.to_owned(), profile.map(str::to_owned)) {
            return Err(
                "Target tab account or profile does not match owner-authorized scope".into(),
            );
        }
    }
    let start = matches!(
        request.action.as_deref(),
        None | Some("start" | "replace" | "check" | "recover_send_login" | "logout")
    );
    if start && !request.owner_confirmed && request.action.as_deref() != Some("logout") {
        if let Some(reply) = join_at_gate(svc, tab, &request)? {
            return Ok(reply);
        }
    }
    let gate_key = || {
        Ok::<_, String>((
            provider_for(svc, tab, request.provider_id.as_deref())?
                .id()
                .to_owned(),
            tab_identity(svc, tab)?.0,
        ))
    };
    let (_start, expected_gate) = if start {
        let expected = gate_key()?;
        let replace = request.action.as_deref() == Some("replace");
        if replace && !request.owner_confirmed {
            return Err("Confirm Start again to replace the sign-in.".into());
        }
        let gate =
            super::super::account_pending::account_gate(svc, &expected.0, &expected.1, replace);
        super::super::starts::bind_gate(svc, &gate)?;
        let permit = tokio::time::timeout(Duration::from_secs(2), gate.clone().acquire_owned())
            .await
            .map_err(|_| "Sign-in could not restart. Start again.")?
            .map_err(|_| "Sign-in unavailable")?;
        if gate_key()? != expected {
            return Err("This tab's sign-in account changed. Start again.".into());
        }
        (Some(permit), Some(gate))
    } else {
        (None, None)
    };
    cleanup(svc);
    let Some(owner) = owner(svc, tab, request.provider_id.as_deref()) else {
        if request.action.as_deref() == Some("replace") {
            if !request.owner_confirmed {
                return Err("Confirm Start again to replace the sign-in.".into());
            }
            request.action = Some("start".into());
            request.binding = None;
            request.login_id = None;
            request
                .method
                .get_or_insert(codeterm_plugin::agent_runtime::RuntimeLoginMethod::Browser);
        }
        return operate_local(svc, tab, request, expected_scope, expected_gate).await;
    };
    let action = request.action.clone();
    let action = action.as_deref();
    if action == Some("code") && request.binding.is_none() {
        return Err("Sign-in code submission requires an active login binding".into());
    }
    let starting = matches!(
        action,
        None | Some("start" | "replace" | "recover_send_login")
    ) && request.api_key.is_none()
        && request.code.is_none();
    let (binding, provider, account, nonce, expired, different, login_id) = {
        let jobs = JOBS.lock();
        let job = jobs
            .get(&owner)
            .ok_or("The sign-in changed. Check again.")?;
        if !starting
            && request
                .login_id
                .as_deref()
                .is_some_and(|id| job.state["login"]["loginId"].as_str() != Some(id))
        {
            return Err("This sign-in has ended. Start again.".into());
        }
        if let Some(provided) = &request.binding {
            let mut expected = view_binding(svc, tab, job)?;
            if starting {
                expected.epoch = provided.epoch;
            }
            validate_binding_fields(&expected, provided, action == Some("code"))?;
        }
        let choice = request.method_id.as_deref().or(request.account.as_deref());
        (
            job_binding(job, &owner),
            job.provider.clone(),
            job.account.clone(),
            job.nonce.clone(),
            job.expires_at_ms.is_some_and(|expiry| expiry <= now_ms())
                || job.state["login"]["status"] != "pending",
            choice.is_some_and(|choice| job.state["login"]["choice"].as_str() != Some(choice)),
            job.state["login"]["loginId"].as_str().map(str::to_owned),
        )
    };
    if starting {
        if !expired && !different && action != Some("replace") {
            return show(svc, tab);
        }
        if !expired && !(action == Some("replace") && request.owner_confirmed) {
            return Err(
                "Another sign-in method is open. Replace the open sign-in to use this method."
                    .into(),
            );
        }
        if let Some(id) = login_id {
            let cancel =
                serde_json::from_value(json!({"action":"cancel","loginId":id,"binding":binding}))
                    .map_err(|_| "Sign-in could not restart. Start again.")?;
            operate_local(svc, &owner, cancel, None, expected_gate.clone()).await?;
        }
        close_and_wait(&owner, &provider, &account, nonce.as_deref()).await?;
        request.binding = None;
        request.login_id = None;
        if action == Some("replace") {
            request.action = Some("start".into());
            request
                .method
                .get_or_insert(codeterm_plugin::agent_runtime::RuntimeLoginMethod::Browser);
        }
        return operate_local(svc, tab, request, expected_scope, expected_gate).await;
    }
    if matches!(action, Some("code" | "cancel" | "notify" | "logout")) {
        request.binding = Some(binding);
        let result = operate_local(svc, &owner, request, None, expected_gate).await?;
        if action == Some("notify") {
            return Ok(result);
        }
        let mut reply = show(svc, tab)?;
        for field in ["outcome", "reason", "codeSubmission"] {
            if let Some(value) = result.get(field) {
                reply[field] = value.clone();
            }
        }
        return Ok(reply);
    }
    operate_local(svc, tab, request, expected_scope, expected_gate).await
}

pub(super) fn join_at_gate(
    svc: &ServiceContext,
    tab: &str,
    request: &LoginRequest,
) -> Result<Option<Value>, String> {
    let Some(owner) = owner(svc, tab, request.provider_id.as_deref()) else {
        return Ok(None);
    };
    let pending = {
        let jobs = JOBS.lock();
        let job = jobs
            .get(&owner)
            .ok_or("The sign-in changed. Check again.")?;
        job.state["login"]["status"] == "pending"
            && job.expires_at_ms.is_none_or(|expiry| expiry > now_ms())
    };
    if !pending || request.owner_confirmed {
        return Ok(None);
    }
    let reply = show(svc, tab)?;
    if request
        .method_id
        .as_deref()
        .or(request.account.as_deref())
        .is_some_and(|choice| reply["login"]["choice"].as_str() != Some(choice))
    {
        return Err(
            "Another sign-in method is open. Replace the open sign-in to use this method.".into(),
        );
    }
    Ok(Some(reply))
}

pub(super) async fn retire_account(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
) -> Result<(), String> {
    let active = controls(svc).active.clone();
    let run = RUNS
        .lock()
        .iter()
        .find(|(_, run)| {
            run.provider == provider && run.account == account && Arc::ptr_eq(&run.active, &active)
        })
        .map(|(tab, run)| (tab.clone(), run.nonce.clone()));
    if let Some((tab, nonce)) = run {
        close_and_wait(&tab, provider, account, nonce.as_deref()).await?;
    }
    active.lock().remove(&(provider.into(), account.into()));
    Ok(())
}

fn completed_current(svc: &ServiceContext, tab: &str, job_id: u64) -> bool {
    let jobs = JOBS.lock();
    jobs.get(tab).is_some_and(|job| {
        job.job_id == job_id
            && job.state["login"]["status"] == "completed"
            && Arc::ptr_eq(&job.service, &controls(svc).active)
            && !jobs.values().any(|other| {
                other.provider == job.provider
                    && other.account == job.account
                    && Arc::ptr_eq(&other.service, &job.service)
                    && other.job_id > job_id
            })
    })
}

pub(super) fn resume_waiting(svc: &ServiceContext, id: &str) {
    let Some(tab) = run_tab(svc, id) else {
        return;
    };
    let (job_id, provider, account, authority, targets) = {
        let jobs = JOBS.lock();
        let Some(job) = jobs
            .get(&tab)
            .filter(|job| job.state["login"]["status"] == "completed")
        else {
            return;
        };
        let mux = svc.mux.read();
        let targets = mux
            .all_tabs()
            .filter(|target| same_account(job, target))
            .map(|target| target.id.clone())
            .collect::<Vec<_>>();
        (
            job.job_id,
            job.provider.clone(),
            job.account.clone(),
            job.state["authAuthority"].clone(),
            targets,
        )
    };
    let targets = targets
        .into_iter()
        .filter(|target| {
            svc.pending_delivery_payloads
                .user_sends
                .has_unsettled(target)
                || super::super::engine::for_tab(target).is_some()
        })
        .collect::<Vec<_>>();
    if targets.is_empty() {
        return;
    }
    #[cfg(any(test, feature = "test-support"))]
    let completion = svc.ready_user_send_tasks.start(&tab);
    let owner = svc.clone();
    crate::async_runtime::spawn(async move {
        #[cfg(any(test, feature = "test-support"))]
        let _completion = completion;
        for target in targets {
            if !completed_current(&owner, &tab, job_id) {
                break;
            }
            if super::super::engine::person_stopped(&target) {
                continue;
            }
            let scope_owner = owner.clone();
            let scope_target = target.clone();
            let scope_provider = provider.clone();
            let Ok(Ok(invocation)) = codeterm_plugin::js_runtime::spawn_blocking(move || {
                invocation(&scope_owner, &scope_target, Some(&scope_provider))
            })
            .await
            else {
                continue;
            };
            codeterm_plugin::provider_account::scope(invocation, async {
                if let Some(session) = live_session_for_tab(
                    &target,
                    &provider,
                    &account,
                    tab_identity(&owner, &target)
                        .ok()
                        .and_then(|scope| scope.1)
                        .as_deref(),
                ) {
                    let context = session.context.lock().clone();
                    let profile = tab_profile(&owner, &target);
                    let scope = authority::LiveRefreshScope {
                        tab: &target,
                        provider: &provider,
                        account: &account,
                        profile: profile.as_deref(),
                        nonce: Some(context.binding_nonce.as_str()),
                        expected_epoch: context.epoch,
                    };
                    if refresh_live_session_authority(&owner, &session, &scope, &authority, false)
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                if completed_current(&owner, &tab, job_id) {
                    owner.wake_user_owner_on_state_change(&target);
                }
            })
            .await;
        }
        drop(owner);
    });
}

pub(in crate::service::agent_runtime::login) fn start_login_id(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
) -> Option<String> {
    let jobs = JOBS.lock();
    let owner = owner_in(&jobs, svc, tab, None)?;
    let job = jobs.get(&owner)?;
    (job.state["startId"] == id)
        .then(|| job.state["login"]["loginId"].as_str().map(str::to_owned))
        .flatten()
}

pub(in crate::service::agent_runtime::login) async fn cancel_start(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
    login: Option<&str>,
) -> Result<bool, String> {
    let target = {
        let jobs = JOBS.lock();
        owner_in(&jobs, svc, tab, None).and_then(|owner| {
            jobs.get(&owner)
                .filter(|job| job.state["startId"] == id)
                .and_then(|job| {
                    job.state["login"]["loginId"]
                        .as_str()
                        .map(|login| (owner, login.to_owned()))
                })
        })
    };
    let Some((owner, current)) = target else {
        return Ok(false);
    };
    if login.is_some_and(|login| login != current) {
        return Err("This sign-in has ended. Start again.".into());
    }
    let request = serde_json::from_value(json!({"action":"cancel","startId":id,"loginId":current}))
        .map_err(|_| "Sign-in could not end")?;
    operate_local(svc, &owner, request, None, None).await?;
    Ok(true)
}

#[cfg(test)]
mod tests;
