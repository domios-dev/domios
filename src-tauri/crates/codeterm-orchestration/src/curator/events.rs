use super::*;
use codeterm_events::SystemEvent;

/// Active plans, and any plan whose control loop still holds a run, cron job or
/// wake time to settle; other plans have no curator state to reconcile.

impl CuratorEventsExt for ServiceContext {
    #[cfg(any(test, feature = "test-support"))]
    fn reconcile_curator_for_test(&self, id: &str, now: u64) {
        self.reconcile_curator_id(id, now).unwrap();
    }

    fn start_curator_events(&self) -> Result<(), String> {
        self.set_ext(CuratorTabs::default())
            .map_err(|_| "Curator runtime could not be started".to_string())?;
        let mut receiver = self.events.subscribe();
        let clock_wake = std::sync::Arc::new(tokio::sync::Notify::new());
        let clock_listener: std::sync::Arc<dyn Fn() + Send + Sync> = {
            let wake = clock_wake.clone();
            std::sync::Arc::new(move || wake.notify_one())
        };
        let (mut clock_subscribed, mut manual_clock) =
            match self.try_ext::<codeterm_service_core::CronState>() {
                Some(cron) => {
                    let clock = cron.lock().clock();
                    (
                        true,
                        clock.subscribe_advance(std::sync::Arc::downgrade(&clock_listener)),
                    )
                }
                None => (false, false),
            };
        let service = self.clone();
        self.rt.spawn(async move {
            let bootstrap = service.clone();
            let mut plans = match tokio::task::spawn_blocking(move || {
                curator_bootstrap_ids(&bootstrap.plan_store)
            })
            .await
            {
                Ok(Ok(plans)) => plans,
                Ok(Err(error)) => {
                    log::error!("[curator] bootstrap read: {error}");
                    return;
                }
                Err(error) => {
                    log::debug!("[curator] bootstrap: {error}");
                    return;
                }
            };
            plans.extend(
                service
                    .try_ext::<codeterm_service_core::CronState>()
                    .into_iter()
                    .flat_map(|cron| {
                        cron.lock()
                            .list()
                            .iter()
                            .filter_map(|job| job.name.strip_prefix("curator:").map(str::to_owned))
                            .collect::<Vec<_>>()
                    }),
            );
            let teams: Vec<String> = service
                .mux
                .read()
                .all_tabs()
                .filter(|tab| tab.role_profile.as_deref() == Some("curator"))
                .filter_map(|tab| tab.team_id.clone())
                .collect();
            plans.extend(
                teams
                    .iter()
                    .filter_map(|team| service.plan_store.plan_id_for_team(team)),
            );
            let mut pending = plans.clone();
            let mut deadlines: std::collections::BTreeMap<String, u64> =
                std::collections::BTreeMap::new();
            loop {
                if !clock_subscribed {
                    if let Some(cron) = service.try_ext::<codeterm_service_core::CronState>() {
                        let clock = cron.lock().clock();
                        manual_clock =
                            clock.subscribe_advance(std::sync::Arc::downgrade(&clock_listener));
                        clock_subscribed = true;
                        pending.extend(plans.iter().cloned());
                    }
                }
                if !pending.is_empty() {
                    let worker = service.clone();
                    let batch = std::mem::take(&mut pending);
                    match tokio::task::spawn_blocking(move || {
                        let Ok(now) = worker.curator_now() else {
                            return None;
                        };
                        if let Err(error) = worker.remove_orphan_curator_crons(None) {
                            log::error!("[curator] orphan cleanup: {error}");
                        }
                        let mut updates = Vec::with_capacity(batch.len());
                        for id in batch {
                            if let Err(error) = worker.reconcile_curator_id(&id, now) {
                                #[cfg(test)]
                                super::reconciliation::test_boundary::record_error(
                                    &worker,
                                    &id,
                                    &error.to_string(),
                                );
                                log::error!("[curator] reconcile {id}: {error}");
                            }
                            let deadline = match worker.plan_store.curator_authority_projection(&id)
                            {
                                Ok(projection) => Ok(projection
                                    .running
                                    .map(|run| run.started_at.saturating_add(CURATOR_TIMEOUT_MS))),
                                Err(codeterm_service_core::service::plan::PlanError::NotFound) => {
                                    Ok(None)
                                }
                                Err(_) => Err(()),
                            };
                            updates.push((id, deadline));
                        }
                        Some((now, updates))
                    })
                    .await
                    {
                        Ok(Some((now, updates))) => {
                            for (id, deadline) in updates {
                                match deadline {
                                    // Arm only strictly future deadlines; a passed deadline gets
                                    // one attempt and then waits for an event.
                                    Ok(Some(at)) if at > now => {
                                        deadlines.insert(id, at);
                                    }
                                    Ok(Some(_) | None) => {
                                        deadlines.remove(&id);
                                    }
                                    Err(()) => {}
                                }
                            }
                        }
                        Ok(None) => {}
                        Err(error) => {
                            log::debug!("[curator] event reconciliation: {error}");
                        }
                    }
                }
                let next_deadline = deadlines.values().copied().min();
                if let Some(earliest) = next_deadline {
                    if let Ok(now) = service.curator_now() {
                        if now >= earliest {
                            let due: Vec<String> = deadlines
                                .iter()
                                .filter(|(_, &at)| at <= now)
                                .map(|(id, _)| id.clone())
                                .collect();
                            for id in due {
                                deadlines.remove(&id);
                                pending.insert(id);
                            }
                            continue;
                        }
                    }
                }
                let received = match next_deadline {
                    None => receiver.recv().await,
                    Some(_) if manual_clock => {
                        tokio::select! {
                            received = receiver.recv() => received,
                            _ = clock_wake.notified() => {
                                if let Ok(now) = service.curator_now() {
                                    let due: Vec<String> = deadlines
                                        .iter()
                                        .filter(|(_, &at)| at <= now)
                                        .map(|(id, _)| id.clone())
                                        .collect();
                                    for id in due {
                                        deadlines.remove(&id);
                                        pending.insert(id);
                                    }
                                }
                                continue;
                            }
                        }
                    }
                    Some(earliest) => {
                        let wait_ms = service
                            .curator_now()
                            .map(|now| earliest.saturating_sub(now))
                            .unwrap_or(0);
                        let wake_timer =
                            tokio::time::sleep(std::time::Duration::from_millis(wait_ms));
                        tokio::select! {
                            received = receiver.recv() => received,
                            _ = wake_timer => {
                                if let Ok(now) = service.curator_now() {
                                    let due: Vec<String> = deadlines
                                        .iter()
                                        .filter(|(_, &at)| at <= now)
                                        .map(|(id, _)| id.clone())
                                        .collect();
                                    for id in due {
                                        deadlines.remove(&id);
                                        pending.insert(id);
                                    }
                                }
                                continue;
                            }
                        }
                    }
                };
                match received {
                    Ok(event) => match event.event {
                        SystemEvent::Generic { event_type, .. } if event_type == "plans-loaded" => {
                            let bootstrap = service.clone();
                            match tokio::task::spawn_blocking(move || {
                                curator_bootstrap_ids(&bootstrap.plan_store)
                            })
                            .await
                            {
                                Ok(Ok(current)) => {
                                    plans.extend(current);
                                    pending.extend(plans.iter().cloned());
                                }
                                Ok(Err(error)) => {
                                    log::error!("[curator] plan resync read: {error}")
                                }
                                Err(error) => log::debug!("[curator] plan resync: {error}"),
                            }
                        }
                        SystemEvent::Generic { event_type, data }
                            if event_type == "plan-changed"
                                || event_type == "curator-reconcile" =>
                        {
                            if data["all"].as_bool() == Some(true) {
                                let bootstrap = service.clone();
                                if let Ok(Ok(current)) = tokio::task::spawn_blocking(move || {
                                    curator_bootstrap_ids(&bootstrap.plan_store)
                                })
                                .await
                                {
                                    plans.extend(current);
                                }
                                pending.extend(plans.iter().cloned());
                            } else if let Some(id) = data["plan_id"].as_str() {
                                plans.insert(id.to_string());
                                pending.insert(id.to_string());
                            }
                        }
                        SystemEvent::MuxStateChanged | SystemEvent::ContributionsChanged { .. } => {
                            pending.extend(plans.iter().cloned())
                        }
                        SystemEvent::Generic { event_type, .. }
                            if event_type.starts_with("notification")
                                || event_type == "cron-run-finished" =>
                        {
                            pending.extend(plans.iter().cloned())
                        }
                        SystemEvent::Generic { event_type, .. }
                            if event_type == "provider-access-lost" =>
                        {
                            pending.extend(plans.iter().cloned())
                        }
                        _ => {}
                    },
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        pending.extend(plans.iter().cloned())
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        Ok(())
    }

    /// Serializes one plan's curator transitions: a reconcile rebuilds the tab index from
    /// its snapshot, so every writer of that index and the round claim runs under this gate.
    fn with_curator_plan_gate<T>(&self, id: &str, run: impl FnOnce() -> T) -> T {
        let gate = self
            .ext_or_init(CuratorReconciliations::default)
            .for_plan(id);
        let _guard = match gate.try_lock() {
            Some(guard) => guard,
            None => {
                #[cfg(test)]
                super::reconciliation::test_boundary::observe(self, id, false);
                gate.lock()
            }
        };
        run()
    }

    fn reconcile_curator_id(
        &self,
        id: &str,
        now: u64,
    ) -> Result<(), codeterm_service_core::service::plan::PlanError> {
        self.with_curator_plan_gate(id, || self.reconcile_curator_gated(id, now))
    }

    fn reconcile_curator_gated(
        &self,
        id: &str,
        now: u64,
    ) -> Result<(), codeterm_service_core::service::plan::PlanError> {
        let Some(cron) = self.try_ext::<codeterm_service_core::CronState>() else {
            return Ok(());
        };
        self.remove_orphan_curator_crons(Some(id))
            .map_err(codeterm_service_core::service::plan::PlanError::Io)?;
        let read = match self.plan_store.curator_schedule_projection(id) {
            Ok(read) => read,
            Err(codeterm_service_core::service::plan::PlanError::NotFound) => return Ok(()),
            Err(error) => return Err(error),
        };
        let plan = read.metadata();
        let orphan_candidates: Vec<_> = self
            .mux
            .read()
            .all_tabs()
            .filter(|tab| {
                tab.role_profile.as_deref() == Some("curator")
                    && tab.team_id == plan.team_id
                    && tab.team_id.is_some()
                    && super::recovery::is_orphan(plan.control_loop.running.as_ref(), &tab.id)
            })
            .cloned()
            .collect();
        let pending_finish = self.ext_or_init(super::recovery::PendingFinish::default);
        let orphans: Vec<String> = orphan_candidates
            .into_iter()
            .filter(|tab| {
                !pending_finish.0.lock().contains(&tab.id)
                    && (!self.run_watcher.owns_cron_cleanup_for_tab(tab)
                        || self
                            .run_watcher
                            .can_recover_curator_close_for_tab(self, tab))
            })
            .map(|tab| tab.id)
            .collect();
        for tab in orphans {
            super::recovery::recover_pad(self, id, &tab, now)
                .map_err(codeterm_service_core::service::plan::PlanError::Io)?;
            super::recovery::close_orphan(self, id, &tab)
                .map_err(codeterm_service_core::service::plan::PlanError::Io)?;
        }
        #[cfg(test)]
        super::reconciliation::test_boundary::observe(self, id, true);
        if let Some(index) = self.try_ext::<CuratorTabs>() {
            let mut tabs = index.0.write();
            tabs.retain(|_, plan| plan != id);
            if let Some(tab) = plan
                .control_loop
                .running
                .as_ref()
                .and_then(|run| run.tab_id.as_ref())
            {
                tabs.insert(tab.clone(), id.to_string());
            }
        }
        if let Some(tab) = plan
            .control_loop
            .running
            .as_ref()
            .and_then(|run| run.tab_id.as_deref())
        {
            let (missing, access_lost) = {
                let mux = self.mux.read();
                let current = mux.get_tab(tab);
                (
                    current.is_none(),
                    current.is_some_and(|tab| {
                        tab.provider_signals.access_lost()
                            && plan.control_loop.running.as_ref().is_some_and(|run| {
                                run.session_id.as_ref().is_none_or(|session| {
                                    tab.agent_session_id.as_ref() == Some(session)
                                }) && run.binding_nonce.as_ref().is_none_or(|nonce| {
                                    tab.session_binding_nonce.as_ref() == Some(nonce)
                                })
                            })
                    }),
                )
            };
            if access_lost {
                let tab = tab.to_string();
                let run_id = plan
                    .control_loop
                    .running
                    .as_ref()
                    .and_then(|run| run.run_id.clone());
                drop(read);
                if let Some(run_id) = run_id {
                    return self
                        .fail_provider_blocked_curator(id, &tab, &run_id, now)
                        .map_err(codeterm_service_core::service::plan::PlanError::Io);
                }
                return Ok(());
            }
            if missing {
                let cron_id = plan.control_loop.cron_id.clone().or_else(|| {
                    cron.lock()
                        .list()
                        .iter()
                        .find(|job| {
                            job.protected
                                && job.role.as_deref() == Some("curator")
                                && job.team_id == plan.team_id
                                && job.task == plan.id
                        })
                        .map(|job| job.id.clone())
                });
                let run_ended = plan.control_loop.running.as_ref().is_some_and(|run| {
                    super::scheduling::ended_cron_run(cron, cron_id.as_deref(), run).is_some()
                });
                if !run_ended {
                    let tab = tab.to_string();
                    drop(read);
                    return self
                        .settle_closed_curator_tab(&tab)
                        .map_err(codeterm_service_core::service::plan::PlanError::Io);
                }
            }
        }
        self.reconcile_curator_plan(cron, &read, now)
            .map_err(codeterm_service_core::service::plan::PlanError::Io)
    }
}

pub trait CuratorEventsExt {
    #[cfg(any(test, feature = "test-support"))]
    fn reconcile_curator_for_test(&self, id: &str, now: u64);
    fn start_curator_events(&self) -> Result<(), String>;
    fn with_curator_plan_gate<T>(&self, id: &str, run: impl FnOnce() -> T) -> T;
    fn reconcile_curator_id(
        &self,
        id: &str,
        now: u64,
    ) -> Result<(), codeterm_service_core::service::plan::PlanError>;
    fn reconcile_curator_gated(
        &self,
        id: &str,
        now: u64,
    ) -> Result<(), codeterm_service_core::service::plan::PlanError>;
}
