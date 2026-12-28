use super::{authority::confirm_billing_async, *};

pub(in crate::service::agent_runtime::login) fn has_credential_recovery(
    svc: &ServiceContext,
    tab: &str,
) -> bool {
    shared::cleanup(svc);
    let owner = shared::owner(svc, tab, None).unwrap_or_else(|| tab.to_owned());
    JOBS.lock().get(&owner).is_some_and(|job| {
        job.credential_recovery.is_some()
            && svc
                .mux
                .read()
                .get_tab(&owner)
                .is_some_and(|target| matches_tab(job, target))
    })
}

pub(super) async fn finish(
    svc: &ServiceContext,
    _tab: &str,
    id: &str,
    result: Result<CliAuthObservation, String>,
) {
    shared::cleanup(svc);
    let Some(target) = shared::run_tab(svc, id) else {
        return;
    };
    let tab = target.as_str();
    let (
        provisional_choice,
        inst_id,
        provider_id,
        account,
        profile,
        attempt_gen,
        expired,
        recovery,
    ) = {
        let mut jobs = JOBS.lock();
        let Some(job) = jobs.get_mut(tab).filter(|job| {
            job.state["login"]["loginId"] == id
                && job.stop.is_some()
                && svc
                    .mux
                    .read()
                    .get_tab(tab)
                    .is_some_and(|target| matches_tab(job, target))
        }) else {
            return;
        };
        job.stop = None;
        job.input = None;
        if job.state["login"]["status"] == "canceled" {
            drop(jobs);
            super::super::notify_provider_login_browser_action_changed(svc, tab);
            return;
        }
        (
            job.state["login"]["choice"].as_str().map(str::to_owned),
            job.installation_id.clone(),
            job.provider.clone(),
            job.account.clone(),
            job.profile.clone(),
            job.attempt_generation,
            job.expires_at_ms.is_some_and(|exp| exp <= now_ms()),
            job.credential_recovery.clone(),
        )
    };
    let (mut success, mut failure_error, obs) = if expired {
        (
            false,
            Some("Sign-in expired before confirmation. Try again.".into()),
            None,
        )
    } else {
        match result {
            Ok(obs) if obs.logged_in => (true, None, Some(obs)),
            Ok(obs) => (
                false,
                Some("The provider is still signed out. Try again.".into()),
                Some(obs),
            ),
            Err(_) if recovery.is_some() => (
                false,
                Some("Account sign-in did not finish. Try again.".into()),
                None,
            ),
            Err(error) => (false, Some(error), None),
        }
    };
    // Single generation-guarded confirmation operation off the async runtime; denies mismatched or
    // superseded attempts before writing without any unconditional rollback.
    let mut confirmed_billing: Option<String> = None;
    if let Some(binding) = recovery.as_ref() {
        if let (true, Some(obs)) = (success, obs.as_ref()) {
            if let Err(reason) = send_scope::finish_credential_login(svc, tab, binding, obs).await {
                success = false;
                failure_error = Some(reason);
            }
        }
    } else if success {
        if let (Some(choice), Some(obs_ref)) = (provisional_choice, obs.as_ref()) {
            let observed_mode = classify_billing_mode(obs_ref);
            match confirm_billing_async(
                svc,
                inst_id.clone(),
                provider_id.clone(),
                account.clone(),
                profile.clone(),
                choice,
                observed_mode,
                attempt_gen,
                None,
            )
            .await
            {
                Ok(committed) => confirmed_billing = Some(committed),
                Err(err) => {
                    success = false;
                    failure_error = Some(err);
                }
            }
        }
    }
    let current_confirmed = crate::service::provider_accounts::confirmed_billing_method(
        svc,
        inst_id.as_deref(),
        &provider_id,
        &account,
        profile.as_deref(),
    );
    shared::cleanup(svc);
    let Some(target) = shared::run_tab(svc, id) else {
        return;
    };
    let tab = target.as_str();
    let local_owner_eligible = send_scope::tab_id_supports_local_owner_subscription(svc, tab);
    let mut jobs = JOBS.lock();
    let Some(job) = jobs.get_mut(tab).filter(|job| {
        job.state["login"]["loginId"] == id
            && job.state["login"]["status"] != "canceled"
            && svc
                .mux
                .read()
                .get_tab(tab)
                .is_some_and(|t| matches_tab(job, t))
    }) else {
        drop(jobs);
        super::super::notify_provider_login_browser_action_changed(svc, tab);
        return;
    };
    if let Some(binding) = recovery.as_ref() {
        if success {
            let generation = crate::service::provider_accounts::current_scope_generation(
                svc,
                inst_id.as_deref(),
                &provider_id,
                &account,
                profile.as_deref(),
            );
            let committed = if generation == attempt_gen
                && job.credential_recovery.as_ref() == Some(binding)
                && job.expires_at_ms.is_none_or(|expiry| expiry > now_ms())
            {
                send_scope::commit_credential_login(svc, tab, binding)
            } else {
                Err("The original sign-in is no longer current.".into())
            };
            match committed {
                Ok(authority) => job.state["authAuthority"] = authority,
                Err(reason) => {
                    success = false;
                    failure_error = Some(reason);
                }
            }
        }
    } else if let Some(obs) = obs.as_ref() {
        job.state["authAuthority"] = classify_auth_authority_for_scope(
            obs,
            job.installation_id.as_deref(),
            &job.account,
            confirmed_billing
                .as_deref()
                .or(current_confirmed.as_deref()),
            false,
            local_owner_eligible,
        );
    }
    if let Some(submission) = job.code_submission.as_mut() {
        if success {
            submission.status = CodeSubmissionStatus::Completed;
            submission.reason = None;
        } else if submission.status != CodeSubmissionStatus::Uncertain {
            submission.status = CodeSubmissionStatus::Failed;
            submission.reason = failure_error.clone();
        }
        job.state["codeSubmission"] = serde_json::to_value(submission).unwrap_or(Value::Null);
    }
    job.state["state"] = json!(if success { "loaded" } else { "loginPending" });
    job.state["auth"] = json!(if success { "signedIn" } else { "signedOut" });
    job.state["login"] = if success {
        let mut obj = serde_json::Map::from_iter([
            ("status".into(), json!("completed")),
            ("loginId".into(), json!(id)),
        ]);
        if let Some(method) = confirmed_billing {
            obj.insert("confirmedBillingMethod".into(), json!(method));
        }
        Value::Object(obj)
    } else {
        json!({"status":"failed","loginId":id,"error":failure_error.unwrap_or_else(|| "The provider is still signed out. Try again.".into())})
    };
    drop(jobs);
    publish(svc, tab);
    if success {
        shared::resume_waiting(svc, id);
    }
}

pub(in crate::service::agent_runtime::login) fn observe(
    svc: &ServiceContext,
    _tab: &str,
    id: &str,
    url: String,
) {
    shared::cleanup(svc);
    let Some(target) = shared::run_tab(svc, id) else {
        return;
    };
    let tab = target.as_str();
    let mut jobs = JOBS.lock();
    let Some(job) = jobs.get_mut(tab).filter(|job| {
        job.state["login"]["loginId"] == id
            && job.stop.is_some()
            && svc
                .mux
                .read()
                .get_tab(tab)
                .is_some_and(|target| matches_tab(job, target))
    }) else {
        return;
    };
    if job.state["login"]["url"] == url {
        return;
    }
    job.state["login"]["url"] = json!(url);
    drop(jobs);
    publish(svc, tab);
}
