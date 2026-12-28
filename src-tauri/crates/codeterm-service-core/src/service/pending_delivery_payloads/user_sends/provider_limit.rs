use super::*;
use crate::service::{parked_user_delivery::UserWake, ServiceContext};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ProviderLimit {
    pub until: u64,
    identity: (String, String, Option<String>),
}

impl UserSendStore {
    pub(crate) fn provider_limit(&self, tab_id: &str) -> Result<Option<ProviderLimit>, String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        Ok(self.load(&tab, &mut data)?.index.provider_limit.clone())
    }

    pub(crate) fn set_provider_limit(
        &self,
        tab_id: &str,
        hold: Option<ProviderLimit>,
        stopped: Option<crate::service::stop_execution::StopOrigin>,
        expected: Option<&ProviderLimit>,
        expected_revision: Option<u64>,
    ) -> Result<bool, String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        if expected_revision
            .is_some_and(|revision| tab.provider_limit_revision.load(Ordering::Acquire) != revision)
        {
            return Ok(false);
        }
        if expected.is_some_and(|expected| loaded.index.provider_limit.as_ref() != Some(expected)) {
            return Ok(false);
        }
        let mut next = loaded.index.clone();
        if let Some(origin) = stopped.filter(|_| next.provider_limit.is_some()) {
            for record in &mut next.records {
                if record.state == UserSendState::Queued
                    && record.handoff_session.is_none()
                    && (origin == crate::service::stop_execution::StopOrigin::Person
                        || record.stop_hold.is_some() && !record.released_agent_stop())
                {
                    record.held_after_stop = true;
                }
            }
        }
        if next.provider_limit == hold && stopped.is_none() {
            if hold.is_some() {
                tab.provider_limit_revision.fetch_add(1, Ordering::AcqRel);
            }
            return Ok(true);
        }
        next.provider_limit = hold;
        self.persist(&tab, &next)
            .map_err(|error| tab.fail_storage(error))?;
        loaded.index = next;
        tab.provider_limit_revision.fetch_add(1, Ordering::AcqRel);
        drop(data);
        self.emit_queue_change(tab_id);
        Ok(true)
    }
}

impl ServiceContext {
    pub(crate) fn arm_provider_limit(
        &self,
        tab: &str,
        until: u64,
        source: Option<(&str, &str, &str)>,
    ) -> Result<(), String> {
        let mut identity = self
            .mux
            .read()
            .get_tab(tab)
            .filter(|target| {
                source.is_none_or(|(nonce, provider, account)| {
                    target.session_binding_nonce.as_deref() == Some(nonce)
                        && target.agent_type.as_deref() == Some(provider)
                        && crate::service::provider_accounts::selected_account(target) == account
                        && (target.launch_session_authenticated()
                            || crate::service::agent_runtime::engine::has_live_bound_session(
                                target,
                            ))
                })
            })
            .map(|target| {
                (
                    target.agent_type.clone().unwrap_or_default(),
                    crate::service::provider_accounts::selected_account(target).to_owned(),
                    target.agent_session_id.clone(),
                )
            })
            .ok_or("Limit recipient closed")?;
        if let Some((_, provider, account)) = source {
            identity.0 = provider.into();
            identity.1 = account.into();
        }
        self.pending_delivery_payloads
            .user_sends
            .set_provider_limit(
                tab,
                Some(ProviderLimit { until, identity }),
                None,
                None,
                None,
            )?;
        self.project_provider_limit(tab)?;
        Ok(())
    }

    pub(crate) fn provider_limit_until(&self, tab: &str) -> Result<Option<u64>, String> {
        self.provider_limit_until_at(tab, crate::delayed_send::now_ms())
    }

    fn provider_limit_until_at(&self, tab: &str, now: u64) -> Result<Option<u64>, String> {
        let store = &self.pending_delivery_payloads.user_sends;
        let Some(hold) = store.provider_limit(tab)? else {
            return Ok(None);
        };
        let bound = crate::service::agent_runtime::engine::for_tab(tab)
            .map(|session| (session.provider.clone(), session.account_id()));
        let changed = self.mux.read().get_tab(tab).is_some_and(|target| {
            target.launch_session_authenticated()
                && bound.as_ref().is_none_or(|(provider, account)| {
                    target.agent_type.as_ref() == Some(provider)
                        && crate::service::provider_accounts::selected_account(target) == account
                })
                && hold.identity
                    != (
                        target.agent_type.clone().unwrap_or_default(),
                        crate::service::provider_accounts::selected_account(target).to_owned(),
                        target.agent_session_id.clone(),
                    )
        });
        if changed || hold.until <= now {
            if !store.set_provider_limit(tab, None, None, Some(&hold), None)? {
                return self.provider_limit_until_at(tab, now);
            }
            self.wake_user_owner(tab, UserWake::Readiness);
            return Ok(None);
        }
        Ok(Some(hold.until))
    }

    pub(crate) fn project_provider_limit(&self, tab: &str) -> Result<Option<u64>, String> {
        let until = self.provider_limit_until(tab)?;
        let reason = until.map(|at| format!("provider_limit_until:{at}"));
        for record in self.pending_delivery_payloads.user_sends.queued(tab)? {
            self.chat_send_ledger.restore_user_record(&record);
            let current = self.chat_send_ledger.status(&record.send_id);
            if until.is_none()
                && !current
                    .as_ref()
                    .and_then(|status| status.pending_reason.as_ref())
                    .is_some_and(|reason| reason.starts_with("provider_limit_until:"))
            {
                continue;
            }
            if let Some(status) = self
                .chat_send_ledger
                .set_user_pending_reason(&record.send_id, reason.as_deref())
            {
                self.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
            }
        }
        Ok(until)
    }

    pub(crate) fn provider_limit_joined(&self, tab: &str) -> Result<(), String> {
        if self.project_provider_limit(tab)?.is_some() {
            crate::service::agent_runtime::capacity_retry::cancel(self, tab)?;
            self.pending_delivery_payloads
                .user_sends
                .emit_queue_change(tab);
        }
        Ok(())
    }

    pub(crate) fn release_provider_limit(
        &self,
        tab: &str,
        origin: crate::service::stop_execution::StopOrigin,
    ) -> Result<(), String> {
        let store = &self.pending_delivery_payloads.user_sends;
        if store.provider_limit(tab)?.is_none() {
            return Ok(());
        }
        store.set_provider_limit(tab, None, Some(origin), None, None)?;
        self.wake_user_owner(tab, UserWake::Readiness);
        Ok(())
    }

    pub(crate) fn complete_provider_limit(
        &self,
        tab: &str,
        revision: u64,
        source: (&str, &str, Option<&str>),
    ) -> Result<bool, String> {
        let store = &self.pending_delivery_payloads.user_sends;
        if revision == 0 {
            return Ok(store
                .tab(tab)
                .provider_limit_revision
                .load(Ordering::Acquire)
                == 0);
        }
        let hold = store.provider_limit(tab)?;
        if hold.as_ref().is_some_and(|hold| {
            (
                hold.identity.0.as_str(),
                hold.identity.1.as_str(),
                hold.identity.2.as_deref(),
            ) != source
        }) {
            return Ok(false);
        }
        let accepted = store.set_provider_limit(tab, None, None, hold.as_ref(), Some(revision))?;
        if accepted && hold.is_some() {
            self.wake_user_owner(tab, UserWake::Readiness);
        }
        Ok(accepted)
    }
}

#[cfg(test)]
mod tests;
