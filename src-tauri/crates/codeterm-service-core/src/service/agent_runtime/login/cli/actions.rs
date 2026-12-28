use super::*;

pub(super) async fn operate_local(
    svc: &ServiceContext,
    tab: &str,
    mut request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
    expected_gate: Option<Arc<Semaphore>>,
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
                    svc,
                    tab,
                    &login_id,
                    CodeSubmissionStatus::Failed,
                    Some(reason.clone()),
                );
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
                        set_code_submission(
                            svc,
                            tab,
                            &login_id,
                            CodeSubmissionStatus::Accepted,
                            None,
                        );
                        "accepted"
                    };
                    let mut response = show(svc, tab)?;
                    response["outcome"] = json!(outcome);
                    return Ok(response);
                }
                process::CodeWriteOutcome::FailedBeforeWrite(reason) => {
                    set_code_submission(
                        svc,
                        tab,
                        &login_id,
                        CodeSubmissionStatus::Failed,
                        Some(reason.clone()),
                    );
                    return Err(reason);
                }
                process::CodeWriteOutcome::Uncertain(reason) => {
                    set_code_submission(
                        svc,
                        tab,
                        &login_id,
                        CodeSubmissionStatus::Uncertain,
                        Some(reason.clone()),
                    );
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
            if expected_gate.is_none() {
                super::super::account_pending::account_gate(svc, &job.provider, &job.account, true);
            }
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
            let login: codeterm_plugin::agent_runtime::RuntimeLoginState =
                serde_json::from_value(job.state["login"].clone())
                    .map_err(|_| "Invalid sign-in state")?;
            let body = super::super::relay::phone_body(&login)?;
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
                expected_gate.as_ref(),
            )
            .await;
        }
        Some("confirm_billing") => {
            return send_scope::billing_choice::confirm(svc, tab, provider, &cap, &request).await;
        }
        None | Some("start" | "check" | "recover_send_login") => {}
        _ => return Err("Unsupported CLI sign-in action".into()),
    }
    if request.api_key.is_some() || request.code.is_some() {
        return Err("Sign-in start cannot carry credentials or codes".into());
    }
    let owner_key = (provider.id().to_owned(), account.clone());
    if let Some(reply) = shared::join_at_gate(svc, tab, &request)? {
        return Ok(reply);
    }
    shared::retire_account(svc, provider.id(), &account).await?;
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
    let obs = if credential_recovery.is_some() || request.owner_confirmed {
        CliAuthObservation::default()
    } else {
        probe_auth_observation(provider.clone()).await?
    };
    let signed_in = obs.logged_in;
    validate_start(svc, provider.id(), &account, expected_gate.as_ref())?;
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
            expected_gate.as_ref(),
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
        expected_gate.as_ref(),
    )?;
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
    let generation = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let active = controls(svc).active.clone();
    active.lock().insert(owner_key.clone(), generation);
    let permit = Permit(active.clone(), owner_key, generation);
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
    let retirement_id = {
        let mut jobs = JOBS.lock();
        validate_start(svc, provider.id(), &account, expected_gate.as_ref())?;
        let job = jobs.get_mut(tab).ok_or("Sign-in tab is unavailable")?;
        RUNS.lock().insert(
            tab.into(),
            Arc::new(Run {
                job_id: job.job_id,
                active,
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
        job.job_id
    };
    publish(svc, tab);
    let owner = svc.clone();
    let target = tab.to_owned();
    let response = show(svc, tab)?;
    let args = method.args.clone();
    let invocation = codeterm_plugin::provider_account::current();
    let launch_gate = expected_gate.clone();
    #[cfg(any(test, feature = "test-support"))]
    let task_completion = svc.ready_user_send_tasks.start(tab);
    crate::async_runtime::spawn(codeterm_plugin::provider_account::scope(
        invocation,
        async move {
            #[cfg(any(test, feature = "test-support"))]
            let _task_completion = task_completion;
            let permit = permit;
            let _retirement = retirement::Retirement {
                svc: Some(owner.clone()),
                id: id.clone(),
                job_id: retirement_id,
                completed,
            };
            if validate_start(&owner, provider.id(), &account, launch_gate.as_ref()).is_err() {
                return;
            }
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
            if cleanup_confirmed {
                _retirement.completed.send_replace(true);
            }
            drop(permit);
            let verified = match result.outcome {
                Ok(()) => probe_auth_observation(provider).await,
                Err(error) => Err(error),
            };
            finish(&owner, &target, &id, verified).await;
            if !cleanup_confirmed {
                log::warn!(
                    "[agent_runtime.login] process cleanup was unconfirmed; sign-in retired"
                );
            }
            drop(owner);
        },
    ));
    Ok(response)
}
